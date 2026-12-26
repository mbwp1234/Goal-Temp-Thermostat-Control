"""Regressions from the second half of the audit, fixed in v2.18.0."""
from __future__ import annotations

import json
from datetime import timedelta
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock

import pytest

import custom_components.gttc as gttc
from custom_components.gttc import api
from custom_components.gttc.config_flow import GTTCConfigFlow, GTTCOptionsFlow
from custom_components.gttc.const import DOMAIN, SEASON_HEAT_COOL, SEASON_HEATING
from custom_components.gttc.coordinator import HVACAction
from custom_components.gttc.models import Zone
from tests.test_audit_v2170 import NOW, _make_coordinator

ROOT = Path(__file__).parent.parent / "custom_components" / "gttc"


def _live():
    """A running GTTC with one fully filled-in zone, and its config entry."""
    coord = _make_coordinator()
    zone = Zone(id="up", name="Up", sensor_entities=["sensor.room"], area_id="a1",
                floor_id="2", away_temp=60.0, occupancy_override=False)
    coord.zone_manager.zones = {"up": zone}
    entry = SimpleNamespace(entry_id="e1", data={"zones": [zone.to_dict()]}, options={})
    coord.config_entry = entry
    coord.hass.config_entries.async_update_entry = MagicMock(
        side_effect=lambda e, data: setattr(e, "data", data))
    coord.async_apply = AsyncMock()
    coord.async_save = AsyncMock()
    coord.hass.data = {DOMAIN: {"e1": coord}}
    return coord, entry


def _options(coord, entry):
    flow = GTTCOptionsFlow(entry)
    flow.hass = coord.hass
    return flow


SETTINGS = {
    "away_temp": 61.0, "manual_override_minutes": 90, "cooling_comfort": 75.0,
    "cooling_away_temp": 79.0, "seasonal_recommend_hours": 20,
}


# ------------------------------------------------------- options: settings
@pytest.mark.asyncio
async def test_options_settings_reach_the_running_thermostat_and_the_entry():
    coord, entry = _live()
    coord.outdoor_temp_sensor = "sensor.outside"
    done = await _options(coord, entry).async_step_settings(dict(SETTINGS))
    assert done["type"] == "create_entry"
    assert (coord.away_temp, coord.cooling_comfort, coord.cooling_away_temp) == (61, 75, 79)
    assert coord.seasonal_recommend_hours == 20
    assert not coord.outdoor_temp_sensor          # left empty means cleared
    assert entry.data["cooling_comfort"] == 75
    assert entry.data["zones"]                    # the rest of the entry is kept
    assert coord.entry_is_live(entry.data)        # and nothing needs a reload


@pytest.mark.asyncio
@pytest.mark.parametrize("key", ["away_temp", "cooling_comfort", "cooling_away_temp"])
async def test_options_refuse_any_temperature_outside_the_range(key):
    coord, entry = _live()
    flow = _options(coord, entry)
    shown = await flow.async_step_settings({**SETTINGS, key: 120.0})
    assert shown["errors"] == {key: "away_temp_out_of_range"}
    assert flow.suggested[key] == 120.0 and flow.suggested["manual_override_minutes"] == 90
    coord.hass.config_entries.async_update_entry.assert_not_called()


@pytest.mark.asyncio
async def test_options_say_so_when_gttc_is_not_running():
    coord, entry = _live()
    coord.hass.data = {DOMAIN: {}}
    assert (await _options(coord, entry).async_step_init()) == {
        "type": "abort", "reason": "not_running"}


# ---------------------------------------------------------- options: zones
@pytest.mark.asyncio
async def test_options_zone_edit_is_live_and_keeps_the_area():
    coord, entry = _live()
    before = json.dumps(entry.data)
    snapshot = entry.data
    flow = _options(coord, entry)
    flow._selected_zone_id = "up"
    await flow.async_step_edit_zone({"zone_name": "Upstairs", "temp_sensors": ["sensor.b"]})
    zone = coord.zone_manager.get_zone("up")
    assert (zone.name, zone.sensor_entities, zone.area_id) == ("Upstairs", ["sensor.b"], "a1")
    assert zone.away_temp is None and zone.floor_id is None   # emptied fields clear
    assert entry.data["zones"][0]["name"] == "Upstairs"
    assert json.dumps(snapshot) == before   # HA compares old with new: never edit in place


