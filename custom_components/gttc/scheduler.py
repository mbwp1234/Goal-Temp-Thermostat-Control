"""Schedule management for GTTC."""
from __future__ import annotations

import logging
from dataclasses import replace
from datetime import datetime, time, timedelta, timezone
from typing import Any

from .const import (
    ALL_DAYS,
    DEFAULT_COOLING_AWAY,
    DEFAULT_COOLING_COMFORT,
    DEFAULT_COOLING_SLEEP,
    SCHEDULE_MODE_PER_DAY,
    SCHEDULE_MODE_WEEKDAY_WEEKEND,
    WEEKDAYS,
    WEEKEND,
    PRESET_AWAY,
    PRESET_HOME,
    PRESET_SLEEP,
    RETIRED_PRESETS,
)
from .models import DaySchedule, PresetSchedule, Schedule, ScheduleEntry

_LOGGER = logging.getLogger(__name__)


def _copy_day(entries: list[ScheduleEntry]) -> DaySchedule:
    """A day with its own copies, so editing one day leaves the others alone."""
    return DaySchedule(entries=[replace(e) for e in entries])


def _default_presets(temp_min: float, temp_max: float) -> dict[str, PresetSchedule]:
    """Create default preset schedules.

    Temperatures follow DOE / ENERGY STAR guidelines:
    - Comfort (occupied): 68°F — the DOE-recommended winter setpoint.
    - Sleep:  62°F — DOE recommends 60-65°F while sleeping for up to
      10% annual savings on heating/cooling.
    - Away:   temp_min + 4 (≈54-62°F) — DOE recommends lowering the
      thermostat 7-10°F for 8+ hours when away.
    """
    # DOE recommends 68°F for occupied heating; clamp to configured range
    comfort = max(temp_min, min(temp_max, 68.0))
    # DOE recommends 60-65°F for sleep; use 62°F as a good balance
    sleep_temp = max(temp_min, min(temp_max, comfort - 6))
    away_temp = temp_min + 4

    # Cooling-season counterparts (clamped to configured range)
    cooling_comfort = max(temp_min, min(temp_max, DEFAULT_COOLING_COMFORT))
    cooling_sleep = max(temp_min, min(temp_max, DEFAULT_COOLING_SLEEP))
    cooling_away = max(temp_min, min(temp_max, DEFAULT_COOLING_AWAY))

    home_entries = [
        ScheduleEntry("06:00", "08:00", comfort, cooling_temp=cooling_comfort),
        ScheduleEntry("08:00", "12:00", comfort, cooling_temp=cooling_comfort),
        ScheduleEntry("12:00", "17:00", comfort, cooling_temp=cooling_comfort),
        ScheduleEntry("17:00", "22:00", comfort, cooling_temp=cooling_comfort),
        ScheduleEntry("22:00", "06:00", sleep_temp, cooling_temp=cooling_sleep),
    ]

    away_entries = [
        ScheduleEntry("00:00", "23:59", away_temp, cooling_temp=cooling_away),
    ]

    sleep_entries = [
        ScheduleEntry("00:00", "23:59", sleep_temp, cooling_temp=cooling_sleep),
    ]

    presets = {}
    for name, label, entries in [
        (PRESET_HOME, "Home All Day", home_entries),
        (PRESET_AWAY, "Away", away_entries),
        (PRESET_SLEEP, "Sleep", sleep_entries),
    ]:
        presets[name] = PresetSchedule(
            name=name,
            label=label,
            schedule={day: _copy_day(entries) for day in ALL_DAYS},
        )

    return presets


