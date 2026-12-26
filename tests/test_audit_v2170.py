"""v2.17.0 audit fixes, each pinned to what went wrong before it."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace
from unittest.mock import AsyncMock, MagicMock, patch

import pytest

from custom_components.gttc import api
from custom_components.gttc.const import (
    OVERRIDE_SOURCE_PHYSICAL, SEASON_COOLING, SEASON_HEATING,
)
from custom_components.gttc.coordinator import GTTCCoordinator, HVACAction, HVACMode
from custom_components.gttc.models import DaySchedule, ManualOverride, ScheduleEntry, Zone
from custom_components.gttc.scheduler import Scheduler
from custom_components.gttc.zone_manager import ZoneManager
from tests.test_schedule_override import _make_coordinator as _bare_coordinator

NOW = lambda: datetime.now(timezone.utc)  # noqa: E731
MONDAY = datetime(2026, 12, 21)


def _make_coordinator():
    coord = _bare_coordinator()
    coord.hass = coord.zone_manager.hass = MagicMock()
    coord.hass.states.get.return_value = None
    coord.hass.services.async_call = AsyncMock()
    return coord


def _entry(start, end, temp=70.0, **kw):
    return ScheduleEntry(time_start=start, time_end=end, target_temp=temp, **kw)


def _house(wall=73.0, zone=71.0, setpoint=72.0, mode="heat"):
    """A coordinator with a live thermostat and one watched zone."""
    coord = _make_coordinator()
    coord.season = SEASON_HEATING
    t6 = MagicMock(state=mode, attributes={
        "current_temperature": wall, "temperature": setpoint, "hvac_action": "idle",
        "hvac_modes": ["off", "heat", "cool", "heat_cool"], "min_temp": 45, "max_temp": 95,
    })
    room = MagicMock(state=str(zone), attributes={"unit_of_measurement": "°F"})
    coord.hass.states.get = MagicMock(
        side_effect=lambda e: {"climate.test": t6, "sensor.room": room}.get(e))
    coord.zone_manager.zones = {"up": Zone(id="up", name="Up", sensor_entities=["sensor.room"])}
    coord.zone_manager.set_active_zone("up")
    coord._startup_ready = True
    return coord, t6


def _writes(coord, service="set_temperature"):
    return [c.args[2] for c in coord.hass.services.async_call.call_args_list if c.args[1] == service]


def _hold(temp, **kw):
    return ManualOverride(target_temp=temp, started_at=NOW().isoformat(), duration_minutes=60, **kw)


# ------------------------------------------------------------- the hold itself
@pytest.mark.asyncio
async def test_a_71_hold_asks_the_wall_for_what_makes_the_room_71():
    coord, _ = _house(wall=73.0, zone=70.5, setpoint=72.5)
    coord.manual_override = _hold(71.0)
    await coord.async_apply()
    assert _writes(coord)[-1]["temperature"] == pytest.approx(73.5, abs=0.1)


@pytest.mark.asyncio
async def test_a_hold_dialled_on_the_wall_stays_as_dialled():
    coord, _ = _house(wall=73.0, zone=70.5, setpoint=71.0)
    coord.manual_override = _hold(71.0, source=OVERRIDE_SOURCE_PHYSICAL)
    coord._last_thermostat_temp = 71.0
    await coord.async_apply()
    assert _writes(coord) == []


@pytest.mark.parametrize("wall,zone,want", [(76.0, 72.0, 71.0), (72.0, 74.0, 69.0)])
def test_a_cooling_hold_is_never_written_warmer_than_asked(wall, zone, want):
    """Warm wall: as asked. Warm bedroom: colder still, so the bedroom gets there."""
    coord, _ = _house(wall=wall, zone=zone, mode="cool")
    coord.season = SEASON_COOLING
    coord.manual_override = _hold(71.0)
    active = coord.zone_manager.active_zone
    active.current_temp = zone
    assert coord._calculate_thermostat_target(71.0, active, cooling=True) == pytest.approx(want, abs=0.1)


def test_the_plan_still_corrects_cooling_both_ways():
    coord, _ = _house(wall=76.0, zone=72.0, mode="cool")
    active = coord.zone_manager.active_zone
    active.current_temp = 72.0
    assert coord._calculate_thermostat_target(71.0, active, cooling=True) == pytest.approx(75.0, abs=0.1)


@pytest.mark.asyncio
async def test_the_dial_may_go_an_offset_past_the_goal_range():
    coord, _ = _house()
    coord.temp_max = 75.0
    coord._offset_filter["up"] = (2.0, NOW())
    await coord._async_apply_physical_override(76.5)
    assert coord.manual_override.target_temp == 76.5 and _writes(coord) == []
    await coord._async_apply_physical_override(80.0)
    assert coord.manual_override.target_temp == pytest.approx(77.0, abs=0.01)


def test_reported_offset_is_the_one_used_and_reading_it_changes_nothing():
    coord, _ = _house()
    assert coord.applied_zone_offset() is None  # nothing learned is not 0
    at = NOW()
    coord._offset_filter["up"] = (2.3, at)
    coord.zone_manager.active_zone.current_temp = 71.0
    assert coord.applied_zone_offset() == pytest.approx(2.3)
    assert coord._offset_filter["up"] == (2.3, at)
    coord.forget_zone("up")
    assert coord.applied_zone_offset() is None


# ------------------------------------------------------------ writes that fail
@pytest.mark.asyncio
async def test_a_failed_write_is_sent_again_next_cycle():
    coord, _ = _house()
    coord.manual_override = _hold(71.0)
    coord.hass.services.async_call = AsyncMock(side_effect=RuntimeError("zwave"))
    await coord.async_apply()
    assert coord._last_thermostat_temp != pytest.approx(73.0, abs=0.1)
    coord.hass.services.async_call = AsyncMock()
    await coord._async_update_data()
    assert len(_writes(coord)) == 1


@pytest.mark.asyncio
async def test_a_setpoint_the_wall_never_took_is_written_again():
    coord, _ = _house(setpoint=68.0)
    coord.hvac_mode = HVACMode.HEAT
    coord._last_thermostat_temp = 73.0
    await coord._rewrite_lost_setpoint()
    assert _writes(coord) == []  # it may only be slow
    coord._setpoint_mismatch_since = NOW() - timedelta(minutes=5)
    await coord._rewrite_lost_setpoint()
    assert _writes(coord)[-1]["temperature"] == 73.0


@pytest.mark.asyncio
async def test_season_change_reaches_a_thermostat_that_was_offline():
    coord, t6 = _house(mode="cool")
    coord.season = SEASON_COOLING
    coord.hvac_mode = HVACMode.COOL
    coord._available = False
    t6.state = "unavailable"
    await coord.async_set_season(SEASON_HEATING)
    assert _writes(coord, "set_hvac_mode") == []
    t6.state = "cool"
    await coord._async_update_data()
    names = [c.args[1] for c in coord.hass.services.async_call.call_args_list]
    assert names[0] == "set_hvac_mode" and _writes(coord, "set_hvac_mode")[0]["hvac_mode"] == "heat"
    assert not coord._season_mode_pending


@pytest.mark.asyncio
async def test_no_heat_setpoint_goes_into_cool_mode_when_the_mode_change_fails():
    coord, _ = _house(mode="cool")
    coord.season = SEASON_COOLING
    coord.hvac_mode = HVACMode.COOL
    coord.manual_override = None

    async def call(domain, service, *a, **k):
        if service == "set_hvac_mode":
            raise RuntimeError("zwave")
    coord.hass.services.async_call = AsyncMock(side_effect=call)
    await coord.async_set_season(SEASON_HEATING)
    assert _writes(coord) == [] and coord._season_mode_pending


# --------------------------------------------------------------- cycle and save
@pytest.mark.asyncio
async def test_cycles_never_overlap():
    coord, _ = _house()
    running = peak = 0

    async def cycle():
        nonlocal running, peak
        running += 1
        peak = max(peak, running)
        await asyncio.sleep(0)
        running -= 1
        return {}
    coord._run_cycle = cycle
    await asyncio.gather(*(coord._async_update_data() for _ in range(4)))
    assert peak == 1


@pytest.mark.asyncio
async def test_an_unchanged_cycle_does_not_write_the_store():
    coord, _ = _house()
    coord.async_save = GTTCCoordinator.async_save.__get__(coord)
    await coord._async_update_data()
    before = coord._store.async_save.call_count
    for _ in range(5):
        await coord._async_update_data()
    assert coord._store.async_save.call_count == before
    coord.manual_override = _hold(69.0)
    await coord.async_apply()
    assert coord._store.async_save.call_count > before


@pytest.mark.asyncio
async def test_runtime_counts_minutes_not_cycles():
    coord, _ = _house()
    coord.hvac_action = HVACAction.HEATING
    await coord._update_runtime_tracking()
    start = coord._today_heating_min
    for _ in range(10):  # ten taps in a second
        await coord._update_runtime_tracking()
    assert coord._today_heating_min - start < 0.1


def test_a_vacation_setback_is_not_remembered_as_the_goal():
    coord, _ = _house()
    coord._base_temp = 70.0
    coord.vacation_mode = MagicMock(is_active=True)
    coord._note_base_temp("schedule", 60.0)
    assert coord._base_temp == 70.0
    coord.vacation_mode = None
    coord.schedule_enabled = True
    coord.manual_override = _hold(75.0)
    coord._note_base_temp("hold", 75.0)
    assert coord._base_temp == 70.0


def test_a_setting_already_applied_does_not_reload_the_integration():
    coord = _make_coordinator()
    coord.store_entry_data({"away_temp": 62.0}, reload=False)
    data = coord.hass.config_entries.async_update_entry.call_args.kwargs["data"]
    assert coord.entry_is_live(data)
    assert not coord.entry_is_live({**data, "away_temp": 61.0})
    coord.store_entry_data({"zones": []}, reload=True)
    assert not coord.entry_is_live(coord.hass.config_entries.async_update_entry.call_args.kwargs["data"])


# ------------------------------------------------------------------- schedule
def _plan(**days):
    s = Scheduler(50.0, 90.0)
    s.enabled = True
    s.schedule.active_preset = None
    s.schedule.mode = "per_day"
    s.schedule.per_day = {d: DaySchedule(entries=e) for d, e in days.items()}
    return s


def test_last_nights_block_still_runs_after_midnight():
    s = _plan(monday=[_entry("22:00", "06:00", 68.0)], tuesday=[_entry("08:00", "22:00", 71.0)])
    assert s.get_current_entry(MONDAY + timedelta(days=1, hours=3)).target_temp == 68.0
    assert s.get_current_entry(MONDAY + timedelta(days=1, hours=7)) is None


def test_the_next_block_is_found_days_ahead():
    s = _plan(friday=[_entry("08:00", "10:00", 71.0)])
    entry, minutes = s.get_next_entry(MONDAY + timedelta(hours=8))
    assert entry.target_temp == 71.0 and minutes == 4 * 1440


def test_copying_a_day_keeps_every_temperature_and_shares_nothing():
    s = _plan(monday=[_entry("08:00", "10:00", 71.0, cooling_temp=74.0, away_temp=63.0)])
    s.copy_day_schedule("monday", ["tuesday"])
    copy = s.schedule.per_day["tuesday"].entries[0]
    assert (copy.cooling_temp, copy.away_temp) == (74.0, 63.0)
    copy.target_temp = 60.0
    assert s.schedule.per_day["monday"].entries[0].target_temp == 71.0


def test_a_bad_import_leaves_the_schedule_alone():
    s = _plan(monday=[_entry("08:00", "10:00", 71.0)])
    before = s.save()
    good = s.export_schedule()["schedule"]
    assert s.import_schedule({"schedule": good, "presets": {"x": "nonsense"}}) is False
    assert s.save() == before


def test_adding_to_five_weekdays_that_share_a_list_adds_one_block():
    s = Scheduler(50.0, 90.0)
    s.schedule.active_preset = None
    s.schedule.mode = "weekday_weekend"
    s.schedule.weekday = DaySchedule(entries=[])
    days = ["monday", "tuesday", "wednesday", "thursday", "friday"]
    api._add_to_days(s, None, days, _entry("08:00", "10:00", 71.0))
    assert len(s.schedule.weekday.entries) == 1


def test_overnight_blocks_conflict_with_the_early_morning():
    night = [_entry("22:00", "06:00")]
    assert api._detect_conflicts(night, _entry("05:00", "07:00"))
    assert not api._detect_conflicts(night, _entry("06:00", "22:00"))


# ------------------------------------------------------------------------ api
class Invalid(Exception):
    pass


def test_times_and_temperatures_are_checked():
    with patch.object(api, "vol", SimpleNamespace(Invalid=Invalid)):
        assert api._clock("7:00") == "07:00" and api._temp("71") == 71.0
        for bad in ("24:00", "7", "12:60", ""):
            with pytest.raises(Invalid):
                api._clock(bad)
        for bad in ("nan", "inf", None, "warm"):
            with pytest.raises(Invalid):
                api._temp(bad)


@pytest.mark.asyncio
async def test_undo_restores_the_plan_but_not_the_switch():
    coord = _make_coordinator()
    coord.async_schedule_changed = AsyncMock()
    coord.scheduler.enabled = coord.schedule_enabled = True
    before = api._snapshot(coord)
    coord.scheduler.schedule.mode = "per_day"
    coord.scheduler.enabled = coord.schedule_enabled = False
    await api._restore(coord, before)
    assert coord.scheduler.schedule.mode == before["schedule"]["mode"]
    assert coord.scheduler.enabled is False


# ---------------------------------------------------------------------- zones
def _zones(states, **kw):
    hass = MagicMock()
    hass.states.get = lambda e: MagicMock(state=states[e], attributes={}) if e in states else None
    zm = ZoneManager(hass, "test")
    zm.zones = {"z": Zone(id="z", name="Z", **kw)}
    return zm


def test_offline_occupancy_sensors_do_not_mean_an_empty_room():
    zm = _zones({"b.a": "unavailable"}, occupancy_sensor_entities=["b.a"])
    assert zm.update_zone_occupancy("z") is None
    zm = _zones({"b.a": "off"}, occupancy_sensor_entities=["b.a"])
    assert zm.update_zone_occupancy("z") is False


def test_removing_the_last_sensor_drops_its_reading():
    zm = _zones({}, sensor_entities=["s.a"])
    zm.zones["z"].current_temp = 70.0
    zm.remove_sensor_from_zone("z", "s.a")
    assert zm.zones["z"].current_temp is None


def test_the_active_zone_is_always_one_that_exists():
    zm = _zones({})
    zm._active_zone_id = "gone"
    zm.load_zones([{"id": "a", "name": "A"}])
    assert zm.active_zone_id == "a"