@pytest.mark.asyncio
async def test_options_zone_add_and_delete_are_live():
    coord, entry = _live()
    flow = _options(coord, entry)
    await flow.async_step_add_zone({"zone_name": " Den ", "add_another": False})
    assert [z.name for z in coord.zone_manager.zones.values()] == ["Up", "Den"]
    coord.forget_zone = MagicMock()
    await flow.async_step_delete_zone({"zone_id": "up", "confirm_delete": True})
    assert [z["name"] for z in entry.data["zones"]] == ["Den"]
    coord.forget_zone.assert_called_once_with("up")


@pytest.mark.asyncio
async def test_setup_keeps_a_zone_away_temp_of_none_and_checks_cooling():
    flow = GTTCConfigFlow()
    await flow.async_step_add_zone({"zone_name": "Den"})
    assert flow._zones[0]["away_temp"] is None
    flow._data = {"temp_min": 60, "temp_max": 72}
    shown = await flow.async_step_features({"away_temp": 62, "cooling_comfort": 74})
    assert shown["errors"] == {"cooling_comfort": "away_temp_out_of_range"}


# -------------------------------------------------------------- panel saves
@pytest.mark.asyncio
async def test_a_panel_zone_save_keeps_what_the_panel_does_not_send(monkeypatch):
    coord, entry = _live()
    monkeypatch.setattr(api, "_get_coordinator", lambda *a, **k: coord)
    conn = MagicMock()
    await api.ws_save_zone(coord.hass, conn, {
        "id": 1, "zone_id": "up", "name": "Up", "sensor_entities": ["sensor.c"],
        "occupancy_sensor_entities": [], "away_temp": None})
    zone = coord.zone_manager.get_zone("up")
    assert (zone.area_id, zone.floor_id, zone.occupancy_override) == ("a1", "2", False)
    assert zone.sensor_entities == ["sensor.c"] and zone.away_temp is None
    conn.send_error.assert_not_called()


def test_narrowing_the_range_cannot_strand_a_stored_temperature():
    coord, _ = _live()
    coord.temp_min, coord.temp_max = 50, 90
    coord.away_temp, coord.cooling_comfort, coord.cooling_away_temp = 62, 74, 80
    assert coord.config_error({"temp_max": 78})[0] == "cooling_away_temp"
    assert coord.config_error({"temp_max": 78, "cooling_away_temp": 77}) is None
    assert coord.config_error({"temp_min": 80, "temp_max": 70})[0] == "temp_min"
    assert coord.config_error({"manual_override_minutes": 60}) is None


# -------------------------------------------------------- last call stamps
def _stamp(coord, action):
    coord.hvac_action = action
    coord._update_season_recommendation()


def test_the_last_heat_call_is_recorded_in_heating_season():
    coord, _ = _live()
    coord.season = SEASON_HEATING
    coord._last_heat_call = old = NOW() - timedelta(days=30)
    _stamp(coord, HVACAction.IDLE)
    assert coord._last_heat_call == old
    _stamp(coord, HVACAction.HEATING)
    assert NOW() - coord._last_heat_call < timedelta(seconds=5)


@pytest.mark.parametrize("season,moved", [(SEASON_HEATING, False), (SEASON_HEAT_COOL, True)])
def test_an_outage_only_moves_the_call_stamps_when_they_are_a_clock(season, moved):
    coord, _ = _live()
    coord.season = season
    coord._last_heat_call = old = NOW() - timedelta(hours=6)
    coord._skip_downtime((NOW() - timedelta(hours=4)).isoformat())
    assert (coord._last_heat_call != old) is moved


# ------------------------------------------------------------------ texts
def test_both_text_files_match():
    assert json.loads((ROOT / "strings.json").read_text()) == json.loads(
        (ROOT / "translations" / "en.json").read_text())


def _services(coord):
    """The registered service handlers by name, for one running GTTC (or none)."""
    hass = MagicMock()
    hass.services.has_service.return_value = False
    hass.data = {DOMAIN: {"e1": coord} if coord else {}}
    gttc._register_services(hass)
    return {c.args[1]: c.args[2] for c in hass.services.async_register.call_args_list}


@pytest.mark.parametrize("name, data", [
    ("set_zone_temperature", {"zone_id": "nope", "temperature": 70}),
    ("set_preset", {"preset": "nope"}),
    ("set_schedule", {"day": "monday", "entries": []}),
    ("assign_sensor_to_zone", {"zone_id": "nope", "sensor_entity": "sensor.x"}),
])
@pytest.mark.asyncio
async def test_a_service_that_did_nothing_says_so(name, data):
    coord, _ = _live()
    with pytest.raises(gttc.ServiceValidationError):
        await _services(coord)[name](SimpleNamespace(data=data))
    with pytest.raises(gttc.ServiceValidationError):
        await _services(None)[name](SimpleNamespace(data=data))
