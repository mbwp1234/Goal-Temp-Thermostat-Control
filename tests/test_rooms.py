"""Rooms drawn on the Now page: stored in the entry, read back on start."""
from __future__ import annotations

import pytest
from unittest.mock import AsyncMock, MagicMock, patch

from custom_components.gttc.coordinator import GTTCCoordinator


def _make_coordinator(extra: dict | None = None) -> GTTCCoordinator:
    hass = MagicMock()
    hass.states.get.return_value = None
    hass.services.async_call = AsyncMock()
    config_entry = MagicMock()
    config_entry.data = {
        "thermostat_entity": "climate.test",
        "temp_min": 50.0,
        "temp_max": 90.0,
        "manual_override_minutes": 120,
        **(extra or {}),
    }
    config_entry.entry_id = "test_entry"
    with patch(
        "custom_components.gttc.coordinator.Store",
        return_value=MagicMock(async_load=AsyncMock(return_value=None), async_save=AsyncMock()),
    ):
        coord = GTTCCoordinator(hass, config_entry)
    coord.async_save = AsyncMock()
    coord.async_set_updated_data = MagicMock()
    coord._available = True
    return coord


def test_no_rooms_by_default():
    assert _make_coordinator().rooms == []


def test_rooms_load_from_the_entry():
    rooms = [{"name": "Office", "temp": "sensor.office_t"}, "junk"]
    coord = _make_coordinator({"rooms": rooms})
    # A non-dict entry is dropped rather than breaking the panel.
    assert coord.rooms == [{"name": "Office", "temp": "sensor.office_t"}]


@pytest.mark.asyncio
async def test_update_config_replaces_rooms():
    coord = _make_coordinator({"rooms": [{"name": "A", "temp": "sensor.a"}]})
    new = [{"name": "B", "temp": "sensor.b", "humidity": "sensor.b_h"}]
    await coord.async_update_config({"rooms": new})
    assert coord.rooms == new
    # A copy, so a later edit of the caller's list cannot reach the coordinator.
    new[0]["name"] = "changed"
    assert coord.rooms[0]["name"] == "B"
    coord.async_save.assert_awaited()


@pytest.mark.asyncio
async def test_other_keys_leave_rooms_alone():
    coord = _make_coordinator({"rooms": [{"name": "A", "temp": "sensor.a"}]})
    await coord.async_update_config({"temp_min": 55})
    assert coord.rooms == [{"name": "A", "temp": "sensor.a"}]
