"""WebSocket API for GTTC schedule panel."""
from __future__ import annotations

import copy
import dataclasses
import functools
import logging
import math
import re
from datetime import datetime, timezone

import voluptuous as vol

from homeassistant.components import websocket_api
from homeassistant.core import HomeAssistant

from .const import (
    DOMAIN, PRESETS, SEASONAL_RECOMMEND_HOURS_MAX, SEASONAL_RECOMMEND_HOURS_MIN,
)

_LOGGER = logging.getLogger(__name__)

# Undo/redo stacks keyed by coordinator entry_id (or "default")
_UNDO_STACKS: dict[str, list[dict]] = {}
_REDO_STACKS: dict[str, list[dict]] = {}
_MAX_UNDO = 20


def _get_undo_key(coordinator) -> str:
    """Get the undo stack key for a coordinator."""
    return coordinator.config_entry.entry_id


def _snapshot(coordinator) -> dict:
    """The schedule as it is now, for undo. Take it before changing anything."""
    return copy.deepcopy(coordinator.scheduler.save())


def _push_undo(coordinator, snapshot: dict) -> None:
    """Record a change that went through. A refused edit leaves nothing to undo."""
    key = _get_undo_key(coordinator)
    stack = _UNDO_STACKS.setdefault(key, [])
    stack.append(snapshot)
    del stack[:-_MAX_UNDO]
    _REDO_STACKS[key] = []


def clear_undo(entry_id: str) -> None:
    """Forget the undo history of an unloaded instance."""
    _UNDO_STACKS.pop(entry_id, None)
    _REDO_STACKS.pop(entry_id, None)


async def _commit(coordinator, snapshot: dict) -> None:
    """Finish a schedule edit: one undo step, saved, and acted on shortly."""
    _push_undo(coordinator, snapshot)
    await coordinator.async_schedule_changed()


async def _restore(coordinator, state: dict) -> None:
    """Put a schedule snapshot back. The on/off switch is not part of an edit."""
    enabled = coordinator.schedule_enabled
    coordinator.scheduler.load(state)
    coordinator.scheduler.enabled = enabled
    await coordinator.async_schedule_changed()


def _with_coordinator(handler):
    """Hand the GTTC instance to a WebSocket handler, or answer not_found."""

    @functools.wraps(handler)
    async def wrapper(hass, connection, msg):
        coordinator = _get_coordinator(hass, msg.get("entry_id"))
        if coordinator is None:
            connection.send_error(msg["id"], "not_found", "No GTTC instance found")
            return
        await handler(hass, connection, msg, coordinator)

    return wrapper


def _clock(value) -> str:
    """Validate a time of day and return it as HH:MM.

    Entries are compared and sorted as text, so "7:00" would sort after
    "18:00" and never be found again by its own start time.
    """
    match = re.fullmatch(r"(\d{1,2}):(\d{2})(?::\d{2})?", str(value).strip())
    if not match or int(match[1]) > 23 or int(match[2]) > 59:
        raise vol.Invalid(f"'{value}' is not a time (HH:MM)")
    return f"{int(match[1]):02d}:{match[2]}"


def _temp(value) -> float:
    """A finite number: NaN gets through a plain float() and poisons the goal."""
    try:
        number = float(value)
    except (TypeError, ValueError) as err:
        raise vol.Invalid(f"'{value}' is not a temperature") from err
    if not math.isfinite(number):
        raise vol.Invalid("temperature must be a finite number")
    return number


def async_register_api(hass: HomeAssistant) -> None:
    """Register all WebSocket commands."""
    websocket_api.async_register_command(hass, ws_get_schedule)
    websocket_api.async_register_command(hass, ws_update_entry)
    websocket_api.async_register_command(hass, ws_delete_entry)
    websocket_api.async_register_command(hass, ws_set_day_entries)
    websocket_api.async_register_command(hass, ws_get_status)
    websocket_api.async_register_command(hass, ws_bulk_add_entry)
    websocket_api.async_register_command(hass, ws_copy_entry_to_days)
    websocket_api.async_register_command(hass, ws_cancel_override)
    websocket_api.async_register_command(hass, ws_deactivate_preset)
    websocket_api.async_register_command(hass, ws_set_schedule_mode)
    websocket_api.async_register_command(hass, ws_copy_day)
    websocket_api.async_register_command(hass, ws_create_custom_preset)
    websocket_api.async_register_command(hass, ws_delete_custom_preset)
    websocket_api.async_register_command(hass, ws_rename_custom_preset)
    websocket_api.async_register_command(hass, ws_export_schedule)
    websocket_api.async_register_command(hass, ws_import_schedule)
    websocket_api.async_register_command(hass, ws_undo_schedule)
    websocket_api.async_register_command(hass, ws_redo_schedule)
    websocket_api.async_register_command(hass, ws_get_diagnostics)
    websocket_api.async_register_command(hass, ws_add_window_sensor)
    websocket_api.async_register_command(hass, ws_remove_window_sensor)
    websocket_api.async_register_command(hass, ws_list_window_sensors)
    websocket_api.async_register_command(hass, ws_get_config)
    websocket_api.async_register_command(hass, ws_set_config)
    websocket_api.async_register_command(hass, ws_set_season)
    websocket_api.async_register_command(hass, ws_list_zones)
    websocket_api.async_register_command(hass, ws_save_zone)
    websocket_api.async_register_command(hass, ws_delete_zone)
    websocket_api.async_register_command(hass, ws_set_active_zone)
    websocket_api.async_register_command(hass, ws_set_vacation)
    websocket_api.async_register_command(hass, ws_clear_vacation)
    websocket_api.async_register_command(hass, ws_activate_timed_preset)
    websocket_api.async_register_command(hass, ws_get_runtime_history)
    websocket_api.async_register_command(hass, ws_get_action_log)


