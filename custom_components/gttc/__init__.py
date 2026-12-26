"""Goal Temp Thermostat Control (GTTC) - Smart zone-aware thermostat with scheduling."""
from __future__ import annotations

import logging
from pathlib import Path

import voluptuous as vol

from homeassistant.components.frontend import async_register_built_in_panel
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import ATTR_TEMPERATURE, EVENT_HOMEASSISTANT_STOP
from homeassistant.core import HomeAssistant, ServiceCall
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers import config_validation as cv

from .api import _clock, _temp, async_register_api, clear_undo
from .const import (
    ALL_DAYS,
    CONF_ZONES,
    DOMAIN,
    PLATFORMS,
    SERVICE_ASSIGN_SENSOR,
    SERVICE_CANCEL_OVERRIDE,
    SERVICE_REMOVE_SENSOR,
    SERVICE_SET_PRESET,
    SERVICE_SET_SCHEDULE,
    SERVICE_SET_ZONE_TEMP,
    SERVICE_TOGGLE_SCHEDULE,
)
from .coordinator import GTTCCoordinator
from .models import Zone

_LOGGER = logging.getLogger(__name__)

PANEL_URL = "/gttc_panel"
PANEL_ICON = "mdi:calendar-clock"
PANEL_TITLE = "Climate"
FRONTEND_DIR = Path(__file__).parent / "frontend"