class Scheduler:
    """Manages time-based temperature schedules."""

    def __init__(self, temp_min: float = 50.0, temp_max: float = 90.0) -> None:
        self.schedule = Schedule()
        self.presets: dict[str, PresetSchedule] = _default_presets(temp_min, temp_max)
        self.temp_min = temp_min
        self.temp_max = temp_max
        self.enabled = True

    def get_current_entry(self, now: datetime | None = None) -> ScheduleEntry | None:
        """Get the schedule entry active right now."""
        if not self.enabled:
            return None

        try:
            if now is None:
                now = datetime.now(timezone.utc).astimezone()

            day_name = now.strftime("%A").lower()
            current_time = now.time()

            day_schedule = self._resolve_day_schedule(day_name)
            entry = (
                self._find_entry_for_time(day_schedule, current_time) if day_schedule else None
            )
            if entry is not None:
                return entry
            # Nothing today covers this hour: last night's overnight entry may
            # still be running
            yesterday = self._resolve_day_schedule(
                (now - timedelta(days=1)).strftime("%A").lower()
            )
            if yesterday is None:
                return None
            wrapped = DaySchedule(
                entries=[e for e in yesterday.entries if e.end_time < e.start_time]
            )
            entry = self._find_entry_for_time(wrapped, current_time)
            if entry is not None and current_time < entry.start_time:
                return entry
            return None
        except Exception as err:
            _LOGGER.warning("Error getting current schedule entry: %s", err)
            return None

    def get_next_entry(self, now: datetime | None = None) -> tuple[ScheduleEntry | None, int]:
        """Get the next schedule entry and minutes until it starts.

        Looks through the coming week, so late in the evening the answer is
        tomorrow's first entry.  Returns (None, 0) when there is none at all.
        """
        if not self.enabled:
            return None, 0

        try:
            if now is None:
                now = datetime.now(timezone.utc).astimezone()

            for ahead in range(8):
                day = (now + timedelta(days=ahead)).strftime("%A").lower()
                day_schedule = self._resolve_day_schedule(day)
                if day_schedule is None:
                    continue
                entry, gap = self._find_next_entry(
                    day_schedule, now.time() if ahead == 0 else None
                )
                if entry is not None:
                    return entry, gap + (
                        ahead * 1440 - (now.hour * 60 + now.minute) if ahead else 0
                    )
            return None, 0
        except Exception as err:
            _LOGGER.warning("Error getting next schedule entry: %s", err)
            return None, 0

    def _resolve_day_schedule(self, day_name: str) -> DaySchedule | None:
        """Resolve the active day schedule based on mode and preset."""
        if self.schedule.active_preset and self.schedule.active_preset in self.presets:
            preset = self.presets[self.schedule.active_preset]
            return preset.schedule.get(day_name)

        if self.schedule.mode == SCHEDULE_MODE_PER_DAY:
            return self.schedule.per_day.get(day_name)

        if day_name in WEEKDAYS:
            return self.schedule.weekday
        return self.schedule.weekend

    def _find_next_entry(
        self, day_schedule: DaySchedule, current_time: time | None
    ) -> tuple[ScheduleEntry | None, int]:
        """First entry starting after current_time (None: from midnight on)."""
        current_minutes = (
            current_time.hour * 60 + current_time.minute if current_time is not None else -1
        )
        best: ScheduleEntry | None = None
        best_gap: int = 9999

        for entry in day_schedule.entries:
            try:
                start = entry.start_time
                start_minutes = start.hour * 60 + start.minute
                gap = start_minutes - current_minutes
                if gap > 0 and gap < best_gap:
                    best = entry
                    best_gap = gap
            except Exception:
                continue

        if best is None:
            return None, 0
        return best, best_gap + min(current_minutes, 0)

    def _find_entry_for_time(
        self, day_schedule: DaySchedule, current_time: time
    ) -> ScheduleEntry | None:
        """Find the entry that covers the given time."""
        now_s = current_time.hour * 3600 + current_time.minute * 60 + current_time.second
        for entry in day_schedule.entries:
            try:
                start = entry.start_time
                end = entry.end_time
                start_s = start.hour * 3600 + start.minute * 60
                end_s = end.hour * 3600 + end.minute * 60
                # "05:59", "17:59", "23:59" mean through the end of that
                # minute — exclusive, they left a minute of fallback at every
                # seam (and the band jumped to the fallback and back)
                if end.minute == 59:
                    end_s += 60

                if start_s <= end_s:
                    if start_s <= now_s < end_s:
                        return entry
                else:
                    # Overnight range (e.g., 22:00 - 06:00)
                    if now_s >= start_s or now_s < end_s:
                        return entry
            except Exception as err:
                _LOGGER.debug("Error evaluating schedule entry: %s", err)
                continue

        return None

    def set_schedule_mode(self, mode: str) -> None:
        if mode in (SCHEDULE_MODE_WEEKDAY_WEEKEND, SCHEDULE_MODE_PER_DAY):
            self.schedule.mode = mode
        else:
            _LOGGER.warning("Invalid schedule mode: %s", mode)

    def set_weekday_schedule(self, entries: list[dict]) -> None:
        self.schedule.weekday = DaySchedule(
            entries=[ScheduleEntry.from_dict(e) for e in entries]
        )
        self._sort_entries(self.schedule.weekday)

    def set_weekend_schedule(self, entries: list[dict]) -> None:
        self.schedule.weekend = DaySchedule(
            entries=[ScheduleEntry.from_dict(e) for e in entries]
        )
        self._sort_entries(self.schedule.weekend)

    def set_day_schedule(self, day: str, entries: list[dict]) -> None:
        day = day.lower()
        if day not in ALL_DAYS:
            _LOGGER.warning("Invalid day name: %s", day)
            return
        self.schedule.per_day[day] = DaySchedule(
            entries=[ScheduleEntry.from_dict(e) for e in entries]
        )
        self._sort_entries(self.schedule.per_day[day])

    def activate_preset(self, preset_name: str) -> bool:
        if preset_name in self.presets:
            self.schedule.active_preset = preset_name
            return True
        _LOGGER.warning("Unknown preset: %s", preset_name)
        return False

    def deactivate_preset(self) -> None:
        self.schedule.active_preset = None

    def add_entry_to_day(
        self, day: str, entry: ScheduleEntry, mode: str | None = None
    ) -> None:
        """Add a schedule entry to a specific day or day group."""
        target_mode = mode or self.schedule.mode

        if target_mode == SCHEDULE_MODE_WEEKDAY_WEEKEND:
            if day in WEEKDAYS or day == "weekday":
                self.schedule.weekday.entries.append(entry)
                self._sort_entries(self.schedule.weekday)
            elif day in WEEKEND or day == "weekend":
                self.schedule.weekend.entries.append(entry)
                self._sort_entries(self.schedule.weekend)
            else:
                _LOGGER.warning("Unknown day '%s' for weekday/weekend mode", day)
        else:
            if day not in self.schedule.per_day:
                self.schedule.per_day[day] = DaySchedule()
            self.schedule.per_day[day].entries.append(entry)
            self._sort_entries(self.schedule.per_day[day])

    def add_custom_preset(self, name: str, label: str) -> bool:
        """Create a new custom preset with empty schedules for each day."""
        key = name.lower().replace(" ", "_")
        if key in self.presets:
            return False
        self.presets[key] = PresetSchedule(
            name=key,
            label=label,
            schedule={day: DaySchedule() for day in ALL_DAYS},
            is_builtin=False,
        )
        return True

    def remove_custom_preset(self, name: str) -> bool:
        """Remove a custom (non-builtin) preset."""
        if name not in self.presets:
            return False
        if self.presets[name].is_builtin:
            return False
        if self.schedule.active_preset == name:
            self.schedule.active_preset = None
        del self.presets[name]
        return True

    def rename_custom_preset(self, name: str, new_label: str) -> bool:
        """Rename a custom preset's label."""
        if name not in self.presets:
            return False
        if self.presets[name].is_builtin:
            return False
        self.presets[name].label = new_label
        return True

    def copy_day_schedule(
        self, source_day: str, target_days: list[str], preset_name: str | None = None
    ) -> list[str]:
        """Copy all entries from one day to other days. Returns list of successfully copied days."""
        source_day = source_day.lower()
        targets = [d.lower() for d in target_days]
        copied: list[str] = []

        if (preset_name and preset_name in self.presets) or (
            self.schedule.mode == SCHEDULE_MODE_PER_DAY
        ):
            days = (
                self.presets[preset_name].schedule
                if preset_name and preset_name in self.presets
                else self.schedule.per_day
            )
            source = days.get(source_day)
            if not source:
                return copied
            for day in targets:
                if day != source_day and day in ALL_DAYS:
                    days[day] = _copy_day(source.entries)
                    copied.append(day)
            return copied

        # Weekday/weekend mode: the two lists are all there is to copy between
        def group(day: str) -> str | None:
            if day in WEEKDAYS or day == "weekday":
                return "weekday"
            if day in WEEKEND or day == "weekend":
                return "weekend"
            return None

        source_group = group(source_day)
        if source_group is None:
            return copied
        source = getattr(self.schedule, source_group)
        for day in targets:
            target_group = group(day)
            if target_group is None:
                continue
            if target_group != source_group:
                setattr(self.schedule, target_group, _copy_day(source.entries))
            copied.append(day)
        return copied

    def export_schedule(self) -> dict[str, Any]:
        """Export the full schedule and presets as a JSON-serializable dict."""
        return {
            "version": 1,
            "schedule": self.schedule.to_dict(),
            "presets": {k: v.to_dict() for k, v in self.presets.items()},
            "enabled": self.enabled,
        }

    def import_schedule(self, data: dict[str, Any]) -> bool:
        """Import a schedule from exported JSON data. Returns True on success."""
        try:
            # Read all of it before changing anything: a bad file must leave
            # the current schedule as it was
            schedule = Schedule.from_dict(data["schedule"]) if "schedule" in data else None
            presets = {
                k: PresetSchedule.from_dict(v)
                for k, v in data.get("presets", {}).items()
                if k not in RETIRED_PRESETS
            }
            if schedule is not None:
                self.schedule = schedule
            self.presets.update(presets)
            if self.schedule.active_preset not in self.presets:
                self.schedule.active_preset = None
            if "enabled" in data:
                self.enabled = bool(data["enabled"])
            return True
        except Exception as err:
            _LOGGER.error("Error importing schedule: %s", err)
            return False

    def _sort_entries(self, day_schedule: DaySchedule) -> None:
        try:
            day_schedule.entries.sort(key=lambda e: e.time_start)
        except Exception as err:
            _LOGGER.debug("Error sorting schedule entries: %s", err)

    def load(self, data: dict[str, Any]) -> None:
        """Load schedule from stored data."""
        try:
            self.schedule = Schedule.from_dict(data.get("schedule", {}))
            if "presets" in data:
                self.presets = {
                    k: PresetSchedule.from_dict(v)
                    for k, v in data["presets"].items()
                    if k not in RETIRED_PRESETS
                }
            # A retired plan that was running hands over to Home
            if self.schedule.active_preset in RETIRED_PRESETS:
                self.schedule.active_preset = PRESET_HOME if PRESET_HOME in self.presets else None
            self.enabled = data.get("enabled", True)
        except Exception as err:
            _LOGGER.error("Error loading scheduler data, using defaults: %s", err)
            self.schedule = Schedule()
            self.presets = _default_presets(self.temp_min, self.temp_max)

    def save(self) -> dict[str, Any]:
        return {
            "schedule": self.schedule.to_dict(),
            "presets": {k: v.to_dict() for k, v in self.presets.items()},
            "enabled": self.enabled,
        }