def _get_coordinator(hass: HomeAssistant, entry_id: str | None = None):
    """Get the first (or specified) GTTC coordinator."""
    entries = hass.data.get(DOMAIN, {})
    if not entries:
        return None
    if entry_id:
        return entries.get(entry_id)
    for coord in entries.values():
        return coord
    return None


# ── Get full schedule ────────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/get_schedule",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_get_schedule(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Return the full schedule configuration."""
    scheduler = coordinator.scheduler
    schedule = scheduler.schedule

    # Build preset data
    presets_data = {}
    for name, preset in scheduler.presets.items():
        presets_data[name] = {
            "name": preset.name,
            "label": preset.label,
            "schedule": {
                day: [e.to_dict() for e in ds.entries]
                for day, ds in preset.schedule.items()
            },
        }

    # Build zone data for the frontend
    zones_data = []
    for zone in coordinator.zone_manager.zones.values():
        zones_data.append(zone.to_dict())

    # Build preset labels including custom presets
    all_preset_labels = dict(PRESETS)
    for name, preset in scheduler.presets.items():
        if name not in all_preset_labels:
            all_preset_labels[name] = preset.label

    # Undo/redo availability
    undo_key = _get_undo_key(coordinator)
    can_undo = len(_UNDO_STACKS.get(undo_key, [])) > 0
    can_redo = len(_REDO_STACKS.get(undo_key, [])) > 0

    result = {
        "mode": schedule.mode,
        "active_preset": schedule.active_preset,
        "weekday": [e.to_dict() for e in schedule.weekday.entries],
        "weekend": [e.to_dict() for e in schedule.weekend.entries],
        "per_day": {
            day: [e.to_dict() for e in ds.entries]
            for day, ds in schedule.per_day.items()
        },
        "presets": presets_data,
        "preset_labels": all_preset_labels,
        "enabled": coordinator.schedule_enabled,
        "temp_min": coordinator.temp_min,
        "temp_max": coordinator.temp_max,
        "zones": zones_data,
        "active_zone_id": coordinator.zone_manager.active_zone_id,
        "can_undo": can_undo,
        "can_redo": can_redo,
    }
    connection.send_result(msg["id"], result)