# aiohttp static-path routes cannot be deregistered — they survive for the
# lifetime of the HA process.  Track registration at module level so reloads
# never attempt to re-register them (which raises RuntimeError).
_STATIC_PATH_REGISTERED = False


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Set up GTTC from a config entry."""
    hass.data.setdefault(DOMAIN, {})

    coordinator = GTTCCoordinator(hass, entry)

    # Load zones from config
    zones_data = entry.data.get(CONF_ZONES, [])
    for zone_data in zones_data:
        try:
            zone = Zone.from_dict(zone_data)
            coordinator.zone_manager.add_zone(zone)
        except Exception as err:
            _LOGGER.warning("Skipping invalid zone config: %s", err)

    # Initialize (loads stored state)
    await coordinator.async_initialize()

    # Do first refresh
    await coordinator.async_config_entry_first_refresh()

    hass.data[DOMAIN][entry.entry_id] = coordinator

    # Set up platforms
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)

    # Register services (idempotent)
    _register_services(hass)

    # Register WebSocket API and sidebar panel (idempotent)
    await _async_register_panel(hass)

    # Listen for options updates
    entry.async_on_unload(entry.add_update_listener(_async_update_listener))

    # Restarting Home Assistant does not unload entries, so save on the way out
    async def _save_on_stop(_event) -> None:
        await coordinator.async_save()

    entry.async_on_unload(
        hass.bus.async_listen_once(EVENT_HOMEASSISTANT_STOP, _save_on_stop)
    )

    return True


async def async_unload_entry(hass: HomeAssistant, entry: ConfigEntry) -> bool:
    """Unload a config entry."""
    unload_ok = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unload_ok:
        coordinator = hass.data[DOMAIN].pop(entry.entry_id, None)
        if coordinator is not None:
            coordinator.async_shutdown_physical_override_watch()
            await coordinator.async_save()
        clear_undo(entry.entry_id)

    # Unregister services and panel if no more entries
    if not hass.data.get(DOMAIN):
        for service in (
            SERVICE_SET_ZONE_TEMP,
            SERVICE_SET_SCHEDULE,
            SERVICE_SET_PRESET,
            SERVICE_ASSIGN_SENSOR,
            SERVICE_REMOVE_SENSOR,
            SERVICE_CANCEL_OVERRIDE,
            SERVICE_TOGGLE_SCHEDULE,
        ):
            hass.services.async_remove(DOMAIN, service)

        if hass.data.pop(f"{DOMAIN}_panel_registered", None):
            from homeassistant.components.frontend import async_remove_panel
            async_remove_panel(hass, "gttc-schedule")

    return unload_ok


async def _async_update_listener(
    hass: HomeAssistant, entry: ConfigEntry
) -> None:
    """Reload for a changed entry, unless the change is already running."""
    coordinator = hass.data.get(DOMAIN, {}).get(entry.entry_id)
    if coordinator is not None and coordinator.entry_is_live(entry.data):
        return
    await hass.config_entries.async_reload(entry.entry_id)


def _get_coordinator(
    hass: HomeAssistant, entry_id: str | None = None
) -> GTTCCoordinator | None:
    """Safely get a coordinator instance."""
    entries = hass.data.get(DOMAIN, {})
    if not entries:
        return None

    if entry_id:
        coordinator = entries.get(entry_id)
        if isinstance(coordinator, GTTCCoordinator):
            return coordinator
        return None

    # Return the first coordinator found
    for coordinator in entries.values():
        if isinstance(coordinator, GTTCCoordinator):
            return coordinator
    return None


async def _async_register_panel(hass: HomeAssistant) -> None:
    """Register the sidebar panel and WebSocket API (idempotent)."""
    global _STATIC_PATH_REGISTERED

    # Register WebSocket commands (safe to call multiple times)
    async_register_api(hass)

    # Static path and panel registration must only happen once — calling
    # them again on reload raises errors (path/panel already registered).
    if hass.data.get(f"{DOMAIN}_panel_registered"):
        return

    # Static paths survive config-entry reloads within the same HA process
    # (aiohttp routes cannot be deregistered).  Use a module-level flag so we
    # never attempt to re-register them even after an unload/reload cycle clears
    # hass.data.
    if not _STATIC_PATH_REGISTERED:
        await hass.http.async_register_static_paths(
            [StaticPathConfig(PANEL_URL, str(FRONTEND_DIR / "gttc-panel.js"), False)]
        )
        _STATIC_PATH_REGISTERED = True

    # Cache-bust the panel URL with the file's mtime: a HACS download rewrites
    # the file, so each release gets a new URL and the browser cannot serve
    # the previous version's panel from cache.
    panel_js = FRONTEND_DIR / "gttc-panel.js"
    stamp = await hass.async_add_executor_job(lambda: int(panel_js.stat().st_mtime))

    # Register the sidebar panel
    async_register_built_in_panel(
        hass,
        component_name="custom",
        sidebar_title=PANEL_TITLE,
        sidebar_icon=PANEL_ICON,
        frontend_url_path="gttc-schedule",
        config={"_panel_custom": {"name": "gttc-panel", "js_url": f"{PANEL_URL}?v={stamp}"}},
        require_admin=False,
    )

    hass.data[f"{DOMAIN}_panel_registered"] = True


def _register_services(hass: HomeAssistant) -> None:
    """Register custom services (idempotent)."""
    if hass.services.has_service(DOMAIN, SERVICE_SET_ZONE_TEMP):
        return

    async def handle_set_zone_temp(call: ServiceCall) -> None:
        zone_id = call.data["zone_id"]
        temperature = call.data[ATTR_TEMPERATURE]
        coordinator = _get_coordinator(hass, call.data.get("entry_id"))
        if coordinator is None:
            raise ServiceValidationError("GTTC is not running")
        zone = coordinator.zone_manager.get_zone(zone_id)
        if zone is None:
            raise ServiceValidationError(f"Zone '{zone_id}' not found")
        await coordinator.async_set_active_zone(zone_id)
        await coordinator.async_set_temperature(temperature)

    async def handle_set_schedule(call: ServiceCall) -> None:
        day = call.data["day"]
        entries = call.data["entries"]
        coordinator = _get_coordinator(hass, call.data.get("entry_id"))
        if coordinator is None:
            raise ServiceValidationError("GTTC is not running")
        if not entries:
            raise ServiceValidationError(f"No schedule entries given for '{day}'")
        if day == "weekday":
            coordinator.scheduler.set_weekday_schedule(entries)
        elif day == "weekend":
            coordinator.scheduler.set_weekend_schedule(entries)
        else:
            coordinator.scheduler.set_day_schedule(day, entries)
        await coordinator.async_schedule_changed()

    async def handle_set_preset(call: ServiceCall) -> None:
        preset = call.data["preset"]
        coordinator = _get_coordinator(hass, call.data.get("entry_id"))
        if coordinator is None:
            raise ServiceValidationError("GTTC is not running")
        if not coordinator.scheduler.activate_preset(preset):
            raise ServiceValidationError(f"Unknown preset '{preset}'")
        await coordinator.async_apply()

    hass.services.async_register(
        DOMAIN,
        SERVICE_SET_ZONE_TEMP,
        handle_set_zone_temp,
        schema=vol.Schema(
            {
                vol.Required("zone_id"): cv.string,
                vol.Required(ATTR_TEMPERATURE): _temp,
                vol.Optional("entry_id"): cv.string,
            }
        ),
    )

    hass.services.async_register(
        DOMAIN,
        SERVICE_SET_SCHEDULE,
        handle_set_schedule,
        schema=vol.Schema(
            {
                vol.Required("day"): vol.In(["weekday", "weekend", *ALL_DAYS]),
                vol.Required("entries"): vol.All(
                    cv.ensure_list,
                    [
                        vol.Schema(
                            {
                                vol.Required("time_start"): _clock,
                                vol.Required("time_end"): _clock,
                                vol.Required("target_temp"): _temp,
                                vol.Optional("cooling_temp"): _temp,
                                vol.Optional("away_temp"): _temp,
                                vol.Optional("zone_id"): cv.string,
                            }
                        )
                    ],
                ),
                vol.Optional("entry_id"): cv.string,
            }
        ),
    )

    hass.services.async_register(
        DOMAIN,
        SERVICE_SET_PRESET,
        handle_set_preset,
        schema=vol.Schema(
            {
                vol.Required("preset"): cv.string,
                vol.Optional("entry_id"): cv.string,
            }
        ),
    )

    async def handle_assign_sensor(call: ServiceCall) -> None:
        zone_id = call.data["zone_id"]
        sensor_entity = call.data["sensor_entity"]
        sensor_type = call.data.get("sensor_type", "temperature")
        coordinator = _get_coordinator(hass, call.data.get("entry_id"))
        if coordinator is None:
            raise ServiceValidationError("GTTC is not running")
        if coordinator.zone_manager.assign_sensor_to_zone(
            zone_id, sensor_entity, sensor_type
        ):
            await coordinator.async_apply()
        else:
            raise ServiceValidationError(f"Zone '{zone_id}' not found")

    async def handle_remove_sensor(call: ServiceCall) -> None:
        zone_id = call.data["zone_id"]
        sensor_entity = call.data["sensor_entity"]
        sensor_type = call.data.get("sensor_type", "temperature")
        coordinator = _get_coordinator(hass, call.data.get("entry_id"))
        if coordinator is None:
            raise ServiceValidationError("GTTC is not running")
        if coordinator.zone_manager.remove_sensor_from_zone(
            zone_id, sensor_entity, sensor_type
        ):
            await coordinator.async_apply()
        else:
            raise ServiceValidationError(f"'{sensor_entity}' is not in zone '{zone_id}'")

    hass.services.async_register(
        DOMAIN,
        SERVICE_ASSIGN_SENSOR,
        handle_assign_sensor,
        schema=vol.Schema(
            {
                vol.Required("zone_id"): cv.string,
                vol.Required("sensor_entity"): cv.string,
                vol.Optional("sensor_type", default="temperature"): vol.In(
                    ["temperature", "occupancy"]
                ),
                vol.Optional("entry_id"): cv.string,
            }
        ),
    )

    hass.services.async_register(
        DOMAIN,
        SERVICE_REMOVE_SENSOR,
        handle_remove_sensor,
        schema=vol.Schema(
            {
                vol.Required("zone_id"): cv.string,
                vol.Required("sensor_entity"): cv.string,
                vol.Optional("sensor_type", default="temperature"): vol.In(
                    ["temperature", "occupancy"]
                ),
                vol.Optional("entry_id"): cv.string,
            }
        ),
    )

    async def handle_cancel_override(call: ServiceCall) -> None:
        coordinator = _get_coordinator(hass, call.data.get("entry_id"))
        if coordinator is None:
            raise ServiceValidationError("GTTC is not running")
        await coordinator.async_cancel_override()

    async def handle_toggle_schedule(call: ServiceCall) -> None:
        enabled = call.data["enabled"]
        coordinator = _get_coordinator(hass, call.data.get("entry_id"))
        if coordinator is None:
            raise ServiceValidationError("GTTC is not running")
        await coordinator.async_set_schedule_enabled(enabled)

    hass.services.async_register(
        DOMAIN,
        SERVICE_CANCEL_OVERRIDE,
        handle_cancel_override,
        schema=vol.Schema(
            {
                vol.Optional("entry_id"): cv.string,
            }
        ),
    )

    hass.services.async_register(
        DOMAIN,
        SERVICE_TOGGLE_SCHEDULE,
        handle_toggle_schedule,
        schema=vol.Schema(
            {
                vol.Required("enabled"): cv.boolean,
                vol.Optional("entry_id"): cv.string,
            }
        ),
    )
