"""Number entities for GTTC."""
from __future__ import annotations

from homeassistant.components.number import NumberEntity, NumberMode
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant
from homeassistant.helpers.entity_platform import AddEntitiesCallback
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .const import (
    CONF_NAME,
    DEFAULT_NAME,
    DOMAIN,
)
from .coordinator import GTTCCoordinator


async def async_setup_entry(
    hass: HomeAssistant,
    config_entry: ConfigEntry,
    async_add_entities: AddEntitiesCallback,
) -> None:
    coordinator: GTTCCoordinator = hass.data[DOMAIN][config_entry.entry_id]
    name = config_entry.data.get(CONF_NAME, DEFAULT_NAME)

    async_add_entities([
        AwayTempNumber(coordinator, config_entry, name),
        OverrideDurationNumber(coordinator, config_entry, name),
        CoolingComfortNumber(coordinator, config_entry, name),
        CoolingAwayTempNumber(coordinator, config_entry, name),
    ])


class _GoalNumber(CoordinatorEntity, NumberEntity):
    """A stored goal temperature, bounded by GTTC's configured range."""

    _attr_has_entity_name = True
    _attr_mode = NumberMode.BOX
    _attr_native_step = 1.0
    _field: str
    _label: str
    _key: str

    def __init__(self, coordinator, config_entry, name):
        super().__init__(coordinator)
        self._attr_name = f"{name} {self._label}"
        self._attr_unique_id = f"{DOMAIN}_{config_entry.entry_id}_{self._key}"

    @property
    def native_min_value(self) -> float:
        return self.coordinator.temp_min

    @property
    def native_max_value(self) -> float:
        return self.coordinator.temp_max

    @property
    def native_value(self) -> float:
        return getattr(self.coordinator, self._field)

    async def async_set_native_value(self, value: float) -> None:
        value = max(self.native_min_value, min(self.native_max_value, value))
        setattr(self.coordinator, self._field, value)
        await self.coordinator.async_apply()


class AwayTempNumber(_GoalNumber):
    """The heating setback used when nobody is home."""

    _attr_icon = "mdi:home-export-outline"
    _field = _key = "away_temp"
    _label = "Away Temperature"


class CoolingComfortNumber(_GoalNumber):
    """The cooling goal when a schedule entry has none, or no entry applies."""

    _attr_icon = "mdi:thermometer-high"
    _field = _key = "cooling_comfort"
    _label = "Cooling Comfort Temperature"


class CoolingAwayTempNumber(_GoalNumber):
    """The cooling goal when nobody is home: raised, not lowered as in winter."""

    _attr_icon = "mdi:home-export-outline"
    _field = _key = "cooling_away_temp"
    _label = "Cooling Away Temperature"


class OverrideDurationNumber(CoordinatorEntity, NumberEntity):
    """Set how long manual overrides last (in minutes)."""

    _attr_has_entity_name = True
    _attr_icon = "mdi:timer-cog-outline"
    _attr_mode = NumberMode.BOX
    _attr_native_unit_of_measurement = "min"
    _attr_native_min_value = 15
    _attr_native_max_value = 480
    _attr_native_step = 15

    def __init__(self, coordinator, config_entry, name):
        super().__init__(coordinator)
        self._attr_name = f"{name} Override Duration"
        self._attr_unique_id = f"{DOMAIN}_{config_entry.entry_id}_override_duration"

    @property
    def native_value(self) -> float:
        return float(self.coordinator.manual_override_minutes)

    async def async_set_native_value(self, value: float) -> None:
        value = max(15, min(480, value))
        self.coordinator.manual_override_minutes = int(value)
        # Applies to the next hold, so there is nothing to recalculate
        await self.coordinator.async_save()
        self.async_write_ha_state()
