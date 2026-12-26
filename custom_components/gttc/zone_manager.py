"""Zone management for GTTC."""
from __future__ import annotations

import logging
import math
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.helpers import area_registry as ar, entity_registry as er

from .models import Zone

_LOGGER = logging.getLogger(__name__)


class ZoneManager:
    """Manages floor/room zones with sensor grouping and averaging."""

    def __init__(self, hass: HomeAssistant, config_entry_id: str) -> None:
        self.hass = hass
        self.config_entry_id = config_entry_id
        self.zones: dict[str, Zone] = {}
        self._active_zone_id: str | None = None

    @property
    def active_zone(self) -> Zone | None:
        if self._active_zone_id and self._active_zone_id in self.zones:
            return self.zones[self._active_zone_id]
        if self.zones:
            return next(iter(self.zones.values()))
        return None

    @property
    def active_zone_id(self) -> str | None:
        if self._active_zone_id and self._active_zone_id in self.zones:
            return self._active_zone_id
        if self.zones:
            return next(iter(self.zones.keys()))
        return None

    def set_active_zone(self, zone_id: str) -> bool:
        if zone_id in self.zones:
            self._active_zone_id = zone_id
            return True
        _LOGGER.warning("Zone '%s' not found, cannot set as active", zone_id)
        return False

    def add_zone(self, zone: Zone) -> None:
        if zone.id in self.zones:
            _LOGGER.debug("Overwriting existing zone '%s'", zone.id)
        self.zones[zone.id] = zone
        if self._active_zone_id is None:
            self._active_zone_id = zone.id

    def remove_zone(self, zone_id: str) -> bool:
        if zone_id in self.zones:
            del self.zones[zone_id]
            if self._active_zone_id == zone_id:
                self._active_zone_id = (
                    next(iter(self.zones.keys())) if self.zones else None
                )
            return True
        return False

    def assign_sensor_to_zone(
        self, zone_id: str, sensor_entity: str, sensor_type: str = "temperature"
    ) -> bool:
        """Assign a sensor to a zone. sensor_type is 'temperature' or 'occupancy'."""
        zone = self.zones.get(zone_id)
        if not zone:
            _LOGGER.warning("Zone '%s' not found for sensor assignment", zone_id)
            return False

        if sensor_type == "occupancy":
            if sensor_entity not in zone.occupancy_sensor_entities:
                zone.occupancy_sensor_entities.append(sensor_entity)
            return True

        # Default: temperature sensor
        if sensor_entity not in zone.sensor_entities:
            zone.sensor_entities.append(sensor_entity)
        return True

    def remove_sensor_from_zone(
        self, zone_id: str, sensor_entity: str, sensor_type: str = "temperature"
    ) -> bool:
        """Remove a sensor from a zone."""
        zone = self.zones.get(zone_id)
        if not zone:
            _LOGGER.warning("Zone '%s' not found for sensor removal", zone_id)
            return False

        if sensor_type == "occupancy":
            if sensor_entity in zone.occupancy_sensor_entities:
                zone.occupancy_sensor_entities.remove(sensor_entity)
                return True
            return False

        if sensor_entity in zone.sensor_entities:
            zone.sensor_entities.remove(sensor_entity)
            if not zone.sensor_entities:
                zone.current_temp = None  # no sensor left, so no reading
            return True
        return False

    def move_sensor_between_zones(
        self, from_zone_id: str, to_zone_id: str, sensor_entity: str,
        sensor_type: str = "temperature",
    ) -> bool:
        """Move a sensor from one zone to another."""
        if self.remove_sensor_from_zone(from_zone_id, sensor_entity, sensor_type):
            return self.assign_sensor_to_zone(to_zone_id, sensor_entity, sensor_type)
        return False

    def get_zone_details(self) -> dict[str, dict[str, Any]]:
        """Get detailed zone info including sensor lists, for dashboard attributes."""
        details = {}
        for zone in self.zones.values():
            details[zone.id] = {
                "name": zone.name,
                "floor_id": zone.floor_id,
                "area_id": zone.area_id,
                "current_temp": zone.current_temp,
                "is_occupied": zone.is_occupied,
                "sensor_count": len(zone.sensor_entities),
                "temp_sensors": zone.sensor_entities,
                "occupancy_sensors": zone.occupancy_sensor_entities,
                "away_temp": zone.away_temp,
                "occupancy_override": zone.occupancy_override,
            }
        return details

    def get_zone(self, zone_id: str) -> Zone | None:
        return self.zones.get(zone_id)

    def get_all_zone_names(self) -> dict[str, str]:
        return {z.id: z.name for z in self.zones.values()}

    async def discover_areas(self) -> list[dict[str, Any]]:
        """Discover Home Assistant areas that could be zones."""
        try:
            area_reg = ar.async_get(self.hass)
            ent_reg = er.async_get(self.hass)
        except Exception as err:
            _LOGGER.error("Failed to access registries for area discovery: %s", err)
            return []

        discovered = []
        for area in area_reg.async_list_areas():
            temp_sensors = []
            occupancy_sensors = []
            try:
                for entity in er.async_entries_for_area(ent_reg, area.id):
                    state = self.hass.states.get(entity.entity_id)
                    if state is None:
                        continue
                    device_class = state.attributes.get("device_class", "")
                    if entity.domain == "sensor" and device_class == "temperature":
                        temp_sensors.append(entity.entity_id)
                    elif entity.domain == "binary_sensor" and device_class in (
                        "occupancy",
                        "motion",
                        "presence",
                    ):
                        occupancy_sensors.append(entity.entity_id)
            except Exception as err:
                _LOGGER.warning("Error scanning area '%s': %s", area.name, err)

            floor_id = getattr(area, "floor_id", None)
            discovered.append(
                {
                    "area_id": area.id,
                    "name": area.name,
                    "floor_id": floor_id,
                    "temp_sensors": temp_sensors,
                    "occupancy_sensors": occupancy_sensors,
                }
            )

        return discovered

    def update_zone_temperature(self, zone_id: str) -> float | None:
        """Calculate average temperature for a zone from its sensors."""
        zone = self.zones.get(zone_id)
        if not zone:
            return None

        if not zone.sensor_entities:
            return None

        temps = []
        for entity_id in zone.sensor_entities:
            try:
                state = self.hass.states.get(entity_id)
                if state and state.state not in ("unknown", "unavailable"):
                    value = float(state.state)
                    if math.isfinite(value):
                        temps.append(value)
            except (ValueError, TypeError):
                _LOGGER.debug("Could not parse temp from %s", entity_id)

        if not temps:
            zone.current_temp = None
            return None

        avg_temp = round(sum(temps) / len(temps), 1)
        zone.current_temp = avg_temp
        return avg_temp

    def update_zone_occupancy(self, zone_id: str) -> bool | None:
        """Check occupancy status for a zone from its binary sensors."""
        zone = self.zones.get(zone_id)
        if not zone:
            return None
        if not zone.occupancy_sensor_entities:
            zone.is_occupied = None
            return None

        heard = False
        for entity_id in zone.occupancy_sensor_entities:
            try:
                state = self.hass.states.get(entity_id)
                if state and state.state == "on":
                    zone.is_occupied = True
                    return True
                if state and state.state == "off":
                    heard = True
            except Exception as err:
                _LOGGER.debug("Error reading occupancy sensor %s: %s", entity_id, err)

        # Every sensor offline is "don't know", which must not read as empty
        zone.is_occupied = False if heard else None
        return zone.is_occupied

    def update_all_zones(self) -> None:
        """Update temperatures and occupancy for all zones."""
        for zone_id in list(self.zones.keys()):
            try:
                self.update_zone_temperature(zone_id)
                self.update_zone_occupancy(zone_id)
            except Exception as err:
                _LOGGER.warning("Error updating zone '%s': %s", zone_id, err)

    def get_zone_temperatures(self) -> dict[str, float | None]:
        return {zone.name: zone.current_temp for zone in self.zones.values()}

    def get_zone_occupancy(self) -> dict[str, bool | None]:
        return {zone.name: zone.is_occupied for zone in self.zones.values()}

    def load_zones(self, zone_data: list[dict[str, Any]]) -> None:
        """Load zones from stored config."""
        self.zones.clear()
        for data in zone_data:
            try:
                zone = Zone.from_dict(data)
                self.zones[zone.id] = zone
            except Exception as err:
                _LOGGER.warning("Skipping invalid zone data %s: %s", data, err)
        if self._active_zone_id not in self.zones:
            self._active_zone_id = next(iter(self.zones), None)

    def save_zones(self) -> list[dict[str, Any]]:
        return [zone.to_dict() for zone in self.zones.values()]