# ── Update / add entry ──────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/update_entry",
        vol.Required("day"): str,
        vol.Required("time_start"): _clock,
        vol.Required("time_end"): _clock,
        vol.Required("target_temp"): _temp,
        vol.Optional("cooling_temp"): _temp,
        vol.Optional("away_temp"): _temp,
        vol.Optional("zone_id"): str,
        vol.Optional("old_time_start"): str,
        vol.Optional("old_time_end"): str,
        vol.Optional("preset"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_update_entry(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Add or update a schedule entry."""
    before = _snapshot(coordinator)
    scheduler = coordinator.scheduler
    preset_name = msg.get("preset") or scheduler.schedule.active_preset
    day = msg["day"]

    from .models import ScheduleEntry

    new_entry = ScheduleEntry(
        time_start=msg["time_start"],
        time_end=msg["time_end"],
        target_temp=msg["target_temp"],
        cooling_temp=msg.get("cooling_temp"),
        away_temp=msg.get("away_temp"),
        zone_id=msg.get("zone_id"),
    )

    # Determine which entry list to modify
    entries_list = _get_entries_list(scheduler, preset_name, day)
    if entries_list is None:
        connection.send_error(msg["id"], "invalid_day", f"Cannot find schedule for day '{day}'")
        return

    # Check for time conflicts
    conflicts = _detect_conflicts(entries_list, new_entry, msg.get("old_time_start"), msg.get("old_time_end"))

    # If old_time_start provided, find and replace existing entry
    old_start = msg.get("old_time_start")
    old_end = msg.get("old_time_end")
    replaced = False
    if old_start and old_end:
        for i, entry in enumerate(entries_list):
            if entry.time_start == old_start and entry.time_end == old_end:
                entries_list[i] = new_entry
                replaced = True
                break

    if not replaced:
        entries_list.append(new_entry)

    # Sort by start time
    entries_list.sort(key=lambda e: e.time_start)

    await _commit(coordinator, before)
    connection.send_result(msg["id"], {"success": True, "conflicts": conflicts})


# ── Delete entry ─────────────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/delete_entry",
        vol.Required("day"): str,
        vol.Required("time_start"): _clock,
        vol.Required("time_end"): _clock,
        vol.Optional("preset"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_delete_entry(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Delete a schedule entry."""
    before = _snapshot(coordinator)
    scheduler = coordinator.scheduler
    preset_name = msg.get("preset") or scheduler.schedule.active_preset
    day = msg["day"]

    entries_list = _get_entries_list(scheduler, preset_name, day)
    if entries_list is None:
        connection.send_error(msg["id"], "invalid_day", f"Cannot find schedule for day '{day}'")
        return

    original_len = len(entries_list)
    entries_list[:] = [
        e
        for e in entries_list
        if not (e.time_start == msg["time_start"] and e.time_end == msg["time_end"])
    ]

    if len(entries_list) == original_len:
        connection.send_error(msg["id"], "not_found", "Entry not found")
        return

    await _commit(coordinator, before)
    connection.send_result(msg["id"], {"success": True})


# ── Replace whole days ──────────────────────────────────────────────────────
# The panel edits a block once for a group of days ("every day", "weekdays").
# Done as N deletes + N updates that is 2N undo snapshots, so "Undo" walked
# back one day of a seven-day save. This replaces each day's list in one step
# and pushes ONE snapshot.

_ENTRY_SCHEMA = vol.Schema(
    {
        vol.Required("time_start"): _clock,
        vol.Required("time_end"): _clock,
        vol.Required("target_temp"): _temp,
        vol.Optional("cooling_temp"): vol.Any(None, _temp),
        vol.Optional("away_temp"): vol.Any(None, _temp),
        vol.Optional("zone_id"): vol.Any(None, str),
    }
)


def _replace_day_entries(scheduler, preset_name, groups):
    """Replace the entry list of every day in `groups`. Returns an error or None.

    `groups` is a list of (days, entries). Every day is resolved before
    anything is written, so a bad day name leaves the schedule untouched
    rather than half-saved.
    """
    from .models import ScheduleEntry

    writes = []
    for days, entries in groups:
        for day in days:
            lst = _get_entries_list(scheduler, preset_name, day)
            if lst is None:
                return f"Cannot find schedule for day '{day}'"
            # weekday/weekend mode maps five days onto one list: write it once,
            # and refuse two different versions of it
            seen = next((e for other, e in writes if other is lst), None)
            if seen is None:
                writes.append((lst, entries))
            elif seen != entries:
                return f"'{day}' shares its schedule with a day that was given different blocks"
    for lst, entries in writes:
        lst[:] = sorted(
            (
                ScheduleEntry(
                    time_start=e["time_start"],
                    time_end=e["time_end"],
                    target_temp=e["target_temp"],
                    cooling_temp=e.get("cooling_temp"),
                    away_temp=e.get("away_temp"),
                    zone_id=e.get("zone_id"),
                )
                for e in entries
            ),
            key=lambda e: e.time_start,
        )
    return None


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/set_day_entries",
        # Either days + entries, or several such groups saved as one step
        vol.Optional("days"): [str],
        vol.Optional("entries"): [_ENTRY_SCHEMA],
        vol.Optional("groups"): [
            {vol.Required("days"): [str], vol.Required("entries"): [_ENTRY_SCHEMA]}
        ],
        vol.Optional("preset"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_set_day_entries(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Replace the whole entry list of one or more days, as one undo step."""
    scheduler = coordinator.scheduler
    preset_name = msg.get("preset") or scheduler.schedule.active_preset
    if "groups" in msg:
        groups = [(g["days"], g["entries"]) for g in msg["groups"]]
    elif "days" in msg and "entries" in msg:
        groups = [(msg["days"], msg["entries"])]
    else:
        connection.send_error(msg["id"], "invalid_format", "Give days and entries, or groups")
        return
    before = _snapshot(coordinator)
    problem = _replace_day_entries(scheduler, preset_name, groups)
    if problem is not None:
        connection.send_error(msg["id"], "invalid_day", problem)
        return

    await _commit(coordinator, before)
    connection.send_result(msg["id"], {"success": True})


# ── Get current status ───────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/get_status",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_get_status(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Return current GTTC status."""
    active_zone = coordinator.zone_manager.active_zone
    current_entry = coordinator.scheduler.get_current_entry()

    result = {
        "target_temp": coordinator.target_temp,
        "current_temp": coordinator.current_temp,
        "active_zone": active_zone.name if active_zone else None,
        "override_active": (
            coordinator.manual_override is not None
            and not coordinator.manual_override.is_expired
        ),
        "override_remaining": (
            coordinator.manual_override.remaining_minutes
            if coordinator.manual_override and not coordinator.manual_override.is_expired
            else 0
        ),
        "override_source": (
            coordinator.manual_override.source
            if coordinator.manual_override and not coordinator.manual_override.is_expired
            else None
        ),
        "current_entry": current_entry.to_dict() if current_entry else None,
        "schedule_enabled": coordinator.schedule_enabled,
        "windows_open": coordinator._are_windows_open(),
        "season": coordinator.season,
        "target_low": coordinator.target_low,
        "target_high": coordinator.target_high,
        "cool_locked_out": coordinator.cool_locked_out,
        "warm_zone": coordinator.warm_zone.name if coordinator.warm_zone else None,
        "overheat_active": coordinator.overheat_active,
    }
    connection.send_result(msg["id"], result)


# ── Bulk add entry to multiple days ──────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/bulk_add_entry",
        vol.Required("days"): [str],
        vol.Required("time_start"): _clock,
        vol.Required("time_end"): _clock,
        vol.Required("target_temp"): _temp,
        vol.Optional("cooling_temp"): _temp,
        vol.Optional("away_temp"): _temp,
        vol.Optional("zone_id"): str,
        vol.Optional("preset"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_bulk_add_entry(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Add a schedule entry to multiple days at once."""
    before = _snapshot(coordinator)
    scheduler = coordinator.scheduler
    preset_name = msg.get("preset") or scheduler.schedule.active_preset

    from .models import ScheduleEntry

    entry = ScheduleEntry(
        time_start=msg["time_start"],
        time_end=msg["time_end"],
        target_temp=msg["target_temp"],
        cooling_temp=msg.get("cooling_temp"),
        away_temp=msg.get("away_temp"),
        zone_id=msg.get("zone_id"),
    )
    added, failed = _add_to_days(scheduler, preset_name, msg["days"], entry)
    if added:
        await _commit(coordinator, before)
    connection.send_result(
        msg["id"], {"success": bool(added), "added_days": added, "failed_days": failed}
    )


# ── Copy entry to other days ────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/copy_entry_to_days",
        vol.Required("source_day"): str,
        vol.Required("time_start"): _clock,
        vol.Required("time_end"): _clock,
        vol.Required("target_days"): [str],
        vol.Optional("preset"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_copy_entry_to_days(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Copy a schedule entry from one day to other days."""
    before = _snapshot(coordinator)
    scheduler = coordinator.scheduler
    preset_name = msg.get("preset") or scheduler.schedule.active_preset

    # Find source entry
    source_list = _get_entries_list(scheduler, preset_name, msg["source_day"])
    if source_list is None:
        connection.send_error(msg["id"], "invalid_day", f"Cannot find schedule for day '{msg['source_day']}'")
        return

    source_entry = None
    for entry in source_list:
        if entry.time_start == msg["time_start"] and entry.time_end == msg["time_end"]:
            source_entry = entry
            break

    if source_entry is None:
        connection.send_error(msg["id"], "not_found", "Source entry not found")
        return

    copied, _ = _add_to_days(scheduler, preset_name, msg["target_days"], source_entry)
    if copied:
        await _commit(coordinator, before)
    connection.send_result(msg["id"], {"success": bool(copied), "copied_days": copied})


# ── Cancel override via WebSocket ───────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/cancel_override",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_cancel_override(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Cancel the active manual override."""
    await coordinator.async_cancel_override()
    connection.send_result(msg["id"], {"success": True})


# ── Deactivate preset ──────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/deactivate_preset",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_deactivate_preset(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Deactivate the current preset and return to custom schedule."""
    before = _snapshot(coordinator)
    coordinator.scheduler.deactivate_preset()
    await _commit(coordinator, before)
    connection.send_result(msg["id"], {"success": True})


# ── Set schedule mode ───────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/set_schedule_mode",
        vol.Required("mode"): vol.In(["weekday_weekend", "per_day"]),
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_set_schedule_mode(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Switch schedule mode between weekday_weekend and per_day."""
    before = _snapshot(coordinator)
    coordinator.scheduler.set_schedule_mode(msg["mode"])
    await _commit(coordinator, before)
    connection.send_result(msg["id"], {"success": True})


# ── Copy entire day ─────────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/copy_day",
        vol.Required("source_day"): str,
        vol.Required("target_days"): [str],
        vol.Optional("preset"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_copy_day(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Copy all entries from one day to other days."""
    before = _snapshot(coordinator)
    preset_name = msg.get("preset") or coordinator.scheduler.schedule.active_preset
    copied = coordinator.scheduler.copy_day_schedule(
        msg["source_day"], msg["target_days"], preset_name
    )
    if copied:
        await _commit(coordinator, before)
    connection.send_result(msg["id"], {"success": bool(copied), "copied_days": copied})


# ── Custom preset management ───────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/create_custom_preset",
        vol.Required("label"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_create_custom_preset(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Create a new custom preset."""
    label = msg["label"].strip()
    if not label:
        connection.send_error(msg["id"], "invalid", "Preset label cannot be empty")
        return

    name = label.lower().replace(" ", "_")
    before = _snapshot(coordinator)
    if not coordinator.scheduler.add_custom_preset(name, label):
        connection.send_error(msg["id"], "exists", f"Preset '{label}' already exists")
        return

    await _commit(coordinator, before)
    connection.send_result(msg["id"], {"success": True, "preset_name": name})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/delete_custom_preset",
        vol.Required("preset_name"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_delete_custom_preset(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Delete a custom (non-builtin) preset."""
    before = _snapshot(coordinator)
    if not coordinator.scheduler.remove_custom_preset(msg["preset_name"]):
        connection.send_error(msg["id"], "cannot_delete", "Cannot delete this preset (builtin or not found)")
        return

    await _commit(coordinator, before)
    connection.send_result(msg["id"], {"success": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/rename_custom_preset",
        vol.Required("preset_name"): str,
        vol.Required("new_label"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_rename_custom_preset(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Rename a custom preset's label."""
    label = msg["new_label"].strip()
    if not label:
        connection.send_error(msg["id"], "invalid", "Preset label cannot be empty")
        return

    before = _snapshot(coordinator)
    if not coordinator.scheduler.rename_custom_preset(msg["preset_name"], label):
        connection.send_error(msg["id"], "cannot_rename", "Cannot rename this preset (builtin or not found)")
        return

    await _commit(coordinator, before)
    connection.send_result(msg["id"], {"success": True})


# ── Export / Import schedule ───────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/export_schedule",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_export_schedule(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Export the full schedule as JSON."""
    data = coordinator.scheduler.export_schedule()
    connection.send_result(msg["id"], {"success": True, "data": data})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/import_schedule",
        vol.Required("data"): dict,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_import_schedule(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Import a schedule from JSON data."""
    before = _snapshot(coordinator)
    if not coordinator.scheduler.import_schedule(msg["data"]):
        connection.send_error(msg["id"], "import_failed", "Failed to import schedule data")
        return

    # The file may carry the schedule switch; the two copies must agree
    coordinator.schedule_enabled = coordinator.scheduler.enabled
    await _commit(coordinator, before)
    connection.send_result(msg["id"], {"success": True})


# ── Undo / Redo ────────────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/undo_schedule",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_undo_schedule(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Undo the last schedule change."""
    key = _get_undo_key(coordinator)
    undo_stack = _UNDO_STACKS.get(key, [])
    if not undo_stack:
        connection.send_error(msg["id"], "nothing_to_undo", "No actions to undo")
        return

    _REDO_STACKS.setdefault(key, []).append(_snapshot(coordinator))
    await _restore(coordinator, undo_stack.pop())
    connection.send_result(msg["id"], {"success": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/redo_schedule",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_redo_schedule(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Redo a previously undone schedule change."""
    key = _get_undo_key(coordinator)
    redo_stack = _REDO_STACKS.get(key, [])
    if not redo_stack:
        connection.send_error(msg["id"], "nothing_to_redo", "No actions to redo")
        return

    _UNDO_STACKS.setdefault(key, []).append(_snapshot(coordinator))
    await _restore(coordinator, redo_stack.pop())
    connection.send_result(msg["id"], {"success": True})


# ── Get diagnostics ───────────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/get_diagnostics",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_get_diagnostics(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Return comprehensive GTTC diagnostics for the status panel."""
    # Look up entity IDs via entity registry
    from homeassistant.helpers import entity_registry as er
    ent_reg = er.async_get(hass)
    reg_entries = er.async_entries_for_config_entry(ent_reg, coordinator.config_entry.entry_id)
    climate_entity_id = None
    active_zone_temp_entity_id = None
    outdoor_temp_entity_id = None
    zone_temp_entity_ids: dict[str, str] = {}
    # What the panel switches and watches; an entity may have been renamed
    panel_ids = {
        f"{DOMAIN}_{coordinator.config_entry.entry_id}_{suffix}": key
        for key, suffix in (
            ("schedule_switch", "schedule_active"),
            ("windows_switch", "windows_open_override"),
            ("season_select", "season_mode"),
            ("windows_sensor", "windows_open"),
        )
    }
    panel_entity_ids: dict[str, str] = {}
    zone_prefix = f"{DOMAIN}_{coordinator.config_entry.entry_id}_zone_"
    for reg_entry in reg_entries:
        if reg_entry.unique_id in panel_ids:
            panel_entity_ids[panel_ids[reg_entry.unique_id]] = reg_entry.entity_id
        if reg_entry.domain == "climate":
            climate_entity_id = reg_entry.entity_id
        if reg_entry.domain != "sensor":
            continue
        uid = reg_entry.unique_id or ""
        if "active_zone_temp" in uid:
            active_zone_temp_entity_id = reg_entry.entity_id
        elif uid.endswith("_outdoor_temp"):
            outdoor_temp_entity_id = reg_entry.entity_id
        elif uid.startswith(zone_prefix) and uid.endswith("_temp"):
            zone_temp_entity_ids[uid[len(zone_prefix):-len("_temp")]] = reg_entry.entity_id

    # Thermostat state
    thermostat_state = hass.states.get(coordinator.thermostat_entity)
    thermostat_temp = None
    thermostat_setpoint = None
    thermostat_action = None
    if thermostat_state:
        attrs = thermostat_state.attributes
        thermostat_temp = attrs.get("current_temperature")
        thermostat_setpoint = attrs.get("temperature")
        raw_action = attrs.get("hvac_action")
        thermostat_action = str(raw_action) if raw_action else None

    # Zone details
    zones = []
    for zone in coordinator.zone_manager.zones.values():
        zones.append({
            "id": zone.id,
            "name": zone.name,
            "current_temp": zone.current_temp,
            "is_occupied": zone.is_occupied,
            "is_active": zone.id == coordinator.zone_manager.active_zone_id,
            "sensor_count": len(zone.sensor_entities),
        })

    override = coordinator.manual_override
    override_active = override is not None and not override.is_expired
    current_entry = coordinator.scheduler.get_current_entry()

    # The offset the control is steering by (smoothed, capped), not this
    # moment's raw difference, so the panel explains the setpoint it shows.
    zone_offset = coordinator.applied_zone_offset()

    result = {
        "current_temp": coordinator.current_temp,
        "target_temp": coordinator.target_temp,
        "hvac_mode": coordinator.hvac_mode.value if coordinator.hvac_mode else None,
        "hvac_action": coordinator.hvac_action.value if coordinator.hvac_action else None,
        "override_active": override_active,
        "override_remaining_minutes": override.remaining_minutes if override_active else 0,
        "override_target_temp": override.target_temp if override_active else None,
        "override_target_low": override.target_low if override_active else None,
        "override_target_high": override.target_high if override_active else None,
        "override_started_at": override.started_at if override_active else None,
        "override_source": override.source if override_active else None,
        "schedule_enabled": coordinator.schedule_enabled,
        "current_entry": current_entry.to_dict() if current_entry else None,
        # The panel's "why" line and vacation banner read these; they were
        # only ever on climate.gttc's attributes, so the panel never saw them.
        "hvac_action_reason": coordinator._last_action_reason,
        "vacation_mode": (
            coordinator.vacation_mode.to_dict() if coordinator.vacation_mode else None
        ),
        "season": coordinator.season,
        "suggest_season_switch": coordinator.suggest_season_switch,
        "season_conditions_hours": coordinator.season_conditions_hours,
        "seasonal_recommend_hours": coordinator.season_threshold_hours,
        "auto_season_switch": coordinator.auto_season_switch,
        "recommended_season": coordinator.recommended_season,
        "heat_cool": {
            "low": coordinator.target_low,
            "high": coordinator.target_high,
            "cool_locked_out": coordinator.cool_locked_out,
            "gap_adjusted_from": coordinator._gap_adjusted_from,
            "min_gap": coordinator.heat_cool_min_gap,
            "cool_lockout_temp": coordinator.cool_lockout_temp,
            "settle_days": coordinator.heat_cool_settle_days,
            "last_heat_call": (
                coordinator._last_heat_call.isoformat() if coordinator._last_heat_call else None
            ),
            "last_cool_call": (
                coordinator._last_cool_call.isoformat() if coordinator._last_cool_call else None
            ),
        },
        "cooling_comfort": coordinator.cooling_comfort,
        "cooling_away_temp": coordinator.cooling_away_temp,
        "zone_offset": round(zone_offset, 1) if zone_offset is not None else None,
        "active_zone_id": coordinator.zone_manager.active_zone_id,
        "active_zone_name": coordinator.zone_manager.active_zone.name if coordinator.zone_manager.active_zone else None,
        "zones": zones,
        "rooms": coordinator.rooms,
        "features": {
            "heat_pump_detected": coordinator.is_heat_pump,
            "outdoor_temp": coordinator._outdoor_temp,
        },
        "thermostat_entity": coordinator.thermostat_entity,
        "thermostat_temp": thermostat_temp,
        "thermostat_setpoint": thermostat_setpoint,
        "thermostat_min": thermostat_state.attributes.get("min_temp") if thermostat_state else None,
        "thermostat_max": thermostat_state.attributes.get("max_temp") if thermostat_state else None,
        "thermostat_action": thermostat_action,
        "config": {
            "temp_min": coordinator.temp_min,
            "temp_max": coordinator.temp_max,
            "away_temp": coordinator.away_temp,
            "override_minutes": coordinator.manual_override_minutes,
        },
        "entity_ids": {
            **panel_entity_ids,
            "climate": climate_entity_id,
            "active_zone_temp": active_zone_temp_entity_id,
            # Long-term statistics for the History year view (v2.8.0)
            "outdoor_temp": outdoor_temp_entity_id,
            "zone_temps": zone_temp_entity_ids,
        },
        "windows": {
            "open": coordinator._are_windows_open(),
            "sensors": list(coordinator.window_sensors),
            "open_sensors": coordinator.get_open_window_sensors(),
            "manual_override": coordinator.windows_open_override,
        },
    }
    connection.send_result(msg["id"], result)


# ── Window sensor management ──────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/add_window_sensor",
        vol.Required("entity_id"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_add_window_sensor(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Add a binary sensor entity to the window sensor list."""
    entity_id = msg["entity_id"]
    if entity_id not in coordinator.window_sensors:
        coordinator.window_sensors.append(entity_id)
        await coordinator.async_apply()
    connection.send_result(
        msg["id"],
        {"success": True, "window_sensors": list(coordinator.window_sensors)},
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/remove_window_sensor",
        vol.Required("entity_id"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_remove_window_sensor(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Remove a binary sensor entity from the window sensor list."""
    entity_id = msg["entity_id"]
    if entity_id in coordinator.window_sensors:
        coordinator.window_sensors.remove(entity_id)
        await coordinator.async_apply()
    connection.send_result(
        msg["id"],
        {"success": True, "window_sensors": list(coordinator.window_sensors)},
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/list_window_sensors",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_list_window_sensors(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Return window sensors and their current open/closed state."""
    sensors = []
    for entity_id in coordinator.window_sensors:
        state = hass.states.get(entity_id)
        sensors.append({
            "entity_id": entity_id,
            "state": state.state if state else "unavailable",
            "friendly_name": (
                state.attributes.get("friendly_name", entity_id) if state else entity_id
            ),
            "is_open": state.state == "on" if state else False,
        })

    connection.send_result(
        msg["id"],
        {
            "sensors": sensors,
            "any_open": coordinator._are_windows_open(),
            "manual_override": coordinator.windows_open_override,
        },
    )


# ── Set season ────────────────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/set_season",
        vol.Required("season"): vol.In(["heating", "cooling", "heat_cool"]),
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_set_season(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Immediately switch the season and update the real thermostat's HVAC mode."""
    await coordinator.async_set_season(msg["season"])
    connection.send_result(msg["id"], {"success": True, "season": coordinator.season})


# ── Get / Set configuration ────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/get_config",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_get_config(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Return the full live coordinator configuration."""
    connection.send_result(
        msg["id"],
        {
            "temp_min": coordinator.temp_min,
            "temp_max": coordinator.temp_max,
            "away_temp": coordinator.away_temp,
            "manual_override_minutes": coordinator.manual_override_minutes,
            "outdoor_temp_sensor": coordinator.outdoor_temp_sensor or "",
            "window_sensors": list(coordinator.window_sensors),
            "windows_open_override": coordinator.windows_open_override,
            "season": coordinator.season,
            "cooling_comfort": coordinator.cooling_comfort,
            "cooling_away_temp": coordinator.cooling_away_temp,
            "seasonal_recommend_hours": coordinator.seasonal_recommend_hours,
            "auto_season_switch": coordinator.auto_season_switch,
            "cool_lockout_temp": coordinator.cool_lockout_temp,
            "heat_cool_settle_days": coordinator.heat_cool_settle_days,
            "heat_cool_min_gap": coordinator.heat_cool_min_gap,
            "suggest_season_switch": coordinator.suggest_season_switch,
            "season_conditions_hours": coordinator.season_conditions_hours,
            "rooms": coordinator.rooms,
            "notify_service": coordinator.notify_service,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/set_config",
        vol.Optional("entry_id"): str,
        vol.Optional("temp_min"): _temp,
        vol.Optional("temp_max"): _temp,
        vol.Optional("away_temp"): _temp,
        vol.Optional("manual_override_minutes"): vol.All(
            vol.Coerce(int), vol.Range(min=15, max=480)
        ),
        vol.Optional("outdoor_temp_sensor"): str,
        vol.Optional("cooling_comfort"): _temp,
        vol.Optional("cooling_away_temp"): _temp,
        vol.Optional("seasonal_recommend_hours"): vol.All(
            _temp, vol.Range(min=SEASONAL_RECOMMEND_HOURS_MIN, max=SEASONAL_RECOMMEND_HOURS_MAX)
        ),
        vol.Optional("auto_season_switch"): bool,
        vol.Optional("cool_lockout_temp"): vol.All(_temp, vol.Range(min=30, max=70)),
        vol.Optional("heat_cool_settle_days"): vol.All(_temp, vol.Range(min=1, max=30)),
        vol.Optional("heat_cool_min_gap"): vol.All(_temp, vol.Range(min=0, max=10)),
        vol.Optional("notify_service"): vol.All(
            str, vol.Match(r"^(notify\.)?[a-z0-9_]*$")
        ),
        vol.Optional("rooms"): vol.All([
            vol.Schema({
                vol.Required("name"): vol.All(str, vol.Length(min=1, max=40)),
                vol.Required("temp"): str,
                vol.Optional("humidity"): str,
                vol.Optional("fallback"): str,
                vol.Optional("fallback_label"): str,
            })
        ], vol.Length(max=12)),
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_set_config(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Update one or more coordinator configuration values."""
    skip = {"type", "id", "entry_id"}
    updates = {k: v for k, v in msg.items() if k not in skip}

    problem = coordinator.config_error(updates)
    if problem:
        connection.send_error(msg["id"], "validation_error", problem[1])
        return

    await coordinator.async_save_config(updates)

    connection.send_result(msg["id"], {"success": True})


# ── Zone management ────────────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/list_zones",
        vol.Optional("entry_id"): str,
        vol.Optional("include_areas"): bool,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_list_zones(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Return all zones with full details, optionally including HA area discovery."""
    active_id = coordinator.zone_manager.active_zone_id
    zones = []
    for zone in coordinator.zone_manager.zones.values():
        zones.append({
            "id": zone.id,
            "name": zone.name,
            "sensor_entities": zone.sensor_entities,
            "occupancy_sensor_entities": zone.occupancy_sensor_entities,
            "area_id": zone.area_id,
            "floor_id": zone.floor_id,
            "away_temp": zone.away_temp,
            "occupancy_override": zone.occupancy_override,
            "current_temp": zone.current_temp,
            "is_occupied": zone.is_occupied,
            "is_active": zone.id == active_id,
        })

    areas = []
    if msg.get("include_areas"):
        areas = await coordinator.zone_manager.discover_areas()

    connection.send_result(
        msg["id"],
        {
            "zones": zones,
            "active_zone_id": active_id,
            "areas": areas,
        },
    )


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/save_zone",
        vol.Required("name"): str,
        vol.Optional("entry_id"): str,
        vol.Optional("zone_id"): str,
        vol.Optional("sensor_entities"): [str],
        vol.Optional("occupancy_sensor_entities"): [str],
        vol.Optional("area_id"): vol.Any(str, None),
        vol.Optional("floor_id"): vol.Any(str, None),
        vol.Optional("away_temp"): vol.Any(_temp, None),
        vol.Optional("occupancy_override"): bool,
        vol.Optional("set_active"): bool,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_save_zone(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Create or update a zone (upsert by zone_id)."""
    name = msg["name"].strip()
    if not name:
        connection.send_error(msg["id"], "invalid", "Zone name cannot be empty")
        return

    from .models import Zone
    import uuid

    zone_id = msg.get("zone_id") or str(uuid.uuid4())[:8]
    # A caller sends only what it lets you edit: anything it leaves out stays
    # as it is, or renaming a zone in the panel would drop its area and floor.
    old = coordinator.zone_manager.get_zone(zone_id)
    data = {
        "sensor_entities": [], "occupancy_sensor_entities": [], "area_id": None,
        "floor_id": None, "away_temp": None, "occupancy_override": True,
    }
    data = {k: msg.get(k, getattr(old, k) if old else v) for k, v in data.items()}
    await coordinator.async_save_zone(
        Zone(id=zone_id, name=name, **data), set_active=bool(msg.get("set_active"))
    )

    connection.send_result(msg["id"], {"success": True, "zone_id": zone_id})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/delete_zone",
        vol.Required("zone_id"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_delete_zone(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Delete a zone by ID."""
    if not await coordinator.async_delete_zone(msg["zone_id"]):
        connection.send_error(msg["id"], "not_found", f"Zone '{msg['zone_id']}' not found")
        return

    connection.send_result(msg["id"], {"success": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/set_active_zone",
        vol.Required("zone_id"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_set_active_zone(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Set the active zone for temperature control."""
    if not coordinator.zone_manager.set_active_zone(msg["zone_id"]):
        connection.send_error(msg["id"], "not_found", f"Zone '{msg['zone_id']}' not found")
        return

    await coordinator.async_apply()
    connection.send_result(msg["id"], {"success": True})


# ── Helpers ──────────────────────────────────────────────────────────────────

def _detect_conflicts(entries_list, new_entry, old_start=None, old_end=None):
    """Detect time overlaps between new_entry and existing entries.

    Returns a list of conflict descriptions (empty if no conflicts).
    Skips the entry being edited (identified by old_start/old_end).
    """
    def spans(entry):
        start, end = _time_to_min(entry.time_start), _time_to_min(entry.time_end)
        # An overnight block covers the end of the day and the start of it
        return [(start, end)] if end > start else [(start, 1440), (0, end)]

    conflicts = []
    for entry in entries_list:
        # Skip the entry being edited
        if old_start and old_end and entry.time_start == old_start and entry.time_end == old_end:
            continue
        if any(
            a_start < b_end and b_start < a_end
            for a_start, a_end in spans(new_entry)
            for b_start, b_end in spans(entry)
        ):
            conflicts.append({
                "time_start": entry.time_start,
                "time_end": entry.time_end,
                "target_temp": entry.target_temp,
            })

    return conflicts


def _add_to_days(scheduler, preset_name, days, entry):
    """Put a copy of `entry` in each day. Returns (days done, days not found).

    A block already at the same times is replaced, so copying twice, or
    copying to five weekdays that share one list, leaves one block.
    """
    done, missing = [], []
    for day in days:
        target = _get_entries_list(scheduler, preset_name, day)
        if target is None:
            missing.append(day)
            continue
        target[:] = [
            e for e in target
            if (e.time_start, e.time_end) != (entry.time_start, entry.time_end)
        ]
        target.append(dataclasses.replace(entry))
        target.sort(key=lambda e: e.time_start)
        done.append(day)
    return done, missing


def _moment(value: str) -> datetime:
    """Read an ISO date-time; one without a zone is UTC, as models reads it."""
    moment = datetime.fromisoformat(value)
    return moment if moment.tzinfo else moment.replace(tzinfo=timezone.utc)


def _time_to_min(time_str):
    """Convert HH:MM to minutes since midnight."""
    parts = time_str.split(":")
    return int(parts[0]) * 60 + int(parts[1])


def _get_entries_list(scheduler, preset_name, day):
    """Get the mutable entries list for a given preset/day combo."""
    from .const import WEEKDAYS, WEEKEND

    if preset_name and preset_name in scheduler.presets:
        preset = scheduler.presets[preset_name]
        day_lower = day.lower()
        if day_lower in preset.schedule:
            return preset.schedule[day_lower].entries
        return None

    day_lower = day.lower()
    if scheduler.schedule.mode == "per_day":
        if day_lower in scheduler.schedule.per_day:
            return scheduler.schedule.per_day[day_lower].entries
        return None

    # weekday/weekend mode
    if day_lower in ("weekday",) or day_lower in WEEKDAYS:
        return scheduler.schedule.weekday.entries
    if day_lower in ("weekend",) or day_lower in WEEKEND:
        return scheduler.schedule.weekend.entries
    return None


# ── Vacation mode ──────────────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/set_vacation",
        vol.Required("setback_temp"): _temp,
        vol.Required("start_dt"): str,
        vol.Required("end_dt"): str,
        vol.Optional("label"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_set_vacation(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Activate vacation mode with a return date."""
    try:
        start, end = _moment(msg["start_dt"]), _moment(msg["end_dt"])
    except ValueError:
        connection.send_error(msg["id"], "invalid_date", "Vacation dates could not be read")
        return
    if end <= start or end <= datetime.now(timezone.utc):
        connection.send_error(
            msg["id"], "invalid_date", "The return date must be later than the start, and not past"
        )
        return
    await coordinator.async_set_vacation(
        setback_temp=msg["setback_temp"],
        start_dt=msg["start_dt"],
        end_dt=msg["end_dt"],
        label=msg.get("label", "Vacation"),
    )
    connection.send_result(msg["id"], {"success": True})


@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/clear_vacation",
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_clear_vacation(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Cancel vacation mode."""
    await coordinator.async_clear_vacation()
    connection.send_result(msg["id"], {"success": True})


# ── Timed presets / boost buttons ─────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/activate_timed_preset",
        vol.Required("boost_type"): str,
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_activate_timed_preset(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Activate a boost/warm-up/cool-down timed temperature adjustment."""
    from .const import BOOST_TYPES
    if msg["boost_type"] not in BOOST_TYPES:
        connection.send_error(msg["id"], "invalid_type", f"Unknown boost type: {msg['boost_type']}")
        return
    await coordinator.async_activate_timed_preset(msg["boost_type"])
    cfg = BOOST_TYPES[msg["boost_type"]]
    connection.send_result(msg["id"], {
        "success": True,
        "label": cfg["label"],
        "target_temp": coordinator.manual_override.target_temp if coordinator.manual_override else None,
        "duration_minutes": cfg["minutes"],
    })


# ── Runtime history ───────────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/get_runtime_history",
        vol.Optional("days"): vol.All(int, vol.Range(min=1)),
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_get_runtime_history(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Return daily HVAC runtime history."""
    days = msg.get("days", 30)
    history = coordinator.runtime_history[-days:]
    connection.send_result(msg["id"], {
        "history": history,
        "today": {
            "date": coordinator._today_date,
            "heating_min": round(coordinator._today_heating_min, 1),
            "cooling_min": round(coordinator._today_cooling_min, 1),
            "avg_outdoor": coordinator.today_outdoor_avg(),
        },
    })


# ── Action log ────────────────────────────────────────────────────────────────

@websocket_api.websocket_command(
    {
        vol.Required("type"): "gttc/get_action_log",
        vol.Optional("limit"): vol.All(int, vol.Range(min=1)),
        vol.Optional("entry_id"): str,
    }
)
@websocket_api.async_response
@_with_coordinator
async def ws_get_action_log(
    hass: HomeAssistant, connection: websocket_api.ActiveConnection, msg: dict, coordinator
) -> None:
    """Return the why-based action log."""
    limit = msg.get("limit", 100)
    connection.send_result(msg["id"], {
        "log": list(coordinator.action_log[-limit:]),
        "current_reason": coordinator._last_action_reason,
    })
