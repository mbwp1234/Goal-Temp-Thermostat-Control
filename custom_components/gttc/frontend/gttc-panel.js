/**
 * GTTC Climate panel: the sidebar page for Home Assistant.
 *
 * One web component with four tabs (Now, Schedule, History, Settings). It
 * reads and writes everything over the gttc/* websocket commands and repaints
 * by rebuilding its shadow root, so anything half-typed must be guarded by
 * _isBusy() or kept in state before a render.
 */

// Names, ids and anything typed by a person go into the page as text.
const esc = v => String(v ?? "").replace(/[&<>"']/g,
  c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const DAYS_ORDERED = [
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday",
];
const DAY_LABELS = {
  monday: "Mon", tuesday: "Tue", wednesday: "Wed", thursday: "Thu",
  friday: "Fri", saturday: "Sat", sunday: "Sun",
};

// ── Temp-to-color mapping ───────────────────────────────────────────────────
// Schedule blocks are shaded by what they ask for, on a fixed comfort scale:
// cold setpoints read blue, the high 60s cream, the 70s amber to orange. The
// old min..max hue wheel spent its whole range on 50-90°F, so 68° and 70°
// came out the same green.
const TEMP_STOPS = [
  [58, [47, 111, 219]], [62, [120, 166, 232]], [65, [196, 218, 244]], [67, [232, 236, 240]],
  [68, [251, 232, 204]], [69, [247, 215, 169]], [70, [242, 182, 120]], [72, [236, 147, 70]],
  [75, [222, 104, 40]], [80, [190, 60, 20]],
];
function _toF(temp, max) { return max != null && max < 45 ? temp * 9 / 5 + 32 : temp; }
function tempColor(temp, min, max) {
  const f = _toF(temp, max);
  if (f <= TEMP_STOPS[0][0]) return `rgb(${TEMP_STOPS[0][1].join(",")})`;
  for (let i = 1; i < TEMP_STOPS.length; i++) {
    const [t1, c1] = TEMP_STOPS[i];
    if (f <= t1) {
      const [t0, c0] = TEMP_STOPS[i - 1];
      const k = (f - t0) / (t1 - t0);
      return `rgb(${c0.map((v, j) => Math.round(v + (c1[j] - v) * k)).join(",")})`;
    }
  }
  return `rgb(${TEMP_STOPS[TEMP_STOPS.length - 1][1].join(",")})`;
}
// Ink that reads on tempColor(temp): dark on the pale middle, white at the ends
function tempInk(temp, min, max) {
  const f = _toF(temp, max);
  return f < 63 || f > 72.5 ? "#ffffff" : "#2a1606";
}

function timeToMinutes(timeStr) {
  const [h, m] = timeStr.split(":").map(Number);
  return h * 60 + m;
}

function formatTime12(timeStr) {
  const [h, m] = timeStr.split(":").map(Number);
  const ampm = h >= 12 ? "PM" : "AM";
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${h12}:${String(m).padStart(2, "0")} ${ampm}`;
}

// ── Main Panel Element ──────────────────────────────────────────────────────
class GttcPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._hass = null;
    this._config = null;
    this._schedule = null;
    // Custom preset modal
    this._showPresetModal = false;
    this._presetModalMode = "create"; // "create" | "rename" | "delete"
    this._presetModalTarget = null;
    // Import/export
    this._showExportModal = false;
    this._exportData = "";
    this._showImportModal = false;
    // Status tab
    this._activeMainTab = "now";
    this._diagData = null;
    this._historyData = null;
    this._hvacHistory = null;
    // Settings tab
    this._settingsData = null;
    this._settingsLoading = false;
    this._settingsError = null;
    this._toast = null;
    this._toastTimer = null;
    // Zone management
    this._editingZoneId = null;
    this._zoneFormData = null;
    // Runtime / analytics
    this._runtimeData = null;
    this._actionLog = null;
    // Settings: one draft across every section, one save bar
    this._draft = {};
    this._settingsSection = "season";
    // Vacation modal
    this._showVacationModal = false;
  }

  /* HA sets `narrow` on a phone-sized screen. A custom panel gets no HA bar
     above it, so on a phone the panel draws HA's sidebar button itself. */
  set narrow(v) {
    v = !!v;
    if (v === this._narrow) return;
    this._narrow = v;
    if (this._schedule) this._render();
  }
  get narrow() { return !!this._narrow; }

  set hass(hass) {
    this._hass = hass;
    this.toggleAttribute("dark", !!hass?.themes?.darkMode);
    const sbHidden = hass?.dockedSidebar === "always_hidden";
    if (sbHidden !== this._sbHidden) {
      this._sbHidden = sbHidden;
      if (this._schedule) this._render();
    }
    if (!this._schedule) {
      // hass changes several times a second; a failing load must not follow it
      if (!this._loading && Date.now() - (this._loadFailedAt || 0) > 10000) this._loadData();
      return;
    }
    // HA hands us a new hass object on every state change in the house. Only
    // the GTTC entities matter; when one of them moves, re-fetch and repaint.
    const sig = this._liveSignature(hass);
    if (sig !== this._liveSig) {
      this._liveSig = sig;
      this._queueLiveRefresh();
    }
  }

  // ── Live refresh ──────────────────────────────────────────────────────────

  // The server says what these are called; the names are only the defaults.
  _entityId(key) {
    return this._diagData?.entity_ids?.[key] || {
      season_select: "select.gttc_season_mode",
      schedule_switch: "switch.gttc_schedule",
      windows_switch: "switch.gttc_windows_open",
      windows_sensor: "binary_sensor.gttc_windows_open",
    }[key];
  }

  _liveSignature(hass) {
    const ids = [
      this._diagData?.entity_ids?.climate || "climate.gttc",
      this._entityId("season_select"),
      this._entityId("schedule_switch"),
      this._entityId("windows_sensor"),
    ];
    return ids.map(id => hass.states[id]?.last_updated || "").join("|");
  }

  _queueLiveRefresh() {
    if (this._liveTimer) return;
    // Debounce, and never more than one refresh every 10s — climate.gttc's
    // attributes move every coordinator cycle.
    const wait = Math.max(1500, 10000 - (Date.now() - (this._lastFetchAt || 0)));
    this._liveTimer = setTimeout(() => {
      this._liveTimer = null;
      this._refreshLive();
    }, wait);
  }

  async _refreshLive() {
    if (!this._hass || this._loading) return;
    // Nobody is looking: forget the signature so the first update after the
    // page is shown again fetches
    if (document.hidden) { this._liveSig = null; return; }
    const seq = this._loadSeq;
    try {
      const [schedule, diagData] = await Promise.all([
        this._hass.callWS({ type: "gttc/get_schedule" }),
        this._hass.callWS({ type: "gttc/get_diagnostics" }).catch(() => this._diagData),
      ]);
      // An edit's own load started meanwhile; this answer predates it
      if (seq !== this._loadSeq) return;
      this._schedule = schedule;
      this._diagData = diagData;
      this._lastFetchAt = Date.now();
      this._repaint();
    } catch (err) {
      console.warn("GTTC: live refresh failed", err);
    }
  }

  // True while the user is in the middle of something a repaint would destroy:
  // an open modal, a drag, or focus in a form field.
  _isBusy() {
    if (this._blk || this._showPresetModal
        || this._showExportModal || this._showImportModal || this._showVacationModal) return true;
    if (this._scrubbing) return true;
    if (this._activeMainTab === "settings") return true;
    const el = this.shadowRoot && this.shadowRoot.activeElement;
    return !!(el && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName));
  }

  _repaint() {
    if (this._isBusy()) { this._repaintPending = true; return; }
    this._repaintPending = false;
    this._render();
  }

  connectedCallback() {
    // The page scrolls, not the panel, so listen on the window in the capture
    // phase: it hears the document's scroll whichever element owns it.
    if (!this._scrollH) this._scrollH = () => this._onScroll();
    window.addEventListener("scroll", this._scrollH, { capture: true, passive: true });
    window.addEventListener("resize", this._scrollH, { passive: true });
    this._roomHash = null;
    this._houseBar();
    this._openRoom();
  }

  disconnectedCallback() {
    if (this._bar) { this._bar.remove(); this._bar = null; }
    if (this._liveTimer) { clearTimeout(this._liveTimer); this._liveTimer = null; }
    if (this._scrollH) {
      window.removeEventListener("scroll", this._scrollH, { capture: true });
      window.removeEventListener("resize", this._scrollH);
    }
    if (this._frameRaf) { cancelAnimationFrame(this._frameRaf); this._frameRaf = null; }
    clearTimeout(this._armTimer);
    clearTimeout(this._toastTimer);
    this._toastTimer = null;
    this._toast = null;
    // A goal tapped just before leaving is still wanted: send it now.
    if (this._goalTimer) { clearTimeout(this._goalTimer); this._goalTimer = null; this._sendGoal(); }
  }

  set panel(panel) {
    this._config = panel.config || {};
  }

  // What every action re-reads. History and runtime are not part of it: they
  // do not change with an edit, and only the History tab draws them.
  async _loadData() {
    if (!this._hass) return;
    const seq = this._loadSeq = (this._loadSeq || 0) + 1;
    this._loading = true;
    try {
      const [schedule, diagData] = await Promise.all([
        this._hass.callWS({ type: "gttc/get_schedule" }),
        this._hass.callWS({ type: "gttc/get_diagnostics" }).catch(() => this._diagData),
      ]);
      if (seq !== this._loadSeq) return; // a newer load is on its way
      this._schedule = schedule;
      this._diagData = diagData;
      this._lastFetchAt = Date.now();
      this._loadFailedAt = 0;
      this._liveSig = this._liveSignature(this._hass);
      this._render();
    } catch (err) {
      if (seq !== this._loadSeq) return;
      console.error("GTTC: Failed to load data", err);
      this._loadFailedAt = Date.now();
      // One dropped call must not wipe a panel that is already drawn
      if (this._schedule) {
        this._showToast(`Not refreshed: ${err.message || err}`, "error");
        return;
      }
      this.shadowRoot.innerHTML = `
        <div style="padding:24px;color:var(--primary-text-color,#333)">
          <h2>Climate</h2>
          <p style="color:var(--error-color,#c00)">Failed to load data. Make sure GTTC is configured.</p>
          <pre></pre>
        </div>`;
      this.shadowRoot.querySelector("pre").textContent = String(err.message || err);
      this._houseBar();
    } finally {
      if (seq === this._loadSeq) this._loading = false;
    }
  }

  // Everything the History tab draws, fetched when the tab is drawn and again
  // once it is five minutes old. A part that fails keeps its last good data,
  // sets _histErr, and is asked for again a minute later.
  _ensureHistory(force) {
    if (!this._hass || !this._diagData) return Promise.resolve();
    if (this._histLoading) return this._histLoading;
    if (!force && Date.now() < (this._histNextAt || 0)) return Promise.resolve();
    this._histNextAt = Date.now() + 300000;
    const ids = this._diagData.entity_ids || {};
    const start = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const end = encodeURIComponent(new Date().toISOString());
    const period = (id, extra) => this._hass.callApi("GET",
      `history/period/${start}?end_time=${end}&filter_entity_id=${id}${extra}`).then(r => r?.[0] || []);
    let failed = false;
    const part = (promise, keep) => promise.then(keep, err => {
      failed = true;
      console.warn("GTTC: history part failed", err);
    });
    this._histLoading = Promise.all([
      part(this._hass.callWS({ type: "gttc/get_runtime_history", days: 400 }), r => { this._runtimeData = r; }),
      part(this._hass.callWS({ type: "gttc/get_action_log", limit: 200 }), r => { this._actionLog = r; }),
      ids.active_zone_temp
        ? part(period(ids.active_zone_temp, "&minimal_response=true&no_attributes=true"), r => { this._historyData = r; }) : null,
      // Attributes stay on: the goal and hvac_action live in them
      ids.climate ? part(period(ids.climate, ""), r => { this._hvacHistory = r; }) : null,
    ]).then(() => {
      this._histErr = failed;
      if (failed) this._histNextAt = Date.now() + 60000;
      this._histLoading = null;
      if (this._charts()) this._repaint();
    });
    return this._histLoading;
  }

  _histEmpty(icon, none) {
    const text = this._histLoading ? "Loading\u2026" : this._histErr ? "History would not load" : none;
    return `<div class="hs-empty">${this._ic(icon)}<span>${text}</span></div>`;
  }

  _getEntriesForDay(day) {
    const s = this._schedule;
    if (!s) return [];
    if (s.active_preset && s.presets[s.active_preset]) {
      const preset = s.presets[s.active_preset];
      return preset.schedule[day] || [];
    }
    if (s.mode === "per_day") {
      return s.per_day[day] || [];
    }
    const isWeekend = ["saturday", "sunday"].includes(day);
    return isWeekend ? s.weekend : s.weekday;
  }

  _render() {
    if (!this._schedule) return;
    const tab = this._activeMainTab;
    const TITLE = { now: "Now", schedule: "Schedule", history: "History", settings: "Settings" };
    // A repaint rebuilds an open sheet: keep its place, and don't slide it in twice.
    const was = this.shadowRoot.querySelector(".sk-sheet");
    const keep = was ? { k: was.dataset.sheet, y: was.scrollTop } : null;
    this._toneCache = null;
    this.shadowRoot.innerHTML = `
      <style>${this._styles()}</style>
      <div class="panel">
        <header class="sk-hd"><div class="sk-sm">Climate</div><h1>${TITLE[tab] || "Now"}</h1></header>

        <div class="content">
          ${tab === "now" ? this._renderNowTab()
            : tab === "schedule" ? this._renderScheduleTab()
            : tab === "history" ? this._renderHistoryTab()
            : this._renderSettingsTab()}
        </div>

        ${tab === "now" ? this._renderRoomSheet() : ""}
        ${this._showPresetModal ? this._renderPresetModal() : ""}
        ${this._showExportModal ? this._renderExportModal() : ""}
        ${this._showImportModal ? this._renderImportModal() : ""}
        ${this._showVacationModal ? this._renderVacationModal() : ""}
        ${this._toast ? this._renderToast() : ""}
      </div>
    `;
    const sheet = this.shadowRoot.querySelector(".sk-sheet");
    if (sheet && keep && keep.k === sheet.dataset.sheet) sheet.scrollTop = keep.y;
    else if (sheet) { sheet.classList.add("in"); sheet.previousElementSibling?.classList.add("in"); }
    this._attachListeners();
    this._houseBar();
    this._openRoom();
    this._nowFrame();
  }

  // ── Schedule mode toggle ──────────────────────────────────────────────────

  _renderScheduleMode() {
    const s = this._schedule;
    if (s.active_preset) return "";
    return `
      <select class="mode-select" id="modeSelect">
        <option value="weekday_weekend" ${s.mode === "weekday_weekend" ? "selected" : ""}>Weekday / Weekend</option>
        <option value="per_day" ${s.mode === "per_day" ? "selected" : ""}>Per Day</option>
      </select>
    `;
  }

  // ── Week overview ─────────────────────────────────────────────────────────

  _groupLabel(days) {
    if (days.length === 7) return "All Days";
    if (days.length === 1) return DAY_LABELS[days[0]];
    const joined = days.join(",");
    if (joined === "monday,tuesday,wednesday,thursday,friday") return "Mon–Fri";
    if (joined === "saturday,sunday") return "Sat–Sun";
    return days.map(d => DAY_LABELS[d]).join(", ");
  }

  // ── Timeline blocks ───────────────────────────────────────────────────────

  // ── Season ────────────────────────────────────────────────────────────────
  // Every schedule entry carries two numbers: target_temp (heating) and
  // cooling_temp. Which one is in force depends on the season, so everything
  // that shows "the" temperature of a block must go through _seasonTemp.

  _season() {
    return this._diagData?.season || this._settingsData?.season || "heating";
  }

  _isCooling() {
    return this._season() === "cooling";
  }

  _isHeatCool() {
    return this._season() === "heat_cool";
  }

  _minGap() {
    return this._diagData?.heat_cool?.min_gap ?? this._settingsData?.heat_cool_min_gap ?? 3;
  }

  // Mirrors _update_heat_cool: both numbers of a block, with the heat end
  // lowered when the block is narrower than the thermostat's minimum gap.
  _seasonBand(entry) {
    if (!entry) return null;
    const high = entry.cooling_temp != null
      ? entry.cooling_temp
      : this._diagData?.cooling_comfort ?? this._settingsData?.cooling_comfort ?? null;
    if (high == null || entry.target_temp == null) return null;
    const gap = this._minGap();
    const low = Math.min(entry.target_temp, Math.round((high - gap) * 10) / 10);
    return { low, high, moved: low < entry.target_temp ? entry.target_temp : null };
  }

  _fmtBand(b) {
    return b ? `${b.low}–${b.high}°` : "—";
  }

  // Mirrors _calculate_desired_temp: cooling uses the entry's cooling_temp,
  // falling back to the global cooling comfort when the entry has none.
  _seasonTemp(entry) {
    if (!entry) return null;
    if (this._isCooling() || this._isHeatCool()) {
      if (entry.cooling_temp != null) return entry.cooling_temp;
      return this._diagData?.cooling_comfort ?? this._settingsData?.cooling_comfort ?? null;
    }
    return entry.target_temp;
  }

  // True when a cooling-season number is the global fallback, not the entry's own.
  _seasonTempIsFallback(entry) {
    return (this._isCooling() || this._isHeatCool()) && entry && entry.cooling_temp == null;
  }

  _fmtTemp(v) {
    return v == null ? "—" : `${v}°`;
  }

  // The wall may sit past temp_min/temp_max by the offset (they bound the goal,
  // not the wall), so only the thermostat's own limits can stop a goal short.
  _wallCap(wall) {
    const { thermostat_min: lo, thermostat_max: hi } = this._diagData || {};
    if (hi != null && wall > hi + 0.25) return hi;
    if (lo != null && wall < lo - 0.25) return lo;
    return null;
  }

  _clampNote(entry) {
    const d = this._diagData;
    const s = this._schedule;
    if (!d || !s || d.zone_offset == null) return null;
    if (entry.zone_id && d.active_zone_id && entry.zone_id !== d.active_zone_id) return null;
    const goal = this._seasonTemp(entry);
    if (goal == null) return null;
    const wall = goal + d.zone_offset;
    const cap = this._wallCap(wall);
    if (cap == null) return null;
    const settles = Math.round((cap - d.zone_offset) * 10) / 10;
    return {
      goal, cap, settles,
      text: `Wall capped at ${cap}° (${wall > cap ? "max" : "min"}); with the ${d.zone_offset > 0 ? "+" : ""}${d.zone_offset}° offset this zone settles near ${settles}°, not ${goal}°.`,
    };
  }

  async _setSeason(season) {
    if (season === this._season()) return;
    try {
      await this._hass.callWS({ type: "gttc/set_season", season });
      if (this._settingsData) this._settingsData = { ...this._settingsData, season };
      await this._loadData();
      this._showToast(season === "cooling"
        ? "Cooling season — thermostat set to Cool."
        : season === "heat_cool"
          ? "Heat·Cool — the thermostat heats below the band and cools above it."
          : "Heating season — thermostat set to Heat.");
    } catch (err) {
      this._showToast(`Season not changed: ${err.message || err}`, "error");
    }
  }

  _getZoneName(zoneId) {
    const s = this._schedule;
    if (!s || !s.zones) return zoneId;
    const zone = s.zones.find(z => z.id === zoneId);
    return zone ? zone.name : zoneId;
  }

  // ── Preset management modal ───────────────────────────────────────────────

  _renderPresetModal() {
    const mode = this._presetModalMode;
    const target = this._presetModalTarget;
    const s = this._schedule;
    let title, body;

    if (mode === "create") {
      title = "New plan";
      body = `
        <div class="form-row">
          <label>Name</label>
          <input type="text" id="presetNameInput" placeholder="e.g. Vacation, Evening Routine" required maxlength="40">
        </div>
      `;
    } else if (mode === "rename") {
      const currentLabel = s.presets[target] ? s.presets[target].label : "";
      title = "Rename plan";
      body = `
        <div class="form-row">
          <label>Name</label>
          <input type="text" id="presetNameInput" value="${esc(currentLabel)}" required maxlength="40">
        </div>
      `;
    } else {
      const label = s.presets[target] ? s.presets[target].label : target;
      title = "Delete plan";
      body = `<p><strong>${esc(label)}</strong> will be gone for good.</p>`;
    }

    return `
      <div class="modal-overlay" id="presetModalOverlay">
        <div class="modal">
          <h3>${title}</h3>
          ${body}
          <div class="form-actions">
            <button type="button" class="btn btn-cancel" id="cancelPresetModal">Cancel</button>
            <button type="button" class="btn ${mode === "delete" ? "btn-danger-fill" : "btn-save"}" id="confirmPresetModal">
              ${mode === "create" ? "Create" : mode === "rename" ? "Rename" : "Delete"}
            </button>
          </div>
        </div>
      </div>
    `;
  }

  // ── Export modal ──────────────────────────────────────────────────────────

  _renderExportModal() {
    return `
      <div class="modal-overlay" id="exportModalOverlay">
        <div class="modal modal-wide">
          <h3>Export</h3>
          <textarea class="export-textarea" id="exportTextarea" aria-label="Schedule data" readonly>${esc(this._exportData)}</textarea>
          <div class="form-actions">
            <button type="button" class="btn btn-cancel" id="cancelExport">Close</button>
            <button type="button" class="btn btn-save" id="copyExport">Copy</button>
          </div>
        </div>
      </div>
    `;
  }

  // ── Import modal ──────────────────────────────────────────────────────────

  _renderImportModal() {
    return `
      <div class="modal-overlay" id="importModalOverlay">
        <div class="modal modal-wide">
          <h3>Import</h3>
          <p class="modal-hint">Plans are added to the ones you have</p>
          <textarea class="export-textarea" id="importTextarea" aria-label="Exported schedule" placeholder="Paste an export"></textarea>
          <div id="importError" class="conflict-warning" style="display:none"></div>
          <div class="form-actions">
            <button type="button" class="btn btn-cancel" id="cancelImport">Cancel</button>
            <button type="button" class="btn btn-save" id="confirmImport">Import</button>
          </div>
        </div>
      </div>
    `;
  }

  // ── Event listeners ───────────────────────────────────────────────────────

  _attachListeners() {
    const root = this.shadowRoot;

    root.querySelectorAll("[data-season-switch]").forEach(btn => {
      btn.addEventListener("click", () => this._setSeason(btn.dataset.seasonSwitch));
    });

    // Now tab
    root.querySelectorAll("[data-auto-toggle]").forEach(chip => {
      chip.addEventListener("click", () => {
        chip.disabled = true;
        this._handleAutomationToggle(chip.dataset.autoToggle, chip.dataset.on !== "1");
      });
    });
    root.querySelectorAll("[data-now-zone]").forEach(btn => {
      btn.addEventListener("click", async () => {
        try {
          await this._hass.callWS({ type: "gttc/set_active_zone", zone_id: btn.dataset.nowZone });
          await this._loadData();
        } catch (err) { this._showToast(`Zone not changed: ${err.message || err}`, "error"); }
      });
    });

    // "Manage in Settings" link
    root.querySelectorAll(".js-window-settings").forEach(btn => btn.addEventListener("click", () => {
      this._activeMainTab = "settings";
      this._setSheet = "windows";
      this._loadSettingsData();
    }));

    // Vacation mode
    this._addClick("setVacationBtn", () => {
      this._showVacationModal = true;
      this._render();
    });
    this._addClick("clearVacationBtn", () => this._clearVacation());
    this._addClick("cancelVacation", () => { this._showVacationModal = false; this._render(); });
    this._addClick("confirmVacation", () => this._saveVacation());
    const vacModalOverlay = root.getElementById("vacationModalOverlay");
    if (vacModalOverlay) {
      vacModalOverlay.addEventListener("click", (e) => {
        if (e.target === vacModalOverlay) { this._showVacationModal = false; this._render(); }
      });
    }

    this._attachSettingsListeners();
    this._attachNowListeners();
    if (this._activeMainTab === "settings") this._attachSettingsSheetListeners();
    if (this._activeMainTab === "schedule") this._attachScheduleTabListeners();
    if (this._charts()) this._attachScrubListeners();
    if (this._activeMainTab === "history") root.querySelectorAll(".hs-pair [data-info]").forEach(b => b.addEventListener("click", () => this._moreInfo(b.dataset.info)));
    root.querySelectorAll("[data-hview]").forEach(b => b.addEventListener("click", () => {
      this._scrubSel = null;
      this._histView = b.dataset.hview;
      this._render();
    }));

    // Timeline block clicks (edit)
    root.querySelectorAll("[data-tl]").forEach(block => {
      block.addEventListener("click", (e) => {
        e.stopPropagation();
        const day = block.dataset.day;
        const idx = parseInt(block.dataset.index);
        const entries = this._getEntriesForDay(day);
        if (entries[idx]) {
          // Today's strip opens the same editor as the Schedule tab, on the
          // block this entry belongs to (a night stored in two halves is one).
          this._activeMainTab = "schedule";
          this._planView = null; this._planModeSel = null; this._planPart = null; this._planDay = null;
          const plan = this._viewPlan();
          const blocks = this._blocksOf(this._planDayList(plan, this._planTarget(plan).rep));
          const bi = blocks.findIndex(b => b.parts.some(p => p.time_start === entries[idx].time_start && p.time_end === entries[idx].time_end));
          if (bi >= 0) this._openBlock(bi); else this._render();
        }
      });
    });

    // Schedule mode selector
    const modeSelect = root.getElementById("modeSelect");
    if (modeSelect) {
      modeSelect.addEventListener("change", () => this._setScheduleMode(modeSelect.value));
    }

    // Cancel override — the header and the banner both carry one, so bind by class
    root.querySelectorAll(".js-cancel-override").forEach(btn => {
      btn.addEventListener("click", (e) => { e.stopPropagation(); this._cancelOverride(); });
    });

    // Undo / Redo
    this._addClick("undoBtn", () => this._undo());
    this._addClick("redoBtn", () => this._redo());

    // Preset management
    this._addClick("createPresetBtn", () => {
      this._presetModalMode = "create";
      this._presetModalTarget = null;
      this._showPresetModal = true;
      this._render();
    });
    this._addClick("deletePresetBtn", () => {
      this._presetModalMode = "delete";
      this._presetModalTarget = this._viewPlan() || this._schedule.active_preset;
      this._showPresetModal = true;
      this._render();
    });
    this._addClick("renamePresetBtn", () => {
      this._presetModalMode = "rename";
      this._presetModalTarget = this._viewPlan() || this._schedule.active_preset;
      this._showPresetModal = true;
      this._render();
    });

    // Export / Import
    this._addClick("exportBtn", () => this._exportSchedule());
    this._addClick("importBtn", () => {
      this._showImportModal = true;
      this._render();
    });

    // Modal overlays — close on background click
    ["presetModalOverlay", "exportModalOverlay", "importModalOverlay"].forEach(id => {
      const el = root.getElementById(id);
      if (el) el.addEventListener("click", (e) => {
        if (e.target === el) this._closeAllModals();
      });
    });

    // Cancel buttons
    this._addClick("cancelPresetModal", () => { this._showPresetModal = false; this._render(); });
    this._addClick("cancelExport", () => { this._showExportModal = false; this._render(); });
    this._addClick("cancelImport", () => { this._showImportModal = false; this._render(); });

    // Confirm buttons
    this._addClick("confirmPresetModal", () => this._executePresetAction());
    this._addClick("copyExport", () => this._copyExportToClipboard());
    this._addClick("confirmImport", () => this._executeImport());
  }

  _addClick(id, handler, stopProp = false) {
    const el = this.shadowRoot.getElementById(id);
    if (el) el.addEventListener("click", (e) => { if (stopProp) e.stopPropagation(); handler(); });
  }

  _closeAllModals() {
    this._repaintPending = false;
    this._showPresetModal = false;
    this._showExportModal = false;
    this._showImportModal = false;
    this._render();
  }

  // ── Preset / mode / override actions ──────────────────────────────────────

  async _setPreset(presetName) {
    try {
      if (presetName) {
        await this._hass.callService("gttc", "set_preset", { preset: presetName });
      } else {
        await this._hass.callWS({ type: "gttc/deactivate_preset" });
      }
      await this._loadData();
      const label = presetName ? (this._schedule?.preset_labels?.[presetName] || presetName) : "Base fallback";
      this._showToast(`Schedule: ${label}`);
    } catch (err) {
      console.error("GTTC: Failed to set preset", err);
      this._showToast(`Preset not changed: ${err.message || err}`, "error");
      await this._loadData();
    }
  }

  async _setScheduleMode(mode) {
    try {
      await this._hass.callWS({ type: "gttc/set_schedule_mode", mode });
      await this._loadData();
    } catch (err) {
      console.error("GTTC: Failed to set schedule mode", err);
      this._showToast(`Mode not changed: ${err.message || err}`, "error");
      await this._loadData();
    }
  }

  async _cancelOverride() {
    try {
      await this._hass.callWS({ type: "gttc/cancel_override" });
      await this._loadData();
    } catch (err) {
      console.error("GTTC: Failed to cancel override", err);
      this._showToast(`Hold not cancelled: ${err.message || err}`, "error");
    }
  }

  // ── Vacation mode actions ─────────────────────────────────────────────────

  async _saveVacation() {
    const root = this.shadowRoot;
    const temp = parseFloat(root.getElementById("vacationTemp")?.value);
    const start = root.getElementById("vacationStart")?.value;
    const end = root.getElementById("vacationEnd")?.value;
    const label = root.getElementById("vacationLabel")?.value.trim() || "Vacation";
    if (!start || !end || isNaN(temp)) { this._showToast("Please fill in all fields.", "error"); return; }
    const { temp_min: min, temp_max: max } = this._schedule;
    if (temp < min || temp > max) { this._showToast(`The setback must be between ${min}° and ${max}°.`, "error"); return; }
    if (new Date(end) <= new Date(start)) { this._showToast("Return date must be after departure.", "error"); return; }
    try {
      await this._hass.callWS({
        type: "gttc/set_vacation",
        setback_temp: temp,
        start_dt: new Date(start + "T00:00:00").toISOString(),
        end_dt: new Date(end + "T23:59:59").toISOString(),
        label,
      });
      this._showVacationModal = false;
      this._showToast(`Vacation mode set — returns ${new Date(end + "T12:00:00").toLocaleDateString()}`);
      await this._loadData();
    } catch (err) {
      this._showToast("Failed to set vacation: " + (err.message || err), "error");
    }
  }

  async _clearVacation() {
    try {
      await this._hass.callWS({ type: "gttc/clear_vacation" });
      this._showToast("Vacation mode cancelled");
      await this._loadData();
    } catch (err) {
      this._showToast("Failed to clear vacation: " + (err.message || err), "error");
    }
  }

  // ── Undo / Redo ───────────────────────────────────────────────────────────

  async _undo() {
    try {
      await this._hass.callWS({ type: "gttc/undo_schedule" });
      await this._loadData();
    } catch (err) {
      if (err.code === "nothing_to_undo") { await this._loadData(); return; }
      console.error("GTTC: Undo failed", err);
      this._showToast(`Undo failed: ${err.message || err}`, "error");
    }
  }

  async _redo() {
    try {
      await this._hass.callWS({ type: "gttc/redo_schedule" });
      await this._loadData();
    } catch (err) {
      if (err.code === "nothing_to_redo") { await this._loadData(); return; }
      console.error("GTTC: Redo failed", err);
      this._showToast(`Redo failed: ${err.message || err}`, "error");
    }
  }

  // ── Custom preset actions ─────────────────────────────────────────────────

  async _executePresetAction() {
    const mode = this._presetModalMode;
    const target = this._presetModalTarget;

    if (mode === "create") {
      const input = this.shadowRoot.getElementById("presetNameInput");
      const label = input ? input.value.trim() : "";
      if (!label) { this._showToast("Please enter a preset name.", "error"); return; }
      try {
        const result = await this._hass.callWS({ type: "gttc/create_custom_preset", label });
        this._showPresetModal = false;
        await this._loadData();
        // A new plan has no blocks. Running it straight away would leave the
        // house with nothing scheduled, so open it to be filled in first.
        this._planView = result.preset_name;
        this._planModeSel = null; this._planPart = null; this._planDay = null;
        this._render();
        this._showToast(`${label} is empty. Add its blocks, then run it.`);
      } catch (err) {
        this._showToast("Failed to create preset: " + (err.message || err), "error");
      }
    } else if (mode === "rename") {
      const input = this.shadowRoot.getElementById("presetNameInput");
      const newLabel = input ? input.value.trim() : "";
      if (!newLabel) { this._showToast("Please enter a name.", "error"); return; }
      try {
        await this._hass.callWS({ type: "gttc/rename_custom_preset", preset_name: target, new_label: newLabel });
        this._showPresetModal = false;
        await this._loadData();
      } catch (err) {
        this._showToast("Failed to rename preset: " + (err.message || err), "error");
      }
    } else if (mode === "delete") {
      try {
        await this._hass.callWS({ type: "gttc/delete_custom_preset", preset_name: target });
        this._showPresetModal = false;
        await this._loadData();
      } catch (err) {
        this._showToast("Failed to delete preset: " + (err.message || err), "error");
      }
    }
  }

  // ── Export / Import ───────────────────────────────────────────────────────

  async _exportSchedule() {
    try {
      const result = await this._hass.callWS({ type: "gttc/export_schedule" });
      this._exportData = JSON.stringify(result.data, null, 2);
      this._showExportModal = true;
      this._render();
    } catch (err) {
      this._showToast("Failed to export: " + (err.message || err), "error");
    }
  }

  _copyExportToClipboard() {
    const textarea = this.shadowRoot.getElementById("exportTextarea");
    if (textarea) {
      textarea.select();
      navigator.clipboard.writeText(textarea.value).then(() => {
        const btn = this.shadowRoot.getElementById("copyExport");
        if (btn) { btn.textContent = "Copied!"; setTimeout(() => { btn.textContent = "Copy to Clipboard"; }, 2000); }
      }).catch(() => {
        // Fallback
        document.execCommand("copy");
      });
    }
  }

  async _executeImport() {
    const textarea = this.shadowRoot.getElementById("importTextarea");
    const errorEl = this.shadowRoot.getElementById("importError");
    if (!textarea) return;

    let data;
    try {
      data = JSON.parse(textarea.value.trim());
    } catch (err) {
      if (errorEl) { errorEl.style.display = "block"; errorEl.textContent = "Invalid JSON. Please check the format."; }
      return;
    }

    try {
      await this._hass.callWS({ type: "gttc/import_schedule", data });
      this._showImportModal = false;
      await this._loadData();
    } catch (err) {
      if (errorEl) { errorEl.style.display = "block"; errorEl.textContent = "Import failed: " + (err.message || err); }
    }
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  _nowPercent() {
    const now = new Date();
    return ((now.getHours() * 60 + now.getMinutes()) / 1440) * 100;
  }

  _renderVacationModal() {
    // The day here, not in UTC, which is already tomorrow in the evening
    const { temp_min: min, temp_max: max } = this._schedule;
    const away = this._diagData?.config?.away_temp ?? "";
    return `
      <div class="modal-overlay" id="vacationModalOverlay">
        <div class="modal">
          <h3>Vacation</h3>
          <div class="form-row">
            <label for="vacationTemp">Hold at (°F)</label>
            <input type="number" id="vacationTemp" min="${min}" max="${max}" step="0.5" value="${away}">
          </div>
          <div class="form-row">
            <label for="vacationStart">Leave</label>
            <input type="date" id="vacationStart" value="${this._dayKey()}">
          </div>
          <div class="form-row">
            <label for="vacationEnd">Back</label>
            <input type="date" id="vacationEnd" value="${this._dayKey(7)}">
          </div>
          <div class="form-row">
            <label for="vacationLabel">Name</label>
            <input type="text" id="vacationLabel" value="Vacation" maxlength="40">
          </div>
          <div class="form-actions">
            <button type="button" class="btn btn-cancel" id="cancelVacation">Cancel</button>
            <button type="button" class="btn btn-save" id="confirmVacation">Start</button>
          </div>
        </div>
      </div>
    `;
  }

  async _handleAutomationToggle(toggleId, enabled) {
    const labels = {
      schedule: "Schedule", windows: "Windows suspend",
    };
    const label = labels[toggleId] || toggleId;
    try {
      switch (toggleId) {
        case "schedule":
          await this._hass.callService("switch", enabled ? "turn_on" : "turn_off", { entity_id: this._entityId("schedule_switch") });
          break;
        case "windows":
          await this._hass.callService("switch", enabled ? "turn_on" : "turn_off", { entity_id: this._entityId("windows_switch") });
          break;
      }
      this._showToast(`${label} ${enabled ? "enabled" : "disabled"}.`);
      await this._loadData();
    } catch (err) {
      this._showToast(`Failed to update: ${err.message || err}`, "error");
      this._render();
    }
  }

  // ── Settings tab ──────────────────────────────────────────────────────────

  async _loadSettingsData() {
    if (this._settingsLoading) return;
    this._settingsLoading = true;
    this._render();
    try {
      this._settingsError = null;
      const [cfg, zonesResult] = await Promise.all([
        this._hass.callWS({ type: "gttc/get_config" }),
        this._hass.callWS({ type: "gttc/list_zones" }),
      ]);
      this._settingsData = {
        ...cfg,
        zones: zonesResult.zones || [],
      };
    } catch (err) {
      this._settingsData = null;
      this._settingsError = err.message || err.code || String(err);
    } finally {
      this._settingsLoading = false;
      this._render();
    }
  }

  // Added to the page directly: a repaint here would wipe whatever is being
  // typed in a form or a modal. _render() prints it too, so it outlives one.
  _showToast(message, type = "success") {
    clearTimeout(this._toastTimer);
    this._toast = { message, type };
    this._dropToast();
    this.shadowRoot.querySelector(".panel")?.insertAdjacentHTML("beforeend", this._renderToast());
    this._toastTimer = setTimeout(() => {
      this._toast = null;
      this._toastTimer = null;
      this._dropToast();
    }, type === "error" ? 6000 : 3000);
  }

  _dropToast() {
    this.shadowRoot.querySelectorAll(".toast").forEach(el => el.remove());
  }

  _renderToast() {
    const { message, type } = this._toast;
    return `<div class="toast toast-${type}" role="status">${esc(message)}</div>`;
  }

  _renderSettingsZonesCard(d) {
    const zones = d.zones || [];
    if (this._editingZoneId) {
      return this._renderZoneForm(zones);
    }
    return `
      <div class="settings-card">
        <div class="settings-card-body">
          ${zones.length === 0
            ? `<div class="settings-hint">No floors yet</div>`
            : `<div class="zone-list">
                ${zones.map(z => `
                  <div class="zone-row ${z.is_active ? "zone-active" : ""}">
                    <div class="zone-info">
                      <div class="zone-name">
                        ${z.is_active ? `<ha-icon icon="mdi:star" class="zone-active-icon"></ha-icon>` : ""}
                        ${esc(z.name)}
                      </div>
                      <div class="zone-meta">
                        ${z.sensor_entities.length} temp sensor${z.sensor_entities.length !== 1 ? "s" : ""}
                        ${z.occupancy_sensor_entities.length > 0
                          ? ` &middot; ${z.occupancy_sensor_entities.length} occupancy`
                          : ""}
                        ${z.current_temp != null ? ` &middot; ${z.current_temp.toFixed(1)}&deg;` : ""}
                        ${z.away_temp != null ? ` &middot; away ${z.away_temp}&deg;` : ""}
                      </div>
                    </div>
                    <div class="zone-actions">
                      ${!z.is_active
                        ? `<button class="btn btn-sm" data-zone-activate="${esc(z.id)}">Use</button>`
                        : ""}
                      <button class="btn btn-sm btn-icon" data-zone-edit="${esc(z.id)}" title="Edit" aria-label="Edit ${esc(z.name)}">
                        <ha-icon icon="mdi:pencil"></ha-icon>
                      </button>
                      <button class="btn btn-sm btn-icon btn-danger" data-zone-delete="${esc(z.id)}" title="Delete" aria-label="Delete ${esc(z.name)}">
                        <ha-icon icon="mdi:delete"></ha-icon>
                      </button>
                    </div>
                  </div>
                `).join("")}
              </div>`}
        </div>
        <div class="settings-card-footer zone-card-footer">
          <button class="btn btn-outline" id="discoverAreasBtn">
            <ha-icon icon="mdi:magnify"></ha-icon> Find areas
          </button>
          <button class="btn btn-primary" id="addZoneBtn">
            <ha-icon icon="mdi:plus"></ha-icon> Add floor
          </button>
        </div>
      </div>
    `;
  }

  _renderZoneForm(zones) {
    const isNew = this._editingZoneId === "new";
    const existing = isNew ? null : zones.find(z => z.id === this._editingZoneId);
    const fd = this._zoneFormData || {};
    const name = fd.name !== undefined ? fd.name : (existing?.name || "");
    const sensors = fd.sensor_entities !== undefined ? fd.sensor_entities : (existing?.sensor_entities || []);
    const occSensors = fd.occupancy_sensor_entities !== undefined
      ? fd.occupancy_sensor_entities
      : (existing?.occupancy_sensor_entities || []);
    const awayTemp = fd.away_temp !== undefined ? fd.away_temp : (existing?.away_temp ?? "");

    return `
      <div class="settings-card">
        <b class="st-ft">${isNew ? "New floor" : esc(existing?.name)}</b>
        <div class="settings-card-body">
          <div class="settings-field">
            <label>Name</label>
            <input type="text" id="zone-form-name" value="${esc(name)}" placeholder="Living Room" />
          </div>
          <div class="settings-field">
            <label>Temperature sensors</label>
            <div class="win-sensor-list">
              ${sensors.length === 0
                ? `<div class="win-empty">None yet</div>`
                : sensors.map(s => `
                    <div class="win-sensor-row">
                      <ha-icon icon="mdi:thermometer"></ha-icon>
                      <span class="win-sensor-id">${esc(s)}</span>
                      <button class="zone-remove-temp-sensor win-remove-btn" data-sensor="${esc(s)}" title="Remove">
                        <ha-icon icon="mdi:close"></ha-icon>
                      </button>
                    </div>
                  `).join("")}
            </div>
            <div class="win-add-row">
              <input type="text" id="zone-temp-sensor-input" class="win-input" list="dl-temp-sensors" value="${esc(fd.temp_input)}"
                placeholder="sensor.living_room_temp" spellcheck="false" autocomplete="off" />
              <button class="btn btn-sm" id="zone-add-temp-sensor">Add</button>
            </div>
          </div>
          <div class="settings-field">
            <label>Occupancy sensors</label>
            <div class="win-sensor-list">
              ${occSensors.length === 0
                ? `<div class="win-empty">None yet</div>`
                : occSensors.map(s => `
                    <div class="win-sensor-row">
                      <ha-icon icon="mdi:motion-sensor"></ha-icon>
                      <span class="win-sensor-id">${esc(s)}</span>
                      <button class="zone-remove-occ-sensor win-remove-btn" data-sensor="${esc(s)}" title="Remove">
                        <ha-icon icon="mdi:close"></ha-icon>
                      </button>
                    </div>
                  `).join("")}
            </div>
            <div class="win-add-row">
              <input type="text" id="zone-occ-sensor-input" class="win-input" list="dl-occ-sensors" value="${esc(fd.occ_input)}"
                placeholder="binary_sensor.living_room_motion" spellcheck="false" autocomplete="off" />
              <button class="btn btn-sm" id="zone-add-occ-sensor">Add</button>
            </div>
          </div>
          <div class="settings-field">
            <label>Away heat</label>
            <input type="number" id="zone-form-away-temp" value="${esc(awayTemp)}"
              min="32" max="100" step="0.5" placeholder="Same as house" />
          </div>
        </div>
        <div class="settings-card-footer">
          <button class="btn btn-outline" id="cancelZoneBtn">Cancel</button>
          <button class="btn btn-primary" id="saveZoneBtn">${isNew ? "Add floor" : "Save"}</button>
        </div>
      </div>
    `;
  }

  _attachSettingsListeners() {
    const root = this.shadowRoot;
    this._addClick("settingsRetryBtn", () => this._loadSettingsData());

    root.querySelectorAll("[data-set-section]").forEach(btn => btn.addEventListener("click", () => {
      this._settingsSection = btn.dataset.setSection;
      this._editingZoneId = null;
      this._zoneFormData = null;
      this._render();
    }));

    root.querySelectorAll("[data-cfg]").forEach(el => {
      el.addEventListener(el.dataset.kind === "bool" ? "change" : "input", () => this._onCfgInput(el));
      if (el.tagName === "SELECT") el.addEventListener("change", () => this._onCfgInput(el));
    });

    this._addClick("saveAllBtn", () => this._saveSettings());
    this._addClick("discardAllBtn", () => { this._draft = {}; this._render(); });

    this._attachRoomSettingsListeners();

    // ── Windows (immediate) ────────────────────────────────────────────────
    this._addClick("winAddBtn", async () => {
      const input = root.getElementById("winSensorInput");
      const entityId = input ? input.value.trim() : "";
      if (!entityId) return;
      if (!this._hass.states[entityId]) { this._showToast(`${entityId} does not exist in Home Assistant.`, "error"); return; }
      try {
        await this._hass.callWS({ type: "gttc/add_window_sensor", entity_id: entityId });
        await this._loadSettingsData();
        this._showToast("Sensor added.");
      } catch (err) { this._showToast(err.message || "Failed to add sensor.", "error"); }
    });
    root.querySelectorAll("[data-window-sensor]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const entityId = btn.dataset.windowSensor;
        try {
          await this._hass.callWS({ type: "gttc/remove_window_sensor", entity_id: entityId });
          await this._loadSettingsData();
          this._showToast("Sensor removed.");
        } catch (err) { this._showToast(err.message || "Failed to remove sensor.", "error"); }
      });
    });
    const winChk = root.getElementById("winManualChk");
    if (winChk) {
      winChk.addEventListener("change", async () => {
        try {
          await this._hass.callService("switch", winChk.checked ? "turn_on" : "turn_off", {
            entity_id: this._entityId("windows_switch"),
          });
          this._settingsData = { ...this._settingsData, windows_open_override: winChk.checked };
          this._showToast(winChk.checked ? "HVAC paused." : "HVAC resumed.");
        } catch (err) {
          winChk.checked = !winChk.checked;
          this._showToast(err.message || "Failed.", "error");
        }
      });
    }

    this._attachZoneListeners();
  }

  _syncZoneFormFromDOM() {
    const root = this.shadowRoot;
    const zones = this._settingsData?.zones || [];
    const existing = this._editingZoneId === "new" ? null : zones.find(z => z.id === this._editingZoneId);
    if (!this._zoneFormData) {
      this._zoneFormData = {
        sensor_entities: [...(existing?.sensor_entities || [])],
        occupancy_sensor_entities: [...(existing?.occupancy_sensor_entities || [])],
      };
    }
    const nameEl = root.getElementById("zone-form-name");
    if (nameEl) this._zoneFormData.name = nameEl.value;
    const awayEl = root.getElementById("zone-form-away-temp");
    if (awayEl) this._zoneFormData.away_temp = awayEl.value;
    // Half-typed in the other box: adding one sensor must not clear it
    this._zoneFormData.temp_input = root.getElementById("zone-temp-sensor-input")?.value;
    this._zoneFormData.occ_input = root.getElementById("zone-occ-sensor-input")?.value;
  }

  // ── Schedule tab ──────────────────────────────────────────────────────────
  // Plans as cards; the viewed plan's day drawn from 6 AM, so a night is one
  // block instead of two halves split at midnight; one number per block; and
  // an editor that writes a whole day group as ONE undo step
  // (gttc/set_day_entries). The list is per calendar day and read circularly,
  // which is how _find_entry_for_time reads it: "19:00 → 06:00" on Monday is
  // Monday's evening AND Monday's early morning.

  _planKeys() {
    const s = this._schedule;
    const keys = Object.keys(s.presets || {});
    // The base lists only run when no plan is picked, so they are a plan of
    // their own only then. Otherwise they are a decoy that never runs.
    return s.active_preset ? keys : [...keys, ""];
  }

  _planLabel(k) {
    const s = this._schedule;
    return k ? (s.preset_labels?.[k] || s.presets?.[k]?.label || k) : "Base schedule";
  }

  _viewPlan() {
    const keys = this._planKeys();
    if (this._planView != null && keys.includes(this._planView)) return this._planView;
    return this._schedule.active_preset || "";
  }

  _planDayList(plan, day) {
    const s = this._schedule;
    if (plan) return s.presets?.[plan]?.schedule?.[day] || [];
    if (s.mode === "per_day") return s.per_day?.[day] || [];
    return ["saturday", "sunday"].includes(day) ? (s.weekend || []) : (s.weekday || []);
  }

  _planSig(plan, day) {
    return JSON.stringify(this._planDayList(plan, day)
      .map(e => [e.time_start, e.time_end, e.target_temp, e.cooling_temp ?? null, e.away_temp ?? null, e.zone_id || null])
      .sort());
  }

  // How the plan's days actually group: identical all week, weekdays vs
  // weekends, or each day its own.
  _planShape(plan) {
    const sig = DAYS_ORDERED.map(d => this._planSig(plan, d));
    if (sig.every(x => x === sig[0])) return "all";
    const wd = sig.slice(0, 5), we = sig.slice(5);
    if (wd.every(x => x === wd[0]) && we.every(x => x === we[0])) return "split";
    return "each";
  }

  _todayKey() {
    const g = new Date().getDay();
    return DAYS_ORDERED[g === 0 ? 6 : g - 1];
  }

  _planMode(plan) {
    const canEach = !!plan || this._schedule.mode === "per_day";
    const m = this._planModeSel || this._planShape(plan);
    return m === "each" && !canEach ? "split" : m;
  }

  // The days an edit writes to, and the day whose list stands for them.
  _planTarget(plan) {
    const mode = this._planMode(plan);
    const today = this._todayKey();
    if (mode === "all") return { days: [...DAYS_ORDERED], rep: today };
    if (mode === "split") {
      const part = this._planPart || (["saturday", "sunday"].includes(today) ? "weekend" : "weekdays");
      const days = part === "weekend" ? ["saturday", "sunday"] : DAYS_ORDERED.slice(0, 5);
      return { days, rep: days.includes(today) ? today : days[0], part };
    }
    const day = this._planDay || today;
    return { days: [day], rep: day };
  }

  // "17:59" runs through the end of that minute (v2.5.0), so it ends at :00.
  _endMin(t) {
    const m = timeToMinutes(t);
    return /:59$/.test(t) ? m + 1 : m;
  }

  _span(e) {
    const a = timeToMinutes(e.time_start);
    const b = this._endMin(e.time_end);
    return { a, len: b > a ? b - a : b < a ? b + 1440 - a : 0 };
  }

  _entryKey(e) {
    return JSON.stringify([e.target_temp, e.cooling_temp ?? null, e.away_temp ?? null, e.zone_id || null]);
  }

  // Entries → blocks. Touching entries with the same settings merge, which is
  // what turns a night stored as 20:00–23:59 + 00:00–05:59 back into one.
  _blocksOf(list) {
    let blocks = list.map(e => ({ ...this._span(e), key: this._entryKey(e), parts: [e] }))
      .filter(b => b.len > 0);
    for (let guard = 0; guard < 8; guard++) {
      let merged = false;
      for (const x of blocks) {
        const y = blocks.find(o => o !== x && o.key === x.key && o.a === (x.a + x.len) % 1440);
        if (y && x.len + y.len <= 1440) {
          x.len += y.len; x.parts = [...x.parts, ...y.parts];
          blocks = blocks.filter(o => o !== y); merged = true; break;
        }
      }
      if (!merged) break;
    }
    const ax = m => (m - 360 + 1440) % 1440;
    return blocks.sort((p, q) => ax(p.a) - ax(q.a)).map(b => ({ ...b, e: b.parts[0], name: this._blockName(b) }));
  }

  _blockName(b) {
    if (b.len >= 1439) return "All day";
    const s = b.a, e = b.a + b.len;
    if (e > 1440 || s < 300) return "Overnight";
    if (s <= 720 && e > 720) return "Day";
    if (s < 720) return "Morning";
    if (s < 1020) return "Afternoon";
    return "Evening";
  }

  _gapsOf(list) {
    const cov = new Array(1440).fill(false);
    list.forEach(e => { const { a, len } = this._span(e); for (let k = 0; k < len; k++) cov[(a + k) % 1440] = true; });
    if (!cov.some(Boolean)) return [];
    const gaps = [];
    for (let k = 0; k < 1440;) {
      const m = (360 + k) % 1440;
      if (cov[m]) { k++; continue; }
      let n = 0;
      while (k + n < 1440 && !cov[(360 + k + n) % 1440]) n++;
      if (n > 1) gaps.push([m, (m + n) % 1440]);
      k += n;
    }
    return gaps;
  }

  _clock(m) {
    m = ((m % 1440) + 1440) % 1440;
    const h = Math.floor(m / 60), mm = m % 60;
    const h12 = h % 12 === 0 ? 12 : h % 12;
    return `${h12}:${String(mm).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  }

  _hhmm(m) {
    m = ((m % 1440) + 1440) % 1440;
    return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  }

  _blockRange(b) {
    if (b.len >= 1439) return "all day";
    return `${this._clock(b.a)} → ${this._clock(b.a + b.len)}`;
  }

  // Paint a day's minutes: the list minus `remove`, then `add` on top, read
  // back as entries. Overlaps resolve to the newest block, so moving a block
  // over its neighbour trims the neighbour instead of leaving two answers.
  _paintDay(list, remove, add) {
    const slot = new Array(1440).fill(null);
    const gone = e => remove.some(p => p.time_start === e.time_start && p.time_end === e.time_end);
    list.forEach(e => {
      if (gone(e)) return;
      const { a, len } = this._span(e);
      for (let k = 0; k < len; k++) slot[(a + k) % 1440] = e;
    });
    if (add) for (let k = 0; k < add.len; k++) slot[(add.a + k) % 1440] = add.e;
    let start = slot.findIndex((v, i) => v !== slot[(i + 1439) % 1440]);
    const out = [];
    const emit = (e, a, len) => {
      if (!e) return;
      const end = a + len;
      out.push({
        time_start: this._hhmm(a),
        time_end: len >= 1440 ? "23:59" : end === 1440 ? "23:59" : this._hhmm(end),
        target_temp: e.target_temp,
        cooling_temp: e.cooling_temp ?? null,
        away_temp: e.away_temp ?? null,
        zone_id: e.zone_id || null,
      });
    };
    if (start < 0) { emit(slot[0], 0, 1440); return out; }
    let runStart = start, cur = slot[start];
    for (let k = 1; k <= 1440; k++) {
      const m = (start + k) % 1440;
      if (k === 1440 || slot[m] !== cur) {
        emit(cur, runStart, (k + start - runStart + 1440) % 1440 || 1440);
        runStart = m; cur = slot[m];
      }
    }
    return out.sort((p, q) => p.time_start.localeCompare(q.time_start));
  }

  _coolOf(e) {
    return e.cooling_temp != null ? e.cooling_temp : (this._diagData?.cooling_comfort ?? this._settingsData?.cooling_comfort ?? null);
  }

  // One number when heat and cool agree (or cool is unset); both otherwise.

  // The number the block holds in the season the house is in.

  _planIssues(plan) {
    const out = [];
    const label = this._planLabel(plan);
    const seen = new Set();
    DAYS_ORDERED.forEach(day => {
      const list = this._planDayList(plan, day);
      const sig = this._planSig(plan, day);
      if (seen.has(sig)) return;
      seen.add(sig);
      const days = DAYS_ORDERED.filter(d => this._planSig(plan, d) === sig);
      const when = days.length === 7 ? "" : ` on ${this._groupLabel(days)}`;
      if (!list.length) { out.push({ plan, gap: true, text: `<b>${esc(label)} has nothing scheduled${when}.</b> GTTC keeps the last goal then.` }); return; }
      this._gapsOf(list).forEach(([a, b]) => out.push({ plan, gap: true,
        text: `<b>${esc(label)} has nothing scheduled ${this._clock(a)}–${this._clock(b)}${when}.</b> GTTC keeps the last goal${this._isCooling() || this._isHeatCool() ? " (or the cool default)" : ""} until the next block.` }));
      if (list.some(e => !e.zone_id)) out.push({ plan,
        text: `<b>${esc(label)} has blocks that don't say which room counts${when}.</b> They keep measuring whichever room the last block picked.` });
    });
    return out;
  }

  _miniBar(blocks) {
    const ax = m => ((m - 360 + 1440) % 1440) / 1440 * 100;
    const cool = this._isCooling();
    return blocks.map(b => {
      const col = this._tone(this._seasonTemp(b.e), cool);
      const l = ax(b.a), w = b.len / 14.4;
      return (l + w > 100.01 ? [[l, 100 - l], [0, w - (100 - l)]] : [[l, w]])
        .map(([x, n]) => `<i style="left:${x}%;width:${n}%;background:${col}"></i>`).join("");
    }).join("");
  }

  // ── Block editor ──────────────────────────────────────────────────────────

  _openBlock(idx) {
    const plan = this._viewPlan();
    const tgt = this._planTarget(plan);
    const list = this._planDayList(plan, tgt.rep);
    const blocks = this._blocksOf(list);
    const zones = this._schedule.zones || [];
    const activeZone = this._diagData?.zones?.find(z => z.is_active)?.id || zones[0]?.id || "";
    let parts = [], draft;
    if (idx == null) {
      // A new block fills the first gap if there is one, otherwise 6–10 PM.
      const g = this._gapsOf(list)[0];
      const a = g ? g[0] : 1080, b = g ? g[1] : 1320;
      const ref = blocks[0]?.e;
      draft = { start: this._hhmm(a), end: this._hhmm(b), temp: ref?.target_temp ?? 70, cool: ref?.cooling_temp ?? ref?.target_temp ?? 72,
        split: false, zone: ref?.zone_id || activeZone, away: null, name: "New block" };
    } else {
      const b = blocks[idx];
      if (!b) return;
      parts = b.parts;
      const split = b.e.cooling_temp != null && b.e.cooling_temp !== b.e.target_temp;
      draft = { start: this._hhmm(b.a), end: this._hhmm(b.a + b.len), temp: b.e.target_temp,
        cool: b.e.cooling_temp ?? b.e.target_temp, tempWas: b.e.target_temp, split, zone: b.e.zone_id || "", away: b.e.away_temp ?? null,
        name: b.name, coolWasDefault: b.e.cooling_temp == null };
    }
    const ob = idx == null ? null : blocks[idx];
    this._blk = { plan, days: [...tgt.days], rep: tgt.rep, parts, draft, isNew: idx == null,
      orig: ob ? { a: ob.a, len: ob.len } : null,
      pv: this._isHeatCool() ? "heat_cool" : this._isCooling() ? "cooling" : "heating", armDelete: false };
    this._render();
  }

  _blkSpan() {
    const d = this._blk.draft;
    const a = timeToMinutes(d.start), e = timeToMinutes(d.end);
    return { a, len: e > a ? e - a : e < a ? e + 1440 - a : 1440 };
  }

  _blkEntry() {
    const d = this._blk.draft;
    // A block with no cool goal uses the backup one; moving its times must not
    // quietly give it the heat number instead.
    const cool = d.split ? d.cool : d.coolWasDefault && d.temp === d.tempWas ? null : d.temp;
    return { target_temp: d.temp, cooling_temp: cool, away_temp: d.away, zone_id: d.zone || null };
  }

  async _saveBlock(remove) {
    const B = this._blk;
    if (!B) return;
    if (!B.days.length || this._saving) return;
    this._saving = true;
    const add = remove ? null : { ...this._blkSpan(), e: this._blkEntry() };
    // Each chosen day is painted on its OWN list: a day picked in the drawer
    // that is not in the group being edited keeps its other blocks. The block
    // being edited is found there by its span; days that end up identical are
    // written together.
    const repSig = this._planSig(B.plan, B.rep);
    const groups = new Map();
    B.days.forEach(day => {
      const list = this._planDayList(B.plan, day);
      let parts = B.parts;
      if (this._planSig(B.plan, day) !== repSig) {
        const m = B.orig && this._blocksOf(list).find(b => b.a === B.orig.a && b.len === B.orig.len);
        parts = m ? m.parts : [];
      }
      const entries = this._paintDay(list, parts, add);
      const k = JSON.stringify(entries);
      if (!groups.has(k)) groups.set(k, { days: [], entries });
      groups.get(k).days.push(day);
    });
    try {
      // One call however many groups: it saves whole or not at all, and is one undo
      const gs = [...groups.values()];
      const msg = { type: "gttc/set_day_entries", ...(gs.length === 1 ? gs[0] : { groups: gs }) };
      if (B.plan) msg.preset = B.plan;
      await this._hass.callWS(msg);
      this._blk = null;
      await this._loadData();
      this._showToast(remove ? "Block deleted." : `Saved to ${this._planLabel(B.plan)}.`);
    } catch (err) {
      this._showToast(`Not saved: ${err.message || err}`, "error");
    } finally { this._saving = false; }
  }

  _reasonLabel(reason) {
    return ({
      schedule: "Schedule", manual_override: "Override", physical_override: "Thermostat hold",
      vacation: "Vacation", occupancy_away: "Nobody home", precondition: "Pre-conditioning",
      tou_adjustment: "Peak-rate adjustment", heat_pump_step: "Heat pump step",
      fan_precool: "Fan pre-cool", window_open: "Windows open", fallback: "Fallback",
      cool_lockout: "AC locked out", warm_zone: "Warm zone", overheat: "Overheat — AC on",
    })[reason] || reason;
  }

  _cfg(key) {
    return Object.prototype.hasOwnProperty.call(this._draft, key) ? this._draft[key] : this._settingsData?.[key];
  }

  _isDirty(key) {
    return Object.prototype.hasOwnProperty.call(this._draft, key);
  }

  _row(key, label, hint, control, opts = {}) {
    const off = opts.depends && !this._cfg(opts.depends);
    return `
      <div class="set-row ${this._isDirty(key) ? "set-row-dirty" : ""} ${off ? "set-row-off" : ""}"
           data-row="${key}" ${opts.depends ? `data-depends="${opts.depends}"` : ""}>
        <div class="set-text">
          <label for="cfg-${key}">${label}</label>
          ${hint ? `<div class="settings-hint">${hint}</div>` : ""}
        </div>
        <div class="set-control">${control}</div>
      </div>`;
  }

  _numField(key, label, hint, { min, max, step = 0.5, unit = "°F", depends } = {}) {
    const v = this._cfg(key);
    const off = depends && !this._cfg(depends);
    return this._row(key, label, hint, `
      <input type="number" class="set-num" id="cfg-${key}" data-cfg="${key}" data-kind="num"
             value="${v ?? ""}" min="${min}" max="${max}" step="${step}" ${off ? "disabled" : ""}>
      <span class="set-unit">${unit}</span>`, { depends });
  }

  _rangeField(key, label, hint, { min, max, step = 1, suffix = "", depends } = {}) {
    const v = this._cfg(key);
    const off = depends && !this._cfg(depends);
    return this._row(key, label, hint, `
      <input type="range" class="set-range" id="cfg-${key}" data-cfg="${key}" data-kind="num" data-suffix="${suffix}"
             value="${v ?? min}" min="${min}" max="${max}" step="${step}" ${off ? "disabled" : ""}>
      <output class="set-out" id="cfg-${key}-out">${v == null ? "not set" : `${v}${suffix}`}</output>`, { depends });
  }

  _boolField(key, label, hint) {
    return this._row(key, label, hint, `
      <label class="toggle-switch">
        <input type="checkbox" id="cfg-${key}" data-cfg="${key}" data-kind="bool" ${this._cfg(key) ? "checked" : ""}>
        <span class="toggle-slider"></span>
      </label>`);
  }

  _entityReading(entityId) {
    if (!entityId) return "";
    const st = this._hass?.states?.[entityId];
    if (!st) return `<span class="ent-missing">not found</span>`;
    const unit = st.attributes?.unit_of_measurement || "";
    return esc(`${st.attributes?.friendly_name || entityId} · ${st.state}${unit}`);
  }

  _entityOptions(domain, deviceClasses) {
    const states = this._hass?.states || {};
    return Object.keys(states)
      .filter(id => id.startsWith(domain + ".") && (!deviceClasses || deviceClasses.includes(states[id].attributes?.device_class)))
      .sort()
      .map(id => `<option value="${id}">${esc(states[id].attributes?.friendly_name)}</option>`)
      .join("");
  }

  _renderEntityDatalists() {
    return `
      <datalist id="dl-temp-sensors">${this._entityOptions("sensor", ["temperature"])}</datalist>
      <datalist id="dl-hum-sensors">${this._entityOptions("sensor", ["humidity"])}</datalist>
      <datalist id="dl-window-sensors">${this._entityOptions("binary_sensor", ["window", "door", "opening", "garage_door"])}</datalist>
      <datalist id="dl-occ-sensors">${this._entityOptions("binary_sensor", ["occupancy", "motion", "presence"])}</datalist>
    `;
  }

  _saveBarText() {
    const keys = Object.keys(this._draft);
    const where = this._settingsSections().filter(x => x.keys.some(k => keys.includes(k))).map(x => x.label);
    return `${keys.length} unsaved change${keys.length !== 1 ? "s" : ""}${where.length ? ` · ${where.join(", ")}` : ""}`;
  }

  _settingsClampWarning(key, label) {
    const off = this._diagData?.zone_offset;
    const v = this._cfg(key);
    if (off == null || v == null || isNaN(v)) return "";
    const wall = v + off;
    const cap = this._wallCap(wall);
    if (cap == null) return "";
    const settles = Math.round((cap - off) * 10) / 10;
    return `<div class="set-warn">⚠ ${label} ${v}° needs ${wall.toFixed(1)}° at the wall (offset ${off > 0 ? "+" : ""}${off}°),
      but the wall is capped at ${cap}°. ${esc(this._diagData.active_zone_name || "The active zone")} will settle near ${settles}°.</div>`;
  }

  _renderSettings_windows() {
    const d = this._settingsData;
    const sensors = d.window_sensors || [];
    return `
      <div class="set-row">
        <div class="set-text">
          <label for="winManualChk">Pause now</label>
          <div class="settings-hint">Off until you switch it back</div>
        </div>
        <div class="set-control">
          <label class="toggle-switch">
            <input type="checkbox" id="winManualChk" ${d.windows_open_override ? "checked" : ""}>
            <span class="toggle-slider"></span>
          </label>
        </div>
      </div>
      <div class="set-row set-row-stack">
        <div class="set-text">
          <label for="winSensorInput">Sensors</label>
          <div class="settings-hint">Any one open pauses heat and AC</div>
        </div>
        <div class="win-sensor-list">
          ${sensors.length === 0 ? `<div class="win-empty">None yet</div>` : sensors.map(id => `
            <div class="win-sensor-row">
              <ha-icon icon="mdi:window-closed"></ha-icon>
              <span class="win-sensor-id">${this._entityReading(id) || esc(id)}</span>
              <button class="win-remove-btn" data-window-sensor="${esc(id)}" title="Remove" aria-label="Remove ${esc(id)}">
                <ha-icon icon="mdi:close"></ha-icon>
              </button>
            </div>`).join("")}
        </div>
        <div class="win-add-row">
          <input class="win-input" id="winSensorInput" type="text" list="dl-window-sensors"
                 placeholder="binary_sensor.bedroom_window" spellcheck="false" autocomplete="off">
          <button class="btn btn-sm" id="winAddBtn">Add</button>
        </div>
      </div>
    `;
  }

  _onCfgInput(el) {
    const key = el.dataset.cfg;
    const kind = el.dataset.kind;
    let v;
    if (kind === "bool") v = el.checked;
    else if (kind === "num") v = el.value === "" ? NaN : parseFloat(el.value);
    else v = el.value.trim();
    const orig = this._settingsData?.[key];
    // A missing number is not a zero: blank matches missing, a typed 0 does not
    const same = kind === "num"
      ? (orig == null ? Number.isNaN(v) : Number(orig) === v)
      : orig === v || (orig == null && v === "");
    if (same) delete this._draft[key];
    else this._draft[key] = v;

    const root = this.shadowRoot;
    const out = root.getElementById(`cfg-${key}-out`);
    if (out) out.textContent = `${el.value}${el.dataset.suffix || ""}`;
    const row = root.querySelector(`[data-row="${key}"]`);
    if (row) row.classList.toggle("set-row-dirty", !same);
    if (kind === "bool") {
      root.querySelectorAll(`[data-depends="${key}"]`).forEach(r => {
        r.classList.toggle("set-row-off", !v);
        r.querySelectorAll("input, select").forEach(i => { i.disabled = !v; });
      });
    }
    if (kind === "entity") {
      const r = root.getElementById(`cfg-${key}-state`);
      if (r) r.innerHTML = this._entityReading(v);
    }
    this._updateSaveBar();
  }

  _updateSaveBar() {
    const root = this.shadowRoot;
    const n = Object.keys(this._draft).length;
    const bar = root.getElementById("saveBar");
    if (bar) bar.hidden = n === 0;
    const text = root.getElementById("saveBarText");
    if (text) text.textContent = this._saveBarText();
    for (const x of this._settingsSections()) {
      const dot = root.querySelector(`[data-dirty-for="${x.id}"]`);
      if (dot) dot.hidden = !x.keys.some(k => this._isDirty(k));
    }
    this._houseBar();
  }

  async _saveSettings() {
    if (this._saving) return;
    const draft = { ...this._draft };
    const bad = Object.entries(draft).filter(([, v]) => typeof v === "number" && isNaN(v)).map(([k]) => k);
    if (bad.length) { this._showToast(`Fill in: ${bad.join(", ").replace(/_/g, " ")}`, "error"); return; }
    const min = this._cfg("temp_min"), max = this._cfg("temp_max"), away = this._cfg("away_temp");
    if (min >= max) { this._showToast("Minimum must be below maximum.", "error"); return; }
    if (away < min || away > max) { this._showToast(`Heating away (${away}°) must sit between ${min}° and ${max}°.`, "error"); return; }
    this._saving = true;
    try {
      await this._hass.callWS({ type: "gttc/set_config", ...draft });
      this._settingsData = { ...this._settingsData, ...draft };
      this._draft = {};
      this._setSheet = null;
      await this._loadData();
      this._showToast(`Saved ${Object.keys(draft).length} setting${Object.keys(draft).length !== 1 ? "s" : ""}.`);
    } catch (err) {
      this._showToast(`Not saved: ${err.message || err}`, "error");
    } finally { this._saving = false; }
  }

  _attachZoneListeners() {
    const root = this.shadowRoot;

    // ── Zones section ──────────────────────────────────────────────────────
    this._addClick("addZoneBtn", () => {
      this._editingZoneId = "new";
      this._zoneFormData = { name: "", sensor_entities: [], occupancy_sensor_entities: [], away_temp: "" };
      this._render();
    });

    this._addClick("discoverAreasBtn", async () => {
      if (this._discovering) return;
      this._discovering = true;
      let added = 0;
      try {
        const result = await this._hass.callWS({ type: "gttc/list_zones", include_areas: true });
        const areas = result.areas || [];
        if (areas.length === 0) {
          this._showToast("No HA areas found with temperature sensors.", "error");
          return;
        }
        const existingAreaIds = new Set((this._settingsData?.zones || []).map(z => z.area_id).filter(Boolean));
        for (const area of areas) {
          if (existingAreaIds.has(area.area_id)) continue;
          await this._hass.callWS({
            type: "gttc/save_zone",
            name: area.name,
            sensor_entities: area.temp_sensors,
            occupancy_sensor_entities: area.occupancy_sensors,
            area_id: area.area_id,
            floor_id: area.floor_id || null,
          });
          added++;
        }
        if (added > 0) {
          await this._loadSettingsData();
          this._showToast(`${added} zone${added !== 1 ? "s" : ""} discovered and added.`);
        } else {
          this._showToast("All discovered areas are already configured as zones.");
        }
      } catch (err) {
        if (added) await this._loadSettingsData(); // show the ones that did save
        this._showToast(`${added ? `Added ${added}, then stopped: ` : ""}${err.message || "Failed to discover areas."}`, "error");
      } finally { this._discovering = false; }
    });

    root.querySelectorAll("[data-zone-edit]").forEach(btn => {
      btn.addEventListener("click", () => {
        this._editingZoneId = btn.dataset.zoneEdit;
        this._zoneFormData = null;
        this._render();
      });
    });

    root.querySelectorAll("[data-zone-delete]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const zoneId = btn.dataset.zoneDelete;
        const zone = (this._settingsData?.zones || []).find(z => z.id === zoneId);
        if (!confirm(`Delete zone "${zone?.name || zoneId}"?`)) return;
        try {
          await this._hass.callWS({ type: "gttc/delete_zone", zone_id: zoneId });
          await this._loadSettingsData();
          this._showToast("Zone deleted.");
        } catch (err) { this._showToast(err.message || "Failed to delete zone.", "error"); }
      });
    });

    root.querySelectorAll("[data-zone-activate]").forEach(btn => {
      btn.addEventListener("click", async () => {
        const zoneId = btn.dataset.zoneActivate;
        try {
          await this._hass.callWS({ type: "gttc/set_active_zone", zone_id: zoneId });
          if (this._settingsData?.zones) {
            this._settingsData = {
              ...this._settingsData,
              zones: this._settingsData.zones.map(z => ({ ...z, is_active: z.id === zoneId })),
            };
          }
          this._render();
          this._showToast("Active zone updated.");
        } catch (err) { this._showToast(err.message || "Failed.", "error"); }
      });
    });

    // Zone form interactions
    this._addClick("cancelZoneBtn", () => {
      this._editingZoneId = null;
      this._zoneFormData = null;
      this._render();
    });

    this._addClick("zone-add-temp-sensor", () => {
      const input = root.getElementById("zone-temp-sensor-input");
      const val = input?.value.trim();
      if (!val) return;
      if (!this._hass.states[val]) { this._showToast(`${val} does not exist in Home Assistant.`, "error"); return; }
      this._syncZoneFormFromDOM();
      this._zoneFormData.temp_input = "";
      if (!this._zoneFormData.sensor_entities.includes(val)) {
        this._zoneFormData.sensor_entities = [...this._zoneFormData.sensor_entities, val];
      }
      this._render();
    });

    root.querySelectorAll(".zone-remove-temp-sensor").forEach(btn => {
      btn.addEventListener("click", () => {
        this._syncZoneFormFromDOM();
        this._zoneFormData.sensor_entities = this._zoneFormData.sensor_entities.filter(
          s => s !== btn.dataset.sensor
        );
        this._render();
      });
    });

    this._addClick("zone-add-occ-sensor", () => {
      const input = root.getElementById("zone-occ-sensor-input");
      const val = input?.value.trim();
      if (!val) return;
      if (!this._hass.states[val]) { this._showToast(`${val} does not exist in Home Assistant.`, "error"); return; }
      this._syncZoneFormFromDOM();
      this._zoneFormData.occ_input = "";
      if (!this._zoneFormData.occupancy_sensor_entities.includes(val)) {
        this._zoneFormData.occupancy_sensor_entities = [...this._zoneFormData.occupancy_sensor_entities, val];
      }
      this._render();
    });

    root.querySelectorAll(".zone-remove-occ-sensor").forEach(btn => {
      btn.addEventListener("click", () => {
        this._syncZoneFormFromDOM();
        this._zoneFormData.occupancy_sensor_entities = this._zoneFormData.occupancy_sensor_entities.filter(
          s => s !== btn.dataset.sensor
        );
        this._render();
      });
    });

    this._addClick("saveZoneBtn", async () => {
      this._syncZoneFormFromDOM();
      const name = this._zoneFormData?.name?.trim();
      if (!name) { this._showToast("Zone name is required.", "error"); return; }
      const awayTempStr = this._zoneFormData?.away_temp;
      const awayTemp = awayTempStr !== "" && awayTempStr != null ? parseFloat(awayTempStr) : null;
      const payload = {
        type: "gttc/save_zone",
        name,
        sensor_entities: this._zoneFormData?.sensor_entities || [],
        occupancy_sensor_entities: this._zoneFormData?.occupancy_sensor_entities || [],
        away_temp: (awayTemp != null && !isNaN(awayTemp)) ? awayTemp : null,
      };
      if (this._editingZoneId !== "new") {
        payload.zone_id = this._editingZoneId;
      }
      if (this._zoneSaving) return;
      this._zoneSaving = true;
      try {
        await this._hass.callWS(payload);
        this._editingZoneId = null;
        this._zoneFormData = null;
        await this._loadSettingsData();
        this._showToast("Zone saved.");
      } catch (err) { this._showToast(err.message || "Failed to save zone.", "error"); }
      finally { this._zoneSaving = false; }
    });
  }

  // ══ v2.8.0 — phone first ═════════════════════════════════════════════════
  // One graphic and one number per card. Words are kept to a phrase; colour
  // only ever means temperature (tempColor) or heat/cool.

  _ic(name, cls = "") { return `<ha-icon class="${cls}" icon="mdi:${name}"></ha-icon>`; }

  /* The bar every house app shares: Home on the left, this app's tabs, Apps on
     the right; a rail on a wide screen (house-nav block at the end). It lives
     in the shadow root, so each render puts it back. */
  _houseBar() {
    if (!this.isConnected || !window.PurdyHouse) return;
    const dirty = Object.keys(this._draft || {}).length;
    const o = {
      root: this.shadowRoot, hass: this._hass, dark: this.hasAttribute("dark"), accent: "#E8590C", surface: this.hasAttribute("dark") ? "#131A26" : "#ffffff", z: 60,
      current: this._activeMainTab,
      tabs: [["now", "thermometer", "Now"], ["schedule", "calendar-blank-outline", "Schedule"],
        ["history", "history", "History"], ["settings", "cog-outline", "Settings"]]
        .map(([key, ic, label]) => ({ key, label, icon: `mdi:${ic}`, badge: key === "settings" && dirty ? "•" : "" })),
      onTab: (k) => this._goTab(k),
      onHA: () => {
        const ev = new Event("hass-toggle-menu", { bubbles: true, composed: true });
        ev.detail = {};
        this.dispatchEvent(ev);
      },
    };
    if (this._bar) this._bar.update(o);
    else this._bar = window.PurdyHouse.bar(o);
  }

  _goTab(tab) {
    if (tab === this._activeMainTab) return window.scrollTo({ top: 0, behavior: "smooth" });
    this._activeMainTab = tab;
    this._setSheet = null; this._roomSheet = false; this._moreMenu = false;
    if (tab !== "settings") { this._editingZoneId = null; this._zoneFormData = null; }
    window.scrollTo(0, 0);
    if (tab === "settings") return this._loadSettingsData();
    this._render();
  }

  /* Opened from a room on the dashboard (#room=Kitchen): the Rooms sheet
     opens with that room's line lit. */
  _openRoom() {
    const m = /[#&]room=([^&]+)/.exec(location.hash);
    if (!m || this._roomHash === location.hash) return;
    let want; try { want = decodeURIComponent(m[1]).toLowerCase(); } catch { return; }
    const rooms = this._diagData?.rooms;
    if (!rooms) return;
    this._roomHash = location.hash;
    const i = rooms.findIndex(x => String(x.name || "").toLowerCase() === want);
    if (i < 0) return;
    this._activeMainTab = "now";
    this._roomSheet = true;
    this._hoverRoom = String(i);
    this._render();
  }

  // "17:59" ends at 6 PM — short clock for pills and labels: 6p, 6:30a
  _short12(m) {
    m = ((m % 1440) + 1440) % 1440;
    const h = Math.floor(m / 60), mm = m % 60;
    return `${h % 12 || 12}${mm ? ":" + String(mm).padStart(2, "0") : ""}${h < 12 ? "a" : "p"}`;
  }

  // ── Now ───────────────────────────────────────────────────────────────────

  _nowGoal(d) {
    const off = d.hvac_mode === "off";
    const band = !off && this._isHeatCool() && d.heat_cool?.low != null;
    let lo = d.target_temp, hi = null;
    if (band) {
      lo = d.override_active && d.override_target_low != null ? d.override_target_low : d.heat_cool.low;
      hi = d.override_active && d.override_target_high != null ? d.override_target_high : d.heat_cool.high;
    }
    const p = this._goalPending;
    if (p && Date.now() - p.at < 30000) { lo = p.lo; if (band && p.hi != null) hi = p.hi; }
    return { off, band, lo, hi, mode: off ? "off" : band ? "band" : this._isCooling() ? "cool" : "heat" };
  }

  _stepGoal(n) {
    const d = this._diagData;
    if (!d) return;
    const g = this._nowGoal(d);
    if (g.off || g.lo == null) return;
    const s = this._schedule;
    const clamp = v => Math.max(s.temp_min, Math.min(s.temp_max, v));
    const step = v => n > 0 ? Math.floor(v) + 1 : Math.ceil(v) - 1;
    let lo = g.lo, hi = g.hi;
    if (g.band) {
      const gap = this._minGap();
      if (this._dialSel === "hi") { hi = clamp(step(hi)); if (hi - lo < gap) lo = clamp(hi - gap); }
      else { lo = clamp(step(lo)); if (hi - lo < gap) hi = clamp(lo + gap); }
    } else lo = clamp(step(lo));
    this._goalPending = { lo, hi: g.band ? hi : null, at: Date.now() };
    this._render();
    clearTimeout(this._goalTimer);
    this._goalTimer = setTimeout(() => { this._goalTimer = null; this._sendGoal(); }, 700);
  }

  async _sendGoal() {
    const p = this._goalPending;
    if (!p) return;
    const id = this._diagData?.entity_ids?.climate || "climate.gttc";
    try {
      await this._hass.callService("climate", "set_temperature", p.hi != null
        ? { entity_id: id, target_temp_low: p.lo, target_temp_high: p.hi }
        : { entity_id: id, temperature: p.lo });
      await this._refreshLive();
      if (this._goalPending === p) { this._goalPending = null; this._repaint(); }
    } catch (err) {
      if (this._goalPending !== p) return; // a newer tap is on its way
      this._goalPending = null;
      this._showToast(`Not changed: ${err.message || err}`, "error");
      this._render();
    }
  }

  async _setHvacMode(m) {
    const d = this._diagData || {};
    const id = d.entity_ids?.climate || "climate.gttc";
    const wasOff = d.hvac_mode === "off";
    const season = { heat: "heating", cool: "cooling", heat_cool: "heat_cool" }[m];
    try {
      if (m === "off") {
        await this._hass.callService("climate", "set_hvac_mode", { entity_id: id, hvac_mode: "off" });
      } else {
        if (season !== this._season()) await this._hass.callWS({ type: "gttc/set_season", season });
        // From Off, the season change alone leaves the thermostat off
        if (wasOff) await this._hass.callService("climate", "set_hvac_mode", { entity_id: id, hvac_mode: m === "heat_cool" ? "heat_cool" : m });
      }
      await this._loadData();
    } catch (err) {
      this._showToast(`Mode not changed: ${err.message || err}`, "error");
    }
  }

  _nowAlerts(d) {
    const out = [];
    const chip = (ic, txt, btn = "") => `<span class="sk-al">${this._ic(ic)}<b>${txt}</b>${btn}</span>`;
    if (d.vacation_mode) {
      const until = new Date(d.vacation_mode.end_dt).toLocaleDateString([], { month: "short", day: "numeric" });
      out.push(chip("airplane", `Away · ${until}`, `<button id="clearVacationBtn">End</button>`));
    }
    const w = d.windows || {};
    if (w.open) {
      const n = w.open_sensors.length;
      out.push(chip("window-open-variant", n === 1 ? "Open window" : `${n} windows open`, `<button class="js-window-settings">Show</button>`));
    } else if (w.manual_override) out.push(chip("pause-circle-outline", "Paused", `<button data-auto-toggle="windows" data-on="1">Resume</button>`));
    if (d.suggest_season_switch) {
      const LABEL = { heating: "Heat", cooling: "Cool", heat_cool: "Both" };
      const other = d.recommended_season || (this._isCooling() ? "heating" : "cooling");
      out.push(chip("sun-snowflake-variant", `${LABEL[other] || other} weather`, `<button data-season-switch="${other}">Switch</button>`));
    }
    if (this._isHeatCool()) {
      const hc = d.heat_cool || {};
      if (hc.cool_locked_out) out.push(chip("snowflake-off", `AC off · under ${hc.cool_lockout_temp}°`));
      if (hc.gap_adjusted_from != null && hc.low != null) out.push(chip("arrow-expand-horizontal", `Heat ${hc.gap_adjusted_from}° → ${hc.low}°`));
    }
    if (this._planIssues(this._schedule.active_preset || "").some(x => x.gap)) out.push(chip("calendar-alert", "Schedule gap", `<button data-goto="schedule">Fix</button>`));
    return out.length ? `<div class="sk-strip">${out.join("")}</div>` : "";
  }

  // The Now page (v2.10.0) is the dashboard's Climate tab moved into the app:
  // a dial zoomed to the band the house lives in, the goal under it, mode and
  // plan as two segment rows, the floors, today's plan, then every room on one
  // 24h chart. The chart pins at the top while the room list scrolls under it,
  // and the row passing beneath lights its own line (_nowFrame).

  _climateId() { return this._diagData?.entity_ids?.climate || "climate.gttc"; }

  // Which plan the climate entity offers, and which it is on. A tap reads its
  // own choice for 12s or until GTTC agrees, so a second tap is not a no-op.
  _nowPlans() {
    const a = this._hass?.states?.[this._climateId()]?.attributes || {};
    const list = (a.preset_modes || []).filter(m => m && m !== "None" && m !== "none");
    const o = this._planOpt;
    if (o && (Date.now() > o.until || o.mode === a.preset_mode)) this._planOpt = null;
    return { list, cur: this._planOpt ? this._planOpt.mode : a.preset_mode };
  }

  _nowHold(d) {
    if (!d.override_active) return "";
    const m = Math.max(0, Math.round(d.override_remaining_minutes || 0));
    const left = m >= 60 ? `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ""}` : `${m}m`;
    const wall = d.override_source === "physical";
    return `<div class="sk-hold">${this._ic(wall ? "thermostat" : "hand-back-right-outline")}
      <b>${wall ? "Thermostat hold" : "Hold"} · ${left}</b>
      <button class="js-cancel-override" aria-label="End hold, back to the plan">${this._ic("close")}</button></div>`;
  }

  _renderNowTab() {
    const d = this._diagData;
    if (!d) return `<div class="status-loading"><ha-icon icon="mdi:loading"></ha-icon> Loading…</div>`;
    const g = this._nowGoal(d);
    const cur = d.current_temp != null ? Number(d.current_temp) : null;
    const act = g.off ? "off" : d.hvac_action;
    const mode = d.hvac_mode === "off" ? "off" : this._isHeatCool() ? "heat_cool" : this._isCooling() ? "cool" : "heat";
    const M = [["heat", "Heat", "heat"], ["heat_cool", "Both", "both"], ["cool", "Cool", "cool"], ["off", "Off", "both"]];
    const zones = d.zones || [];
    const half = v => Math.round(v * 2) / 2;
    const sel = this._dialSel || "lo";
    const goal = g.off ? `<b class="dim">Off</b>` : g.lo == null ? `<b class="dim">—</b>`
      : g.band ? `<b><button type="button" class="heat ${sel === "lo" ? "on" : ""}" data-dial-sel="lo" aria-pressed="${sel === "lo"}" aria-label="Heat goal ${half(g.lo)} degrees">${half(g.lo)}</button><i>–</i><button type="button" class="cool ${sel === "hi" ? "on" : ""}" data-dial-sel="hi" aria-pressed="${sel === "hi"}" aria-label="Cool goal ${half(g.hi)} degrees">${half(g.hi)}°</button></b>`
      : `<b class="${g.mode}">${half(g.lo)}°</b>`;
    const { list: plans, cur: plan } = this._nowPlans();
    const short = m => String(m).split(/\s+/)[0];
    return `
      ${this._nowAlerts(d)}
      <div class="sk-now">
        <section class="sk-card sk-stack sk-main">
          ${zones.length > 1 ? this._seg("Floor", zones.map(z => [
            `${esc(z.name)}${z.is_active ? "" : ` · ${z.current_temp != null ? `${Math.round(z.current_temp)}°` : "—"}`}`,
            `data-now-zone="${esc(z.id)}" ${z.is_active ? "disabled" : ""}`, z.is_active])) : ""}
          ${this._nowDial({ cur, lo: g.lo, hi: g.hi, mode: g.mode, act })}
          <div class="sk-row">
            <button type="button" class="sk-pm" data-goal-step="-1" aria-label="Lower goal" ${g.off || g.lo == null ? "disabled" : ""}>${this._ic("minus")}</button>
            <div class="sk-goal">${goal}<small>GOAL</small></div>
            <button type="button" class="sk-pm" data-goal-step="1" aria-label="Raise goal" ${g.off || g.lo == null ? "disabled" : ""}>${this._ic("plus")}</button>
          </div>
          ${this._nowHold(d)}
          ${this._seg("Mode", M.map(([k, l, c]) => [l, `data-hvac-mode="${k}"`, k === mode, c]))}
          ${plans.length > 1 ? this._seg("Plan", plans.map(m => [esc(short(m)), `data-plan="${esc(m)}" title="${esc(m)}"`, m === plan])) : ""}
        </section>
        <div class="sk-stack sk-side">
          ${this._nowRoomTiles(d)}
          ${this._renderTodayStrip()}
          ${this._isWide() ? this._histDay() : ""}
        </div>
      </div>`;
  }

  _renderTodayStrip() {
    const day = this._todayKey();
    const band = this._isHeatCool(), cool = this._isCooling();
    const pieces = [];
    this._getEntriesForDay(day).forEach((e, i) => {
      const { a, len } = this._span(e);
      const b = band ? this._seasonBand(e) : null;
      const t = this._seasonTemp(e);
      const clamp = this._clampNote(e);
      const bg = band && b ? `linear-gradient(0deg, ${this._tone(b.high, true)} 0 10px, ${this._tone(b.low)} 10px)` : this._tone(t, cool);
      const own = !this._seasonTempIsFallback(e);
      const txt = (b ? this._fmtBand(b) : this._fmtTemp(t)) + (own ? "" : "*");
      const tip = `${formatTime12(e.time_start)} – ${formatTime12(e.time_end)}: ${txt}${own ? "" : " (house cooling default)"}${e.zone_id ? `, ${this._getZoneName(e.zone_id)}` : ""}${clamp ? ` (${clamp.text})` : ""}`;
      const put = (s, n) => pieces.push(`<button type="button" class="sk-bl" data-tl data-day="${day}" data-index="${i}" style="left:${s / 14.4}%;width:${n / 14.4}%;background:${bg}" title="${esc(tip)}" aria-label="${esc(tip)}">${n >= (b ? 230 : 130) ? txt + (clamp ? " ⚠" : "") : ""}</button>`);
      put(a, Math.min(len, 1440 - a));
      if (a + len > 1440) put(0, a + len - 1440);
    });
    return `
      <section class="sk-card" aria-label="Today">
        <div class="sk-bar tall hatch">${pieces.join("")}<i class="sk-nowl" style="left:${this._nowPercent()}%"></i></div>
        <div class="sk-ax">${[[0, "12a"], [25, "6a"], [50, "12p"], [75, "6p"], [100, "12a"]].map(([p, l]) => `<span style="left:${p}%">${l}</span>`).join("")}</div>
      </section>`;
  }

  // ── Rooms ─────────────────────────────────────────────────────────────────

  // Each room as the panel draws it: the reading, where it came from, and a
  // colour that is the same in the chart, the swatch and the sparkline.
  _nowRooms() {
    const st = this._hass?.states || {};
    const num = id => { const x = st[id]; const v = x ? parseFloat(x.state) : NaN; return Number.isFinite(v) ? v : null; };
    return (this._diagData?.rooms || []).map((r, i) => {
      let t = num(r.temp), via = null;
      if (t == null && r.fallback) {
        const f = st[r.fallback];
        const v = f ? parseFloat(f.attributes?.current_temperature ?? f.state) : NaN;
        if (Number.isFinite(v)) { t = v; via = r.fallback_label || "thermostat"; }
      }
      const temp = st[r.temp];
      return { r, i, t, via, hu: num(r.humidity), off: !temp || temp.state === "unavailable", col: `var(--rm${i % 6})` };
    });
  }

  _roomPts(id, t0) {
    const raw = (this._roomHist || {})[id];
    if (!raw) return null;
    const pts = raw.map(p => ({ t: new Date(p.last_changed || p.lu * 1000).getTime(), v: parseFloat(p.state ?? p.s) }))
      .filter(p => Number.isFinite(p.v) && Number.isFinite(p.t) && (t0 == null || p.t >= t0));
    return pts.length >= 2 ? pts : null;
  }

  _thin(pts, n) {
    if (pts.length <= n) return pts;
    const out = [], step = (pts.length - 1) / (n - 1);
    for (let i = 0; i < n; i++) out.push(pts[Math.round(i * step)]);
    return out;
  }

  // A room with no reading is hatched and one with no history is an empty
  // box: a flat line through the middle would be a claim about the room.
  _roomSpark(x, W = 100, H = 24) {
    if (x.t == null && !x.pts) return `<span class="sk-spk hatch" role="img" aria-label="No reading"></span>`;
    const pts = x.pts || this._roomPts(x.r.temp);
    if (!pts) return `<span class="sk-spk" role="img" aria-label="No history"></span>`;
    const p = this._thin(pts, 28), t0 = p[0].t, t1 = p[p.length - 1].t;
    let lo = Math.min(...p.map(q => q.v)), hi = Math.max(...p.map(q => q.v));
    if (hi - lo < 1) { const m = (hi + lo) / 2; lo = m - .5; hi = m + .5; }
    const poly = p.map(q => `${((q.t - t0) / Math.max(1, t1 - t0) * (W - 4) + 2).toFixed(1)},${(H - 3 - (q.v - lo) / (hi - lo) * (H - 6)).toFixed(1)}`).join(" ");
    return `<svg class="sk-spk" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true"><polyline fill="none" stroke="${x.col}" stroke-width="2.25" vector-effect="non-scaling-stroke" stroke-linejoin="round" stroke-linecap="round" points="${poly}"/></svg>`;
  }

  _roomChart(rooms, goal) {
    // The plot stops short of the right edge, so the scale never sits on a line's end.
    const W = 340, PW = 312, H = 150, top = 10, bot = 124;
    const now = Date.now(), t0 = now - 24 * 3600000;
    const series = rooms.map(x => ({ x, pts: this._roomPts(x.r.temp, t0) })).filter(s => s.pts);
    if (!series.length) return `<div class="nw-empty">${this._roomHistErr ? "History would not load" : this._roomHist ? "No history yet" : "Loading…"}</div>`;
    const all = series.flatMap(s => s.pts.map(p => p.v)).concat(goal == null ? [] : [goal]);
    let lo = Math.floor(Math.min(...all) - .5), hi = Math.ceil(Math.max(...all) + .5);
    if (hi - lo < 4) { const m = (hi + lo) / 2; lo = Math.floor(m - 2); hi = Math.ceil(m + 2); }
    const xx = t => Math.max(0, Math.min(1, (t - t0) / (now - t0))) * PW, yy = v => top + (hi - v) / (hi - lo) * (bot - top);
    let s = `<svg class="nw-chart" id="nwChart" viewBox="0 0 ${W} ${H}" role="img" aria-label="Rooms over 24 hours">`;
    for (let v = Math.ceil(lo); v <= hi; v += (hi - lo > 6 ? 2 : 1)) s += `<line x1="0" x2="${PW}" y1="${yy(v).toFixed(1)}" y2="${yy(v).toFixed(1)}" class="gr"/><text x="${W}" y="${(yy(v) + 4).toFixed(1)}" text-anchor="end" class="ax">${v}</text>`;
    if (goal != null) s += `<line x1="0" x2="${PW}" y1="${yy(goal).toFixed(1)}" y2="${yy(goal).toFixed(1)}" class="goal"/>`;
    series.forEach(({ x, pts }) => {
      const p = this._thin(pts, 60), e = pts[pts.length - 1];
      s += `<path class="ln r${x.i}" d="${p.map((q, i) => `${i ? "L" : "M"}${xx(q.t).toFixed(1)} ${yy(q.v).toFixed(1)}`).join("")}" fill="none" stroke="${x.col}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round"/>`;
      s += `<circle class="ev r${x.i}" cx="${xx(e.t).toFixed(1)}" cy="${yy(e.v).toFixed(1)}" r="4" fill="${x.col}" stroke="var(--card-bg)" stroke-width="2"/>`;
    });
    for (let k = 0; k <= 4; k++) {
      const t = t0 + k * 6 * 3600000;
      const l = new Date(t).toLocaleTimeString([], { hour: "numeric" }).replace(/\s?([AP])M/i, (a, b) => b.toLowerCase());
      s += `<text x="${Math.min(PW, Math.max(4, xx(t))).toFixed(1)}" y="${H - 4}" text-anchor="${k === 0 ? "start" : k === 4 ? "end" : "middle"}" class="ax">${k === 4 ? "now" : l}</text>`;
    }
    return s + `</svg>`;
  }

  // One history call for every room plus the outside sensor (the History
  // page's inside/out card rides on it). Five minutes between calls.
  _ensureRoomHist(force) {
    if (!this._hass) return;
    const ids = [...new Set([...(this._diagData?.rooms || []).map(r => r.temp), this._diagData?.entity_ids?.outdoor_temp].filter(Boolean))];
    if (!ids.length) return;
    const key = ids.join(",");
    if (!force && this._roomHistKey === key && Date.now() - (this._roomHistAt || 0) < 300000) return;
    if (this._roomHistLoading) return;
    this._roomHistLoading = true;
    this._roomHistKey = key;
    this._roomHistAt = Date.now();
    const start = new Date(Date.now() - 26 * 3600000).toISOString();
    const end = encodeURIComponent(new Date().toISOString());
    this._hass.callApi("GET", `history/period/${start}?end_time=${end}&filter_entity_id=${ids.join(",")}&minimal_response=true&no_attributes=true`)
      .then(res => {
        const out = {};
        (res || []).forEach(series => { if (series && series[0]) out[series[0].entity_id] = series; });
        this._roomHist = out;
        this._roomHistErr = false;
      })
      .catch(() => { this._roomHistErr = true; this._roomHist = this._roomHist || {}; })
      .finally(() => { this._roomHistLoading = false; if (this._activeMainTab !== "settings") this._repaint(); });
  }

  // Lights one room: its row, its line, and its name and reading in the sheet's
  // header. Writes straight onto the nodes and never calls _render.
  _nowFrame() {
    const root = this.shadowRoot;
    const card = root && root.getElementById("nwChartCard");
    if (!card) return;
    const chart = root.getElementById("nwChart");
    const act = this._hoverRoom != null ? String(this._hoverRoom) : null;
    let row = null;
    root.querySelectorAll(".nw-rrow").forEach(r => { const on = r.dataset.room === act; r.classList.toggle("on", on); r.setAttribute("aria-pressed", on); if (on) row = r; });
    if (chart) { if (row) chart.setAttribute("data-act", act); else chart.removeAttribute("data-act"); }
    root.getElementById("nwChartT").textContent = row ? row.querySelector(".nm").textContent : "Rooms";
    root.getElementById("nwChartV").textContent = row ? row.querySelector(".rv").textContent : "";
    const info = root.getElementById("rmInfo");
    info.hidden = !row;
    info.dataset.info = row ? row.dataset.info : "";
  }

  _onScroll() {
    // The dial card and the desktop chart change with the width, not the scroll.
    const w = this._isWide();
    if (this._wasWide === undefined) this._wasWide = w;
    if (w !== this._wasWide) { this._wasWide = w; if (this._schedule) this._repaint(); }
  }

  _attachNowListeners() {
    const root = this.shadowRoot;
    root.querySelectorAll("[data-goto]").forEach(b => b.addEventListener("click", () => this._goTab(b.dataset.goto)));
    if (this._activeMainTab !== "now") return;
    root.querySelectorAll("[data-goal-step]").forEach(b => b.addEventListener("click", () => this._stepGoal(Number(b.dataset.goalStep))));
    root.querySelectorAll("[data-dial-sel]").forEach(g => g.addEventListener("click", () => { this._dialSel = g.dataset.dialSel; this._render(); }));
    root.querySelectorAll("[data-hvac-mode]").forEach(b => b.addEventListener("click", () => {
      if (b.classList.contains("on")) return;
      b.disabled = true;
      this._setHvacMode(b.dataset.hvacMode);
    }));
    root.querySelectorAll("[data-plan]").forEach(b => b.addEventListener("click", async () => {
      const mode = b.dataset.plan;
      if (this._nowPlans().cur === mode) return;
      this._planOpt = { mode, until: Date.now() + 12000 };
      this._render();
      try {
        await this._hass.callService("climate", "set_preset_mode", { entity_id: this._climateId(), preset_mode: mode });
        await this._refreshLive();
      } catch (err) {
        this._planOpt = null;
        this._showToast(`Plan not changed: ${err.message || err}`, "error");
        this._render();
      }
    }));
    root.querySelectorAll("[data-open-rooms]").forEach(b => b.addEventListener("click", () => {
      this._activeMainTab = "settings"; this._setSheet = "chart"; this._loadSettingsData();
    }));
    const info = id => this.dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId: id }, bubbles: true, composed: true }));
    root.querySelectorAll(".sk-room[data-info], #rmInfo").forEach(b => b.addEventListener("click", () => { if (b.dataset.info) info(b.dataset.info); }));
    root.querySelectorAll("[data-room-open]").forEach(b => b.addEventListener("click", () => {
      this._roomSheet = true; this._hoverRoom = b.dataset.roomOpen; this._render();
    }));
    const close = () => { this._roomSheet = false; this._hoverRoom = null; this._render(); };
    this._addClick("rmScrim", close);
    this._addClick("rmClose", close);
    root.querySelectorAll(".nw-rrow").forEach(r => r.addEventListener("click", () => {
      this._hoverRoom = this._hoverRoom === r.dataset.room ? null : r.dataset.room;
      this._nowFrame();
    }));
  }

  // ── Inside and out (History) ──────────────────────────────────────────────

  _histInOut() {
    const d = this._diagData || {}, ids = d.entity_ids || {};
    this._ensureRoomHist();
    const t0 = Date.now() - 24 * 3600000;
    const inside = (this._historyData || []).map(p => ({ t: new Date(p.last_changed || p.lu * 1000).getTime(), v: parseFloat(p.state ?? p.s) }))
      .filter(p => Number.isFinite(p.v) && p.t >= t0);
    const outside = ids.outdoor_temp ? (this._roomPts(ids.outdoor_temp, t0) || []) : [];
    const half = (name, id, pts, col, busy, err) => {
      const vs = pts.map(p => p.v), lo = Math.round(Math.min(...vs)), hi = Math.round(Math.max(...vs));
      const ok = pts.length > 1;
      return `<button type="button" class="sk-card sk-half" ${id ? `data-info="${esc(id)}"` : "disabled"}><span class="sk-sm">${name}</span>
        <b class="sk-n2">${ok ? (lo === hi ? `${lo}°` : `${lo}–${hi}°`) : "—"}</b>
        ${ok ? this._roomSpark({ t: null, r: { temp: id }, col, pts }, 100, 40) : `<span class="sk-sm hs-none">${busy ? "Loading…" : err ? "History would not load" : "No history yet"}</span>`}</button>`;
    };
    return `<div class="hs-pair">
      ${half("Inside", ids.active_zone_temp, inside, "var(--sk-ink)", this._histLoading, this._histErr)}
      ${half("Outside", ids.outdoor_temp, outside, "var(--sk-rain)", this._roomHistLoading, this._roomHistErr)}</div>`;
  }

  // ── Settings: rooms on the Now chart ──────────────────────────────────────

  _renderSettings_chart() {
    const rooms = this._settingsData?.rooms || [];
    return `
      <div class="win-sensor-list">
        ${rooms.length === 0 ? `<div class="win-empty">No rooms yet</div>` : rooms.map((r, i) => `
          <div class="win-sensor-row">
            <i class="rm-sw" style="background:var(--rm${i % 6})"></i>
            <span class="win-sensor-id"><b>${esc(r.name)}</b><br>${this._entityReading(r.temp) || esc(r.temp)}</span>
            <button class="win-remove-btn" data-room-up="${i}" title="Move up" aria-label="Move ${esc(r.name)} up" ${i === 0 ? "disabled" : ""}><ha-icon icon="mdi:arrow-up"></ha-icon></button>
            <button class="win-remove-btn" data-room-del="${i}" title="Remove" aria-label="Remove ${esc(r.name)}"><ha-icon icon="mdi:close"></ha-icon></button>
          </div>`).join("")}
      </div>
      <div class="rm-add">
        <input class="win-input" id="rmName" type="text" placeholder="Name, e.g. Office" maxlength="40" autocomplete="off">
        <input class="win-input" id="rmTemp" type="text" list="dl-temp-sensors" placeholder="Temperature sensor" spellcheck="false" autocomplete="off">
        <input class="win-input" id="rmHum" type="text" list="dl-hum-sensors" placeholder="Humidity sensor (optional)" spellcheck="false" autocomplete="off">
        <button class="btn btn-sm" id="rmAddBtn">Add room</button>
      </div>`;
  }

  async _saveRooms(rooms) {
    if (this._saving) return;
    this._saving = true;
    try {
      await this._hass.callWS({ type: "gttc/set_config", rooms });
      this._settingsData = { ...this._settingsData, rooms };
      this._roomHistKey = null;
      await this._loadData();
    } catch (err) {
      this._showToast(`Rooms not saved: ${err.message || err}`, "error");
    } finally { this._saving = false; }
  }

  _attachRoomSettingsListeners() {
    const root = this.shadowRoot;
    const rooms = () => [...(this._settingsData?.rooms || [])];
    root.querySelectorAll("[data-room-del]").forEach(b => b.addEventListener("click", () => {
      const r = rooms(); r.splice(Number(b.dataset.roomDel), 1); this._saveRooms(r);
    }));
    root.querySelectorAll("[data-room-up]").forEach(b => b.addEventListener("click", () => {
      const r = rooms(), i = Number(b.dataset.roomUp); if (i < 1) return;
      [r[i - 1], r[i]] = [r[i], r[i - 1]]; this._saveRooms(r);
    }));
    this._addClick("rmAddBtn", () => {
      const name = root.getElementById("rmName").value.trim();
      const temp = root.getElementById("rmTemp").value.trim();
      const hum = root.getElementById("rmHum").value.trim();
      if (!name || !/^sensor\.[a-z0-9_]+$/.test(temp)) { this._showToast("A room needs a name and a sensor.", "error"); return; }
      if (hum && !/^sensor\.[a-z0-9_]+$/.test(hum)) { this._showToast("That humidity sensor is not a sensor id.", "error"); return; }
      const gone = [temp, hum].find(id => id && !this._hass.states[id]);
      if (gone) { this._showToast(`${gone} does not exist in Home Assistant.`, "error"); return; }
      this._saveRooms([...rooms(), hum ? { name, temp, humidity: hum } : { name, temp }]);
    });
  }
  // ── Schedule ──────────────────────────────────────────────────────────────
  // Plans as buttons with a colour bar; the whole week as seven colour bars on
  // a 6 AM → 6 AM axis; tap a block to edit it in a sheet. Which days an edit
  // writes to is the plan's day grouping (Same / Weekdays·Weekends / Each).

  _sxViewSeason() {
    if (this._sxView) return this._sxView;
    return this._isCooling() ? "cooling" : "heating";
  }

  _sxTemp(e) {
    return this._sxViewSeason() === "cooling" ? this._coolOf(e) : e.target_temp;
  }

  _renderScheduleTab() {
    const s = this._schedule;
    const plan = this._viewPlan();
    const running = s.active_preset || "";
    const isRunning = plan === running;
    const mode = this._planMode(plan);
    const canEach = !!plan || s.mode === "per_day";
    const view = this._sxViewSeason();
    const cool = view === "cooling";
    const today = this._todayKey();
    const ax = m => ((m - 360 + 1440) % 1440) / 1440 * 100;

    const cards = this._planKeys().map(k => {
      const n = this._planIssues(k).length;
      const label = this._planLabel(k);
      return `
        <button type="button" class="sk-plan ${k === plan ? "on" : ""}" data-plan="${esc(k)}" aria-pressed="${k === plan}"
          aria-label="${esc(label)}${k === running ? ", running" : ""}${n ? `, ${n} to check` : ""}">
          <span class="sk-pt"><b>${esc(label)}</b>${k === running ? `<i class="sk-dot run" title="Running"></i>` : ""}${n ? `<i class="sk-dot" title="${n} to check"></i>` : ""}</span>
          <span class="sk-mini hatch">${this._miniBar(this._blocksOf(this._planDayList(k, today)))}</span>
        </button>`;
    }).join("");

    const now = new Date();
    const nowM = now.getHours() * 60 + now.getMinutes();
    const rows = DAYS_ORDERED.map(day => {
      const blocks = this._blocksOf(this._planDayList(plan, day));
      const segs = blocks.map((b, bi) => {
        const t = this._sxTemp(b.e);
        const l = ax(b.a), w = b.len / 14.4;
        const pieces = l + w > 100.01 ? [[l, 100 - l], [0, w - (100 - l)]] : [[l, w]];
        return pieces.map(([pl, pw], i) => `<button type="button" class="sk-bl sx-seg" data-day="${day}" data-block="${bi}"
          style="left:${pl}%;width:${pw}%;background:${this._tone(t, cool)}"
          aria-label="${DAY_LABELS[day]} ${esc(b.name)} ${this._blockRange(b)} ${t != null ? t + "°" : "no goal"}">${pw > 12 && pw >= Math.max(...pieces.map(p => p[1])) && (i === 0 || pieces[0][1] < pw) ? (t != null ? t + "°" : "—") : ""}</button>`).join("");
      }).join("");
      return `<span class="sk-dl ${day === today ? "on" : ""}">${DAY_LABELS[day].slice(0, 2)}</span>
        <div class="sk-bar hatch">${segs}${day === today ? `<i class="sk-nowl" style="left:${ax(nowM)}%"></i>` : ""}</div>`;
    }).join("");

    /* A gap is hatched on the week, so it gets no sentence. The plan's dot
       still counts it. */
    const issues = this._planIssues(plan).filter(x => !x.gap);
    const press = (list, at, on, c = "on") => list.map(([k, l]) => [l, `${at}="${k}"`, k === on, c === "season" ? (k === "cooling" ? "cool" : "heat") : c]);

    return `
      <div class="sk-sched">
        <div class="sk-stack">
          <div class="sk-plans" role="group" aria-label="Plans">${cards}</div>
          ${isRunning ? "" : `<button type="button" class="sk-go" data-run-plan="${esc(plan)}">Run ${esc(this._planLabel(plan))}</button>`}
        </div>
        <section class="sk-card sk-week-card">
          <div class="sk-row sk-tools">
            <div class="sk-view">${this._seg("Show", press([["heating", "Heat"], ["cooling", "Cool"]], "data-sview", view, "season"))}</div>
            <span class="grow"></span>
            <button type="button" class="sk-rd" id="undoBtn" aria-label="Undo" ${s.can_undo ? "" : "disabled"}>${this._ic("undo")}</button>
            <button type="button" class="sk-rd" id="skMore" aria-label="More">${this._ic("dots-horizontal")}</button>
            <button type="button" class="sk-rd solid" id="sxAddBtn" aria-label="Add a block">${this._ic("plus")}</button>
          </div>
          <div class="sk-week">${rows}<span></span>
            <div class="sk-ax">${[[0, "6a"], [25, "12p"], [50, "6p"], [75, "12a"], [100, "6a"]].map(([p, l]) => `<span style="left:${p}%">${l}</span>`).join("")}</div>
          </div>
          ${this._seg("Days edited together", press([["all", "Same"], ["split", "5 + 2"], ...(canEach ? [["each", "Each"]] : [])], "data-pmode", mode))}
          ${issues.map(x => `<div class="sk-note warn">${this._ic("alert-outline")}<span>${x.text}</span></div>`).join("")}
        </section>
      </div>
      ${this._moreMenu ? this._renderMoreSheet(plan) : ""}
      ${this._blk ? this._renderBlockDrawer() : ""}`;
  }

  // Tapping a block on a day that does not match the group being edited
  // switches to that day on its own, so the editor always opens on what was tapped.
  _openDayBlock(day, bi) {
    const plan = this._viewPlan();
    const mode = this._planMode(plan);
    const canEach = !!plan || this._schedule.mode === "per_day";
    if (mode === "split") this._planPart = ["saturday", "sunday"].includes(day) ? "weekend" : "weekdays";
    else if (mode === "each") this._planDay = day;
    const t2 = this._planTarget(plan);
    if (this._planSig(plan, day) !== this._planSig(plan, t2.rep)) {
      if (canEach) { this._planModeSel = "each"; this._planDay = day; }
      else this._planPart = ["saturday", "sunday"].includes(day) ? "weekend" : "weekdays";
    }
    const rep = this._planTarget(plan).rep;
    const want = this._blocksOf(this._planDayList(plan, day))[bi];
    const blocks = this._blocksOf(this._planDayList(plan, rep));
    const idx = want ? blocks.findIndex(b => b.a === want.a && b.len === want.len) : -1;
    this._openBlock(idx >= 0 ? idx : bi);
  }

  _renderBlockDrawer() {
    const B = this._blk;
    const d = B.draft;
    const zones = this._schedule.zones || [];
    const { a, len } = this._blkSpan();
    const list = this._planDayList(B.plan, B.rep);
    const after = this._paintDay(list, B.parts, { a, len, e: this._blkEntry() });
    const others = this._blocksOf(list).filter(b => !b.parts.some(p => B.parts.includes(p)));
    const trimmed = others.filter(b => {
      for (let k = 0; k < b.len; k++) { const m = (b.a + k) % 1440; if (((m - a + 1440) % 1440) < len) return true; }
      return false;
    });
    const newGaps = this._gapsOf(after);
    const hrs = len / 60;
    const step = (key, cls, word) => `
      <div class="sk-row sk-step">
        <button type="button" class="sk-pm" data-sstep="${key}:-1" aria-label="${word} lower">${this._ic("minus")}</button>
        <div class="sk-goal big"><b class="${cls}">${d[key]}°</b><small>${word.toUpperCase()}</small></div>
        <button type="button" class="sk-pm" data-sstep="${key}:1" aria-label="${word} higher">${this._ic("plus")}</button>
      </div>`;
    const one = this._sxViewSeason() === "cooling" ? "cool" : "heat";
    return `
      <div class="sk-scrim" id="sxScrim"></div>
      <div class="sk-sheet" data-sheet="block" role="dialog" aria-modal="true" aria-label="${B.isNew ? "Add a block" : "Edit " + esc(d.name)}">
        <div class="sk-grab"></div>
        <div class="sk-row">
          <b class="sk-n2 grow">${B.isNew ? "New block" : esc(d.name)}</b>
          ${B.isNew ? "" : `<button type="button" class="sk-rd ${B.armDelete ? "arm" : ""}" id="sxDelete" aria-label="Delete block">${B.armDelete ? "Tap again to delete" : this._ic("delete-outline")}</button>`}
          <button type="button" class="sk-rd" id="sxClose" aria-label="Close">${this._ic("close")}</button>
        </div>
        ${d.split ? step("temp", "heat", "Heat") + step("cool", "cool", "Cool") : step("temp", one, "Goal")}
        <div class="sk-row">
          <input class="sk-tm" type="time" id="sxStart" value="${d.start}" aria-label="Starts">
          <span class="sk-sm">${len >= 1440 ? "24h" : `${Number.isInteger(hrs) ? hrs : hrs.toFixed(1)}h`}</span>
          <input class="sk-tm" type="time" id="sxEnd" value="${d.end}" aria-label="Ends">
        </div>
        ${trimmed.length ? `<div class="sk-note">${this._ic("content-cut")}<span>Trims ${trimmed.map(b => esc(b.name)).join(" · ")}</span></div>` : ""}
        ${newGaps.length ? `<div class="sk-note warn">${this._ic("alert-outline")}<span>Gap ${newGaps.map(([x, y]) => `${this._short12(x)}–${this._short12(y)}`).join(", ")}</span></div>` : ""}
        ${zones.length ? this._seg("Floor", zones.map(z => [esc(z.name), `data-szone="${esc(z.id)}"`, d.zone === z.id])) : ""}
        <div class="sk-days" role="group" aria-label="Days this saves to">${DAYS_ORDERED.map(x => `<button type="button" class="${B.days.includes(x) ? "on" : ""}" data-sday="${x}" aria-pressed="${B.days.includes(x)}" aria-label="${DAY_LABELS[x]}">${DAY_LABELS[x][0]}</button>`).join("")}</div>
        <label class="sk-li"><b class="grow">Separate cool goal</b><input class="sk-tg" type="checkbox" role="switch" id="sxSplit" ${d.split ? "checked" : ""}></label>
        <button type="button" class="sk-go" id="sxSave" ${B.days.length ? "" : "disabled"}>Save</button>
      </div>`;
  }

  _attachScheduleTabListeners() {
    const root = this.shadowRoot;
    const rerender = () => this._render();
    root.querySelectorAll("[data-plan]").forEach(b => b.addEventListener("click", () => {
      this._planView = b.dataset.plan; this._planModeSel = null; this._planPart = null; this._planDay = null; rerender();
    }));
    root.querySelectorAll("[data-run-plan]").forEach(b => b.addEventListener("click", () => this._setPreset(b.dataset.runPlan)));
    root.querySelectorAll("[data-pmode]").forEach(b => b.addEventListener("click", () => { this._planModeSel = b.dataset.pmode; rerender(); }));
    root.querySelectorAll("[data-sview]").forEach(b => b.addEventListener("click", () => { this._sxView = b.dataset.sview; rerender(); }));
    root.querySelectorAll(".sx-seg").forEach(b => b.addEventListener("click", () => this._openDayBlock(b.dataset.day, parseInt(b.dataset.block))));
    this._addClick("sxAddBtn", () => this._openBlock(null));
    const more = on => () => { this._moreMenu = on; rerender(); };
    this._addClick("skMore", more(true)); this._addClick("moreClose", more(false)); this._addClick("moreScrim", more(false));
    // Runs before the row's own handler, so whatever it opens is not under this sheet
    root.getElementById("moreList")?.addEventListener("click", e => { if (e.target.closest("button")) { this._moreMenu = false; queueMicrotask(rerender); } }, true);
    if (!this._blk) return;
    const d = this._blk.draft;
    const close = () => { this._blk = null; rerender(); };
    this._addClick("sxClose", close);
    this._addClick("sxCancel", close);
    this._addClick("sxScrim", close);
    this._addClick("sxSave", () => this._saveBlock(false));
    this._addClick("sxDelete", () => {
      if (!this._blk.armDelete) {
        this._blk.armDelete = true; rerender();
        clearTimeout(this._armTimer);
        this._armTimer = setTimeout(() => { if (this._blk) { this._blk.armDelete = false; this._render(); } }, 5000);
        return;
      }
      this._saveBlock(true);
    });
    const time = (id, key) => {
      const el = root.getElementById(id);
      if (el) el.addEventListener("change", () => { if (/^\d\d:\d\d$/.test(el.value)) { d[key] = el.value; rerender(); } });
    };
    time("sxStart", "start");
    time("sxEnd", "end");
    root.querySelectorAll("[data-szone]").forEach(b => b.addEventListener("click", () => { d.zone = b.dataset.szone; rerender(); }));
    // Day chips pick which days the block saves to. The base schedule outside
    // per-day mode stores one weekday list and one weekend list, so there a
    // day toggles its whole half of the week.
    root.querySelectorAll("[data-sday]").forEach(b => b.addEventListener("click", () => {
      const B = this._blk;
      const day = b.dataset.sday;
      const perDay = !!B.plan || this._schedule.mode === "per_day";
      const we = ["saturday", "sunday"];
      const unit = perDay ? [day] : we.includes(day) ? we : DAYS_ORDERED.slice(0, 5);
      const on = B.days.includes(day);
      B.days = on ? B.days.filter(x => !unit.includes(x)) : DAYS_ORDERED.filter(x => B.days.includes(x) || unit.includes(x));
      rerender();
    }));
    const split = root.getElementById("sxSplit");
    if (split) split.addEventListener("change", () => {
      d.split = split.checked;
      if (d.split && d.cool <= d.temp) {
        d.cool = Math.min(this._schedule.temp_max, d.temp + this._minGap());
        d.temp = Math.min(d.temp, d.cool - this._minGap());
      }
      rerender();
    });
    const s = this._schedule;
    root.querySelectorAll("[data-sstep]").forEach(b => b.addEventListener("click", () => {
      const [k, n] = b.dataset.sstep.split(":");
      d[k] = Math.max(s.temp_min, Math.min(s.temp_max, d[k] + Number(n)));
      // Heat never passes cool: the other one is pushed along
      if (!d.split) d.cool = d.temp;
      else if (d.cool < d.temp) { if (k === "temp") d.cool = d.temp; else d.temp = d.cool; }
      rerender();
    }));
  }

  // ── History ───────────────────────────────────────────────────────────────
  // Week: tiles, the last 24 hours (room, goal, why it changed, runs) and the
  // last seven days. Year: every day as a square, outside by month, hours by
  // month, and one dot per day against the outside temperature.

  _svgT(x, y, s, size, weight, col, anchor = "middle") {
    return `<text x="${x}" y="${y}" text-anchor="${anchor}" dominant-baseline="central" style="font:${weight} ${size}px Inter,system-ui,sans-serif;fill:${col}">${s}</text>`;
  }

  // Tap, drag or hover a chart to read it. fn(x, y) gets SVG units and returns
  // { x, y?, t: [title, ...parts] } or null.
  _scrubWrap(k, svg, fn) {
    (this._scrubFns ||= {})[k] = fn;
    return `<div class="hs-scrub" data-scrub="${k}">${svg}<i class="hs-guide" hidden></i><i class="hs-gdot" hidden></i><div class="hs-tip" hidden></div></div>`;
  }

  _tipHTML(t) {
    return `<b>${t[0]}</b>${t.slice(1).filter(Boolean).map(x => `<span>${x}</span>`).join("")}`;
  }

  _placeTip(wrap, html, xPx, yPx, guide, tipTop) {
    const tip = wrap.querySelector(".hs-tip"), g = wrap.querySelector(".hs-guide"), dot = wrap.querySelector(".hs-gdot");
    if (!tip) return;
    tip.innerHTML = html; tip.hidden = false;
    tip.style.top = tipTop != null ? `${tipTop - 6}px` : "";
    const ww = wrap.clientWidth, tw = tip.offsetWidth;
    tip.style.left = `${Math.max(0, Math.min(ww - tw, xPx - tw / 2))}px`;
    if (g) { g.hidden = !guide; g.style.left = `${xPx}px`; }
    if (dot) { dot.hidden = yPx == null; if (yPx != null) { dot.style.left = `${xPx}px`; dot.style.top = `${yPx}px`; } }
  }

  _showScrub(wrap, sel) {
    const svg = wrap.querySelector("svg");
    if (sel.cell != null) {
      const c = wrap.querySelector(`[data-k="${sel.cell}"]`);
      if (!c) return;
      const r = c.getBoundingClientRect(), wr = wrap.getBoundingClientRect();
      this._placeTip(wrap, this._tipHTML(c.dataset.tip.split("|")), r.left - wr.left + r.width / 2, null, false, r.top - wr.top);
      return;
    }
    const fn = this._scrubFns?.[wrap.dataset.scrub];
    if (!svg || !fn) return;
    const vb = svg.viewBox.baseVal, r = svg.getBoundingClientRect();
    const out = fn(sel.fx * vb.width, sel.fy * vb.height);
    if (!out) { this._hideScrub(wrap); return; }
    this._placeTip(wrap, this._tipHTML(out.t), out.x / vb.width * r.width, out.y != null ? out.y / vb.height * r.height : null, out.guide !== false);
  }

  _hideScrub(wrap) {
    wrap.querySelectorAll(".hs-tip,.hs-guide,.hs-gdot").forEach(e => { e.hidden = true; });
  }

  _attachScrubListeners() {
    const root = this.shadowRoot;
    root.querySelectorAll(".hs-scrub").forEach(wrap => {
      const k = wrap.dataset.scrub;
      const at = e => {
        const cell = e.target.closest?.("[data-tip]");
        if (cell) return { k, cell: cell.dataset.k };
        const svg = wrap.querySelector("svg");
        if (!svg) return null;
        const r = svg.getBoundingClientRect();
        return { k, fx: (e.clientX - r.left) / r.width, fy: (e.clientY - r.top) / r.height };
      };
      const show = e => { const sel = at(e); if (!sel) return; this._scrubSel = sel; this._showScrub(wrap, sel); };
      wrap.addEventListener("pointerdown", e => { this._scrubbing = true; show(e); });
      wrap.addEventListener("pointermove", e => { if (this._scrubbing || e.pointerType === "mouse") show(e); });
      const end = () => { this._scrubbing = false; };
      wrap.addEventListener("pointerup", end);
      wrap.addEventListener("pointercancel", end);
      wrap.addEventListener("pointerleave", e => {
        end();
        if (e.pointerType === "mouse") { this._scrubSel = null; this._hideScrub(wrap); }
      });
    });
    if (!this._scrubOutside) {
      // A tap anywhere else puts the reading away; the release can never be missed
      this._scrubOutside = true;
      window.addEventListener("pointerup", () => { this._scrubbing = false; });
      root.addEventListener("pointerdown", e => {
        if (e.composedPath().some(n => n.classList?.contains("hs-scrub"))) return;
        if (!this._scrubSel) return;
        this._scrubSel = null;
        root.querySelectorAll(".hs-scrub").forEach(w => this._hideScrub(w));
      });
    }
    // A repaint redraws the chart; the reading comes back where it was
    const sel = this._scrubSel;
    if (sel) {
      const w = root.querySelector(`.hs-scrub[data-scrub="${sel.k}"]`);
      if (w) requestAnimationFrame(() => this._showScrub(w, sel)); else this._scrubSel = null;
    }
  }

  _tipTime(t) {
    return new Date(t).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }).replace(/\s?([AP])M/i, (_, a) => a.toLowerCase());
  }

  _tipDay(k) {
    return new Date(k + "T12:00").toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
  }

  _chartW() {
    let w = this.shadowRoot?.querySelector(".content")?.clientWidth || this.clientWidth || 390;
    if (this._isWide() && this._activeMainTab === "now") w -= 414;
    return Math.max(300, Math.min(1100, w - 36));
  }

  _fmtH(min) {
    if (min == null || isNaN(min)) return "—";
    return min >= 60 ? `${(min / 60).toFixed(1)}h` : `${Math.round(min)}m`;
  }

  // Runtime days as a map, one row per date (an old history can hold a date twice)
  _runtimeDays() {
    const rd = this._runtimeData;
    const out = {};
    for (const r of [...(rd?.history || []), ...(rd?.today ? [rd.today] : [])]) {
      if (!r?.date) continue;
      const a = out[r.date];
      out[r.date] = a
        ? { h: a.h + (r.heating_min || 0), c: a.c + (r.cooling_min || 0), o: a.o != null && r.avg_outdoor != null ? (a.o + r.avg_outdoor) / 2 : (a.o ?? r.avg_outdoor) }
        : { h: r.heating_min || 0, c: r.cooling_min || 0, o: r.avg_outdoor ?? null };
    }
    return out;
  }

  // YYYY-MM-DD here, n days from today
  _dayKey(n = 0) {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  _renderHistoryTab() {
    this._ensureHistory();
    const v = this._histView || "week";
    return `
      <div class="sk-hist">
        <div class="hs-pick">${this._seg("Range", [["Week", 'data-hview="week"', v === "week"], ["Year", 'data-hview="year"', v === "year"]])}</div>
        ${v === "year" ? this._renderHistoryYear() : this._renderHistoryWeek()}
      </div>`;
  }

  _renderHistoryWeek() {
    return `${this._histDay()}
      <div class="hs-duo">${this._hist7(this._runtimeDays())}${this._histInOut()}</div>`;
  }

  _hist24() {
    const s = this._schedule;
    const pts = (this._historyData || []).map(p => ({ t: new Date(p.last_changed || p.lu * 1000).getTime(), v: parseFloat(p.state ?? p.s) }))
      .filter(p => !isNaN(p.v) && !isNaN(p.t));
    const now = Date.now(), t0 = now - 24 * 3600 * 1000;
    const log = (this._actionLog?.log || []).filter(e => e && !isNaN(new Date(e.ts).getTime()))
      .map(e => ({ ...e, t: new Date(e.ts).getTime() })).sort((a, b) => a.t - b.t);
    // Goal steps over the window: the decision in force at the start, then each change
    const inWin = log.filter(e => e.t >= t0);
    const before = log.filter(e => e.t < t0).pop();
    // Where the log does not reach (it starts at the first decision it kept),
    // the climate entity's own recorded goal fills in — drawn, but no icon.
    const logStart = before ? t0 : inWin.length ? inWin[0].t : now;
    const derived = [];
    for (const h of this._hvacHistory || []) {
      const t = new Date(h.last_changed || h.last_updated).getTime(), a = h.attributes || {};
      if (isNaN(t) || t >= logStart) continue;
      const lo = a.target_temp_low ?? a.temperature, hi = a.target_temp_low != null ? a.target_temp_high : undefined;
      if (lo == null) continue;
      derived.push({ t: Math.max(t, t0), reason: "_recorded", target_temp: lo, target_high: hi, derived: true });
    }
    const steps = [];
    for (const e of [...derived, ...(before ? [{ ...before, t: t0 }] : []), ...inWin]) {
      const last = steps[steps.length - 1];
      if (last && last.reason === e.reason && last.target_temp === e.target_temp && last.target_high === e.target_high) continue;
      steps.push(e);
    }
    // A window pause parks the thermostat at an extreme: draw a gap, never "32°"
    const parked = e => e.reason === "window_open" || e.target_temp == null || e.target_temp < s.temp_min - 5 || e.target_temp > s.temp_max + 5;
    const temps = [...pts.map(p => p.v), ...steps.filter(e => !parked(e)).flatMap(e => [e.target_temp, e.target_high].filter(x => x != null))];
    if (!pts.length && !steps.length) return this._histEmpty("chart-line", "No readings yet");
    let TMIN = Math.floor(Math.min(...temps) - 1), TMAX = Math.ceil(Math.max(...temps) + 1);
    if (TMAX - TMIN < 4) { TMIN -= 1; TMAX += 1; }
    const W = this._chartW(), H = 172, X0 = 0, X1 = W;
    const hx = t => +(X0 + (t - t0) / (now - t0) * (X1 - X0)).toFixed(1);
    const ty = v => +(124 - (v - TMIN) / (TMAX - TMIN) * 112).toFixed(1);
    // The goal as one stepped line, broken where it was paused
    const goalPath = key => {
      let p = "", on = false;
      steps.forEach((e, i) => {
        const v = e[key];
        if (parked(e) || v == null) { on = false; return; }
        const x1 = hx(Math.max(t0, e.t)), x2 = hx(i < steps.length - 1 ? steps[i + 1].t : now);
        p += `${on ? "V" : `M${x1} `}${ty(v)}H${Math.max(x1 + 1, x2)}`; on = true;
      });
      return p;
    };
    const goal = ["target_temp", "target_high"].map(goalPath).filter(Boolean).map(p => `<path d="${p}" class="hs-goal"/>`).join("");
    let curve = "";
    pts.filter(p => p.t >= t0).forEach((p, i) => { curve += `${i ? "L" : "M"}${hx(p.t)} ${ty(p.v)} `; });
    // Runs from the climate entity's hvac_action
    const runs = [];
    let open = null;
    for (const h of this._hvacHistory || []) {
      const a = h.attributes?.hvac_action, t = new Date(h.last_changed || h.last_updated).getTime();
      if (isNaN(t)) continue;
      if (open && a !== open.a) { runs.push({ ...open, e: t }); open = null; }
      if (!open && (a === "heating" || a === "cooling")) open = { a, s: t };
    }
    if (open) runs.push({ ...open, e: now });
    // A heat pump cycles every few minutes; one run is anything with gaps under 15 min
    for (let i = runs.length - 1; i > 0; i--) {
      if (runs[i].a === runs[i - 1].a && runs[i].s - runs[i - 1].e < 15 * 60000) { runs[i - 1].e = runs[i].e; runs.splice(i, 1); }
    }
    const runBars = runs.filter(r => r.e > t0).map(r => `<rect x="${hx(Math.max(t0, r.s))}" y="136" width="${Math.max(4, hx(r.e) - hx(Math.max(t0, r.s))).toFixed(1)}" height="8" rx="4" class="${r.a === "cooling" ? "f-cool" : "f-heat"}"/>`).join("");
    let axis = this._svgT(X1, H - 8, "Now", 11, 600, "var(--sk-dim)", "end");
    const d0 = new Date(t0); d0.setMinutes(0, 0, 0);
    for (let t = d0.getTime() + 3600e3; t < now; t += 3600e3) {
      const h = new Date(t).getHours();
      if (h % 6 === 0 && hx(t) > 12 && hx(t) < X1 - 44) axis += this._svgT(hx(t), H - 8, this._short12(h * 60), 11, 600, "var(--sk-dim)");
    }
    const inWinPts = pts.filter(p => p.t >= t0 - 6 * 3600e3);
    const evs = steps.filter(e => e.t >= t0 && !e.derived);
    const svg = `<svg class="hs-svg" viewBox="0 0 ${W} ${H}" role="img" aria-label="Last 24 hours: room temperature, goal and why it changed">
      ${runBars}${goal}<path d="${curve}" class="hs-curve"/>${axis}</svg>`;
    return this._scrubWrap("d24", svg, (x) => {
      const t = Math.max(t0, Math.min(now, t0 + (x - X0) / (X1 - X0) * (now - t0)));
      let p = null;
      for (const q of inWinPts) { if (q.t <= t) p = q; else break; }
      let g = null;
      for (const e of steps) { if (e.t <= t) g = e; else break; }
      const run = runs.find(r => r.s <= t && r.e >= t);
      const ev = evs.find(e => Math.abs(hx(e.t) - x) < 14);
      const f = v => `${+(+v).toFixed(1)}°`;
      const goalTxt = !g ? null : parked(g) ? "Goal paused" : `Goal ${g.target_high != null ? `${f(g.target_temp)}–${f(g.target_high)}` : f(g.target_temp)}`;
      return {
        x: hx(t), y: p ? ty(p.v) : undefined,
        t: [this._tipTime(t), p ? `Room ${f(p.v)}` : null, goalTxt,
          run ? (run.a === "cooling" ? "Cooling" : "Heating") : "Idle",
          ev ? esc(this._reasonLabel(ev.reason)) : (g && !g.derived && g.reason ? esc(this._reasonLabel(g.reason)) : null)],
      };
    });
  }

  _hist7(days) {
    const ks = [-6, -5, -4, -3, -2, -1, 0].map(n => this._dayKey(n)), got = ks.filter(k => days[k]);
    const total = got.length ? got.reduce((a, k) => a + days[k].h + days[k].c, 0) : null;
    const head = `<div class="sk-row"><span class="sk-sm grow">7 days</span><b class="sk-n3">${this._hrs(total)}</b></div>`;
    if (!got.length) return `<section class="sk-card">${head}${this._histEmpty("chart-bar", "No days recorded yet")}</section>`;
    const maxM = Math.max(120, ...got.map(k => days[k].h + days[k].c)), px = m => Math.max(4, Math.round(m / maxM * 104));
    const cols = ks.map((k, i) => {
      const r = days[k], today = i === 6;
      const name = new Date(k + "T12:00").toLocaleDateString([], { weekday: "narrow" });
      const bars = !r ? '<i class="hatch"></i>' : r.h + r.c === 0 ? '<i class="off"></i>'
        : (r.h > 0 ? `<i class="heat" style="height:${px(r.h)}px"></i>` : "") + (r.c > 0 ? `<i class="cool" style="height:${px(r.c)}px"></i>` : "");
      const tip = [today ? "Today" : this._tipDay(k), ...(!r ? ["No record"] : [
        r.h > 0 || r.c === 0 ? `${this._fmtH(r.h)} heat` : null, r.c > 0 ? `${this._fmtH(r.c)} cool` : null,
        r.o != null ? `${Math.round(r.o)}° outside` : "No outside reading"])].filter(Boolean);
      return `<div class="hs-col ${today ? "on" : ""}" data-k="${k}" data-tip="${tip.join("|")}" role="img" aria-label="${tip.join(", ")}">${bars}<b>${name}</b><span>${r?.o != null ? `${Math.round(r.o)}°` : "—"}</span></div>`;
    }).join("");
    return `<section class="sk-card">${head}<div class="hs-scrub" data-scrub="d7"><div class="hs-week">${cols}</div><div class="hs-tip" hidden></div></div></section>`;
  }

  async _loadYearStats() {
    if (this._yearStats || this._yearStatsLoading) return;
    const ids = this._diagData?.entity_ids || {};
    const stat = [ids.outdoor_temp, ...Object.values(ids.zone_temps || {})].filter(Boolean);
    this._yearStatsLoading = true;
    try {
      const start = new Date(); start.setDate(1); start.setHours(0, 0, 0, 0); start.setMonth(start.getMonth() - 11);
      const [stats] = await Promise.all([
        stat.length ? this._hass.callWS({ type: "recorder/statistics_during_period", start_time: start.toISOString(),
          statistic_ids: stat, period: "month", types: ["mean", "min", "max"] }).catch(() => ({})) : {},
        this._ensureHistory(),
      ]);
      this._yearStats = stats || {};
    } finally {
      this._yearStatsLoading = false;
      if (this._activeMainTab === "history") this._repaint();
    }
  }

  _renderHistoryYear() {
    if (!this._yearStats) { this._loadYearStats(); return `<section class="sk-card"><div class="hs-empty">Loading…</div></section>`; }
    const days = this._runtimeDays();
    const keys = Object.keys(days).sort();
    const first = keys[0];
    const now = new Date();
    const todayK = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
    const months = [];
    for (let i = 11; i >= 0; i--) { const m = new Date(now.getFullYear(), now.getMonth() - i, 1); months.push([m.getFullYear(), m.getMonth() + 1]); }
    const MN = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const pad = n => String(n).padStart(2, "0");
    const mix = (hex, k) => {
      return `color-mix(in srgb, var(--sk-${hex}) ${Math.round(k * 100)}%, var(--sk-well))`;
    };
    // Every day: a square per day; no record and off are drawn differently
    const cal = months.map(([y, m]) => {
      const len = new Date(y, m, 0).getDate();
      let cells = "";
      for (let dd = 1; dd <= 31; dd++) {
        const k = `${y}-${pad(m)}-${pad(dd)}`;
        if (dd > len || k > todayK) { cells += `<i class="hs-c hs-c-none"></i>`; continue; }
        const r = days[k];
        const dk = new Date(y, m - 1, dd).toLocaleDateString([], { month: "short", day: "numeric" });
        if (!r) { cells += `<i class="hs-c hs-c-nr" data-k="${k}" data-tip="${dk}|No record"></i>`; continue; }
        const tot = r.h + r.c;
        if (tot < 1) { cells += `<i class="hs-c hs-c-off" data-k="${k}" data-tip="${dk}|Off${r.o != null ? `|${Math.round(r.o)}° outside` : ""}"></i>`; continue; }
        const heat = r.h >= r.c, k2 = Math.min(1, 0.25 + Math.max(r.h, r.c) / 600 * 0.75);
        cells += `<i class="hs-c ${k === todayK ? "hs-c-today" : ""}" style="background:${mix(heat ? "heat" : "cool", k2)}" data-k="${k}" data-tip="${dk}|${r.h > 0 ? `${this._fmtH(r.h)} heat` : ""}${r.h > 0 && r.c > 0 ? "|" : ""}${r.c > 0 ? `${this._fmtH(r.c)} cool` : ""}${r.o != null ? `|${Math.round(r.o)}° outside` : ""}"></i>`;
      }
      const cur = y === now.getFullYear() && m === now.getMonth() + 1;
      return `<span class="hs-ml ${cur ? "on" : ""}">${MN[m - 1]}</span><div class="hs-crow">${cells}</div>`;
    }).join("");
    // Monthly outside (low · average · high) and the average inside
    const ids = this._diagData?.entity_ids || {};
    const st = this._yearStats;
    const byMonth = (id) => {
      const o = {};
      for (const r of st[id] || []) { const d0 = new Date(r.start); o[`${d0.getFullYear()}-${d0.getMonth() + 1}`] = r; }
      return o;
    };
    const OUT = byMonth(ids.outdoor_temp);
    const activeZoneId = (this._diagData?.zones || []).find(z => z.is_active)?.id;
    const IN = byMonth((ids.zone_temps || {})[activeZoneId] || Object.values(ids.zone_temps || {})[0]);
    const W = this._chartW(), cw = (W - 40) / 12, cx = i => +(40 + cw * i + cw / 2).toFixed(1);
    const all = Object.values(OUT).flatMap(r => [r.min, r.max]).filter(x => x != null);
    const TMIN = all.length ? Math.floor(Math.min(...all) / 10) * 10 : 30, TMAX = all.length ? Math.ceil(Math.max(...all) / 10) * 10 : 100;
    const ty = t => +(190 - (t - TMIN) / Math.max(1, TMAX - TMIN) * 170).toFixed(1);
    let tsvg = "";
    for (let t = TMIN; t <= TMAX; t += 20) tsvg += `<line x1="40" y1="${ty(t)}" x2="${W}" y2="${ty(t)}" class="hs-grid"/>${this._svgT(32, ty(t), t + "°", 11, 600, "var(--sk-dim)", "end")}`;
    let msvg = "";
    const MAXH = Math.max(50, ...months.map(([y, m]) => {
      const p = `${y}-${pad(m)}-`;
      return keys.filter(k => k.startsWith(p)).reduce((a, k) => a + days[k].h + days[k].c, 0) / 60;
    }));
    months.forEach(([y, m], i) => {
      const x = cx(i), o = OUT[`${y}-${m}`], inn = IN[`${y}-${m}`];
      const cur = y === now.getFullYear() && m === now.getMonth() + 1;
      const lab = (yy) => this._svgT(x, yy, MN[m - 1][0], 12, cur ? 800 : 600, cur ? "var(--sk-ink)" : "var(--sk-dim)");
      tsvg += lab(212);
      if (o && o.mean != null) {
        tsvg += `<line x1="${x}" y1="${ty(o.max ?? o.mean)}" x2="${x}" y2="${ty(o.min ?? o.mean)}" class="hs-range"/>`;
        if (inn && inn.mean != null) tsvg += `<line x1="${x - 11}" y1="${ty(inn.mean)}" x2="${x + 11}" y2="${ty(inn.mean)}" class="hs-inside"/>`;
        tsvg += `<circle cx="${x}" cy="${ty(o.mean)}" r="14" class="hs-out"/>`
          + this._svgT(x, ty(o.mean), Math.round(o.mean), 11, 700, "var(--sk-card)");
      } else tsvg += `<line x1="${x}" y1="${ty((TMIN + TMAX) / 2) - 5}" x2="${x}" y2="${ty((TMIN + TMAX) / 2) + 5}" class="hs-nr"/>`;
      // Hours by month
      const p = `${y}-${pad(m)}-`, mk = keys.filter(k => k.startsWith(p));
      msvg += this._svgT(x, 192, MN[m - 1][0], 12, cur ? 800 : 600, cur ? "var(--sk-ink)" : "var(--sk-dim)");
      if (!mk.length) { msvg += `<rect x="${x - 13}" y="132" width="26" height="36" rx="6" class="hs-nrbar"/>`; return; }
      const h = mk.reduce((a, k) => a + days[k].h, 0) / 60, c = mk.reduce((a, k) => a + days[k].c, 0) / 60;
      const hh = h / MAXH * 130, ch = c / MAXH * 130;
      if (c > 0) msvg += `<rect x="${x - 13}" y="${(168 - ch).toFixed(1)}" width="26" height="${Math.max(3, ch).toFixed(1)}" rx="6" class="f-cool"/>`;
      if (h > 0) msvg += `<rect x="${x - 13}" y="${(168 - ch - hh).toFixed(1)}" width="26" height="${Math.max(3, hh).toFixed(1)}" rx="6" class="f-heat"/>`;
      msvg += this._svgT(x, 168 - ch - hh - 11, Math.round(h + c), 12, 800, "var(--sk-ink)");
    });
    // Outside vs running: one dot per day
    // 40-90° and 15 h normally, wider when a day went past that
    const od = keys.map(k => days[k].o).filter(o => o != null);
    const oLo = Math.min(40, Math.floor((Math.min(...od, 40) + 5) / 10) * 10), oHi = Math.max(90, Math.ceil((Math.max(...od, 90) - 5) / 10) * 10);
    const mTop = Math.max(900, ...keys.map(k => Math.ceil(Math.max(days[k].h, days[k].c) / 180) * 180));
    const sx = o => +(36 + (o - oLo + 10) / (oHi - oLo + 15) * (W - 46)).toFixed(1), sy = m => +(186 - m / mTop * 170).toFixed(1);
    let ssvg = "";
    for (const m of [0, mTop / 2, mTop]) ssvg += `<line x1="36" y1="${sy(m)}" x2="${W}" y2="${sy(m)}" class="hs-grid"/>${this._svgT(28, sy(m), m / 60 + "h", 11, 600, "var(--sk-dim)", "end")}`;
    for (let o = oLo; o <= oHi; o += 10) ssvg += this._svgT(sx(o), 206, o + "°", 11, 600, "var(--sk-dim)");
    for (const k of keys) {
      const r = days[k];
      if (r.o == null) continue;
      const cls = r.h + r.c < 1 ? "hs-dot-off" : r.h >= r.c ? "f-heat" : "f-cool";
      ssvg += `<circle cx="${sx(r.o)}" cy="${sy(Math.max(r.h, r.c))}" r="4.5" class="${cls}" style="opacity:.75"/>`;
    }
    const td = days[todayK];
    if (td?.o != null) ssvg += `<circle cx="${sx(td.o)}" cy="${sy(Math.max(td.h, td.c))}" r="10" class="hs-today"/>`;
    const H = keys.reduce((a, k) => a + days[k].h, 0), C = keys.reduce((a, k) => a + days[k].c, 0);
    const outs = Object.values(OUT);
    const hot = outs.reduce((a, r) => r.max != null && (!a || r.max > a.max) ? r : a, null);
    const cold = outs.reduce((a, r) => r.min != null && (!a || r.min < a.min) ? r : a, null);
    const mon = r => r ? MN[new Date(r.start).getMonth()] : "";
    const since = first ? new Date(first + "T12:00").toLocaleDateString([], { month: "short", day: "numeric" }) : "";
    const monthTip = which => (x) => {
      const i = Math.max(0, Math.min(11, Math.floor((x - 40) / cw)));
      const [y, m] = months[i], name = `${MN[m - 1]} ${y}`;
      if (which === "out") {
        const o = OUT[`${y}-${m}`], inn = IN[`${y}-${m}`];
        if (!o || o.mean == null) return { x: cx(i), t: [name, "No record"] };
        return { x: cx(i), y: ty(o.mean), t: [name, `${Math.round(o.mean)}° outside`,
          o.min != null && o.max != null ? `${Math.round(o.min)}–${Math.round(o.max)}°` : null,
          inn?.mean != null ? `${Math.round(inn.mean)}° inside` : null] };
      }
      const mk = keys.filter(k => k.startsWith(`${y}-${pad(m)}-`));
      if (!mk.length) return { x: cx(i), t: [name, "No record"] };
      const h = mk.reduce((a, k) => a + days[k].h, 0), c = mk.reduce((a, k) => a + days[k].c, 0);
      return { x: cx(i), t: [name, h > 0 || c === 0 ? `${this._fmtH(h)} heat` : null, c > 0 ? `${this._fmtH(c)} cool` : null, `${mk.length} day${mk.length === 1 ? "" : "s"}`] };
    };
    const dots = keys.filter(k => days[k].o != null).map(k => ({ k, x: sx(days[k].o), y: sy(Math.max(days[k].h, days[k].c)) }));
    const dotTip = (x, y) => {
      let best = null, bd = 30 * 30;
      for (const d of dots) { const dd = (d.x - x) ** 2 + (d.y - y) ** 2; if (dd < bd) { bd = dd; best = d; } }
      if (!best) return null;
      const r = days[best.k];
      return { x: best.x, y: best.y, guide: false, t: [best.k === todayK ? "Today" : this._tipDay(best.k), `${Math.round(r.o)}° outside`,
        r.h + r.c < 1 ? "Off" : r.h >= r.c ? `${this._fmtH(r.h)} heat` : `${this._fmtH(r.c)} cool`] };
    };
    const tile = (n, v, sub, col = "") => `<div class="sk-card sk-half"><span class="sk-sm">${n}</span><b class="sk-n3 ${col}">${v}</b><span class="sk-sm">${sub}</span></div>`;
    return `
      <div class="hs-four">
        ${tile("Heat", keys.length ? `${Math.round(H / 60)}<small>h</small>` : "—", since ? `Since ${since}` : "", "heat")}
        ${tile("Cool", keys.length ? `${Math.round(C / 60)}<small>h</small>` : "—", since ? `Since ${since}` : "", "cool")}
        ${tile("Hottest", hot ? `${Math.round(hot.max)}°` : "—", mon(hot))}
        ${tile("Coldest", cold ? `${Math.round(cold.min)}°` : "—", mon(cold))}
      </div>
      <section class="sk-card hs-y">
        <div class="hs-hrow"><b class="sk-sm">Every day</b>
          <span class="hs-key"><i class="f-heatbg"></i>Heat<i class="f-coolbg"></i>Cool<i class="hs-c-off"></i>Off<i class="hs-c-nr"></i>No record</span></div>
        <div class="hs-scrub" data-scrub="cal"><div class="hs-cal">${cal}</div><div class="hs-tip" hidden></div></div>
      </section>
      <section class="sk-card hs-y">
        <div class="hs-hrow"><b class="sk-sm">Outside by month</b><span class="hs-key"><i class="hs-key-in"></i>Inside</span></div>
        ${this._scrubWrap("yout", `<svg class="hs-svg" viewBox="0 0 ${W} 222" role="img" aria-label="Monthly outside low, average and high, with the average inside">${tsvg}</svg>`, monthTip("out"))}
      </section>
      <section class="sk-card hs-y">
        <b class="sk-sm">Hours running</b>
        ${this._scrubWrap("yhrs", `<svg class="hs-svg" viewBox="0 0 ${W} 200" role="img" aria-label="Heating and cooling hours per month">${msvg}</svg>`, monthTip("hrs"))}
      </section>
      <section class="sk-card hs-y">
        <b class="sk-sm">Outside vs running</b>
        ${this._scrubWrap("ysc", `<svg class="hs-svg" viewBox="0 0 ${W} 216" role="img" aria-label="One dot per day: hours running against the outside average">${ssvg}</svg>`, dotTip)}
      </section>`;
  }

  // ── Settings ──────────────────────────────────────────────────────────────
  // Cards grouped by what each setting decides. A card shows its value as a
  // picture; tapping it opens a sheet with the controls. Switches flip at once.

  _settingsSections() {
    return [
      { id: "goals", label: "Away", keys: ["away_temp", "cooling_away_temp", "heat_cool_min_gap", "cooling_comfort"] },
      { id: "range", label: "Limits", keys: ["temp_min", "temp_max"] },
      { id: "hold", label: "Hold", keys: ["manual_override_minutes"] },
      { id: "season", label: "Season", keys: ["auto_season_switch", "seasonal_recommend_hours", "cool_lockout_temp", "heat_cool_min_gap", "heat_cool_settle_days"] },
      { id: "outside", label: "Outside", keys: ["outdoor_temp_sensor"] },
      { id: "zones", label: "Floors", keys: [] },
      { id: "windows", label: "Windows", keys: [] },
      { id: "chart", label: "Rooms", keys: [] },
    ];
  }

  _renderSettingsTab() {
    if (this._settingsLoading && !this._settingsData) {
      return `<div class="sk-stack"><div class="sk-card sk-sm" role="status">Loading…</div></div>`;
    }
    if (!this._settingsData) {
      return `<div class="sk-stack"><div class="sk-card">
        <div class="sk-note warn">${this._ic("alert-circle-outline")}<span>${this._settingsError ? `Settings didn't load: ${esc(this._settingsError)}` : "Settings didn't load"}</span></div>
        <button type="button" class="sk-go" id="settingsRetryBtn">Try again</button></div></div>`;
    }
    const c = k => this._settingsData[k];
    const d = this._diagData || {};
    const show = (v, unit = "") => v == null || v === "" ? "—" : `${v}${unit}`;
    const chev = this._ic("chevron-right");
    const li = (ic, name, value, attrs) => `<button type="button" class="sk-li" ${attrs}>${this._ic(ic)}<b class="grow">${name}</b><span class="sk-v">${value}</span>${chev}</button>`;
    const tog = (ic, name, on, attrs) => `<div class="sk-li sk-lt">${this._ic(ic)}<b class="grow">${name}</b><button type="button" class="sk-tg" role="switch" aria-label="${name}" aria-checked="${!!on}" ${attrs}></button></div>`;
    const open = id => `data-set-open="${id}"`;
    const vac = d.vacation_mode;
    const until = vac && new Date(vac.end_dt).toLocaleDateString([], { month: "short", day: "numeric" });
    const hold = c("manual_override_minutes");
    const holdTxt = hold == null ? "—" : hold >= 60 ? `${+(hold / 60).toFixed(1)}h` : `${hold}m`;
    const outside = d.features?.outdoor_temp;
    return `
      <div class="sk-stack st-page">
        <div class="st-cols">
          ${this._awayCard()}
          <section class="sk-card st-list" aria-label="Plan">
            ${tog("calendar-blank-outline", "Follow plan", d.schedule_enabled, `data-auto-toggle="schedule" data-on="${d.schedule_enabled ? 1 : 0}"`)}
            ${vac
              ? `<div class="sk-li sk-lt">${this._ic("bag-suitcase-outline")}<b class="grow">Vacation</b><span class="sk-v">Until ${until}</span><button type="button" class="st-stop" id="clearVacationBtn" aria-label="End vacation">End</button></div>`
              : li("bag-suitcase-outline", "Vacation", "Off", `id="setVacationBtn"`)}
            ${li("hand-back-right-outline", "Hold", holdTxt, open("hold"))}
            ${li("thermometer-lines", "Limits", c("temp_min") == null || c("temp_max") == null ? "—" : `${c("temp_min")}–${c("temp_max")}°`, open("range"))}
          </section>
          <section class="sk-card st-list" aria-label="Season">
            ${tog("swap-horizontal", "Auto season", c("auto_season_switch"), `data-cfg-now="auto_season_switch"`)}
            ${li("timer-outline", "Switch after", show(c("seasonal_recommend_hours"), "h"), open("season"))}
            ${li("snowflake-off", "AC off below", show(c("cool_lockout_temp"), "°"), open("season"))}
            ${li("arrow-expand-horizontal", "Keep apart", show(c("heat_cool_min_gap"), "°"), open("season"))}
            ${li("calendar-check-outline", "Settle", show(c("heat_cool_settle_days"), c("heat_cool_settle_days") === 1 ? " day" : " days"), open("season"))}
          </section>
          <section class="sk-card st-list" aria-label="House">
            ${li("home-outline", "Floors", (c("zones") || []).length, open("zones"))}
            ${li("thermometer", "Rooms", (c("rooms") || []).length, open("chart"))}
            ${li("window-closed-variant", "Windows", (c("window_sensors") || []).length, open("windows"))}
            ${li("weather-partly-cloudy", "Outside", outside != null ? `${Math.round(outside)}°` : "—", open("outside"))}
          </section>
        </div>
      </div>
      ${this._renderEntityDatalists()}
      ${this._setSheet ? this._renderSettingsSheet() : this._saveBarMarkup()}`;
  }

  _saveBarMarkup() {
    const n = Object.keys(this._draft).length;
    return `
      <div class="save-bar" id="saveBar" ${n ? "" : "hidden"}>
        <span id="saveBarText">${this._saveBarText()}</span>
        <span class="save-bar-sp"></span>
        <button class="btn btn-outline" id="discardAllBtn">Discard</button>
        <button class="btn btn-primary" id="saveAllBtn">Save</button>
      </div>`;
  }

  _renderSettingsSheet() {
    const id = this._setSheet;
    const sec = this._settingsSections().find(x => x.id === id);
    let body = "", title = sec?.label || "";
    switch (id) {
      case "goals":
        title = "Away";
        body = this._numField("away_temp", "Heat", "", { min: 32, max: 100 })
          + this._numField("cooling_away_temp", "Cool", "", { min: 60, max: 90 })
          + this._settingsClampWarning("cooling_away_temp", "Cool")
          + this._numField("heat_cool_min_gap", "Keep apart", "", { min: 0, max: 10, step: 0.5 })
          + this._numField("cooling_comfort", "Backup cool goal", "Plan blocks with no cool goal", { min: 60, max: 85 })
          + this._settingsClampWarning("cooling_comfort", "Backup cool goal");
        break;
      case "range":
        
        body = this._numField("temp_min", "Never below", "", { min: 32, max: 99 }) + this._numField("temp_max", "Never above", "", { min: 33, max: 100 });
        break;
      case "hold":
        title = "Hold";
        body = this._rangeField("manual_override_minutes", "Back to plan after", "", { min: 15, max: 480, step: 15, suffix: " min" });
        break;
      case "season":
        
        body = this._boolField("auto_season_switch", "Auto season", "")
          + this._rangeField("seasonal_recommend_hours", "Switch after", "", { min: 1, max: 72, step: 1, suffix: "h" })
          + this._numField("cool_lockout_temp", "AC off below", "Outside temperature", { min: 30, max: 70, step: 1 })
          + this._numField("heat_cool_min_gap", "Keep apart", "", { min: 0, max: 10, step: 0.5 })
          + this._rangeField("heat_cool_settle_days", "Settle after", "", { min: 1, max: 30, step: 1, suffix: " d" });
        break;
      case "outside": {
        title = "Outside";
        const sensor = this._cfg("outdoor_temp_sensor") || "";
        body = this._row("outdoor_temp_sensor", "Sensor", "", `
          <input type="text" class="set-entity" id="cfg-outdoor_temp_sensor" data-cfg="outdoor_temp_sensor" data-kind="entity"
                 list="dl-temp-sensors" value="${esc(sensor)}" placeholder="sensor.outside_temperature" spellcheck="false" autocomplete="off">
          <span class="set-reading" id="cfg-outdoor_temp_sensor-state">${this._entityReading(sensor)}</span>`);
        break;
      }
      case "zones": body = this._renderSettingsZonesCard(this._settingsData); break;
      case "windows": body = this._renderSettings_windows(); break;
      case "chart": body = this._renderSettings_chart(); break;
      default: body = "";
    }
    return `
      <div class="sk-scrim" id="stScrim"></div>
      <div class="sk-sheet" data-sheet="set-${id}" role="dialog" aria-modal="true" aria-label="${title}">
        <div class="sk-grab"></div>
        <div class="sk-row"><b class="sk-n2 grow">${title}</b><button type="button" class="sk-rd" id="stClose" aria-label="Close">${this._ic("close")}</button></div>
        <div class="st-body">${body}</div>
        ${sec && sec.keys.length ? this._saveBarMarkup() : ""}
      </div>`;
  }

  async _cfgNow(key, value) {
    try {
      await this._hass.callWS({ type: "gttc/set_config", [key]: value });
      this._settingsData = { ...this._settingsData, [key]: value };
      delete this._draft[key];
      await this._loadData();
    } catch (err) {
      this._showToast(`Not changed: ${err.message || err}`, "error");
      this._render();
    }
  }

  _attachSettingsSheetListeners() {
    const root = this.shadowRoot;
    root.querySelectorAll("[data-set-open]").forEach(b => b.addEventListener("click", () => {
      const id = b.dataset.setOpen;
      if (id === "plan") { this._activeMainTab = "schedule"; this._render(); return; }
      this._setSheet = id;
      this._editingZoneId = null;
      this._zoneFormData = null;
      this._render();
    }));
    root.querySelectorAll("[data-cfg-now]").forEach(b => b.addEventListener("click", () => {
      b.disabled = true;
      this._cfgNow(b.dataset.cfgNow, !this._settingsData?.[b.dataset.cfgNow]);
    }));
    const close = () => { this._setSheet = null; this._editingZoneId = null; this._zoneFormData = null; this._render(); };
    this._addClick("stClose", close);
    this._addClick("stScrim", close);
  }

  // The dial runs from the lowest goal allowed to the highest. The solid arc is
  // where the heat runs up to (and, in Both or Cool, where the AC starts); the
  // knob is the reading, whole degrees in the middle.
  _nowDial(o) {
    const s = this._schedule, LO = s.temp_min, HI = s.temp_max, R = 113, C = 135;
    const cl = v => Math.max(LO, Math.min(HI, v));
    const deg = v => (cl(v) - LO) / Math.max(1, HI - LO) * 240;
    const pt = v => { const a = (150 + deg(v)) * Math.PI / 180; return [C + R * Math.cos(a), C + R * Math.sin(a)]; };
    const f = n => n.toFixed(1);
    const arc = (a, b, col) => {
      const p = pt(a), q = pt(b);
      return `<path d="M${f(p[0])} ${f(p[1])}A${R} ${R} 0 ${deg(b) - deg(a) > 180 ? 1 : 0} 1 ${f(q[0])} ${f(q[1])}" fill="none" stroke="var(${col})" stroke-width="18" stroke-linecap="round"/>`;
    };
    let g = arc(LO, HI, "--sk-track");
    if (o.mode === "band") g += arc(LO, Math.max(o.lo, LO + .05), "--sk-heat") + arc(Math.min(o.hi, HI - .05), HI, "--sk-cool");
    else if (o.mode === "heat" && o.lo != null) g += arc(LO, Math.max(o.lo, LO + .05), "--sk-heat");
    else if (o.mode === "cool" && o.lo != null) g += arc(Math.min(o.lo, HI - .05), HI, "--sk-cool");
    if (o.cur != null) {
      const r = pt(o.cur);
      g += `<circle cx="${f(r[0])}" cy="${f(r[1])}" r="12" fill="var(--sk-card)" stroke="var(--sk-ink)" stroke-width="5"/>`;
    }
    const ST = { heating: ["Heating", "--sk-heatt"], cooling: ["Cooling", "--sk-coolt"], idle: ["Idle", "--sk-dim"], off: ["Off", "--sk-dim"], fan: ["Fan", "--sk-dim"] };
    const [word, col] = ST[o.act] || ["", "--sk-dim"];
    return `<div class="sk-dial">
      <svg viewBox="0 0 270 270" role="img" aria-label="${o.cur != null ? `Inside ${o.cur.toFixed(1)} degrees` : "No reading"}">${g}</svg>
      <div class="sk-dc"><b>${o.cur != null ? `${Math.round(o.cur)}°` : "—"}</b><span style="color:var(${col})">${o.cur == null ? "No reading" : word}</span></div>
      <span class="sk-end" style="left:24px">${LO}°</span><span class="sk-end" style="right:24px">${HI}°</span></div>`;
  }

  // One row of pills. items: [html, attributes, on, class when on]
  _seg(label, items) {
    return `<div class="sk-seg" role="group" aria-label="${label}">${items.map(([t, at, on, c = "on"]) =>
      `<button type="button" class="${on ? `on ${c}` : ""}" aria-pressed="${!!on}" ${at}>${t}</button>`).join("")}</div>`;
  }

  _isWide() { return (window.innerWidth || 0) >= 1000; }

  // How strongly a goal is tinted: the lowest heat goal in any plan is the
  // palest, the highest the deepest. Cooling runs the other way, colder is deeper.
  _tone(t, cool) {
    if (t == null) return "var(--sk-track)";
    const c = this._toneCache = this._toneCache || {};
    const k = cool ? "c" : "h";
    if (!c[k]) {
      const v = this._planKeys().flatMap(p => DAYS_ORDERED.flatMap(d => this._planDayList(p, d)))
        .map(e => cool ? this._coolOf(e) : e.target_temp).filter(x => x != null).map(Number);
      c[k] = v.length ? [Math.min(...v), Math.max(...v)] : [t, t];
    }
    const [a, b] = c[k];
    let q = b > a ? Math.max(0, Math.min(1, (t - a) / (b - a))) : .5;
    if (cool) q = 1 - q;
    return `color-mix(in srgb, var(${cool ? "--sk-cool" : "--sk-heat"}) ${Math.round(16 + q * 34)}%, var(--sk-card))`;
  }

  _nowRoomTiles(d) {
    const rooms = this._nowRooms();
    const out = d.features?.outdoor_temp, outId = d.entity_ids?.outdoor_temp;
    this._ensureRoomHist();
    const tile = (at, n, t, x) => `<button type="button" class="sk-room" ${at}><span>${esc(n)}</span><b>${t == null ? "—" : `${Math.round(t)}°`}</b>${this._roomSpark(x)}</button>`;
    return `<section class="sk-card sk-tight"><div class="sk-rooms">
      ${rooms.map(x => tile(`data-room-open="${x.i}" aria-label="${esc(x.r.name)}, ${x.t == null ? "no reading" : `${x.t.toFixed(1)} degrees`}"`, x.r.name, x.t, { ...x, col: "var(--sk-ink)" })).join("")}
      ${rooms.length ? "" : `<button type="button" class="sk-room" data-open-rooms><span>Rooms</span><b>${this._ic("plus")}</b></button>`}
      ${outId || out != null ? tile(outId ? `data-info="${esc(outId)}" aria-label="Outside, ${out == null ? "no reading" : `${Number(out).toFixed(1)} degrees`}"` : "disabled", "Outside", out, { t: out, r: { temp: outId }, col: "var(--sk-rain)" }) : ""}
    </div></section>`;
  }

  // Every room on one 24h chart, with humidity: opened from a room tile. A tap
  // on a row lights its line; the lit room's own history is behind the button.
  _renderRoomSheet() {
    if (!this._roomSheet || !this._diagData) return "";
    const rooms = this._nowRooms();
    if (!rooms.length) return "";
    this._ensureRoomHist();
    const g = this._nowGoal(this._diagData);
    return `<div class="sk-scrim" id="rmScrim"></div>
      <div class="sk-sheet" data-sheet="rooms" role="dialog" aria-modal="true" aria-label="Rooms">
        <div class="sk-grab"></div>
        <div class="sk-pin" id="nwChartCard">
          <div class="sk-row"><b class="sk-t grow" id="nwChartT">Rooms</b><b class="sk-n2" id="nwChartV"></b>
            <button type="button" class="sk-rd" id="rmInfo" aria-label="Room history" hidden>${this._ic("chart-line")}</button>
            <button type="button" class="sk-rd" id="rmClose" aria-label="Close">${this._ic("close")}</button></div>
          ${this._roomChart(rooms, g.off || g.lo == null ? null : g.lo)}
        </div>
        <div class="sk-list">${rooms.map(x => `
          <button type="button" class="nw-rrow sk-li" data-room="${x.i}" data-info="${esc(x.r.temp)}" style="--c:${x.col}">
            <span class="sw${x.t == null ? " off" : ""}"></span>
            <b class="nm grow">${esc(x.r.name)}</b>
            <span class="sk-sm">${x.via ? `via ${esc(x.via)}` : x.hu != null ? `${Math.round(x.hu)}% humidity` : x.t == null ? "not reporting" : ""}</span>
            <span class="rv${x.t == null ? " off" : ""}">${x.t == null ? (x.off ? "offline" : "—") : `${x.t.toFixed(1)}°`}</span>
          </button>`).join("")}</div>
      </div>`;
  }

  // Everything the week needs only now and then.
  _renderMoreSheet(plan) {
    const s = this._schedule;
    const custom = plan && s.presets?.[plan] && !s.presets[plan].is_builtin;
    const li = (id, ic, label, dis = false) => `<button type="button" class="sk-li" id="${id}" ${dis ? "disabled" : ""}>${this._ic(ic)}<b class="grow">${label}</b></button>`;
    return `<div class="sk-scrim" id="moreScrim"></div>
      <div class="sk-sheet" data-sheet="more" role="dialog" aria-modal="true" aria-label="More">
        <div class="sk-grab"></div>
        <div class="sk-row"><b class="sk-n2 grow">${esc(this._planLabel(plan))}</b><button type="button" class="sk-rd" id="moreClose" aria-label="Close">${this._ic("close")}</button></div>
        ${plan ? "" : `<div class="sx-basemode">${this._renderScheduleMode()}</div>`}
        <div class="sk-list" id="moreList">
          ${li("redoBtn", "redo", "Redo", !s.can_redo)}
          ${li("createPresetBtn", "plus", "New plan")}
          ${custom ? li("renamePresetBtn", "pencil-outline", "Rename") + li("deletePresetBtn", "delete-outline", "Delete plan") : ""}
          ${li("exportBtn", "export-variant", "Export")}
          ${li("importBtn", "import", "Import")}
        </div>
      </div>`;
  }

  // Minutes run, big number and small unit; a day not recorded is a dash
  _hrs(min) {
    if (min == null || isNaN(min)) return "—";
    return min >= 60 ? `${(min / 60).toFixed(1)}<small>h</small>` : `${Math.round(min)}<small>min</small>`;
  }

  _moreInfo(id) {
    this.dispatchEvent(new CustomEvent("hass-more-info", { detail: { entityId: id }, bubbles: true, composed: true }));
  }

  // Screens that carry the 24-hour chart
  _charts() {
    return this._activeMainTab === "history" || (this._activeMainTab === "now" && this._isWide());
  }

  // The last 24 hours: inside, goal and when it ran. Also on Now on a desktop.
  _histDay() {
    this._ensureHistory();
    const td = this._runtimeData?.today;
    const min = (this._isCooling() ? td?.cooling_min : this._isHeatCool() && td?.heating_min != null ? td.heating_min + (td.cooling_min || 0) : td?.heating_min) ?? null;
    return `<section class="sk-card"><div class="sk-row"><span class="sk-sm grow">Today</span><b class="sk-n3">${this._hrs(min)}</b></div>${this._hist24()}</section>`;
  }

  // The two away goals on the house's own range, with a note where the wall
  // thermostat's range stops a room short of one
  _awayCard() {
    const c = k => this._settingsData[k];
    const heat = c("away_temp"), cool = c("cooling_away_temp"), lo = c("temp_min"), hi = c("temp_max");
    const off = this._diagData?.zone_offset;
    const reach = (k, label) => {
      const cap = off != null && c(k) != null ? this._wallCap(c(k) + off) : null;
      if (cap == null) return "";
      return `<span class="sk-note warn">${this._ic("alert-circle-outline")}<span>${label} away reaches ${+(cap - off).toFixed(1)}° at ${c(k) + off > cap ? "most" : "least"}</span></span>`;
    };
    const ranged = lo != null && hi != null && hi > lo;
    const x = t => Math.max(0, Math.min(100, (t - lo) / (hi - lo) * 100)).toFixed(1);
    const knob = t => t == null ? "" : `<i class="k" style="left:${x(t)}%"></i>`;
    return `<button type="button" class="sk-card st-away" data-set-open="goals">
        <span class="sk-row"><span class="sk-sm grow">Away</span><b class="sk-n3"><span class="h">${heat ?? "—"}</span><em>–</em><span class="c">${cool ?? "—"}°</span></b></span>
        ${ranged ? `<span class="st-tr">${heat == null ? "" : `<i class="h" style="width:${x(heat)}%"></i>`}${cool == null ? "" : `<i class="c" style="left:${x(cool)}%"></i>`}${knob(heat)}${knob(cool)}</span>
        <span class="sk-row st-ends"><span class="grow">${lo}°</span><span>${hi}°</span></span>` : ""}
        ${reach("away_temp", "Heat")}${reach("cooling_away_temp", "Cool")}
      </button>`;
  }

  _styles() {
    return `
      :host {
        display: block;
        --gt-ground: #f4f5f7; --gt-surface: #ffffff; --gt-ink: #15181d; --gt-ink2: #5a6170;
        --gt-line: #e8eaee; --gt-accent: #2f6fdb; --gt-heat: #c2410c; --gt-cool: #1d5fd1;
        --primary: var(--gt-accent);
        --primary-text: var(--gt-ink);
        --secondary-text: var(--gt-ink2);
        --card-bg: var(--gt-surface);
        --divider: var(--gt-line);
        --bg: var(--gt-ground);
        --error: #b42318;
        --success: #16a34a;
        background: var(--gt-ground);
        min-height: 100%;
        font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        -webkit-font-smoothing: antialiased;
      }
      :host([dark]) {
        --gt-ground: #0f1115; --gt-surface: #1a1d23; --gt-ink: #eceef2; --gt-ink2: #9aa1ae;
        --gt-line: #2a2e36; --gt-accent: #7fa8ff; --gt-heat: #ff8a50; --gt-cool: #7fb0ff;
        --primary: #3d6fe0;
      }
      .panel { max-width: 1200px; margin: 0 auto; padding: 16px; color: var(--primary-text); }

      /* Header */
      .header {
        display: flex; align-items: center; justify-content: space-between;
        flex-wrap: wrap; gap: 12px; padding: 16px 0;
        border-bottom: 1px solid var(--divider); margin-bottom: 16px;
      }
      .header-left { display: flex; align-items: center; gap: 8px; }
      .header h1 { margin: 0; font-size: 22px; font-weight: 500; }
      .header-right { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }

      /* Status */

      /* Undo/redo */

      /* Selects */
      .mode-select {
        padding: 6px 12px; border-radius: 8px; border: 1px solid var(--divider);
        background: var(--card-bg); color: var(--primary-text); font-size: 14px; cursor: pointer;
      }

      /* Day tabs */

      /* Week overview */

      .week-row-timeline { flex: 1; position: relative; height: 32px; background: var(--bg); border-radius: 4px; overflow: hidden; }

      /* Timeline blocks */
      .timeline-block {
        position: absolute; top: 2px; bottom: 2px; border-radius: 3px;
        display: flex; align-items: center; justify-content: center; gap: 4px;
        cursor: pointer; font-weight: 500; transition: filter 0.1s;
        overflow: hidden; box-shadow: 0 1px 2px rgba(0,0,0,0.15); z-index: 1;
      }
      .timeline-block:hover { filter: brightness(1.1); z-index: 2; }
      .timeline-block.compact .block-temp { font-size: 11px; }
      .block-temp { font-size: 13px; font-weight: 600; text-shadow: 0 1px 2px rgba(0,0,0,0.3); }
      .block-time { font-size: 10px; opacity: 0.85; text-shadow: 0 1px 2px rgba(0,0,0,0.3); }

      /* Drag handles */
      .drag-handle {
        position: absolute; top: 0; bottom: 0; width: 8px; cursor: ew-resize; z-index: 5;
      }
      .drag-handle-left { left: 0; }
      .drag-handle-right { right: 0; }
      .drag-handle:hover { background: rgba(255,255,255,0.3); }

      /* On-peak overlay band */

      /* Now line */
      .now-line { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--error); z-index: 3; opacity: 0.7; }

      /* Day detail */

      /* Entry cards */

      /* Buttons */
      .btn {
        padding: 8px 16px; border-radius: 8px; border: none;
        cursor: pointer; font-size: 14px; font-weight: 500; transition: all 0.15s;
      }
      .btn:disabled { opacity: 0.4; cursor: not-allowed; }
      .btn-add { background: var(--primary); color: #fff; }
      .btn-add:hover { filter: brightness(0.9); }
      .btn-outline { background: transparent; color: var(--primary); border: 1px solid var(--primary); }
      .btn-outline:hover { background: var(--primary); color: #fff; }
      .btn-icon {
        padding: 6px; border-radius: 6px; background: transparent;
        border: 1px solid var(--divider); color: var(--primary-text); cursor: pointer;
        display: inline-flex; align-items: center; justify-content: center;
      }
      .btn-icon:hover:not(:disabled) { background: var(--primary); color: #fff; border-color: var(--primary); }
      .btn-icon ha-icon { --mdc-icon-size: 18px; }
      .btn-sm { padding: 4px 10px; font-size: 12px; border-radius: 6px; }
      .btn-cancel { background: transparent; color: var(--primary-text); border: 1px solid var(--divider); }
      .btn-save { background: var(--primary); color: #fff; }
      .btn-danger { color: var(--error); border-color: var(--error); }
      .btn-danger:hover { background: var(--error); color: #fff; }
      .btn-danger-fill { background: var(--error); color: #fff; border: none; }
      .btn-danger-fill:hover { filter: brightness(0.9); }

      /* Modal */
      .modal-overlay {
        position: fixed; top: 0; left: 0; right: 0; bottom: 0;
        background: rgba(0,0,0,0.5); display: flex; align-items: center;
        justify-content: center; z-index: 1000;
      }
      .modal {
        background: var(--card-bg); border-radius: 16px; padding: 24px;
        min-width: 340px; max-width: 460px; box-shadow: 0 8px 32px rgba(0,0,0,0.2);
        max-height: 90vh; overflow-y: auto;
      }
      .modal-wide { max-width: 600px; min-width: 400px; }
      .modal h3 { margin: 0 0 16px; font-size: 18px; font-weight: 500; }
      .modal-hint { font-size: 13px; color: var(--secondary-text); margin: 0 0 12px; }
      .form-row { margin-bottom: 14px; }
      .form-row label { display: block; font-size: 13px; font-weight: 500; color: var(--secondary-text); margin-bottom: 4px; }
      .form-row input[type="time"], .form-row input[type="number"], .form-row input[type="text"], .form-row select {
        width: 100%; padding: 8px 12px; border: 1px solid var(--divider); border-radius: 8px;
        font-size: 16px; background: var(--bg); color: var(--primary-text); box-sizing: border-box;
      }
      .form-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 20px; }

      /* Conflict warning */
      .conflict-warning {
        background: #fff3e0; border: 1px solid #ff9800; border-radius: 8px;
        padding: 8px 12px; margin-top: 8px; font-size: 13px; color: #e65100;
      }

      /* Day checkboxes */

      /* Export/import textarea */
      .export-textarea {
        width: 100%; min-height: 200px; padding: 12px; border: 1px solid var(--divider);
        border-radius: 8px; font-family: monospace; font-size: 12px; resize: vertical;
        background: var(--bg); color: var(--primary-text); box-sizing: border-box;
      }

      /* Main tab bar */

      /* Status tab */

      .status-loading { padding: 40px; text-align: center; color: var(--secondary-text); font-size: 15px; }
      .status-error-box { padding: 24px; background: var(--card-bg); border-radius: 12px; border: 1px solid var(--error-color,#db4437); display: flex; flex-direction: column; align-items: flex-start; gap: 12px; }
      .status-error-msg { color: var(--error-color,#db4437); font-size: 14px; line-height: 1.6; }
      .status-error-msg code { font-family: monospace; background: rgba(0,0,0,0.06); padding: 1px 4px; border-radius: 3px; }
      .status-error-msg small { color: var(--secondary-text); display: block; margin-top: 4px; }

      /* Stat cards */

      /* Chart */

      /* Status row 2 (zones + system side by side) */

      /* Status cards (zones / system) */

      /* Zone rows */
      .zone-row {
        display: flex; align-items: center; gap: 8px; padding: 6px 0;
        border-bottom: 1px solid var(--divider); font-size: 14px;
      }
      .zone-row:last-child { border-bottom: none; }
      .zone-row.zone-active .zone-name { font-weight: 600; }
      .zone-name { flex: 1; }

      /* System table */

      /* Debug card */

      /* Status footer */

      /* Windows open badge in header */

      /* Window card */

      .win-sensor-list { display: flex; flex-direction: column; gap: 4px; }
      .win-empty { font-size: 13px; color: var(--secondary-text); padding: 4px 0; }
      .win-sensor-row {
        display: flex; align-items: center; gap: 8px; font-size: 13px;
        padding: 6px 8px; border-radius: 6px; background: var(--bg);
      }
      .win-sensor-row ha-icon { --mdc-icon-size: 16px; color: var(--secondary-text); flex-shrink: 0; }
      .win-sensor-id { flex: 1; font-family: monospace; font-size: 12px; word-break: break-all; }
      .win-remove-btn {
        background: none; border: none; cursor: pointer; padding: 2px;
        color: var(--secondary-text); border-radius: 4px; display: flex; align-items: center;
        flex-shrink: 0;
      }
      .win-remove-btn:hover { color: var(--error); background: rgba(0,0,0,0.06); }
      .win-remove-btn ha-icon { --mdc-icon-size: 16px; }
      .win-add-row { display: flex; gap: 8px; align-items: center; }
      .win-input {
        flex: 1; padding: 7px 10px; border: 1px solid var(--divider); border-radius: 6px;
        font-size: 13px; font-family: monospace; background: var(--bg);
        color: var(--primary-text); min-width: 0;
      }
      .win-input:focus { outline: none; border-color: var(--primary); }

      /* Settings tab */

      .settings-card {
        background: var(--card-bg); border-radius: 12px; border: 1px solid var(--divider); overflow: hidden;
      }
      .settings-card-title {
        display: flex; align-items: center; gap: 8px;
        padding: 14px 16px; font-size: 15px; font-weight: 600;
        border-bottom: 1px solid var(--divider); background: var(--bg);
      }
      .settings-card-title ha-icon { --mdc-icon-size: 20px; color: var(--primary); }
      .settings-card-body { padding: 16px; display: flex; flex-direction: column; gap: 16px; }
      .settings-card-footer {
        padding: 12px 16px; border-top: 1px solid var(--divider);
        display: flex; justify-content: flex-end; background: var(--bg);
      }

      .settings-field { display: flex; flex-direction: column; gap: 6px; }
      .settings-field label { font-size: 13px; font-weight: 500; color: var(--primary-text); }
      .settings-hint { font-size: 12px; color: var(--secondary-text); }

      .settings-field input[type="number"],
      .settings-field input[type="text"],
      .settings-field select {
        padding: 8px 12px; border-radius: 8px; border: 1px solid var(--divider);
        background: var(--card-bg); color: var(--primary-text); font-size: 14px; width: 100%;
        box-sizing: border-box;
      }
      .settings-field input[type="number"]:focus,
      .settings-field input[type="text"]:focus,
      .settings-field select:focus { outline: none; border-color: var(--primary); }
      .settings-field input[type="range"] {
        width: 100%; max-width: 300px; accent-color: var(--primary);
      }

      /* Toggle switch */
      .toggle-switch { position: relative; display: inline-block; width: 44px; height: 24px; flex-shrink: 0; margin-top: 2px; }
      .toggle-switch input { opacity: 0; width: 0; height: 0; }
      .toggle-slider {
        position: absolute; cursor: pointer; inset: 0; background: var(--divider);
        border-radius: 24px; transition: 0.2s;
      }
      .toggle-slider::before {
        content: ""; position: absolute; width: 18px; height: 18px; left: 3px; bottom: 3px;
        background: #fff; border-radius: 50%; transition: 0.2s;
      }
      .toggle-switch input:checked + .toggle-slider { background: var(--primary); }
      .toggle-switch input:checked + .toggle-slider::before { transform: translateX(20px); }

      /* Primary save button */
      .btn-primary {
        background: var(--primary); color: #fff; border: none;
        padding: 8px 20px; border-radius: 8px; font-size: 14px; font-weight: 500; cursor: pointer;
      }
      .btn-primary:hover { filter: brightness(1.1); }

      /* Schedule tab (v2.6) */
      .sx { display: flex; flex-direction: column; gap: 16px; font-variant-numeric: tabular-nums; }
      .sx-grow { flex: 1; }
      .sx-plans { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
      .sx-plan {
        text-align: left; background: var(--card-bg); color: var(--primary-text); border: 1px solid var(--divider);
        border-radius: 14px; padding: 13px 15px; display: flex; flex-direction: column; gap: 9px; cursor: pointer; font: inherit;
      }
      .sx-plan-on { border: 2px solid var(--primary-text); padding: 12px 14px; }
      .sx-plan-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; font-size: 15px; }
      .sx-mini { position: relative; display: block; height: 10px; border-radius: 5px; overflow: hidden; background: var(--bg); }
      .sx-mini i { position: absolute; top: 0; bottom: 0; }
      .sx-tools { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
      .sx-title { font-size: 21px; font-weight: 800; letter-spacing: -0.01em; }
      .sx-days { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
      .sx-segs { display: flex; flex-wrap: wrap; background: var(--bg); border: 1px solid var(--divider); border-radius: 10px; padding: 3px; gap: 2px; }
      .sx-segbtn { min-height: 34px; padding: 0 13px; border-radius: 8px; border: 0; background: transparent; color: var(--secondary-text); font: inherit; font-size: 14px; font-weight: 600; cursor: pointer; }
      .sx-segbtn[aria-pressed="true"] { background: var(--card-bg); color: var(--primary-text); font-weight: 700; box-shadow: 0 1px 2px rgba(0,0,0,.15); }
      .sx-seg {
        position: absolute; top: 0; bottom: 0; border: 0; border-right: 2px solid var(--card-bg); box-sizing: border-box;
        display: flex; flex-direction: column; justify-content: center; align-items: flex-start; gap: 2px; padding: 0 14px;
        color: #fff; font: inherit; cursor: pointer; overflow: hidden; text-shadow: 0 1px 2px rgba(0,0,0,.35);
      }
      .sx-seg-live { box-shadow: inset 0 -4px 0 rgba(255,255,255,.85); }
      .sx-nowline { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--primary-text); pointer-events: none; }
      .sx-nowline b { position: absolute; bottom: 5px; left: 6px; font-size: 10px; font-weight: 800; letter-spacing: .06em; color: var(--primary-text); background: var(--card-bg); padding: 1px 4px; border-radius: 4px; }
      /* Block editor drawer */
      .sx-scrim { position: fixed; inset: 0; background: rgba(0,0,0,.45); z-index: 1000; }
      .sx-drawer {
        position: fixed; top: 0; right: 0; bottom: 0; width: min(540px, 100vw); z-index: 1001;
        background: var(--card-bg); color: var(--primary-text); box-shadow: -12px 0 40px rgba(0,0,0,.3);
        display: flex; flex-direction: column;
      }
      .sx-drh { padding: 20px 24px 14px; border-bottom: 1px solid var(--divider); display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; }
      .sx-drb { flex: 1; overflow-y: auto; padding: 18px 24px; display: flex; flex-direction: column; gap: 14px; }
      .sx-drf { padding: 14px 24px; border-top: 1px solid var(--divider); display: flex; gap: 10px; align-items: center; flex-wrap: wrap; }
      .sx-big-btn { min-height: 44px; padding: 0 20px; font-size: 15px; font-weight: 600; }
      .sx-zones { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; margin-top: -6px; }
      .sx-zone { text-align: left; display: flex; flex-direction: column; gap: 3px; padding: 11px 13px; border-radius: 12px; border: 1px solid var(--divider); background: var(--card-bg); color: var(--primary-text); font: inherit; cursor: pointer; }
      .sx-zone[aria-pressed="true"] { border: 2px solid var(--primary-text); padding: 10px 12px; background: var(--bg); }
      .sx-step { width: 40px; height: 40px; border-radius: 10px; border: 1px solid var(--divider); background: var(--card-bg); color: var(--primary-text); font: inherit; font-size: 22px; font-weight: 600; cursor: pointer; }

      /* Toast */
      .toast {
        position: fixed; bottom: 24px; left: 50%; transform: translateX(-50%);
        padding: 12px 24px; border-radius: 8px; font-size: 14px; font-weight: 500;
        box-shadow: 0 4px 12px rgba(0,0,0,0.25); z-index: 9999; white-space: nowrap;
        animation: toast-in 0.2s ease;
      }
      .toast-success { background: var(--success-color, #43a047); color: #fff; }
      .toast-error { background: var(--error-color, #db4437); color: #fff; }
      @keyframes toast-in {
        from { opacity: 0; transform: translateX(-50%) translateY(8px); }
        to   { opacity: 1; transform: translateX(-50%) translateY(0); }
      }

      /* Person entity selector */

      /* Zone list */
      .zone-list { display: flex; flex-direction: column; gap: 8px; }
      .zone-row {
        display: flex; align-items: center; gap: 12px;
        padding: 10px 12px; border-radius: 8px;
        background: var(--bg); border: 1px solid var(--divider);
      }
      .zone-row.zone-active { border-color: var(--primary); background: rgba(var(--primary-rgb, 3,169,244), 0.06); }
      .zone-info { flex: 1; min-width: 0; }
      .zone-name {
        display: flex; align-items: center; gap: 6px;
        font-size: 14px; font-weight: 500; color: var(--primary-text);
      }
      .zone-active-icon { --mdc-icon-size: 14px; color: var(--primary); }
      .zone-meta { font-size: 12px; color: var(--secondary-text); margin-top: 2px; }
      .zone-actions { display: flex; align-items: center; gap: 6px; flex-shrink: 0; }
      .zone-card-footer { justify-content: space-between; }
      .settings-hint-inline { font-size: 12px; color: var(--secondary-text); font-weight: 400; }
      .btn-danger { color: var(--error-color, #db4437) !important; }
      .btn-danger:hover { background: rgba(219,68,55,0.08) !important; }

      /* Responsive */
      @media (max-width: 600px) {
        .header { flex-direction: column; align-items: flex-start; }
      }

      /* ── Command Center ─────────────────────────────────────────────── */

      /* Automation panel */

      /* Quick panel */

      /* Override banner */

      /* Mini zones */

      /* TOU rate */

      /* Schedule section card */

      /* Command center footer */

      /* ── Boost buttons ─────────────────────────────────────────────────── */

      /* ── Vacation banner ─────────────────────────────────────────────────── */

      /* ── Block badges ────────────────────────────────────────────────────── */
      .block-badge {
        display: inline-block; font-size: 10px; padding: 1px 4px; border-radius: 3px;
        margin-left: 3px; opacity: 0.9; font-weight: 600;
      }
      .cool-badge { background: rgba(2,136,209,0.7); }
      .away-badge { background: rgba(100,100,100,0.6); }

      /* ── Runtime chart ───────────────────────────────────────────────────── */

      /* ── Season strip ────────────────────────────────────────────────────── */

      .block-badge.gap-badge { background: rgba(0,0,0,.28); }
      .heat-badge { background: rgba(230,81,0,0.75); }
      .clamp-badge { background: rgba(0,0,0,0.45); }

      /* ── v2.3 shell ──────────────────────────────────────────────────────── */
      @media (max-width: 560px) {
        .today-timeline .block-badge { display: none; }
        .today-timeline .timeline-block { padding: 0 1px; }
        .today-timeline .timeline-block .block-temp { font-size: 12px; }
      }

      /* ── Now ─────────────────────────────────────────────────────────────── */

      .now-today { grid-column: 1 / -1; }
      .rooms { display: grid; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); gap: 8px; }
      .room { display: flex; flex-direction: column; align-items: flex-start; gap: 2px; padding: 8px 10px; border-radius: 10px;
        border: 1px solid var(--divider); background: transparent; color: var(--primary-text); font: inherit; text-align: left; cursor: pointer; }
      .room:disabled { cursor: default; }
      .today-timeline { height: 48px; flex: none; }
      .today-timeline .timeline-block .block-temp { font-size: 13px; }
      .today-axis { position: relative; height: 14px; font-size: 11px; color: var(--secondary-text); }
      .today-axis span { position: absolute; transform: translateX(-50%); }
      .today-axis span:first-child { transform: none; }
      .today-axis span:last-child { transform: translateX(-100%); }

      /* ── History ─────────────────────────────────────────────────────────── */

      /* ── Settings ────────────────────────────────────────────────────────── */

      .set-lede { margin: 0 0 12px; font-size: 13px; color: var(--secondary-text); max-width: 64ch; }
      .set-row { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 6px 20px; align-items: center;
        padding: 14px 0; border-top: 1px solid var(--divider); }
      .set-row-stack { grid-template-columns: minmax(0, 1fr); }
      .set-row label { font-size: 14px; font-weight: 600; }
      .set-row-off { opacity: .45; }
      .set-row-dirty .set-num, .set-row-dirty .set-entity { border-color: #f9a825; background: color-mix(in srgb, #f9a825 10%, var(--card-bg)); }
      .set-row-dirty label::after { content: " •"; color: #f9a825; }
      .set-control { display: flex; align-items: center; gap: 8px; justify-self: end; flex-wrap: wrap; justify-content: flex-end; }
      .set-num { width: 84px; text-align: right; font: inherit; font-size: 16px; font-variant-numeric: tabular-nums; padding: 6px 8px;
        border: 1px solid var(--divider); border-radius: 8px; background: var(--card-bg); color: var(--primary-text); }
      .set-entity { font: inherit; font-size: 16px; padding: 6px 8px; border: 1px solid var(--divider); border-radius: 8px;
        background: var(--card-bg); color: var(--primary-text); max-width: 100%; }
      .set-entity { width: 300px; font-family: var(--code-font-family, monospace); font-size: 14px; }
      .set-unit { font-size: 13px; color: var(--secondary-text); }
      .set-range { width: 200px; }
      .set-out { min-width: 64px; text-align: right; font-weight: 600; font-variant-numeric: tabular-nums; }
      .set-reading { font-size: 12px; color: var(--secondary-text); flex-basis: 100%; text-align: right; }
      .win-sensor-row .set-reading { flex-basis: auto; margin-left: auto; }
      .ent-missing { color: var(--error); font-weight: 600; }
      .set-warn { margin: -4px 0 10px; padding: 10px 12px; border-radius: 9px; font-size: 13px;
        background: color-mix(in srgb, #f9a825 14%, var(--card-bg)); }
      .save-bar { position: sticky; bottom: 12px; z-index: 5; display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
        margin-top: 14px; padding: 10px 14px; border-radius: 12px; background: var(--primary-text); color: var(--card-bg);
        box-shadow: 0 8px 24px rgba(0,0,0,.25); font-size: 14px; }
      .save-bar[hidden] { display: none; }
      .save-bar-sp { flex: 1; }
      .save-bar .btn-outline { color: var(--card-bg); border-color: color-mix(in srgb, var(--card-bg) 45%, transparent); }
      @media (max-width: 560px) {
        .set-row { grid-template-columns: minmax(0, 1fr); }
        .set-control { justify-self: start; justify-content: flex-start; }
        .set-reading { text-align: left; }
        .set-entity { width: 100%; }
      }

      /* ── v2.7 kit: one shell shared with First Words and Kitchen ───────── */
      .panel { max-width: 1080px; padding: 0 20px 32px; }
      .header { border-bottom: 0; margin-bottom: 8px; padding: 28px 0 8px; align-items: flex-end; flex-wrap: nowrap; }
      .header-left { flex-direction: column; align-items: flex-start; gap: 2px; }
      .hd-eyebrow { font-size: 13px; font-weight: 600; color: var(--secondary-text); }
      .header h1 { font-size: 34px; font-weight: 800; letter-spacing: -0.02em; line-height: 1.1; }
      .dim { color: var(--secondary-text); font-weight: 500; }

      /* surfaces: fill, no outline; cards never nest */
:host { min-height: 100vh; }
      .status-error-box, .settings-card {
        border: 0; border-radius: 20px; }
      .sx-plan { border-color: transparent; border-radius: 20px; }
      .sx-plan-on { border-color: var(--primary-text); }
      .room, .sx-zone { border-color: transparent; border-radius: 16px; background: var(--bg); }
      .btn { border-radius: 999px; }
      .btn-primary, .btn-add { background: var(--gt-ink); color: var(--gt-surface); border-color: var(--gt-ink); }
      .btn-outline { color: var(--primary-text); border-color: var(--divider); }
      .btn-outline:hover { background: var(--bg); color: var(--primary-text); }
      .mode-select { border-radius: 12px; }

      /* tabs: underline on a wide screen, a bottom bar on a phone */
      @media (max-width: 700px) {
        .header { padding-top: 20px; flex-direction: row; align-items: flex-end; justify-content: space-between; }
      }

      /* Now: the number first */

      .now-today { grid-column: 1 / -1; }
      .today-timeline { height: 40px; border-radius: 12px; }
      .today-timeline .timeline-block { top: 0; bottom: 0; border-radius: 0; box-shadow: none; border-right: 2px solid var(--card-bg); box-sizing: border-box; }
      .timeline-block .block-temp, .timeline-block .block-time { text-shadow: none; }
      .now-line { background: var(--primary-text); width: 3px; border-radius: 2px; opacity: 1; }

      /* Settings: season and automations first */

      /* Schedule segments carry their own ink now */
      .sx-seg { text-shadow: none; }

      /* The block editor is a bottom sheet on a phone */
      @media (max-width: 700px) {
        .sx-drawer { top: auto; left: 0; width: 100vw; height: min(92vh, 100%); border-radius: 28px 28px 0 0;
          box-shadow: 0 -12px 40px rgba(0,0,0,.3); }
        .sx-drawer::before { content: ""; display: block; width: 40px; height: 5px; border-radius: 999px;
          background: var(--divider); margin: 8px auto 0; flex: none; }
        .sx-drf { padding-bottom: calc(14px + env(safe-area-inset-bottom)); }
      }
      /* ══ v2.8.0 — phone first ══════════════════════════════════════════ */
      .panel { max-width: 1100px; padding: 16px 16px 24px; }
      .header { border-bottom: 0; padding: 4px 4px 0; margin-bottom: 12px; align-items: flex-end; flex-wrap: nowrap; }
      .header h1 { font-size: 34px; font-weight: 800; letter-spacing: -0.02em; line-height: 1.1; }
      .header-left { flex-direction: column; align-items: flex-start; gap: 2px; }
      .hd-eyebrow { font-size: 13px; font-weight: 600; color: var(--secondary-text); }
      .live-chip { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px; border-radius: 999px;
        background: var(--card-bg); font-size: 12px; font-weight: 600; color: var(--secondary-text); }
      .live-chip i { width: 8px; height: 8px; border-radius: 999px; background: var(--success); }
      .card { background: var(--card-bg); border-radius: 22px; border: 0; box-shadow: none; color: var(--primary-text); }
      button.card { font: inherit; cursor: pointer; text-align: left; }
      .c-heat { color: var(--gt-heat); } .c-cool { color: var(--gt-cool); }
      .f-heat { fill: var(--gt-heat); } .f-cool { fill: var(--gt-cool); }
      .dim { color: var(--secondary-text); }

      /* Tabs: pills on a wide screen, a bottom bar on a phone */
      @media (max-width: 760px) {
        /* The house dock (2.11.0): the floating pill every house app shares with
           Skylight, led by Home. The current tab is a tinted lens. */
      }

      /* What the shared bar covers, from the bar itself */
      :host { box-sizing: border-box; padding-left: var(--house-l, 0px); }
      .panel { padding-bottom: calc(var(--house-b, 0px) + 24px); }
      .save-bar { bottom: calc(var(--house-b, 0px) + 12px); }

      /* Now */
      .nw { display: flex; flex-direction: column; gap: 12px; }
      .nw-alerts { display: flex; flex-direction: column; gap: 8px; }
      .nw-alert { display: flex; align-items: center; gap: 10px; min-height: 48px; padding: 6px 8px 6px 14px; border-radius: 16px;
        background: #fdf0e4; color: #9a3412; }
      :host([dark]) .nw-alert { background: #3a2417; color: #ffb48a; }
      .nw-alert ha-icon { --mdc-icon-size: 20px; flex: none; }
      .nw-alert b { flex: 1; font-size: 15px; font-weight: 800; }
      .nw-abtn { border: 0; border-radius: 999px; height: 36px; padding: 0 14px; font: 700 14px Inter, system-ui, sans-serif;
        background: var(--card-bg); color: var(--primary-text); cursor: pointer; }
      .nw-cols { display: grid; gap: 12px; }
      @media (min-width: 900px) { .nw-cols { grid-template-columns: minmax(0, 420px) minmax(0, 1fr); align-items: start; } }
      .nw-dialcard { padding: 14px 14px 18px; display: flex; flex-direction: column; align-items: center; gap: 10px; }
      .dial { width: 100%; max-width: 340px; height: auto; display: block; }
      .nw-step { width: 64px; height: 64px; flex: none; border-radius: 999px; border: 0; background: var(--bg); color: var(--primary-text);
        display: flex; align-items: center; justify-content: center; cursor: pointer; }
      .nw-step ha-icon { --mdc-icon-size: 28px; }
      .nw-step:disabled { opacity: .35; cursor: default; }
      :host([dark]) .sx2 .sx-v-heat[aria-pressed="true"],
      :host([dark]) .sx2 .sx-v-cool[aria-pressed="true"], :host([dark]) .st-pp-heat, :host([dark]) .st-pp-cool { color: #0f1115; }
      .nw-rooms { display: grid; grid-template-columns: repeat(auto-fit, minmax(104px, 1fr)); gap: 8px; }
      .nw-room { border: 0; padding: 12px 14px; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .nw-room span { font-size: 13px; font-weight: 600; color: var(--secondary-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .nw-room b { font-size: 22px; font-weight: 800; letter-spacing: -0.02em; display: flex; align-items: center; gap: 8px; }
      .nw-room.on { box-shadow: inset 0 0 0 2.5px var(--primary-text); cursor: default; }
      .nw-room:disabled { opacity: 1; }
      .nw-dot { width: 10px; height: 10px; border-radius: 999px; flex: none; }
      .now-today { padding: 14px; }

      /* Schedule */
      .sx2 { display: flex; flex-direction: column; gap: 12px; }
      /* Two to a row, the add button across the foot: every plan in view
         rather than a strip whose last card is under the screen edge. */
      .sx2 .sx-plans { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
      .sx2 .sx-plans::-webkit-scrollbar { display: none; }
      .sx2 .sx-plan { flex: none; width: auto; min-width: 0; max-width: none; border: 0; border-radius: 18px; padding: 12px 14px; background: var(--card-bg);
        display: flex; flex-direction: column; gap: 9px; align-items: stretch; text-align: left; cursor: pointer; box-shadow: none; }
      .sx2 .sx-plan-on { box-shadow: inset 0 0 0 2.5px var(--primary-text); }
      .sx2 .sx-plan-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
      .sx2 .sx-plan-top b { font-size: 15px; font-weight: 800; white-space: nowrap; }
      .sx-rundot { width: 9px; height: 9px; border-radius: 999px; background: var(--success); flex: none; }
      .sx-chkdot { width: 9px; height: 9px; border-radius: 999px; background: #ea580c; flex: none; }
      .sx2 .sx-mini { position: relative; display: block; height: 8px; border-radius: 999px; overflow: hidden; background: var(--divider); }
      .sx2 .sx-mini i { position: absolute; top: 0; bottom: 0; }
      .sx2 .sx-plan-add { grid-column: 1 / -1; width: auto; height: 40px; padding: 0; flex-direction: row; align-items: center; justify-content: center; }
      .sx2 .sx-plan-add:nth-child(even) { grid-column: auto; height: auto; }
      .sx-week { padding: 14px; display: flex; flex-direction: column; gap: 10px; }
      .sx-bar { display: flex; align-items: center; gap: 6px; }
      .sx-grow { flex: 1; }
      .sx2 .sx-segs { display: flex; background: var(--bg); border-radius: 999px; padding: 4px; gap: 4px; flex-wrap: nowrap; }
      .sx2 .sx-segbtn { border: 0; border-radius: 999px; height: 36px; padding: 0 12px; display: inline-flex; align-items: center; gap: 6px;
        font: 700 13px Inter, system-ui, sans-serif; background: none; color: var(--primary-text); cursor: pointer; white-space: nowrap; }
      .sx2 .sx-segbtn ha-icon { --mdc-icon-size: 17px; }
      .sx2 .sx-segbtn[aria-pressed="true"] { background: var(--primary-text); color: var(--card-bg); }
      .sx2 .sx-v-heat[aria-pressed="true"] { background: var(--gt-heat); color: #fff; }
      .sx2 .sx-v-cool[aria-pressed="true"] { background: var(--gt-cool); color: #fff; }
      .sx-round { width: 40px; height: 40px; flex: none; border-radius: 999px; border: 0; background: var(--bg); color: var(--primary-text);
        display: flex; align-items: center; justify-content: center; cursor: pointer; }
      .sx-round:disabled { opacity: .35; cursor: default; }
      .sx-round-ink { background: var(--primary-text); color: var(--card-bg); }
      .sx-round:has(.sx-arm) { width: auto; padding: 0 12px; background: #fdecea; color: #b42318; font: 700 13px Inter, system-ui, sans-serif; }
      .sx-grid { display: grid; grid-template-columns: 30px minmax(0, 1fr); row-gap: 8px; column-gap: 8px; align-items: center; }
      .sx-dl { font-size: 13px; font-weight: 600; color: var(--secondary-text); }
      .sx-dl.on { font-weight: 800; color: var(--primary-text); }
      .sx-track { position: relative; height: 50px; border-radius: 12px; background: var(--bg); }
      .sx-track-tgt { box-shadow: 0 0 0 2px var(--divider); }
      .sx-track-gap { background: repeating-linear-gradient(135deg, var(--bg) 0 6px, var(--divider) 6px 8px); }
      .sx2 .sx-seg { position: absolute; top: 0; bottom: 0; border: 0; border-radius: 12px; padding: 0 8px; display: flex; align-items: center;
        gap: 6px; overflow: hidden; cursor: pointer; box-shadow: inset 0 0 0 1.5px var(--card-bg); font-family: inherit;
        flex-direction: row; justify-content: flex-start; text-align: left; min-width: 0; }
      .sx2 .sx-seg b { font-size: 17px; font-weight: 800; letter-spacing: -0.02em; }
      .sx2 .sx-seg span { margin-left: auto; font-size: 11px; font-weight: 700; opacity: .7; }
      .sx2 .sx-seg-live { box-shadow: inset 0 0 0 3px var(--primary-text); }
      .sx2 .sx-nowline { position: absolute; top: -4px; bottom: -4px; width: 3px; margin-left: -1.5px; border-radius: 2px; background: var(--primary-text); pointer-events: none; }
      .sx2 .sx-nowline b { display: none; }
      .sx-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: var(--secondary-text); }
      .sx-axis2 { display: flex; justify-content: space-between; font-size: 11px; font-weight: 600; color: var(--secondary-text); }
      .sx2 .sx-days { display: flex; align-items: center; gap: 8px; color: var(--secondary-text); }
      .sx2 .sx-days ha-icon { --mdc-icon-size: 20px; }
      .sx-issues { display: flex; flex-direction: column; gap: 6px; }
      .sx-issue { display: flex; gap: 8px; align-items: flex-start; font-size: 13px; font-weight: 600; color: #9a3412; }
      .sx-issue ha-icon { --mdc-icon-size: 18px; flex: none; }
      .sx-tools { display: flex; flex-wrap: wrap; gap: 8px; }
      .sx-pill { height: 40px; padding: 0 14px; border-radius: 999px; border: 0; background: var(--card-bg); color: var(--primary-text);
        display: inline-flex; align-items: center; gap: 6px; font: 700 13px Inter, system-ui, sans-serif; cursor: pointer; }
      .sx-pill ha-icon { --mdc-icon-size: 18px; }
      .sx-pill:disabled { opacity: .4; cursor: default; }
      .sx-pill-ink { background: var(--primary-text); color: var(--card-bg); }

      /* Sheets: from the bottom on a phone, from the side on a wide screen */
      .sx-scrim { position: fixed; inset: 0; background: rgba(21,24,29,.38); z-index: 1000; }
      .sx-drawer { position: fixed; z-index: 1001; background: var(--card-bg); color: var(--primary-text); display: flex; flex-direction: column;
        left: 0; right: 0; bottom: 0; top: auto; width: auto; height: auto; max-height: 88vh; border-radius: 28px 28px 0 0;
        padding: 10px 16px calc(16px + env(safe-area-inset-bottom)); box-shadow: 0 -12px 40px rgba(21,24,29,.18); }
      @media (min-width: 900px) {
        .sx-drawer { left: auto; top: 16px; right: 16px; bottom: 16px; width: 400px; max-height: none; border-radius: 24px; padding: 16px; }
        .sx-grab { display: none; }
      }
      .sx-grab { align-self: center; width: 40px; height: 5px; border-radius: 999px; background: var(--divider); margin-bottom: 8px; flex: none; }
      .sx-drawer .sx-drh { display: flex; align-items: center; gap: 8px; padding: 0 0 10px; border: 0; }
      .sx-drawer .sx-drh ha-icon { --mdc-icon-size: 22px; }
      .sx-drawer .sx-title { font-size: 22px; font-weight: 800; flex: 1; }
      .sx-drawer .sx-drb { overflow-y: auto; display: flex; flex-direction: column; gap: 12px; padding: 0; flex: 0 1 auto; }
      .sx-drawer .sx-drf { display: grid; grid-template-columns: 2fr 1fr; gap: 8px; padding: 12px 0 0; border: 0; }
      .sx-drawer .sx-big-btn { height: 54px; border-radius: 999px; font-size: 16px; font-weight: 700; }
      .sx-times { display: flex; align-items: center; gap: 8px; color: var(--secondary-text); }
      .sx-time { flex: 1; }
      .sx-time input { width: 100%; box-sizing: border-box; height: 60px; border-radius: 16px; border: 0; background: var(--bg); color: var(--primary-text);
        font: 800 20px Inter, system-ui, sans-serif; text-align: center; }
      .sx-dur { font-size: 13px; font-weight: 700; color: var(--secondary-text); min-width: 32px; text-align: right; }
      .sx-note { display: flex; align-items: center; gap: 8px; font-size: 13px; font-weight: 600; color: var(--secondary-text); }
      .sx-note ha-icon { --mdc-icon-size: 18px; }
      .sx-note-warn { color: #9a3412; }
      .sx-stp { display: flex; align-items: center; gap: 10px; background: var(--bg); border-radius: 16px; padding: 8px 8px 8px 14px; }
      .sx-stp > ha-icon { --mdc-icon-size: 22px; color: var(--secondary-text); margin-right: auto; }
      .sx-stp-heat > ha-icon { color: var(--gt-heat); } .sx-stp-cool > ha-icon { color: var(--gt-cool); }
      .sx-drawer .sx-step { width: 48px; height: 48px; border-radius: 999px; border: 0; background: var(--card-bg); color: var(--primary-text);
        font: 700 24px Inter, system-ui, sans-serif; cursor: pointer; }
      .sx-chip { width: 72px; height: 48px; border-radius: 14px; display: flex; align-items: center; justify-content: center; font-size: 24px; font-weight: 800; }
      .sx-split { display: flex; align-items: center; gap: 6px; font-size: 14px; font-weight: 600; color: var(--secondary-text); cursor: pointer; }
      .sx-split ha-icon { --mdc-icon-size: 18px; }
      .sx-split input { width: 20px; height: 20px; margin: 0 4px 0 0; accent-color: var(--primary-text); }
      .sx-drawer .sx-zones { display: grid; grid-template-columns: repeat(auto-fit, minmax(120px, 1fr)); gap: 8px; }
      .sx-drawer .sx-zone { border: 0; border-radius: 14px; height: 48px; background: var(--bg); color: var(--primary-text); font: 700 15px Inter, system-ui, sans-serif; cursor: pointer; display: block; padding: 0 10px; }
      .sx-drawer .sx-zone[aria-pressed="true"] { background: var(--primary-text); color: var(--card-bg); }
      .sx-dchips { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 5px; }
      .sx-dchip { height: 40px; border-radius: 12px; background: var(--bg); color: var(--secondary-text); display: flex; align-items: center;
        justify-content: center; font-size: 14px; font-weight: 800; border: 0; padding: 0; font-family: inherit; cursor: pointer;
        -webkit-tap-highlight-color: transparent; }
      .sx-dchip:focus-visible { outline: 2px solid var(--primary-text); outline-offset: 2px; }
      .sx-dchip.on { background: var(--primary-text); color: var(--card-bg); }

      /* History */
      .hs { display: flex; flex-direction: column; gap: 12px; }
      .hs-seg { display: flex; background: var(--card-bg); border-radius: 999px; padding: 4px; gap: 4px; }
      .hs-seg button { flex: 1; border: 0; border-radius: 999px; height: 38px; font: 700 14px Inter, system-ui, sans-serif; background: none;
        color: var(--secondary-text); cursor: pointer; }
      .hs-seg button[aria-pressed="true"] { background: var(--primary-text); color: var(--card-bg); }
      .hs-tiles { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 8px; }
      .hs-tiles-2 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      @media (min-width: 900px) { .hs-tiles-2 { grid-template-columns: repeat(4, minmax(0, 1fr)); } }
      .hs-tile { padding: 12px 14px; display: flex; flex-direction: column; gap: 4px; min-width: 0; }
      .hs-tile ha-icon { --mdc-icon-size: 20px; color: var(--secondary-text); }
      .hs-tile ha-icon.c-heat { color: var(--gt-heat); } .hs-tile ha-icon.c-cool { color: var(--gt-cool); }
      .hs-tile b { font-size: 24px; font-weight: 800; letter-spacing: -0.02em; }
      .hs-tile span { font-size: 12px; font-weight: 600; color: var(--secondary-text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .hs-card { padding: 14px 16px 10px; display: flex; flex-direction: column; gap: 6px; }
      .hs-h { font-size: 15px; font-weight: 800; }
      .hs-hrow { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; }
      .hs-svg { width: 100%; height: auto; display: block; overflow: visible; }
      .hs-scrub { position: relative; touch-action: pan-y; cursor: crosshair; -webkit-user-select: none; user-select: none; }
      .hs-scrub .hs-cal { cursor: pointer; }
      .hs-guide { position: absolute; top: 0; bottom: 0; width: 0; border-left: 1.5px solid var(--primary-text); opacity: .35; pointer-events: none; }
      .hs-gdot { position: absolute; width: 12px; height: 12px; margin: -6px 0 0 -6px; border-radius: 50%; background: var(--primary-text); box-shadow: 0 0 0 3px var(--card-bg); pointer-events: none; }
      .hs-tip { position: absolute; top: -8px; transform: translateY(-100%); z-index: 5; display: flex; align-items: baseline; gap: 8px; padding: 7px 11px;
        border-radius: 10px; background: var(--primary-text); color: var(--card-bg); font-size: 13px; font-weight: 600; flex-wrap: wrap; row-gap: 2px; max-width: 100%; box-sizing: border-box; pointer-events: none;
        box-shadow: 0 4px 14px rgba(0,0,0,.18); }
      .hs-tip b, .hs-tip span { white-space: nowrap; } .hs-tip b { font-weight: 800; }
      .hs-tip span { opacity: .8; }
      .hs-tip span::before { content: "·"; margin-right: 8px; opacity: .6; }
      .hs-guide[hidden], .hs-gdot[hidden], .hs-tip[hidden] { display: none; }
      .hs-grid { stroke: var(--divider); stroke-width: 1px; }
      .hs-curve { fill: none; stroke: var(--primary-text); stroke-width: 2.5px; stroke-linejoin: round; stroke-linecap: round; }
      .hs-evline { stroke: var(--divider); stroke-width: 1.2px; stroke-dasharray: 2 4; }
      .hs-ev { fill: var(--bg); } .hs-ev-warm { fill: #fdf0e4; }
      .hs-evi { fill: none; stroke: var(--primary-text); stroke-width: 2.4px; stroke-linecap: round; stroke-linejoin: round; }
      .hs-evi-warm { fill: none; stroke: #9a3412; stroke-width: 2.4px; stroke-linecap: round; stroke-linejoin: round; }
      .hs-outline { fill: none; stroke: var(--gt-accent); stroke-width: 1.5px; stroke-dasharray: 2 4; stroke-linecap: round; }
      .hs-zero { fill: var(--divider); }
      .hs-empty { display: flex; align-items: center; gap: 8px; padding: 30px 0; justify-content: center; color: var(--secondary-text); font-weight: 600; }
      .hs-key { display: flex; align-items: center; gap: 4px; font-size: 11px; font-weight: 600; color: var(--secondary-text); }
      .hs-key i { width: 9px; height: 9px; border-radius: 2px; display: inline-block; margin-left: 6px; }
      .f-heatbg { background: var(--gt-heat); } .f-coolbg { background: var(--gt-cool); }
      .hs-key .hs-key-in { width: 14px; height: 3px; background: var(--primary-text); }
      .hs-cal { display: grid; grid-template-columns: 28px minmax(0, 1fr); row-gap: 3px; column-gap: 6px; align-items: center; }
      .hs-ml { font-size: 11px; font-weight: 600; color: var(--secondary-text); }
      .hs-ml.on { font-weight: 800; color: var(--primary-text); }
      .hs-crow { display: grid; grid-template-columns: repeat(31, minmax(0, 1fr)); gap: 1.5px; }
      .hs-c { display: block; aspect-ratio: 1; border-radius: 2px; }
      .hs-c-none { visibility: hidden; }
      .hs-c-nr { background: var(--bg); box-shadow: inset 0 0 0 1px var(--divider); }
      .hs-c-off { background: var(--divider); }
      .hs-c-today { box-shadow: 0 0 0 1.5px var(--primary-text); }
      .hs-range { stroke: var(--divider); stroke-width: 7px; stroke-linecap: round; }
      .hs-inside { stroke: var(--primary-text); stroke-width: 3px; stroke-linecap: round; }
      .hs-nr { stroke: var(--divider); stroke-width: 1.5px; stroke-dasharray: 2 3; }
      .hs-nrbar { fill: none; stroke: var(--divider); stroke-width: 1px; stroke-dasharray: 2 3; }
      .hs-dot-off { fill: var(--divider); }
      .hs-today { fill: none; stroke: var(--primary-text); stroke-width: 2.5px; }

      /* Settings */
      .st { display: flex; flex-direction: column; gap: 12px; }
      .st-card { padding: 16px; display: flex; flex-direction: column; gap: 12px; border: 0; }
      .st-h { display: flex; align-items: center; gap: 8px; }
      .st-h > b { font-size: 17px; font-weight: 800; }
      .st-h ha-icon { --mdc-icon-size: 20px; }
      .st-grow { flex: 1; }
      .st-sub { font-size: 12px; font-weight: 600; color: var(--secondary-text); }
      .st-h .st-sub { font-size: 13px; font-weight: 700; }
      .st-strip { display: flex; align-items: stretch; border-radius: 16px; overflow: hidden; }
      .st-heat { background: color-mix(in srgb, var(--gt-heat) 12%, transparent); color: var(--gt-heat); }
      .st-cool { background: color-mix(in srgb, var(--gt-cool) 13%, transparent); color: var(--gt-cool); }
      .st-both { background: linear-gradient(90deg, color-mix(in srgb, var(--gt-heat) 12%, transparent), color-mix(in srgb, var(--gt-cool) 13%, transparent)); color: var(--primary-text); }
      .st-sl { width: 62px; flex: none; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 2px; font-size: 12px; font-weight: 800; }
      .st-sl ha-icon { --mdc-icon-size: 20px; }
      .st-ss { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 1px; padding: 10px 4px; border: 0;
        border-left: 1px solid color-mix(in srgb, var(--primary-text) 8%, transparent); background: none; color: inherit; font: inherit; cursor: pointer; }
      .st-sh { display: flex; align-items: center; gap: 5px; font-size: 12px; font-weight: 700; color: var(--secondary-text); }
      .st-sh ha-icon { --mdc-icon-size: 14px; }
      .st-sv { display: flex; align-items: center; gap: 5px; font-size: 20px; font-weight: 800; letter-spacing: -0.01em; white-space: nowrap; }
      .st-sv ha-icon { --mdc-icon-size: 15px; }
      .st-sv .c-heat { color: var(--gt-heat); } .st-sv .c-cool { color: var(--gt-cool); }
      .st-bandi { width: 14px; height: 3px; border-radius: 2px; background: linear-gradient(90deg, var(--gt-heat), var(--gt-cool)); display: block; }
      .st-cap { display: flex; align-items: center; gap: 3px; font-size: 11px; font-weight: 700; opacity: .85; }
      .st-cap ha-icon { --mdc-icon-size: 12px; }
      .st-both .st-cap { color: var(--secondary-text); opacity: 1; }
      .st-both .st-ss:last-child .st-cap { color: var(--gt-cool); opacity: .85; }
      .st-two { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
      .st-mini { text-align: left; }
      .st-pic { display: flex; align-items: center; gap: 4px; }
      .st-end { width: 34px; height: 34px; flex: none; border-radius: 999px; display: flex; align-items: center; justify-content: center; font-size: 13px; font-weight: 800; }
      .st-end ha-icon { --mdc-icon-size: 18px; }
      .st-end-warm { background: #fdf0e4; color: #9a3412; } .st-end-plain { background: var(--bg); color: var(--primary-text); }
      .st-grad { flex: 1; height: 8px; border-radius: 999px; background: linear-gradient(90deg, rgb(196,218,244), rgb(251,232,204), rgb(242,182,120), rgb(222,104,40)); }
      .st-dash { flex: 1; border-top: 2px dashed var(--divider); }
      .st-mid { font-size: 20px; font-weight: 800; }
      .st-path { display: flex; align-items: center; gap: 6px; border: 0; background: none; padding: 0; cursor: pointer; color: var(--primary-text); font: inherit; }
      .st-pp { height: 40px; padding: 0 12px; border-radius: 999px; display: inline-flex; align-items: center; gap: 6px; font-size: 14px; font-weight: 800; color: #fff; flex: none; }
      .st-pp ha-icon { --mdc-icon-size: 16px; }
      .st-pp-heat { background: var(--gt-heat); } .st-pp-cool { background: var(--gt-cool); }
      .st-arrow { flex: 1; display: flex; flex-direction: column; align-items: center; gap: 2px; min-width: 28px; }
      .st-arrow b { font-size: 14px; font-weight: 800; }
      .st-arrow ha-icon { --mdc-icon-size: 14px; display: none; }
      .st-arrow i { width: 100%; height: 2px; background: var(--primary-text); position: relative; }
      .st-arrow i::before, .st-arrow i::after { content: ""; position: absolute; top: -4px; width: 8px; height: 8px; border: solid var(--primary-text); border-width: 2px 2px 0 0; }
      .st-arrow i::after { right: 0; transform: rotate(45deg); } .st-arrow i::before { left: 0; transform: rotate(-135deg); }
      .st-label { font-size: 13px; font-weight: 800; color: var(--secondary-text); margin-bottom: -4px; }
      .st-three { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
      .st-four { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
      .st-mt { border: 0; background: var(--bg); color: var(--primary-text); border-radius: 14px; padding: 10px; display: flex; flex-direction: column;
        align-items: flex-start; gap: 3px; text-align: left; min-width: 0; cursor: pointer; font: inherit; }
      .st-mt ha-icon { --mdc-icon-size: 16px; color: var(--secondary-text); }
      .st-mt b { font-size: 20px; font-weight: 800; }
      .st-mt span { font-size: 12px; font-weight: 600; color: var(--secondary-text); line-height: 1.2; }
      .st-rows { gap: 0; }
      .st-rows .st-h { margin-bottom: 4px; }
      .st-row { display: flex; align-items: center; gap: 12px; padding: 10px 0; border-bottom: 1px solid var(--divider); }
      .st-row:last-child { border-bottom: 0; }
      .st-rowb { flex: 1; display: flex; align-items: center; gap: 12px; border: 0; background: none; padding: 0; text-align: left; color: var(--primary-text); cursor: pointer; font: inherit; min-width: 0; }
      .st-ri { flex: none; width: 38px; height: 38px; border-radius: 12px; background: var(--bg); display: flex; align-items: center; justify-content: center; }
      .st-ri ha-icon { --mdc-icon-size: 18px; }
      .st-rt { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
      .st-rt b { font-size: 15px; font-weight: 800; }
      .st-rt span { font-size: 12px; font-weight: 600; color: var(--secondary-text); }
      .st-sw { flex: none; width: 46px; height: 28px; border-radius: 999px; border: 0; padding: 3px; display: flex; align-items: center;
        background: var(--divider); cursor: pointer; justify-content: flex-start; }
      .st-sw.on { background: var(--primary-text); justify-content: flex-end; }
      .st-sw i { width: 22px; height: 22px; border-radius: 999px; background: #fff; box-shadow: 0 1px 2px rgba(0,0,0,.2); }
      .st-sw:disabled { opacity: .5; }
      .st-sheet .set-row { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 12px 0;
        border-bottom: 1px solid var(--divider); flex-wrap: wrap; }
      .st-sheet .set-row:last-child { border-bottom: 0; }
      .st-sheet .set-text { flex: 1 1 140px; min-width: 0; }
      .st-sheet .set-text label { font-size: 15px; font-weight: 800; color: var(--primary-text); }
      .st-sheet .settings-hint { font-size: 12px; font-weight: 600; color: var(--secondary-text); margin-top: 2px; }
      .st-sheet .set-control { display: flex; align-items: center; gap: 8px; flex: none; }
      .st-sheet .set-num { width: 84px; height: 44px; border-radius: 12px; border: 0; background: var(--bg); color: var(--primary-text);
        font: 800 18px Inter, system-ui, sans-serif; text-align: center; box-sizing: border-box; }
      .st-sheet .set-entity { height: 44px; border-radius: 12px; border: 0; background: var(--bg); color: var(--primary-text);
        font: 600 16px Inter, system-ui, sans-serif; padding: 0 12px; max-width: 100%; }
      .st-sheet .set-unit { font-size: 13px; font-weight: 700; color: var(--secondary-text); }
      .st-sheet .set-range { accent-color: var(--primary-text); width: 150px; }
      .st-sheet .set-out { font-size: 16px; font-weight: 800; min-width: 48px; text-align: right; }
      .st-sheet .toggle-slider { background: var(--divider); }
      .st-sheet .toggle-switch input:checked + .toggle-slider { background: var(--primary-text); }
      .st-sheet input[type="checkbox"] { accent-color: var(--primary-text); }
      .st-sheet .set-warn { font-size: 13px; font-weight: 600; color: #9a3412; background: #fdf0e4; border-radius: 12px; padding: 10px 12px; }
      .st-sheet .set-row-dirty .set-text label::after { content: " •"; color: #ea580c; }
      .st-sheet .save-bar { position: static; margin: 12px 0 0; border-radius: 16px; }
      /* Sidebar button, phones only: the title moves over beside it. */
      /* ══ v2.10.0 — Now is the dashboard's Climate tab ═══════════════════ */
      :host { --gt-track: #eceef1; --rm0: #7048e8; --rm1: #0c8599; --rm2: #5c940d; --rm3: #c2410c; --rm4: #d9822b; --rm5: #c2255c; }
      :host([dark]) { --gt-track: #2a2e36; --rm0: #9775fa; --rm1: #3bc9db; --rm2: #a9e34b; --rm3: #ff8a50; --rm4: #ffb547; --rm5: #f06595; }
      .nw-left, .nw-right { display: flex; flex-direction: column; gap: 12px; min-width: 0; }
      .nw-dialcard { padding: 16px 16px 18px; gap: 14px; }
      .nw-dial { position: relative; width: 100%; max-width: 320px; margin: 0 auto; }
      .nw-gauge { display: block; width: 100%; height: auto; }
      .nw-gauge .ax, .nw-chart .ax { font: 600 11px Inter, system-ui, sans-serif; fill: var(--secondary-text); }
      .nw-dialc { position: absolute; inset: 0; display: flex; flex-direction: column; align-items: center; justify-content: center; padding-bottom: 4%; pointer-events: none; }
      .nw-dialc b { font-size: 76px; font-weight: 300; letter-spacing: -0.04em; line-height: 1; }
      .nw-dialc sup { font-size: 0.4em; font-weight: 400; vertical-align: super; margin-left: 1px; }
      .nw-dialc span { margin-top: 8px; font-size: 12px; font-weight: 700; letter-spacing: 0.1em; text-transform: uppercase; color: var(--secondary-text); }
      .nw-goalrow { display: grid; grid-template-columns: 56px 1fr 56px; align-items: center; gap: 12px; width: 100%; margin-top: -42px; position: relative; }
      .nw-goalrow .nw-step { width: 56px; height: 56px; }
      .nw-goalrow .nw-step ha-icon { --mdc-icon-size: 24px; }
      .nw-goal { display: flex; flex-direction: column; align-items: center; min-width: 0; }
      .nw-goal b { font-size: 40px; font-weight: 300; letter-spacing: -0.03em; line-height: 1.1; color: var(--gt-heat); white-space: nowrap; }
      .nw-goal-cool b { color: var(--gt-cool); }
      .nw-goal-off b, .nw-goal-band b { color: var(--primary-text); }
      .nw-goal span { font-size: 12px; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--secondary-text); }
      .nw-bend { cursor: pointer; border-radius: 8px; padding: 0 2px; }
      .nw-bend[data-dial-sel="lo"] { color: var(--gt-heat); }
      .nw-bend[data-dial-sel="hi"] { color: var(--gt-cool); }
      .nw-bend.on { text-decoration: underline 3px; text-underline-offset: 7px; }
      .nw-hold { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 44px; padding: 4px 5px 4px 14px; border-radius: 16px;
        background: #fdf0e4; color: #9a3412; }
      :host([dark]) .nw-hold { background: #3a2417; color: #ffb48a; }
      .nw-hold ha-icon { --mdc-icon-size: 18px; flex: none; }
      .nw-hold b { flex: 1; font-size: 14px; font-weight: 700; }
      .nw-holdx { width: 36px; height: 36px; flex: none; border-radius: 999px; border: 0; background: var(--card-bg); color: inherit;
        display: grid; place-items: center; cursor: pointer; }
      .nw-seg { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); gap: 2px; width: 100%; padding: 4px; border-radius: 999px; background: var(--bg); box-sizing: border-box; }
      .nw-sb { border: 0; background: none; height: 40px; border-radius: 999px; font: 600 14px Inter, system-ui, sans-serif; color: var(--secondary-text);
        cursor: pointer; white-space: nowrap; padding: 0 6px; }
      .nw-sb.on { background: var(--primary-text); color: var(--card-bg); }
      .nw-sb-heat.on { background: var(--gt-heat); color: #fff; }
      .nw-sb-cool.on { background: var(--gt-cool); color: #fff; }
      .nw-sb.plan.on { background: var(--card-bg); color: var(--primary-text); box-shadow: 0 1px 4px rgba(21, 24, 29, 0.12); }
      .nw-sb:disabled { opacity: 0.6; }
      .now-today { cursor: pointer; }
      .nw-chartwrap { position: relative; }
      .nw-chartcard { position: sticky; top: 8px; z-index: 6; padding: 14px 16px 10px; box-shadow: 0 6px 22px rgba(21, 24, 29, 0.08); }
      :host([dark]) .nw-chartcard { box-shadow: 0 6px 22px rgba(0, 0, 0, 0.4); }
      .nw-ch-hd { display: flex; align-items: center; gap: 10px; }
      .nw-ch-hd ha-icon { --mdc-icon-size: 20px; color: var(--gt-heat); }
      .nw-ch-hd b { flex: 1; min-width: 0; font-size: 17px; font-weight: 800; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .nw-chip { flex: none; font-size: 12px; font-weight: 700; padding: 4px 10px; border-radius: 999px; background: var(--bg); color: var(--secondary-text); }
      .nw-chart { display: block; width: 100%; height: auto; margin-top: 8px; }
      .nw-chart .gr { stroke: var(--primary-text); stroke-opacity: 0.07; }
      .nw-chart .goal { stroke: var(--gt-heat); stroke-width: 1.5; stroke-dasharray: 2 5; stroke-linecap: round; }
      .nw-chart .ln, .nw-chart .ev { transition: opacity 0.3s, stroke-width 0.3s; }
      .nw-chart[data-act] .ln, .nw-chart[data-act] .ev { opacity: 0.14; }
      ${[...Array(12).keys()].map(i => `.nw-chart[data-act="${i}"] .r${i}`).join(", ")} { opacity: 1; stroke-width: 3.2; }
      .nw-roomlist { display: flex; flex-direction: column; gap: 6px; padding-top: 12px; }
      .nw-rrow { display: grid; grid-template-columns: 10px minmax(0, 1fr) 64px 62px; align-items: center; gap: 12px; height: 72px; padding: 0 16px;
        border: 0; border-radius: 22px; background: none; color: var(--primary-text); font: inherit; text-align: left; cursor: pointer; transition: background 0.3s, box-shadow 0.3s; }
      .nw-rrow.on { background: var(--card-bg); box-shadow: 0 2px 12px rgba(21, 24, 29, 0.07); }
      .nw-rrow .sw { width: 8px; height: 8px; border-radius: 4px; background: var(--c); }
      .nw-rrow .sw.off { background: transparent; border: 1.5px dashed var(--secondary-text); box-sizing: border-box; }
      .nw-rrow .nm { font-size: 17px; font-weight: 650; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      .nw-rrow .nm small { display: block; font-size: 13px; font-weight: 500; color: var(--secondary-text); }
      .nw-rrow .rv { font-size: 24px; font-weight: 300; text-align: right; white-space: nowrap; }
      .nw-rrow .rv.off { font-size: 15px; font-weight: 700; color: #b45309; }
      :host([dark]) .nw-rrow .rv.off { color: #fbbf24; }
      .nw-spk { display: block; }
      .nw-spk.none { border: 1.5px dashed var(--divider); border-radius: 6px; box-sizing: border-box; }
      .nw-spk.hatch { border-radius: 6px; background: repeating-linear-gradient(135deg, var(--divider) 0 3px, transparent 3px 7px); }
      .nw-empty { padding: 28px 0 20px; text-align: center; color: var(--secondary-text); font-size: 14px; font-weight: 600; }
      .nw-addrooms { border: 0; padding: 18px; display: flex; align-items: center; gap: 12px; }
      .nw-addrooms ha-icon { --mdc-icon-size: 22px; color: var(--gt-heat); }
      .nw-addrooms b { font-size: 17px; font-weight: 800; }
      .nw-addrooms span { margin-left: auto; font-size: 13px; font-weight: 600; color: var(--secondary-text); }
      .io-hd { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .io-keys { display: flex; gap: 18px; margin: 6px 0 10px; font-size: 13px; font-weight: 600; color: var(--secondary-text); }
      .io-key i { display: inline-block; width: 14px; height: 3px; border-radius: 2px; margin-right: 6px; vertical-align: middle; }
      .io-key.in i { background: var(--rm1); }
      .io-key.out i { background: var(--gt-heat); }
      .io-key b { margin-left: 6px; color: var(--primary-text); }
      .io-svg { display: block; width: 100%; height: 120px; }
      .io-a { stroke: none; }
      .io-a.in { fill: var(--rm1); opacity: 0.14; }
      .io-a.out { fill: var(--gt-heat); opacity: 0.12; }
      .io-l { fill: none; stroke-width: 2.2; stroke-linejoin: round; vector-effect: non-scaling-stroke; }
      .io-l.in { stroke: var(--rm1); }
      .io-l.out { stroke: var(--gt-heat); }
      .io-ax { display: flex; justify-content: space-between; margin-top: 4px; font-size: 11px; font-weight: 600; color: var(--secondary-text); }
      .rm-sw { width: 10px; height: 10px; border-radius: 5px; flex: none; }
      .rm-add { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
      .rm-add .win-input { font-size: 16px; }
      .st-three.st-four { grid-template-columns: repeat(4, minmax(0, 1fr)); }

      /* ── v2.19: the Skylight look ─────────────────────────────────────────
         Same tokens as the house dashboard. The older names above are pointed
         at them, so sheets and dialogs that still use those follow along. */
      :host {
        --sk-bg: #EEF2F7; --sk-card: #FFFFFF; --sk-well: #F2F4F8; --sk-ink: #111827; --sk-on: #FFFFFF;
        --sk-dim: #5B6577; --sk-line: #dfe4ec; --sk-al: #8a4f00; --sk-albg: #ffecc9;
        --sk-heat: #E8590C; --sk-cool: #0C8599; --sk-heatt: #A83C00; --sk-coolt: #0A6474; --sk-rain: #1d6fc4;
        --sk-shadow: 0 1px 2px rgba(16,24,40,.05), 0 14px 34px -18px rgba(16,24,40,.22);
        --sk-track: #E6EAF1; --sk-scrim: rgba(17,24,39,.38);
        --gt-ground: var(--sk-bg); --gt-surface: var(--sk-card); --gt-ink: var(--sk-ink); --gt-ink2: var(--sk-dim);
        --gt-line: var(--sk-line); --gt-accent: var(--sk-ink); --gt-heat: var(--sk-heatt); --gt-cool: var(--sk-coolt); --gt-track: var(--sk-track);
        --primary: var(--sk-ink); --primary-text: var(--sk-ink); --secondary-text: var(--sk-dim);
        --card-bg: var(--sk-card); --divider: var(--sk-line); --bg: var(--sk-well);
        background: var(--sk-bg); color: var(--sk-ink); font-variant-numeric: tabular-nums;
      }
      :host([dark]) {
        --sk-bg: #0A0E17; --sk-card: #131A26; --sk-well: #1A2231; --sk-ink: #EDF1F7; --sk-on: #0A0E17;
        --sk-dim: #93A0B4; --sk-line: #2a3344; --sk-al: #FFB547; --sk-albg: #2b2317;
        --sk-heat: #ff9557; --sk-cool: #56D4E4; --sk-heatt: #ff9557; --sk-coolt: #56D4E4; --sk-rain: #6CC0FF;
        --sk-shadow: 0 0 0 1px rgba(255,255,255,.03), 0 18px 40px -24px rgba(0,0,0,.8);
        --sk-track: #242E40; --sk-scrim: rgba(0,0,0,.6);
        --gt-ground: var(--sk-bg); --gt-surface: var(--sk-card); --gt-ink: var(--sk-ink); --gt-ink2: var(--sk-dim);
        --gt-line: var(--sk-line); --gt-accent: var(--sk-ink); --primary: var(--sk-ink); --error: #ff8a80;
      }
      .panel { max-width: 1180px; padding: 22px 14px 32px; font-size: 15px; font-weight: 600; }
      .content { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
      .panel button { font-family: inherit; }
      .sk-hd { padding: 0 6px; margin: 0 0 14px; }
      .sk-hd h1 { margin: 0; font-size: 32px; font-weight: 700; letter-spacing: -.03em; line-height: 1.15; }
      .sk-sm { font-size: 13px; font-weight: 600; color: var(--sk-dim); }
      .sk-card { display: block; background: var(--sk-card); border-radius: 24px; padding: 18px; box-shadow: var(--sk-shadow); min-width: 0; box-sizing: border-box; }
      .sk-tight { padding: 14px; }
      .sk-stack { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
      .sk-now { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; }
      .sk-row { display: flex; align-items: center; gap: 10px; }
      .grow { flex: 1; min-width: 0; }
      .sk-t { font-size: 17px; font-weight: 700; letter-spacing: -.01em; overflow-wrap: anywhere; }
      .sk-n2 { font-size: 22px; font-weight: 650; letter-spacing: -.02em; }
      .sk-n3 { font-size: 40px; font-weight: 700; letter-spacing: -.03em; line-height: 1; }
      .sk-n2.dim, .sk-n3.dim { color: var(--sk-dim); }

      .sk-seg { display: grid; grid-auto-flow: column; grid-auto-columns: minmax(0, 1fr); background: var(--sk-well); border-radius: 999px; padding: 4px; }
      .sk-seg button { height: 44px; border: 0; border-radius: 999px; background: none; color: var(--sk-dim); font-size: 13px; font-weight: 650; padding: 0 6px; cursor: pointer; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .sk-seg button.on { background: var(--sk-ink); color: var(--sk-on); cursor: default; }
      .sk-seg button.on.heat { background: var(--sk-heatt); }
      .sk-seg button.on.cool { background: var(--sk-coolt); }
      .sk-pm, .sk-rd { display: grid; place-items: center; flex: none; border: 0; border-radius: 50%; background: var(--sk-well); color: var(--sk-ink); cursor: pointer; padding: 0; }
      .sk-pm { width: 56px; height: 56px; }
      .sk-rd { width: 44px; height: 44px; }
      .sk-rd[hidden] { display: none; }
      .sk-rd.solid { background: var(--sk-ink); color: var(--sk-on); }
      .sk-pm:disabled, .sk-rd:disabled { opacity: .35; cursor: default; }
      .panel button:focus-visible, .panel [role="slider"]:focus-visible { outline: 3px solid var(--sk-rain); outline-offset: 2px; }
      .sk-pm, .sk-rd, .sk-room, .sk-seg button, .sk-plan, .sk-go { transition: transform .12s ease; }
      .sk-pm:active, .sk-rd:active, .sk-room:active, .sk-plan:active, .sk-go:active { transform: scale(.95); }
      .hatch { background: repeating-linear-gradient(135deg, var(--sk-line) 0 2px, transparent 2px 8px); }

      .sk-dial { position: relative; width: 270px; height: 218px; margin: 0 auto; }
      .sk-dial svg { position: absolute; inset: 0 auto auto 0; width: 270px; height: 270px; pointer-events: none; }
      .sk-dc { position: absolute; left: 0; right: 0; top: 84px; text-align: center; }
      .sk-dc b { display: block; font-size: 64px; line-height: 1; font-weight: 700; letter-spacing: -.04em; padding-left: .2em; }
      .sk-dc span { display: block; font-size: 13px; margin-top: 6px; }
      .sk-end { position: absolute; top: 206px; font-size: 11px; color: var(--sk-dim); }
      .sk-main > .sk-row { justify-content: space-between; }
      .sk-goal { text-align: center; }
      .sk-goal > b { display: flex; align-items: baseline; justify-content: center; font-size: 40px; line-height: 1; font-weight: 700; letter-spacing: -.03em; }
      .sk-goal .heat { color: var(--sk-heatt); }
      .sk-goal .cool { color: var(--sk-coolt); }
      .sk-goal .dim, .sk-goal i { color: var(--sk-dim); font-style: normal; font-weight: 500; }
      .sk-goal b button { font: inherit; letter-spacing: inherit; border: 0; background: none; padding: 6px 4px; margin: -6px 0; border-radius: 12px; cursor: pointer; border-bottom: 3px solid transparent; }
      .sk-goal b button.on { border-bottom-color: currentColor; }
      .sk-goal small { display: block; font-size: 10px; letter-spacing: .08em; color: var(--sk-dim); margin-top: 6px; }
      .sk-hold { display: flex; align-items: center; gap: 10px; background: var(--sk-well); border-radius: 999px; min-height: 48px; padding: 0 2px 0 16px; font-size: 13px; }
      .sk-hold b { flex: 1; font-weight: 650; }
      .sk-hold button { width: 44px; height: 44px; border: 0; background: none; color: var(--sk-ink); display: grid; place-items: center; cursor: pointer; border-radius: 50%; }

      .sk-strip { display: flex; flex-wrap: wrap; align-items: center; gap: 0 18px; background: var(--sk-albg); color: var(--sk-al); border-radius: 20px; min-height: 52px; padding: 4px 18px; font-size: 13px; }
      .sk-al { display: inline-flex; align-items: center; gap: 8px; min-height: 44px; }
      .sk-al b { font-weight: 650; }
      .sk-al button { min-height: 44px; border: 0; background: none; color: inherit; font-size: 13px; font-weight: 700; text-decoration: underline; text-underline-offset: 3px; cursor: pointer; padding: 0 4px; }

      .sk-rooms { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; }
      .sk-room { display: flex; flex-direction: column; text-align: left; border: 0; background: var(--sk-well); color: var(--sk-ink); border-radius: 17px; padding: 12px 12px 10px; min-height: 92px; min-width: 0; cursor: pointer; font-weight: 600; }
      .sk-room > span:first-child { font-size: 12px; line-height: 1.25; color: var(--sk-dim); overflow-wrap: anywhere; }
      .sk-room b { font-size: 22px; font-weight: 650; letter-spacing: -.02em; margin-top: 2px; }
      .sk-spk { display: block; width: 100%; height: 24px; margin-top: auto; border-radius: 6px; }

      .sk-bar { position: relative; height: 44px; border-radius: 14px; overflow: hidden; }
      .sk-bar.tall { height: 52px; }
      .sk-bl { position: absolute; top: 0; bottom: 0; border: 0; border-right: 2px solid var(--sk-card); box-sizing: border-box; padding: 0 0 0 10px; text-align: left; font-size: 13px; font-weight: 650; color: var(--sk-ink); overflow: hidden; white-space: nowrap; cursor: pointer; background-color: var(--sk-card); }
      .sk-bl:last-of-type { border-right: 0; }
      .sk-nowl { position: absolute; top: 0; bottom: 0; width: 3px; margin-left: -1px; background: var(--sk-ink); pointer-events: none; }
      .sk-ax { position: relative; height: 14px; margin-top: 8px; font-size: 11px; color: var(--sk-dim); }
      .sk-ax span { position: absolute; transform: translateX(-50%); white-space: nowrap; }
      .sk-ax span:first-child { transform: none; }
      .sk-ax span:last-child { transform: translateX(-100%); }

      /* sheets: from the bottom on a phone, a dialog in the middle on a desk */
      .sk-scrim { position: fixed; inset: 0; z-index: 60; background: var(--sk-scrim); }
      .sk-scrim.in { animation: skFade .2s ease both; }
      .sk-sheet { position: fixed; z-index: 61; left: 0; right: 0; bottom: 0; max-height: 90vh; max-height: 90dvh; overflow: auto; overscroll-behavior: contain; box-sizing: border-box;
        background: var(--sk-card); color: var(--sk-ink); border-radius: 28px 28px 0 0; padding: 10px 18px calc(28px + env(safe-area-inset-bottom)); display: flex; flex-direction: column; gap: 14px; }
      .sk-sheet > * { flex: none; }
      .sk-sheet.in { animation: skUp .28s cubic-bezier(.2,.8,.2,1) both; }
      .sk-grab { width: 40px; height: 4px; border-radius: 4px; background: var(--sk-line); margin: 0 auto; }
      @keyframes skFade { from { opacity: 0; } }
      @keyframes skUp { from { transform: translateY(40px); opacity: 0; } }
      .sk-pin { position: sticky; top: -10px; background: var(--sk-card); z-index: 1; padding: 10px 0 6px; margin: -10px 0 0; }
      .sk-pin .chart, .sk-pin #nwChart { width: 100%; height: auto; margin-top: 10px; }
      .sk-list { display: block; }
      .sk-li { display: flex; align-items: center; gap: 14px; width: 100%; min-height: 60px; border: 0; background: none; color: var(--sk-ink); text-align: left; font-size: 15px; font-weight: 600; padding: 0; cursor: pointer; border-radius: 0; box-sizing: border-box; }
      .sk-li + .sk-li { border-top: 1px solid var(--sk-line); }
      .nw-rrow.sk-li { min-height: 52px; margin: 0; }
      .nw-rrow.sk-li .sw { width: 18px; height: 4px; border-radius: 4px; background: var(--c); flex: none; }
      .nw-rrow.sk-li .sw.off { background: var(--sk-line); }
      .nw-rrow.sk-li .nm { font-size: 15px; font-weight: 600; }
      .nw-rrow.sk-li .rv { font-size: 17px; font-weight: 650; min-width: 52px; text-align: right; }
      .nw-rrow.sk-li .rv.off { color: var(--sk-dim); font-size: 13px; }
      .nw-rrow.sk-li.on { background: var(--sk-well); box-shadow: 0 0 0 8px var(--sk-well); border-radius: 6px; border-top-color: transparent; }

      @media (min-width: 720px) {
        .panel { padding: 28px 24px 40px; }
        .sk-rooms { grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); }
        .sk-sheet { left: 50%; right: auto; bottom: auto; top: 50%; transform: translate(-50%, -50%); width: 560px; border-radius: 28px; padding: 18px 24px 24px; }
        .sk-sheet.in { animation-name: skFade; }
        .sk-grab { display: none; }
        .sk-pin { top: -18px; }
      }
      @media (min-width: 1000px) {
        .sk-now { grid-template-columns: 400px minmax(0, 1fr); gap: 16px 20px; align-items: start; }
        .sk-side { gap: 16px; }
      }
      @media (prefers-reduced-motion: reduce) {
        .sk-pm, .sk-rd, .sk-room, .sk-seg button, .sk-plan, .sk-go { transition: none; }
        .sk-scrim.in, .sk-sheet.in { animation: none; }
      }

      .sk-goal b button.on { border-bottom: 0; text-decoration: underline; text-decoration-thickness: 3px; text-underline-offset: 7px; }
      .sk-goal b button { border-bottom: 0; }
      .nw-rrow.sk-li.on + .sk-li { border-top-color: transparent; }
      .sk-goal.big b { font-size: 64px; padding-left: .25em; }
      .sk-step { justify-content: space-between; }
      .sk-sched { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); }
      .sk-plans { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
      .sk-plan { border: 0; border-radius: 20px; background: var(--sk-card); color: var(--sk-ink); box-shadow: var(--sk-shadow); padding: 14px; min-height: 64px; text-align: left; font-size: 13px; font-weight: 650; cursor: pointer; display: flex; flex-direction: column; justify-content: space-between; min-width: 0; }
      .sk-plan.on { background: var(--sk-ink); color: var(--sk-on); }
      .sk-pt { display: flex; align-items: center; gap: 6px; width: 100%; }
      .sk-pt b { flex: 1; font-weight: 650; overflow-wrap: anywhere; }
      .sk-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--sk-al); flex: none; }
      .sk-plan.on .sk-dot { background: #FFB547; }
      :host([dark]) .sk-plan.on .sk-dot { background: #8a4f00; }
      .sk-plan .sk-dot.run { background: #1e8a4c; }
      .sk-plan.on .sk-dot.run { background: #5fd08c; }
      :host([dark]) .sk-plan .sk-dot.run { background: #5fd08c; }
      :host([dark]) .sk-plan.on .sk-dot.run { background: #1e8a4c; }
      .sk-mini { position: relative; display: block; width: 100%; height: 8px; border-radius: 4px; overflow: hidden; margin-top: 10px; }
      .sk-mini i { position: absolute; top: 0; bottom: 0; }
      .sk-go { width: 100%; min-height: 52px; border: 0; border-radius: 999px; background: var(--sk-ink); color: var(--sk-on); font-size: 15px; font-weight: 650; cursor: pointer; }
      .sk-go:disabled { opacity: .35; cursor: default; }
      .sk-week-card { padding: 16px 14px; }
      .sk-tools { gap: 8px; margin-bottom: 14px; }
      .sk-view { width: 148px; flex: none; }
      .sk-week { display: grid; grid-template-columns: 28px minmax(0, 1fr); gap: 8px; align-items: center; margin-bottom: 14px; }
      .sk-week .sk-ax { margin: 0; }
      .sk-dl { font-size: 12px; color: var(--sk-dim); }
      .sk-dl.on { color: var(--sk-ink); font-weight: 700; }
      .sk-week .sk-bl { box-shadow: none; border-radius: 0; min-width: 0; }
      .sk-note { display: flex; align-items: flex-start; gap: 8px; font-size: 13px; line-height: 1.4; color: var(--sk-dim); font-weight: 550; }
      .sk-week-card > .sk-note { margin-top: 14px; }
      .sk-note.warn { color: var(--sk-al); }
      .sk-days { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 4px; }
      .sk-days button { height: 44px; border: 0; border-radius: 14px; background: var(--sk-well); color: var(--sk-dim); font-size: 13px; font-weight: 650; cursor: pointer; }
      .sk-days button.on { background: var(--sk-ink); color: var(--sk-on); }
      .sk-tm { flex: 1; min-width: 0; height: 56px; box-sizing: border-box; border: 0; border-radius: 17px; background: var(--sk-well); color: var(--sk-ink); font: 650 16px/1 inherit; font-family: inherit; font-size: 16px; font-weight: 650; padding: 0 14px; text-align: center; color-scheme: light; }
      :host([dark]) .sk-tm { color-scheme: dark; }
      .sk-tg { appearance: none; -webkit-appearance: none; flex: none; position: relative; width: 52px; height: 32px; margin: 0; padding: 0; border: 0; border-radius: 999px; background: var(--sk-track); cursor: pointer; }
      .sk-tg::before { content: ""; position: absolute; top: 3px; left: 3px; width: 26px; height: 26px; border-radius: 50%; background: #fff; box-shadow: 0 1px 3px rgba(0,0,0,.25); transition: transform .16s ease; }
      .sk-tg:checked, .sk-tg[aria-checked="true"] { background: var(--sk-ink); }
      .sk-tg:checked::before, .sk-tg[aria-checked="true"]::before { transform: translateX(20px); background: var(--sk-on); }
      .sk-rd.arm { width: auto; border-radius: 999px; padding: 0 16px; background: var(--sk-heatt); color: var(--sk-on); font-size: 13px; font-weight: 650; }
      .sk-li:disabled { opacity: .4; cursor: default; }
      .sk-sheet .sx-basemode { margin: 0; }
      @media (min-width: 1000px) {
        .sk-sched { grid-template-columns: 300px minmax(0, 1fr); gap: 16px 20px; align-items: start; }
        .sk-sched .sk-plans { grid-template-columns: minmax(0, 1fr); }
        .sk-week { gap: 10px; }
      }


      .sk-hist { display: flex; flex-direction: column; gap: 14px; min-width: 0; }
      .hs-pick .sk-seg { background: var(--sk-card); box-shadow: var(--sk-shadow); }
      .sk-n3 small, .hs-four small { font-size: 17px; font-weight: 600; letter-spacing: 0; color: var(--sk-dim); margin-left: 4px; }
      .f-heat { fill: var(--sk-heat); } .f-cool { fill: var(--sk-cool); }
      .f-heatbg { background: var(--sk-heat); } .f-coolbg { background: var(--sk-cool); }
      .sk-card .hs-svg { margin-top: 12px; }
      .hs-goal { fill: none; stroke: var(--sk-dim); stroke-width: 2px; stroke-dasharray: 3 5; }
      .hs-gdot { box-shadow: 0 0 0 3px var(--sk-card); }
      .hs-tip { background: var(--sk-ink); color: var(--sk-on); border-radius: 14px; font-size: 13px; }
      .hs-duo, .hs-pair, .hs-four { display: grid; gap: 14px; min-width: 0; }
      .hs-duo { grid-template-columns: minmax(0, 1fr); }
      .hs-pair, .hs-four { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .sk-half { display: flex; flex-direction: column; border: 0; text-align: left; color: var(--sk-ink); font-size: 15px; font-weight: 600; }
      button.sk-half:not(:disabled) { cursor: pointer; }
      .sk-half .sk-n2 { margin: 4px 0 8px; }
      .sk-half .sk-n3 { margin: 6px 0; }
      .sk-half .heat { color: var(--sk-heatt); } .sk-half .cool { color: var(--sk-coolt); }
      .sk-half .sk-spk { height: 40px; }
      .hs-none { min-height: 40px; display: flex; align-items: center; margin-top: auto; }
      .hs-week { display: grid; grid-template-columns: repeat(7, minmax(0, 1fr)); gap: 8px; align-items: end; text-align: center; font-size: 12px; margin-top: 16px; min-height: 146px; }
      .hs-col { display: flex; flex-direction: column; justify-content: flex-end; }
      .hs-col i { display: block; border-radius: 9px; }
      .hs-col i + i { margin-top: 2px; }
      .hs-col i.heat { background: var(--sk-heat); } .hs-col i.cool { background: var(--sk-cool); }
      .hs-col i.off { height: 3px; background: var(--sk-track); } .hs-col i.hatch { height: 40px; }
      .hs-col.on i { opacity: .5; }
      .hs-col b { font-weight: 600; color: var(--sk-dim); margin-top: 8px; }
      .hs-col.on b { font-weight: 700; color: var(--sk-ink); }
      .hs-col span { color: var(--sk-rain); margin-top: 3px; }
      .hs-y { display: flex; flex-direction: column; gap: 8px; }
      .hs-out { fill: var(--sk-rain); stroke: var(--sk-card); stroke-width: 3px; }
      .hs-range { stroke: var(--sk-track); }
      .hs-c-today { box-shadow: 0 0 0 1.5px var(--sk-ink); }
      @media (min-width: 1000px) {
        .hs-pick { max-width: 320px; }
        .hs-duo { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        .hs-four { grid-template-columns: repeat(4, minmax(0, 1fr)); }
      }


      .st-page { padding-bottom: 12px; }
      .st-cols { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); align-items: start; }
      .sk-card.st-list { padding: 4px 18px; }
      .sk-li ha-icon { flex: none; }
      .sk-li .grow { font-weight: 600; }
      .sk-lt { cursor: default; box-sizing: border-box; }
      .sk-v { color: var(--sk-dim); font-weight: 500; white-space: nowrap; }
      .sk-li > ha-icon:last-child { color: var(--sk-dim); }
      .st-stop { min-height: 44px; border: 0; font: inherit; font-weight: 600; cursor: pointer; background: var(--sk-ink); color: var(--sk-on); border-radius: 999px; padding: 0 16px; font-size: 14px; }
      .st-away { display: block; width: 100%; border: 0; color: var(--sk-ink); text-align: left; cursor: pointer; }
      .st-away .h { color: var(--sk-heatt); } .st-away .c { color: var(--sk-coolt); }
      .st-away em { font-style: normal; font-weight: 500; color: var(--sk-dim); }
      .st-tr { display: block; position: relative; height: 18px; border-radius: 9px; background: var(--sk-track); margin-top: 18px; }
      .st-tr i { position: absolute; top: 0; bottom: 0; border-radius: 9px; }
      .st-tr i.h { left: 0; background: var(--sk-heat); } .st-tr i.c { right: 0; background: var(--sk-cool); }
      .st-tr i.k { top: -4px; bottom: auto; width: 26px; height: 26px; margin-left: -13px; box-sizing: border-box; border-radius: 50%; background: var(--sk-card); border: 5px solid var(--sk-ink); }
      .st-ends { margin-top: 10px; font-size: 12px; font-weight: 600; color: var(--sk-dim); }
      .st-away .sk-note { margin-top: 12px; }
      .st-body { display: flex; flex-direction: column; min-width: 0; }
      .st-ft { display: block; margin-bottom: 14px; font-size: 17px; }

      .set-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 14px; min-height: 64px; padding: 8px 0; border: 0; }
      .set-row + .set-row { border-top: 1px solid var(--sk-line); }
      .set-row .set-text { flex: 1 1 120px; }
      .set-row label { font-size: 15px; font-weight: 600; }
      .set-row-stack { flex-direction: column; align-items: stretch; }
      .set-row-stack .set-text { flex: none; }
      .set-row:has(.set-range) .set-text { flex: 1 1 90px; }
      .set-row:has(.set-range) { flex-wrap: nowrap; }
      .set-control { justify-self: auto; justify-content: flex-end; flex-wrap: nowrap; margin-left: auto; }
      .set-row[data-row="outdoor_temp_sensor"] .set-control { flex: 1 1 100%; flex-wrap: wrap; }
      .settings-hint, .set-reading, .set-unit { font-size: 13px; color: var(--sk-dim); }
      .set-num, .set-entity, .win-input, .settings-field input[type="number"], .settings-field input[type="text"], .form-row input[type="time"], .form-row input[type="number"], .form-row input[type="text"], .form-row input[type="date"], .form-row select {
        box-sizing: border-box; min-height: 48px; padding: 0 14px; border: 0; border-radius: 14px; background: var(--sk-well); color: var(--sk-ink); font: inherit; font-size: 16px; }
      .set-num { width: 92px; font-weight: 650; }
      .set-entity, .win-input { flex: 1; width: 100%; min-width: 0; }
      .form-row input, .form-row select { width: 100%; }
      .set-num:focus-visible, .set-entity:focus-visible, .win-input:focus-visible, .settings-field input:focus-visible, .form-row input:focus-visible, .export-textarea:focus-visible { outline: 2px solid var(--sk-ink); outline-offset: 2px; }
      .set-row-dirty .set-num, .set-row-dirty .set-entity { background: var(--sk-albg); color: var(--sk-al); }
      .set-row-dirty label::after { color: var(--sk-al); }
      .set-range { width: 130px; min-width: 60px; height: 44px; accent-color: var(--sk-ink); }
      .set-out { min-width: 66px; font-size: 16px; }
      .set-warn { margin: 4px 0 12px; border: 0; border-radius: 14px; background: var(--sk-albg); color: var(--sk-al); }
      .toggle-switch { width: 52px; height: 32px; margin: 0; }
      .toggle-slider { border-radius: 999px; background: var(--sk-track); }
      .toggle-slider::before { width: 26px; height: 26px; left: 3px; top: 3px; bottom: auto; background: #fff; }
      .toggle-switch input:checked + .toggle-slider { background: var(--sk-ink); }
      .toggle-switch input:checked + .toggle-slider::before { transform: translateX(20px); background: var(--sk-on); }
      .toggle-switch input:focus-visible + .toggle-slider { outline: 2px solid var(--sk-ink); outline-offset: 2px; }

      .win-sensor-list, .zone-list { gap: 0; }
      .win-sensor-row { flex-wrap: nowrap !important; }
      .win-sensor-row, .zone-row, .zone-row.zone-active { display: flex; align-items: center; flex-wrap: wrap; gap: 4px 10px; min-height: 60px; padding: 6px 0; border: 0; border-radius: 0; background: none; }
      .win-sensor-row + .win-sensor-row, .zone-row + .zone-row { border-top: 1px solid var(--sk-line); }
      .win-sensor-row ha-icon { --mdc-icon-size: 20px; }
      .win-sensor-id { flex: 1 1 130px; min-width: 0; font-family: inherit; font-size: 13px; color: var(--sk-dim); overflow-wrap: anywhere; word-break: normal; }
      .win-sensor-id b { font-size: 15px; color: var(--sk-ink); }
      .win-remove-btn { width: 44px; height: 44px; flex: none; display: grid; place-items: center; padding: 0; border: 0; border-radius: 50%; background: var(--sk-well); color: var(--sk-ink); }
      .win-remove-btn:disabled { opacity: .35; }
      .win-add-row { gap: 10px; margin-top: 8px; }
      .rm-add { display: grid; gap: 10px; margin-top: 14px; }
      .zone-info { flex: 1 1 120px; } .zone-name { font-size: 15px; font-weight: 600; } .zone-meta { font-size: 13px; color: var(--sk-dim); }
      .zone-active-icon { color: var(--sk-ink); }
      .zone-actions { gap: 8px; }
      .settings-card { border: 0; background: none; box-shadow: none; border-radius: 0; margin: 0; padding: 0; }
      .settings-card-body { padding: 0; }
      .settings-card-footer { border: 0; background: none; padding: 16px 0 0; display: flex; gap: 10px; }
      .settings-card-footer .btn { flex: 1; }
      .settings-field label, .form-row label { font-size: 13px; font-weight: 600; color: var(--sk-dim); margin-bottom: 6px; }

      .btn { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 44px; padding: 0 20px; border: 0; border-radius: 999px; font-size: 15px; font-weight: 600; background: var(--sk-well); color: var(--sk-ink); }
      .btn:hover, .btn-outline:hover, .btn-icon:hover:not(:disabled) { filter: none; background: var(--sk-well); color: var(--sk-ink); }
      .btn-sm { padding: 0 16px; font-size: 14px; }
      .btn-icon { width: 44px; padding: 0; }
      .btn-primary, .btn-save, .btn-primary:hover, .btn-save:hover { background: var(--sk-ink); color: var(--sk-on); }
      .btn-danger-fill, .btn-danger-fill:hover { background: #b3261e; color: #fff; }
      .modal-overlay { background: var(--sk-scrim); }
      .modal { box-sizing: border-box; width: min(440px, calc(100vw - 28px)); min-width: 0; max-width: none; max-height: calc(100dvh - 40px); overflow: auto; padding: 22px; border: 0; border-radius: 28px; background: var(--sk-card); color: var(--sk-ink); }
      .modal-wide { width: min(600px, calc(100vw - 28px)); }
      .modal h3 { font-size: 22px; font-weight: 700; letter-spacing: -.02em; }
      .form-actions { gap: 10px; } .form-actions .btn { flex: 1; }
      .export-textarea { box-sizing: border-box; width: 100%; border: 0; border-radius: 14px; background: var(--sk-well); color: var(--sk-ink); font-size: 16px; }
      .conflict-warning { border: 0; border-radius: 14px; background: var(--sk-albg); color: var(--sk-al); }

      .save-bar { gap: 8px; margin-top: 14px; padding: 8px 8px 8px 18px; border: 0; border-radius: 28px; background: var(--sk-ink); color: var(--sk-on); font-size: 13px; font-weight: 600; box-shadow: var(--sk-shadow); }
      .save-bar #saveBarText { flex: 1 1 110px; }
      .save-bar-sp { display: none; }
      .save-bar .btn { padding: 0 16px; }
      .save-bar .btn-outline { background: none; color: var(--sk-on); }
      .save-bar .btn-primary { background: var(--sk-on); color: var(--sk-ink); }
      .sk-sheet .save-bar { position: static; }
      .toast { border-radius: 999px; padding: 12px 20px; font-size: 14px; font-weight: 600; }
      .toast-success { background: var(--sk-ink); color: var(--sk-on); }
      .toast-error { background: #b3261e; color: #fff; border-radius: 20px; }
      @media (min-width: 1000px) { .st-cols { display: block; columns: 2; column-gap: 14px; } .st-cols > * { break-inside: avoid; margin-bottom: 14px; } }
    `;
  }
}

customElements.define("gttc-panel", GttcPanel);

/* house-nav v3 BEGIN — canonical copy lives in purdy-cards/house/house-nav.js.
 * Every house app pastes this block verbatim; edit it there and re-sync
 * (node house/sync.mjs <app file>...). purdy-cards carries it in its bundle.
 *
 * One way around the house. Three pieces, drawn the same in every app and on
 * the dashboard, each in the app's own colours:
 *
 *   PurdyHouse.bar({ root, app, tabs, current, onTab, onHA, hass, ... })
 *       phone: a bar along the bottom, Home on the left (back to the page you
 *       left, at the spot you left it), the app's own tabs, Apps on the right.
 *       wide: a rail down the left, Home, the app's tabs, the other apps,
 *       Home Assistant. Returns { update(o), remove() }.
 *   PurdyHouse.tray({ hass, onHA })   the app drawer on its own.
 *   PurdyHouse.tile(app, fact)        one icon card, for the dashboard's tray.
 *
 * The bar publishes what it covers as --house-l and --house-b on :root, so an
 * app pads its page with them and never restates a size.
 *
 * The list of apps comes from the dashboard, which writes it to localStorage
 * ("purdy-house-nav"); every app is same-origin, so panels and ingress frames
 * both read it. Nothing published yet: Apps opens HA's own menu instead, so
 * the button can never strand anyone.
 */
(function () {
  "use strict";
  var W = typeof window !== "undefined" ? window : null;
  if (!W || (W.PurdyHouse && W.PurdyHouse.v >= 3)) return;
  var KEY = "purdy-house-nav";
  var FRESH_MS = 15 * 60 * 1000;
  var WIDE = 760, DESK = 1100;
  var ICONS = {"mdi:home-variant-outline":"M9,13H15V19H18V10L12,5.5L6,10V19H9V13M4,21V9L12,3L20,9V21H4Z","mdi:weather-night":"M17.75,4.09L15.22,6.03L16.13,9.09L13.5,7.28L10.87,9.09L11.78,6.03L9.25,4.09L12.44,4L13.5,1L14.56,4L17.75,4.09M21.25,11L19.61,12.25L20.2,14.23L18.5,13.06L16.8,14.23L17.39,12.25L15.75,11L17.81,10.95L18.5,9L19.19,10.95L21.25,11M18.97,15.95C19.8,15.87 20.69,17.05 20.16,17.8C19.84,18.25 19.5,18.67 19.08,19.07C15.17,23 8.84,23 4.94,19.07C1.03,15.17 1.03,8.83 4.94,4.93C5.34,4.53 5.76,4.17 6.21,3.85C6.96,3.32 8.14,4.21 8.06,5.04C7.79,7.9 8.75,10.87 10.95,13.06C13.14,15.26 16.1,16.22 18.97,15.95M17.33,17.97C14.5,17.81 11.7,16.64 9.53,14.5C7.36,12.31 6.2,9.5 6.04,6.68C3.23,9.82 3.34,14.64 6.35,17.66C9.37,20.67 14.19,20.78 17.33,17.97Z","mdi:thermostat":"M16.95,16.95L14.83,14.83C15.55,14.1 16,13.1 16,12C16,11.26 15.79,10.57 15.43,10L17.6,7.81C18.5,9 19,10.43 19,12C19,13.93 18.22,15.68 16.95,16.95M12,5C13.57,5 15,5.5 16.19,6.4L14,8.56C13.43,8.21 12.74,8 12,8A4,4 0 0,0 8,12C8,13.1 8.45,14.1 9.17,14.83L7.05,16.95C5.78,15.68 5,13.93 5,12A7,7 0 0,1 12,5M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12C22,6.47 17.5,2 12,2Z","mdi:play-box-outline":"M19,19H5V5H19M19,3H5A2,2 0 0,0 3,5V19A2,2 0 0,0 5,21H19A2,2 0 0,0 21,19V5C21,3.89 20.1,3 19,3M10,8V16L15,12L10,8Z","mdi:view-grid-outline":"M3 11H11V3H3M5 5H9V9H5M13 21H21V13H13M15 15H19V19H15M3 21H11V13H3M5 15H9V19H5M13 3V11H21V3M19 9H15V5H19Z","mdi:chef-hat":"M12.5,1.5C10.73,1.5 9.17,2.67 8.67,4.37C8.14,4.13 7.58,4 7,4A4,4 0 0,0 3,8C3,9.82 4.24,11.41 6,11.87V19H19V11.87C20.76,11.41 22,9.82 22,8A4,4 0 0,0 18,4C17.42,4 16.86,4.13 16.33,4.37C15.83,2.67 14.27,1.5 12.5,1.5M12,10.5H13V17.5H12V10.5M9,12.5H10V17.5H9V12.5M15,12.5H16V17.5H15V12.5M6,20V21A1,1 0 0,0 7,22H18A1,1 0 0,0 19,21V20H6Z","mdi:car-wrench":"M20.96 16.45C20.97 16.3 21 16.15 21 16V16.5L20.96 16.45M11 16C11 16.71 11.15 17.39 11.42 18H6V19C6 19.55 5.55 20 5 20H4C3.45 20 3 19.55 3 19V11L5.08 5C5.28 4.42 5.84 4 6.5 4H17.5C18.16 4 18.72 4.42 18.92 5L21 11V16C21 13.24 18.76 11 16 11S11 13.24 11 16M8 13.5C8 12.67 7.33 12 6.5 12S5 12.67 5 13.5 5.67 15 6.5 15 8 14.33 8 13.5M19 10L17.5 5.5H6.5L5 10H19M22.87 21.19L18.76 17.08C19.17 16.04 18.94 14.82 18.08 13.97C17.18 13.06 15.83 12.88 14.74 13.38L16.68 15.32L15.33 16.68L13.34 14.73C12.8 15.82 13.05 17.17 13.93 18.08C14.79 18.94 16 19.16 17.05 18.76L21.16 22.86C21.34 23.05 21.61 23.05 21.79 22.86L22.83 21.83C23.05 21.65 23.05 21.33 22.87 21.19Z","mdi:account-voice":"M9,5A4,4 0 0,1 13,9A4,4 0 0,1 9,13A4,4 0 0,1 5,9A4,4 0 0,1 9,5M9,15C11.67,15 17,16.34 17,19V21H1V19C1,16.34 6.33,15 9,15M16.76,5.36C18.78,7.56 18.78,10.61 16.76,12.63L15.08,10.94C15.92,9.76 15.92,8.23 15.08,7.05L16.76,5.36M20.07,2C24,6.05 23.97,12.11 20.07,16L18.44,14.37C21.21,11.19 21.21,6.65 18.44,3.63L20.07,2Z","mdi:bell-ring-outline":"M10,21H14A2,2 0 0,1 12,23A2,2 0 0,1 10,21M21,19V20H3V19L5,17V11C5,7.9 7.03,5.17 10,4.29C10,4.19 10,4.1 10,4A2,2 0 0,1 12,2A2,2 0 0,1 14,4C14,4.1 14,4.19 14,4.29C16.97,5.17 19,7.9 19,11V17L21,19M17,11A5,5 0 0,0 12,6A5,5 0 0,0 7,11V18H17V11M19.75,3.19L18.33,4.61C20.04,6.3 21,8.6 21,11H23C23,8.07 21.84,5.25 19.75,3.19M1,11H3C3,8.6 3.96,6.3 5.67,4.61L4.25,3.19C2.16,5.25 1,8.07 1,11Z","mdi:home-assistant":"M21.8,13H20V21H13V17.67L15.79,14.88L16.5,15C17.66,15 18.6,14.06 18.6,12.9C18.6,11.74 17.66,10.8 16.5,10.8A2.1,2.1 0 0,0 14.4,12.9L14.5,13.61L13,15.13V9.65C13.66,9.29 14.1,8.6 14.1,7.8A2.1,2.1 0 0,0 12,5.7A2.1,2.1 0 0,0 9.9,7.8C9.9,8.6 10.34,9.29 11,9.65V15.13L9.5,13.61L9.6,12.9A2.1,2.1 0 0,0 7.5,10.8A2.1,2.1 0 0,0 5.4,12.9A2.1,2.1 0 0,0 7.5,15L8.21,14.88L11,17.67V21H4V13H2.25C1.83,13 1.42,13 1.42,12.79C1.43,12.57 1.85,12.15 2.28,11.72L11,3C11.33,2.67 11.67,2.33 12,2.33C12.33,2.33 12.67,2.67 13,3L17,7V6H19V9L21.78,11.78C22.18,12.18 22.59,12.59 22.6,12.8C22.6,13 22.2,13 21.8,13M7.5,12A0.9,0.9 0 0,1 8.4,12.9A0.9,0.9 0 0,1 7.5,13.8A0.9,0.9 0 0,1 6.6,12.9A0.9,0.9 0 0,1 7.5,12M16.5,12C17,12 17.4,12.4 17.4,12.9C17.4,13.4 17,13.8 16.5,13.8A0.9,0.9 0 0,1 15.6,12.9A0.9,0.9 0 0,1 16.5,12M12,6.9C12.5,6.9 12.9,7.3 12.9,7.8C12.9,8.3 12.5,8.7 12,8.7C11.5,8.7 11.1,8.3 11.1,7.8C11.1,7.3 11.5,6.9 12,6.9Z","mdi:application-outline":"M21 2H3C1.9 2 1 2.9 1 4V20C1 21.1 1.9 22 3 22H21C22.1 22 23 21.1 23 20V4C23 2.9 22.1 2 21 2M21 20H3V6H21V20Z","mdi:close":"M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z","mdi:weather-partly-cloudy":"M12.74,5.47C15.1,6.5 16.35,9.03 15.92,11.46C17.19,12.56 18,14.19 18,16V16.17C18.31,16.06 18.65,16 19,16A3,3 0 0,1 22,19A3,3 0 0,1 19,22H6A4,4 0 0,1 2,18A4,4 0 0,1 6,14H6.27C5,12.45 4.6,10.24 5.5,8.26C6.72,5.5 9.97,4.24 12.74,5.47M11.93,7.3C10.16,6.5 8.09,7.31 7.31,9.07C6.85,10.09 6.93,11.22 7.41,12.13C8.5,10.83 10.16,10 12,10C12.7,10 13.38,10.12 14,10.34C13.94,9.06 13.18,7.86 11.93,7.3M13.55,3.64C13,3.4 12.45,3.23 11.88,3.12L14.37,1.82L15.27,4.71C14.76,4.29 14.19,3.93 13.55,3.64M6.09,4.44C5.6,4.79 5.17,5.19 4.8,5.63L4.91,2.82L7.87,3.5C7.25,3.71 6.65,4.03 6.09,4.44M18,9.71C17.91,9.12 17.78,8.55 17.59,8L19.97,9.5L17.92,11.73C18.03,11.08 18.05,10.4 18,9.71M3.04,11.3C3.11,11.9 3.24,12.47 3.43,13L1.06,11.5L3.1,9.28C3,9.93 2.97,10.61 3.04,11.3M19,18H16V16A4,4 0 0,0 12,12A4,4 0 0,0 8,16H6A2,2 0 0,0 4,18A2,2 0 0,0 6,20H19A1,1 0 0,0 20,19A1,1 0 0,0 19,18Z","mdi:calendar-month-outline":"M7 11H9V13H7V11M21 5V19C21 20.11 20.11 21 19 21H5C3.89 21 3 20.1 3 19V5C3 3.9 3.9 3 5 3H6V1H8V3H16V1H18V3H19C20.11 3 21 3.9 21 5M5 7H19V5H5V7M19 19V9H5V19H19M15 13V11H17V13H15M11 13V11H13V13H11M7 15H9V17H7V15M15 17V15H17V17H15M11 17V15H13V17H11Z","mdi:calendar-week":"M6 1H8V3H16V1H18V3H19C20.11 3 21 3.9 21 5V19C21 20.11 20.11 21 19 21H5C3.89 21 3 20.1 3 19V5C3 3.89 3.89 3 5 3H6V1M5 8V19H19V8H5M7 10H17V12H7V10Z","mdi:silverware-fork-knife":"M11,9H9V2H7V9H5V2H3V9C3,11.12 4.66,12.84 6.75,12.97V22H9.25V12.97C11.34,12.84 13,11.12 13,9V2H11V9M16,6V14H18.5V22H21V2C18.24,2 16,4.24 16,6Z","mdi:book-open-variant":"M12 21.5C10.65 20.65 8.2 20 6.5 20C4.85 20 3.15 20.3 1.75 21.05C1.65 21.1 1.6 21.1 1.5 21.1C1.25 21.1 1 20.85 1 20.6V6C1.6 5.55 2.25 5.25 3 5C4.11 4.65 5.33 4.5 6.5 4.5C8.45 4.5 10.55 4.9 12 6C13.45 4.9 15.55 4.5 17.5 4.5C18.67 4.5 19.89 4.65 21 5C21.75 5.25 22.4 5.55 23 6V20.6C23 20.85 22.75 21.1 22.5 21.1C22.4 21.1 22.35 21.1 22.25 21.05C20.85 20.3 19.15 20 17.5 20C15.8 20 13.35 20.65 12 21.5M12 8V19.5C13.35 18.65 15.8 18 17.5 18C18.7 18 19.9 18.15 21 18.5V7C19.9 6.65 18.7 6.5 17.5 6.5C15.8 6.5 13.35 7.15 12 8M13 11.5C14.11 10.82 15.6 10.5 17.5 10.5C18.41 10.5 19.26 10.59 20 10.78V9.23C19.13 9.08 18.29 9 17.5 9C15.73 9 14.23 9.28 13 9.84V11.5M17.5 11.67C15.79 11.67 14.29 11.93 13 12.46V14.15C14.11 13.5 15.6 13.16 17.5 13.16C18.54 13.16 19.38 13.24 20 13.4V11.9C19.13 11.74 18.29 11.67 17.5 11.67M20 14.57C19.13 14.41 18.29 14.33 17.5 14.33C15.67 14.33 14.17 14.6 13 15.13V16.82C14.11 16.16 15.6 15.83 17.5 15.83C18.54 15.83 19.38 15.91 20 16.07V14.57Z","mdi:cart-outline":"M17,18A2,2 0 0,1 19,20A2,2 0 0,1 17,22C15.89,22 15,21.1 15,20C15,18.89 15.89,18 17,18M1,2H4.27L5.21,4H20A1,1 0 0,1 21,5C21,5.17 20.95,5.34 20.88,5.5L17.3,11.97C16.96,12.58 16.3,13 15.55,13H8.1L7.2,14.63L7.17,14.75A0.25,0.25 0 0,0 7.42,15H19V17H7C5.89,17 5,16.1 5,15C5,14.65 5.09,14.32 5.24,14.04L6.6,11.59L3,4H1V2M7,18A2,2 0 0,1 9,20A2,2 0 0,1 7,22C5.89,22 5,21.1 5,20C5,18.89 5.89,18 7,18M16,11L18.78,6H6.14L8.5,11H16Z","mdi:calendar-blank-outline":"M19 3H18V1H16V3H8V1H6V3H5C3.89 3 3 3.9 3 5V19C3 20.11 3.9 21 5 21H19C20.11 21 21 20.11 21 19V5C21 3.9 20.11 3 19 3M19 19H5V9H19V19M19 7H5V5H19V7Z","mdi:history":"M13.5,8H12V13L16.28,15.54L17,14.33L13.5,12.25V8M13,3A9,9 0 0,0 4,12H1L4.96,16.03L9,12H6A7,7 0 0,1 13,5A7,7 0 0,1 20,12A7,7 0 0,1 13,19C11.07,19 9.32,18.21 8.06,16.94L6.64,18.36C8.27,20 10.5,21 13,21A9,9 0 0,0 22,12A9,9 0 0,0 13,3","mdi:cog-outline":"M12,8A4,4 0 0,1 16,12A4,4 0 0,1 12,16A4,4 0 0,1 8,12A4,4 0 0,1 12,8M12,10A2,2 0 0,0 10,12A2,2 0 0,0 12,14A2,2 0 0,0 14,12A2,2 0 0,0 12,10M10,22C9.75,22 9.54,21.82 9.5,21.58L9.13,18.93C8.5,18.68 7.96,18.34 7.44,17.94L4.95,18.95C4.73,19.03 4.46,18.95 4.34,18.73L2.34,15.27C2.21,15.05 2.27,14.78 2.46,14.63L4.57,12.97L4.5,12L4.57,11L2.46,9.37C2.27,9.22 2.21,8.95 2.34,8.73L4.34,5.27C4.46,5.05 4.73,4.96 4.95,5.05L7.44,6.05C7.96,5.66 8.5,5.32 9.13,5.07L9.5,2.42C9.54,2.18 9.75,2 10,2H14C14.25,2 14.46,2.18 14.5,2.42L14.87,5.07C15.5,5.32 16.04,5.66 16.56,6.05L19.05,5.05C19.27,4.96 19.54,5.05 19.66,5.27L21.66,8.73C21.79,8.95 21.73,9.22 21.54,9.37L19.43,11L19.5,12L19.43,13L21.54,14.63C21.73,14.78 21.79,15.05 21.66,15.27L19.66,18.73C19.54,18.95 19.27,19.04 19.05,18.95L16.56,17.95C16.04,18.34 15.5,18.68 14.87,18.93L14.5,21.58C14.46,21.82 14.25,22 14,22H10M11.25,4L10.88,6.61C9.68,6.86 8.62,7.5 7.85,8.39L5.44,7.35L4.69,8.65L6.8,10.2C6.4,11.37 6.4,12.64 6.8,13.8L4.68,15.36L5.43,16.66L7.86,15.62C8.63,16.5 9.68,17.14 10.87,17.38L11.24,20H12.76L13.13,17.39C14.32,17.14 15.37,16.5 16.14,15.62L18.57,16.66L19.32,15.36L17.2,13.81C17.6,12.64 17.6,11.37 17.2,10.2L19.31,8.65L18.56,7.35L16.15,8.39C15.38,7.5 14.32,6.86 13.12,6.62L12.75,4H11.25Z","mdi:car-pickup":"M16,6H10.5V10H1V15H3A3,3 0 0,0 6,18A3,3 0 0,0 9,15H15A3,3 0 0,0 18,18A3,3 0 0,0 21,15H23V12C23,10.89 22.11,10 21,10H19L16,6M12,7.5H15.5L17.46,10H12V7.5M6,13.5A1.5,1.5 0 0,1 7.5,15A1.5,1.5 0 0,1 6,16.5A1.5,1.5 0 0,1 4.5,15A1.5,1.5 0 0,1 6,13.5M18,13.5A1.5,1.5 0 0,1 19.5,15A1.5,1.5 0 0,1 18,16.5A1.5,1.5 0 0,1 16.5,15A1.5,1.5 0 0,1 18,13.5Z","mdi:car-side":"M16,6L19,10H21C22.11,10 23,10.89 23,12V15H21A3,3 0 0,1 18,18A3,3 0 0,1 15,15H9A3,3 0 0,1 6,18A3,3 0 0,1 3,15H1V12C1,10.89 1.89,10 3,10L6,6H16M10.5,7.5H6.75L4.86,10H10.5V7.5M12,7.5V10H17.14L15.25,7.5H12M6,13.5A1.5,1.5 0 0,0 4.5,15A1.5,1.5 0 0,0 6,16.5A1.5,1.5 0 0,0 7.5,15A1.5,1.5 0 0,0 6,13.5M18,13.5A1.5,1.5 0 0,0 16.5,15A1.5,1.5 0 0,0 18,16.5A1.5,1.5 0 0,0 19.5,15A1.5,1.5 0 0,0 18,13.5Z","mdi:plus":"M19,13H13V19H11V13H5V11H11V5H13V11H19V13Z","mdi:format-list-bulleted-square":"M3,4H7V8H3V4M9,5V7H21V5H9M3,10H7V14H3V10M9,11V13H21V11H9M3,16H7V20H3V16M9,17V19H21V17H9","mdi:clipboard-check-outline":"M19,3H14.82C14.4,1.84 13.3,1 12,1C10.7,1 9.6,1.84 9.18,3H5A2,2 0 0,0 3,5V19A2,2 0 0,0 5,21H19A2,2 0 0,0 21,19V5A2,2 0 0,0 19,3M12,3A1,1 0 0,1 13,4A1,1 0 0,1 12,5A1,1 0 0,1 11,4A1,1 0 0,1 12,3M7,7H17V5H19V19H5V5H7V7M7.5,13.5L9,12L11,14L15.5,9.5L17,11L11,17L7.5,13.5Z","mdi:account-group-outline":"M12,5A3.5,3.5 0 0,0 8.5,8.5A3.5,3.5 0 0,0 12,12A3.5,3.5 0 0,0 15.5,8.5A3.5,3.5 0 0,0 12,5M12,7A1.5,1.5 0 0,1 13.5,8.5A1.5,1.5 0 0,1 12,10A1.5,1.5 0 0,1 10.5,8.5A1.5,1.5 0 0,1 12,7M5.5,8A2.5,2.5 0 0,0 3,10.5C3,11.44 3.53,12.25 4.29,12.68C4.65,12.88 5.06,13 5.5,13C5.94,13 6.35,12.88 6.71,12.68C7.08,12.47 7.39,12.17 7.62,11.81C6.89,10.86 6.5,9.7 6.5,8.5C6.5,8.41 6.5,8.31 6.5,8.22C6.2,8.08 5.86,8 5.5,8M18.5,8C18.14,8 17.8,8.08 17.5,8.22C17.5,8.31 17.5,8.41 17.5,8.5C17.5,9.7 17.11,10.86 16.38,11.81C16.5,12 16.63,12.15 16.78,12.3C16.94,12.45 17.1,12.58 17.29,12.68C17.65,12.88 18.06,13 18.5,13C18.94,13 19.35,12.88 19.71,12.68C20.47,12.25 21,11.44 21,10.5A2.5,2.5 0 0,0 18.5,8M12,14C9.66,14 5,15.17 5,17.5V19H19V17.5C19,15.17 14.34,14 12,14M4.71,14.55C2.78,14.78 0,15.76 0,17.5V19H3V17.07C3,16.06 3.69,15.22 4.71,14.55M19.29,14.55C20.31,15.22 21,16.06 21,17.07V19H24V17.5C24,15.76 21.22,14.78 19.29,14.55M12,16C13.53,16 15.24,16.5 16.23,17H7.77C8.76,16.5 10.47,16 12,16Z","mdi:percent-outline":"M18.5 3.5L20.5 5.5L5.5 20.5L3.5 18.5L18.5 3.5M7 4C8.66 4 10 5.34 10 7C10 8.66 8.66 10 7 10C5.34 10 4 8.66 4 7C4 5.34 5.34 4 7 4M17 14C18.66 14 20 15.34 20 17C20 18.66 18.66 20 17 20C15.34 20 14 18.66 14 17C14 15.34 15.34 14 17 14M7 6C6.45 6 6 6.45 6 7C6 7.55 6.45 8 7 8C7.55 8 8 7.55 8 7C8 6.45 7.55 6 7 6M17 16C16.45 16 16 16.45 16 17C16 17.55 16.45 18 17 18C17.55 18 18 17.55 18 17C18 16.45 17.55 16 17 16Z","mdi:check-decagram-outline":"M23 12L20.6 9.2L20.9 5.5L17.3 4.7L15.4 1.5L12 3L8.6 1.5L6.7 4.7L3.1 5.5L3.4 9.2L1 12L3.4 14.8L3.1 18.5L6.7 19.3L8.6 22.5L12 21L15.4 22.5L17.3 19.3L20.9 18.5L20.6 14.8L23 12M18.7 16.9L16 17.5L14.6 19.9L12 18.8L9.4 19.9L8 17.5L5.3 16.9L5.5 14.1L3.7 12L5.5 9.9L5.3 7.1L8 6.5L9.4 4.1L12 5.2L14.6 4.1L16 6.5L18.7 7.1L18.5 9.9L20.3 12L18.5 14.1L18.7 16.9M16.6 7.6L18 9L10 17L6 13L7.4 11.6L10 14.2L16.6 7.6Z","mdi:magnify":"M9.5,3A6.5,6.5 0 0,1 16,9.5C16,11.11 15.41,12.59 14.44,13.73L14.71,14H15.5L20.5,19L19,20.5L14,15.5V14.71L13.73,14.44C12.59,15.41 11.11,16 9.5,16A6.5,6.5 0 0,1 3,9.5A6.5,6.5 0 0,1 9.5,3M9.5,5C7,5 5,7 5,9.5C5,12 7,14 9.5,14C12,14 14,12 14,9.5C14,7 12,5 9.5,5Z","mdi:home-thermometer-outline":"M19 8C20.11 8 21 8.9 21 10V16.76C21.61 17.31 22 18.11 22 19C22 20.66 20.66 22 19 22C17.34 22 16 20.66 16 19C16 18.11 16.39 17.31 17 16.76V10C17 8.9 17.9 8 19 8M19 9C18.45 9 18 9.45 18 10V11H20V10C20 9.45 19.55 9 19 9M12 5.69L7 10.19V18H14.1L14 19L14.1 20H5V12H2L12 3L16.4 6.96C15.89 7.4 15.5 7.97 15.25 8.61L12 5.69Z","mdi:calendar-clock-outline":"M6 1V3H5C3.89 3 3 3.89 3 5V19C3 20.1 3.89 21 5 21H11.1C12.36 22.24 14.09 23 16 23C19.87 23 23 19.87 23 16C23 14.09 22.24 12.36 21 11.1V5C21 3.9 20.11 3 19 3H18V1H16V3H8V1M5 5H19V7H5M5 9H19V9.67C18.09 9.24 17.07 9 16 9C12.13 9 9 12.13 9 16C9 17.07 9.24 18.09 9.67 19H5M16 11.15C18.68 11.15 20.85 13.32 20.85 16C20.85 18.68 18.68 20.85 16 20.85C13.32 20.85 11.15 18.68 11.15 16C11.15 13.32 13.32 11.15 16 11.15M15 13V16.69L18.19 18.53L18.94 17.23L16.5 15.82V13Z","mdi:radar":"M19.07,4.93L17.66,6.34C19.1,7.79 20,9.79 20,12A8,8 0 0,1 12,20A8,8 0 0,1 4,12C4,7.92 7.05,4.56 11,4.07V6.09C8.16,6.57 6,9.03 6,12A6,6 0 0,0 12,18A6,6 0 0,0 18,12C18,10.34 17.33,8.84 16.24,7.76L14.83,9.17C15.55,9.9 16,10.9 16,12A4,4 0 0,1 12,16A4,4 0 0,1 8,12C8,10.14 9.28,8.59 11,8.14V10.28C10.4,10.63 10,11.26 10,12A2,2 0 0,0 12,14A2,2 0 0,0 14,12C14,11.26 13.6,10.62 13,10.28V2H12A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12C22,9.24 20.88,6.74 19.07,4.93Z","mdi:waves":"M20,12H22V14H20C18.62,14 17.26,13.65 16,13C13.5,14.3 10.5,14.3 8,13C6.74,13.65 5.37,14 4,14H2V12H4C5.39,12 6.78,11.53 8,10.67C10.44,12.38 13.56,12.38 16,10.67C17.22,11.53 18.61,12 20,12M20,6H22V8H20C18.62,8 17.26,7.65 16,7C13.5,8.3 10.5,8.3 8,7C6.74,7.65 5.37,8 4,8H2V6H4C5.39,6 6.78,5.53 8,4.67C10.44,6.38 13.56,6.38 16,4.67C17.22,5.53 18.61,6 20,6M20,18H22V20H20C18.62,20 17.26,19.65 16,19C13.5,20.3 10.5,20.3 8,19C6.74,19.65 5.37,20 4,20H2V18H4C5.39,18 6.78,17.53 8,16.67C10.44,18.38 13.56,18.38 16,16.67C17.22,17.53 18.61,18 20,18Z","mdi:clock-outline":"M12,20A8,8 0 0,0 20,12A8,8 0 0,0 12,4A8,8 0 0,0 4,12A8,8 0 0,0 12,20M12,2A10,10 0 0,1 22,12A10,10 0 0,1 12,22C6.47,22 2,17.5 2,12A10,10 0 0,1 12,2M12.5,7V12.25L17,14.92L16.25,16.15L11,13V7H12.5Z","mdi:gamepad-variant-outline":"M6,9H8V11H10V13H8V15H6V13H4V11H6V9M18.5,9A1.5,1.5 0 0,1 20,10.5A1.5,1.5 0 0,1 18.5,12A1.5,1.5 0 0,1 17,10.5A1.5,1.5 0 0,1 18.5,9M15.5,12A1.5,1.5 0 0,1 17,13.5A1.5,1.5 0 0,1 15.5,15A1.5,1.5 0 0,1 14,13.5A1.5,1.5 0 0,1 15.5,12M17,5A7,7 0 0,1 24,12A7,7 0 0,1 17,19C15.04,19 13.27,18.2 12,16.9C10.73,18.2 8.96,19 7,19A7,7 0 0,1 0,12A7,7 0 0,1 7,5H17M7,7A5,5 0 0,0 2,12A5,5 0 0,0 7,17C8.64,17 10.09,16.21 11,15H13C13.91,16.21 15.36,17 17,17A5,5 0 0,0 22,12A5,5 0 0,0 17,7H7Z","mdi:bell-outline":"M10 21H14C14 22.1 13.1 23 12 23S10 22.1 10 21M21 19V20H3V19L5 17V11C5 7.9 7 5.2 10 4.3V4C10 2.9 10.9 2 12 2S14 2.9 14 4V4.3C17 5.2 19 7.9 19 11V17L21 19M17 11C17 8.2 14.8 6 12 6S7 8.2 7 11V18H17V11Z","mdi:chart-line":"M16,11.78L20.24,4.45L21.97,5.45L16.74,14.5L10.23,10.75L5.46,19H22V21H2V3H4V17.54L9.5,8L16,11.78Z","mdi:play-circle-outline":"M12,20C7.59,20 4,16.41 4,12C4,7.59 7.59,4 12,4C16.41,4 20,7.59 20,12C20,16.41 16.41,20 12,20M12,2A10,10 0 0,0 2,12A10,10 0 0,0 12,22A10,10 0 0,0 22,12A10,10 0 0,0 12,2M10,16.5L16,12L10,7.5V16.5Z"};
  function esc(s) { return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) { return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]; }); }
  function read() {
    try { var j = JSON.parse(W.localStorage.getItem(KEY)); return j && j.v === 1 && Array.isArray(j.apps) ? j : null; } catch (e) { return null; }
  }
  /* Where Home goes: the dashboard last open in this browser, on the page it
     was left on. The page is dropped after two hours. */
  function homePath() {
    try {
      var j = JSON.parse(W.localStorage.getItem("purdy-house-home"));
      if (j && /^\/[\w-]+(\/[\w-]+)?(#[\w~-]+)?$/.test(j.path)) return Date.now() - j.at < 7200000 ? j.path : j.path.split("#")[0];
    } catch (e) {}
    return "/skylight-phone";
  }
  function topWin() { try { if (W.top && W.top.document) return W.top; } catch (e) {} return W; }
  /* In an ingress frame the parent is same-origin, so HA's live hass is one
     property away: the facts stay live there too. */
  function liveHass(h) {
    if (h && h.states) return h;
    try { var ha = topWin().document.querySelector("home-assistant"); return ha && ha.hass && ha.hass.states ? ha.hass : null; } catch (e) { return null; }
  }
  function live(H, ids) {
    return [].concat(ids || []).map(function (id) { return H && H.states ? H.states[id] : null; }).filter(function (s) { return s && !/^(unknown|unavailable)$/.test(s.state); });
  }
  /* One fact per app: a thermostat's goal, a positive count with its unit, an
     attribute, a temperature, else the state. A missing reading is "". */
  function hint(a, H) {
    if (!a.hint || !H) return null;
    var st = live(H, a.hint);
    if (!st.length) return "";
    if (a.hint_attr) {
      var at = st[0].attributes || {}, ks = [].concat(a.hint_attr);
      for (var i = 0; i < ks.length; i++) { var v = at[ks[i]]; if (v !== null && v !== undefined && String(v).trim() !== "") return String(v).trim(); }
      return "";
    }
    var cl = st.filter(function (s) { return /^(climate|weather)\./.test(s.entity_id); })[0];
    if (/^weather\.|temp/.test(String([].concat(a.hint)[0]))) {
      var t0 = Number(/^weather\./.test(st[0].entity_id) ? st[0].attributes.temperature : st[0].state);
      return isFinite(t0) ? Math.round(t0) + "\u00b0" : "";
    }
    if (cl) { var t = Number(cl.attributes.temperature); return isFinite(t) && cl.attributes.temperature !== null ? Math.round(t) + "\u00b0" + (a.hint_unit || "") : ""; }
    var nums = st.map(function (s) { return Number(s.state); });
    if (nums.every(function (x) { return isFinite(x); })) { var sum = nums.reduce(function (p, x) { return p + x; }, 0); return sum > 0 ? Math.round(sum) + (a.hint_unit || "") : ""; }
    var s = String(st[0].state).trim();
    return /^(none|nothing\b.*|)$/i.test(s) ? "" : s;
  }
  function icon(name, color) {
    if (name && name.charAt(0) === "<") return name;
    var p = ICONS[name] || (/^M[\d\s.,-]/.test(name || "") ? name : "");
    if (p) return '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="' + esc(color || "currentColor") + '" d="' + p + '"></path></svg>';
    if (W.customElements && W.customElements.get("ha-icon")) return '<ha-icon icon="' + esc(name) + '"></ha-icon>';
    return '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="5" fill="' + esc(color || "currentColor") + '"></circle></svg>';
  }
  /* Panels move HA's router; an ingress frame moves its parent's. */
  function go(path) {
    var T = topWin();
    try {
      T.history.pushState(null, "", path);
      var ev = new T.Event("location-changed", { bubbles: true, composed: true });
      ev.detail = { replace: false };
      T.dispatchEvent(ev);
    } catch (e) { try { T.location.href = path; } catch (e2) { W.location.href = path; } }
  }
  function here() { try { return topWin().location.pathname; } catch (e) { return W.location.pathname; } }
  function isHere(p) { var h = here(); return h === p || h.indexOf(p + "/") === 0; }

  /* ---- the icon cards ----
     An app's icon IS its live card: the goal on a dial, tonight's dish, the
     sky outside, the newest word. The name sits under it, as on a phone. */
  var ART_OF = { "mdi:thermostat": "climate", "mdi:chef-hat": "kitchen", "mdi:car-wrench": "garage", "mdi:account-voice": "words", "mdi:bell-ring-outline": "bell", "mdi:gamepad-variant-outline": "games", "mdi:weather-partly-cloudy": "weather" };
  var GROUND = {
    climate: ["#FF9457", "#CF4318"], kitchen: ["#8290FF", "#3E49D6"], garage: ["#8C9BB2", "#46546A"], words: ["#FFC25C", "#E07F0C"],
    bell: ["#3FB9A8", "#176F64"], games: ["#B27BF4", "#6C2FC4"], notes: ["#5A677C", "#2A3343"], ha: ["#41C4FA", "#0B86C4"]
  };
  function svg(inner, cls) { return '<svg class="a ' + (cls || "") + '" viewBox="0 0 100 100" aria-hidden="true">' + inner + "</svg>"; }
  function arc(f) { /* a 270 degree dial, f 0..1 */
    var C = 2 * Math.PI * 34, L = C * 0.75;
    var d = function (v, o) { return '<circle cx="50" cy="51" r="34" fill="none" stroke="#fff" stroke-opacity="' + o + '" stroke-width="9" stroke-linecap="round" stroke-dasharray="' + (L * v).toFixed(1) + " " + C.toFixed(1) + '" transform="rotate(135 50 51)"/>'; };
    return d(1, ".3") + (f > 0 ? d(f, "1") : "");
  }
  function sky(cond, night) {
    var wet = /rain|pour|hail|lightning/.test(cond), snow = /snow/.test(cond), cloud = /cloud|fog|wind|exceptional/.test(cond) || wet || snow, part = /partly/.test(cond);
    var g = night ? ["#33508F", "#101B3A"] : wet ? ["#7D93AE", "#3F5672"] : cloud && !part ? ["#93AFCB", "#54708F"] : ["#58ACF2", "#1B6BC4"];
    var orb = night ? '<path d="M72 14a19 19 0 1 0 14 30 16 16 0 0 1-14-30z" fill="#F2F0DA"/><g fill="#fff"><circle cx="22" cy="20" r="1.5"/><circle cx="41" cy="13" r="1.1"/><circle cx="33" cy="34" r="1.1"/></g>'
      : '<circle cx="71" cy="29" r="22" fill="#FFE08A" opacity=".35"/><circle cx="71" cy="29" r="15" fill="#FFD04A"/>';
    var cl = cloud ? '<path d="M37 47a11 11 0 0 1 1-22 15 15 0 0 1 28-2 12.500 12.500 0 0 1 4 24z" fill="#fff" fill-opacity="' + (night ? ".62" : ".94") + '"/>' : "";
    var dr = wet ? '<g stroke="#DDF0FF" stroke-width="3" stroke-linecap="round"><path d="M41 53l-3 7M53 53l-3 7M65 53l-3 7"/></g>' : snow ? '<g fill="#fff"><circle cx="41" cy="56" r="2.300"/><circle cx="53" cy="60" r="2.300"/><circle cx="65" cy="56" r="2.300"/></g>' : "";
    return { g: g, art: svg((cloud && !part ? "" : orb) + cl + dr) };
  }
  var ART = {
    garage: '<path d="M10 62V49c0-3 2-5 5-5h24l9-14c1.500-2.400 3.500-3.500 6.500-3.500H70c3 0 5 1.300 6.300 4L82 45l6 2c2.700 1 4 2.600 4 5.500V62c0 2-1.300 3.300-3.300 3.300h-4.200a10.500 10.500 0 0 0-21 0H38a10.500 10.500 0 0 0-21 0h-3.700C11.300 65.300 10 64 10 62z" fill="#fff"/><path d="M50 44l7-10.500c.6-1 1.400-1.500 2.600-1.500H63v12zM67.500 32h3c1.400 0 2.300.6 2.900 1.900L78 44H67.500z" fill="#5b6a81"/><g><circle cx="27.500" cy="66" r="7.500" fill="#fff"/><circle cx="74" cy="66" r="7.500" fill="#fff"/><circle cx="27.500" cy="66" r="3" fill="#5b6a81"/><circle cx="74" cy="66" r="3" fill="#5b6a81"/></g>',
    games: '<path d="M31 33h38c12 0 18 9 20 22 1.500 10-1 17-8 17-8 0-9-10-17-10H36c-8 0-9 10-17 10-7 0-9.500-7-8-17 2-13 8-22 20-22z" fill="#fff"/><path d="M33 41v12M27 47h12" stroke="#7A3BD0" stroke-width="5" stroke-linecap="round"/><circle cx="64" cy="51" r="3.800" fill="#7A3BD0"/><circle cx="72" cy="43" r="3.800" fill="#7A3BD0"/>',
    bell: '<path d="M50 18a5 5 0 0 1 5 5v1.500C66 27 72 35.500 72 47v13l7 8.500V73H21v-4.500L28 60V47c0-11.500 6-20 17-22.500V23a5 5 0 0 1 5-5z" fill="#fff"/><path d="M42 77h16a8 8 0 0 1-16 0z" fill="#fff" opacity=".75"/>',
    kitchen: '<path d="M16 50h68c0 19-13 31-34 31S16 69 16 50z" fill="#fff"/><path d="M37 40c-5-6 5-9 0-16M50 40c-5-6 5-9 0-16M63 40c-5-6 5-9 0-16" stroke="#fff" stroke-opacity=".7" stroke-width="4" fill="none" stroke-linecap="round"/>',
    words: '<path d="M24 20h52c7 0 12 5 12 12v24c0 7-5 12-12 12H47L31 82V68h-7c-7 0-12-5-12-12V32c0-7 5-12 12-12z" fill="#fff"/>',
    notes: '<path d="M22 26h56c4 0 7 3 7 7v34c0 4-3 7-7 7H22c-4 0-7-3-7-7V33c0-4 3-7 7-7z" fill="#fff"/><path d="M28 40h30M28 50h44M28 60h22" stroke="#46546A" stroke-width="4.500" stroke-linecap="round"/>',
    ha: '<path d="M50 17l34 33v29c0 2.500-1.500 4-4 4H20c-2.500 0-4-1.500-4-4V50z" fill="#fff"/><path d="M50 82V46M50 68L35 55M50 62l14-12" stroke="#1698D6" stroke-width="5" stroke-linecap="round" fill="none"/><g fill="#fff" stroke="#1698D6" stroke-width="4.500"><circle cx="50" cy="42" r="5.500"/><circle cx="33" cy="53" r="5"/><circle cx="66" cy="48" r="5"/></g>'
  };
  function tile(a, H, fresh) {
    var art = a.art || ART_OF[a.icon] || "", f = hint(a, H);
    if (f === null) f = fresh ? a.cached || "" : "";
    var g = GROUND[art] || [a.color || "#6B7A8F", a.color || "#46546A"], inner = "", say = f;
    if (art === "climate") {
      var n = parseFloat(f), cl = live(H, a.hint).filter(function (s) { return /^climate\./.test(s.entity_id); })[0];
      if (cl && cl.state === "cool") g = ["#6AB4FF", "#1D5FD1"];
      inner = svg(arc(isFinite(n) ? Math.max(0.04, Math.min(1, (n - 58) / 24)) : 0)) + '<b class="mid">' + (isFinite(n) ? Math.round(n) + "\u00b0" : "") + "</b>";
    } else if (art === "weather") {
      var we = live(H, a.hint).filter(function (s) { return /^weather\./.test(s.entity_id); })[0], sun = live(H, "sun.sun")[0], hr = new Date().getHours();
      var k = sky(we ? we.state : "", sun ? sun.state === "below_horizon" : hr < 7 || hr > 19);
      g = k.g; inner = k.art + '<b class="low">' + esc(f) + "</b>";
    } else if (art === "kitchen") {
      var ks = live(H, a.hint)[0], dish = ks && ks.attributes && f ? String(ks.attributes.svg || "") : "";
      /* The dish is drawn by the Kitchen app in this same origin; anything
         that is not a plain drawing is refused. */
      if (!/^<svg[\s>]/.test(dish) || /<script|\son\w+\s*=|javascript:|<foreignObject/i.test(dish)) dish = "";
      inner = (dish ? '<span class="dish">' + dish + "</span>" : svg(ART.kitchen, f ? "up" : "")) + (f ? '<span class="say">' + esc(f) + "</span>" : "");
    } else if (art === "words") {
      inner = svg(ART.words) + (f ? '<b class="word" style="font-size:' + (f.length > 9 ? 13 : f.length > 6 ? 16 : 20) + 'px">' + esc(f) + "</b>" : "");
    } else if (ART[art]) {
      inner = svg(ART[art], f && art === "bell" ? "up" : "") + (f && art === "bell" ? '<span class="say one">' + esc(f) + "</span>" : "");
    } else {
      inner = '<span class="gl">' + icon(a.icon || "mdi:application-outline", "#fff") + "</span>";
    }
    var n2 = a.badge ? live(H, a.badge).map(function (s) { return Number(s.state); }).filter(isFinite).reduce(function (p, x) { return p + x; }, 0) : Number(a.count) || 0;
    /* No badge of its own: a count of things due IS the badge. */
    if (!a.badge && art === "garage" && parseInt(f, 10) > 0) n2 = parseInt(f, 10);
    return { say: String(say || "") + (n2 > 0 ? " " + n2 : ""), html: '<span class="hn-t" style="--a:' + esc(g[0]) + ";--b:" + esc(g[1]) + '">' + inner + (n2 > 0 ? '<i class="hn-n">' + (n2 > 99 ? "99+" : n2) + "</i>" : "") + '</span><span class="hn-nm">' + esc(a.name) + "</span>" };
  }
  var TILES = ".hn-g{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:14px 12px}"
    + ".hn-c{all:unset;box-sizing:border-box;display:block;min-width:0;cursor:pointer;text-align:center;-webkit-tap-highlight-color:transparent}"
    + ".hn-c:focus-visible .hn-t{outline:3px solid #fff;outline-offset:2px}.hn-c:active .hn-t{transform:scale(.95)}"
    + ".hn-t{position:relative;display:block;aspect-ratio:1;border-radius:26px;background:linear-gradient(165deg,var(--a),var(--b));color:#fff;overflow:visible;transition:transform .16s;box-shadow:inset 0 1px 0 rgba(255,255,255,.28),0 8px 18px -10px rgba(0,0,0,.55)}"
    + ".hn-t .a{position:absolute;inset:0;width:100%;height:100%;display:block}.hn-t .a.up{inset:-2% 13% 28%;width:74%;height:74%}"
    + ".hn-t b{position:absolute;font-weight:700;letter-spacing:-.03em;font-variant-numeric:tabular-nums;line-height:1}"
    + ".hn-t .mid{inset:0;display:flex;align-items:center;justify-content:center;font-size:30px;padding:2px 0 0 6px}.hn-t .low{left:12px;bottom:11px;font-size:34px;text-shadow:0 1px 6px rgba(0,20,60,.35)}"
    + ".hn-t .word{left:12%;right:12%;top:20%;height:48%;display:flex;align-items:center;justify-content:center;color:#8A4A00;letter-spacing:-.02em}"
    + ".hn-t .say{position:absolute;left:8px;right:8px;bottom:9px;font-size:12px;line-height:1.15;font-weight:650;text-wrap:balance;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}.hn-t .say.one{-webkit-line-clamp:1}"
    + ".hn-t .dish{position:absolute;left:0;right:0;top:-6%;height:80%;display:flex;align-items:center;justify-content:center}.hn-t .dish svg{width:100%;height:100%;display:block}"
    + ".hn-t .gl{position:absolute;inset:26%;display:block;--mdc-icon-size:100%}.hn-t .gl svg,.hn-t .gl ha-icon{width:100%;height:100%;display:block}"
    + ".hn-n{position:absolute;right:-5px;top:-6px;min-width:24px;height:24px;box-sizing:border-box;padding:0 6px;border-radius:12px;background:#FFB547;color:#2a1a00;font-style:normal;font-size:13px;font-weight:750;line-height:24px;text-align:center;box-shadow:0 0 0 3px var(--hn-ground,#161c28)}"
    + ".hn-nm{display:block;margin-top:7px;font-size:13px;font-weight:600;line-height:1.2;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}"
    + ".hn-c[aria-current] .hn-t{outline:3px solid var(--ink,#fff);outline-offset:3px}";

  /* Every icon card: the apps, the notification log, Home Assistant. */
  function cards(nav, H, tab) {
    var fresh = Date.now() - (Number(nav.at) || 0) < FRESH_MS, ti = tab === undefined ? "" : ' tabindex="' + tab + '"';
    var out = nav.apps.map(function (a) {
      var t = tile(a, H, fresh);
      return '<a class="hn-c" href="' + esc(a.path) + '"' + ti + (isHere(a.path) ? ' aria-current="page"' : "") + ' aria-label="' + esc(a.name + (t.say ? ", " + t.say : "")) + '">' + t.html + "</a>";
    });
    if (nav.notes) {
      var n = tile({ name: "Notifications", art: "notes", badge: nav.notes.entity || null, count: nav.notes.count }, H, fresh);
      out.push('<a class="hn-c" href="' + esc(nav.home + "#notifications") + '"' + ti + ' aria-label="Notifications' + esc(n.say) + '">' + n.html + "</a>");
    }
    out.push('<button class="hn-c" type="button" data-ha' + ti + ">" + tile({ name: "Home Assistant", art: "ha" }, H, fresh).html + "</button>");
    return out.join("");
  }

  /* ---- bar and rail ---- */
  var CSS = ":host{all:initial;font-family:Inter,-apple-system,'SF Pro Text',system-ui,sans-serif;-webkit-font-smoothing:antialiased;position:fixed;z-index:60;box-sizing:border-box;color:var(--ink)}"
    + "*{box-sizing:border-box}button,a{-webkit-tap-highlight-color:transparent}"
    + ".b{all:unset;box-sizing:border-box;position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:3px;min-width:0;height:56px;border-radius:22px;font-size:11px;font-weight:600;color:var(--dim);cursor:pointer;text-align:center;line-height:1.15}"
    + ".b svg,.b ha-icon{width:24px;height:24px;--mdc-icon-size:24px;flex:none;display:block}.b span{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}"
    + ".b:focus-visible{outline:2px solid var(--acc);outline-offset:-2px}"
    + "svg.ln{fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}"
    + ".b[aria-current]{color:var(--acc);background:var(--cur)}"
    + ".b.go{color:var(--gon,var(--on));background:var(--go,var(--acc))}"
    /* An app with one page and one thing to do: the action takes the middle of the bar. */
    + ":host(.phone) .big{grid-auto-columns:auto;grid-template-columns:68px minmax(0,1fr) 68px;gap:4px}:host(.phone) .big .go{flex-direction:row;gap:10px;font-size:15.5px;font-weight:700;border-radius:24px}.b em{font-style:normal}:host(.phone) .big .go b,.b em{display:none}.b b{font-weight:inherit}:host(.phone) .big .go em{display:inline}"
    + ".b i{position:absolute;top:3px;left:calc(50% + 6px);min-width:18px;height:18px;padding:0 5px;border-radius:9px;background:#FFB547;color:#2a1a00;font-style:normal;font-size:11px;font-weight:750;line-height:18px}"
    + ".bar{position:relative;display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);height:64px;padding:4px 6px;border-radius:28px;background:var(--bg);box-shadow:0 14px 34px -12px rgba(0,0,0,.45),0 0 0 1px var(--line)}"
    + ":host(.phone){left:12px;right:12px;bottom:calc(10px + var(--sa-bottom,env(safe-area-inset-bottom,0px)))}"
    + ":host(.wide){top:0;bottom:0;width:88px;padding:12px}:host(.desk){width:120px;padding:16px}"
    + ".rail{display:flex;flex-direction:column;justify-content:safe center;height:100%;padding:10px 6px;border-radius:28px;background:var(--bg);box-shadow:0 0 0 1px var(--line);overflow:hidden auto;scrollbar-width:none}.rail::-webkit-scrollbar{display:none}"
    + ".rail .b{flex:0 1 66px;min-height:40px;height:auto}.rail hr{all:unset;display:block;height:1px;flex:none;margin:8px 14px;background:var(--line)}"
    + ":host(.wide) .b{font-size:10.5px;border-radius:18px}.rail .b span{white-space:normal;text-wrap:balance}:host(.desk) .b{font-size:12px;border-radius:20px}"
    + ".scrim{position:fixed;inset:0;background:rgba(8,12,20,.55);opacity:0;pointer-events:none;transition:opacity .18s}"
    + ".tray{position:absolute;left:0;right:0;bottom:76px;padding:20px 18px 18px;border-radius:32px;background:var(--bg);--hn-ground:var(--bg);box-shadow:0 24px 60px rgba(0,0,0,.45);transform:translateY(14px) scale(.98);transform-origin:90% 100%;opacity:0;visibility:hidden;transition:transform .2s cubic-bezier(.2,.8,.3,1),opacity .16s,visibility 0s .2s;max-height:calc(100dvh - 120px);overflow:hidden auto}"
    + ":host(.open) .scrim{opacity:1;pointer-events:auto}:host(.open) .tray{transform:none;opacity:1;visibility:visible;transition-delay:0s}"
    + ":host(.wide) .tray{left:100%;right:auto;bottom:auto;top:50%;width:420px;transform:translate(-14px,-50%);margin-left:4px}:host(.wide.open) .tray{transform:translate(0,-50%)}"
    + ":host(.solo) .bar{display:none}:host(.solo) .tray{bottom:0}"
    + "@media (prefers-reduced-motion:reduce){.tray,.scrim,.hn-t{transition:none}}@media print{:host{display:none!important}}"
    + TILES;
  var HOMEI = ICONS["mdi:home-variant-outline"];
  var APPSI = "M4 4h4v4H4V4zm6 0h4v4h-4V4zm6 0h4v4h-4V4zM4 10h4v4H4v-4zm6 0h4v4h-4v-4zm6 0h4v4h-4v-4zM4 16h4v4H4v-4zm6 0h4v4h-4v-4zm6 0h4v4h-4v-4z";
  var XI = "M19,6.41L17.59,5L12,10.59L6.41,5L5,6.41L10.59,12L5,17.59L6.41,19L12,13.41L17.59,19L19,17.59L13.41,12L19,6.41Z";
  function pal(o) {
    var acc = o.accent || "#6b4fe0", dark = !!o.dark;
    /* goInk: the action button keeps the app's own colour, with this on top of it. */
    var go = o.goInk ? ";--go:" + acc + ";--gon:" + o.goInk : "";
    return dark
      ? "--bg:" + (o.surface || "#161c28") + ";--ink:#edf1f7;--dim:#a3aec0;--line:rgba(255,255,255,.07);--cur:color-mix(in srgb," + acc + " 24%,transparent);--acc:color-mix(in srgb," + acc + " 62%,#fff);--on:#10131a" + go
      : "--bg:" + (o.surface || "#fff") + ";--ink:#1d2430;--dim:#5b6577;--line:rgba(20,30,50,.08);--cur:color-mix(in srgb," + acc + " 13%,transparent);--acc:color-mix(in srgb," + acc + " 72%,#000);--on:#fff" + go;
  }
  function bar(o) {
    o = o || {};
    var doc = W.document, host = doc.createElement("purdy-house-bar"), root = host.attachShadow({ mode: "open" });
    var opened = false, sig = "", mode = "", hadFocus = null;
    if (o.solo) host.classList.add("solo");
    if (o.z) host.style.zIndex = o.z;
    (o.root || doc.body).appendChild(host);
    function isDark() { var H = liveHass(o.hass); return o.dark != null ? !!o.dark : !!(H && H.themes && H.themes.darkMode); }
    function btn(k, label, ic, cls, badge, cur, long) {
      return '<button class="b ' + (cls || "") + '" type="button" data-k="' + esc(k) + '"' + (cur ? ' aria-current="page"' : "") + ">" + icon(ic) + "<span>" + (long ? "<b>" + esc(label) + "</b><em>" + esc(long) + "</em>" : esc(label)) + "</span>" + (badge ? "<i>" + esc(badge) + "</i>" : "") + "</button>";
    }
    function draw() {
      var nav = read(), tabs = (o.tabs || []).filter(Boolean), w = mode !== "phone";
      var own = tabs.map(function (t) { return btn("t:" + t.key, t.label, t.icon, t.go ? "go" : "", t.badge, t.key === o.current && !t.go, t.long); }).join("");
      var html = "<style>" + CSS + ":host{" + pal({ accent: o.accent, dark: isDark(), surface: o.surface, goInk: o.goInk }) + "}</style>";
      if (w) {
        html += '<nav class="rail" aria-label="House">' + btn("home", "Home", HOMEI) + (own ? "<hr>" + own : "") + (nav ? "<hr>" + nav.apps.filter(function (a) { return !isHere(a.path); }).map(function (a) { return btn("a:" + a.path, a.name, a.icon || "mdi:application-outline"); }).join("") : "") + "<hr>" + btn("ha", "HA", "mdi:home-assistant") + "</nav>";
      } else {
        html += '<div class="scrim"></div>' + (nav ? '<div class="tray" role="dialog" aria-label="Apps"' + (opened ? "" : " inert") + '><div class="hn-g">' + (opened ? cards(nav, liveHass(o.hass)) : "") + "</div></div>" : "")
          + '<nav class="bar' + (tabs.length === 1 && tabs[0].go ? " big" : "") + '" aria-label="House">' + btn("home", "Home", HOMEI) + own + '<button class="b" type="button" data-k="apps" aria-haspopup="dialog" aria-expanded="' + opened + '">' + icon(opened ? XI : APPSI) + "<span>Apps</span></button></nav>";
      }
      if (html === sig) return;
      sig = html;
      root.innerHTML = html;
    }
    function measure() {
      var ww = W.innerWidth, m = o.solo || (ww < WIDE && !o.wide) ? "phone" : ww < DESK ? "wide" : "wide desk";
      if (m !== mode) { if (mode) host.classList.remove.apply(host.classList, mode.split(" ")); host.classList.add.apply(host.classList, m.split(" ")); mode = m; if (m !== "phone") opened = false; host.classList.toggle("open", opened); draw(); }
      /* HA's own sidebar, when it is docked, pushes a panel right; the rail
         starts where the panel does. */
      var off = 0;
      if (m !== "phone") { var p = (o.root && o.root.host) || (o.root && o.root.parentElement) || host.parentElement; off = p && p.getBoundingClientRect ? Math.max(0, Math.round(p.getBoundingClientRect().left)) : 0; if (off > 400) off = 0; }
      host.style.left = m === "phone" ? "" : off + "px";
      if (o.solo) return;
      var st = doc.documentElement.style;
      st.setProperty("--house-l", m === "phone" ? "0px" : m === "wide" ? "88px" : "120px");
      st.setProperty("--house-b", m === "phone" ? "calc(84px + var(--sa-bottom,env(safe-area-inset-bottom,0px)))" : "0px");
    }
    function setOpen(v) {
      if (v === opened) return;
      opened = v; host.style.zIndex = v ? 90 : o.z || ""; draw(); host.getBoundingClientRect(); host.classList.toggle("open", v);
      if (v) { hadFocus = doc.activeElement; W.addEventListener("keydown", onKey, true); }
      else { W.removeEventListener("keydown", onKey, true); if (o.solo) setTimeout(remove, 220); else { var b = root.querySelector('[data-k="apps"]'); if (b && hadFocus) b.focus({ preventScroll: true }); } }
    }
    function onKey(e) { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); } }
    function ha() { setOpen(false); if (o.onHA) o.onHA(); }
    root.addEventListener("click", function (e) {
      var el = e.target.closest ? e.target.closest("[data-k],a,[data-ha],.scrim") : null;
      if (!el) return;
      if (el.classList.contains("scrim")) return setOpen(false);
      if (el.hasAttribute("data-ha")) return ha();
      if (el.tagName === "A") {
        if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
        e.preventDefault(); setOpen(false);
        if (!el.hasAttribute("aria-current")) go(el.getAttribute("href"));
        return;
      }
      var k = el.getAttribute("data-k");
      if (k === "home") return go(homePath());
      if (k === "ha") return ha();
      if (k === "apps") { if (!read()) return ha(); return setOpen(!opened); }
      setOpen(false);
      if (k.slice(0, 2) === "a:") return go(k.slice(2));
      if (o.onTab) o.onTab(k.slice(2));
    });
    W.addEventListener("resize", measure);
    var ro = W.ResizeObserver && host.parentElement ? new W.ResizeObserver(measure) : null;
    if (ro) ro.observe(host.parentElement);
    measure();
    function remove() {
      W.removeEventListener("resize", measure); W.removeEventListener("keydown", onKey, true); if (ro) ro.disconnect();
      if (host.parentNode) host.parentNode.removeChild(host);
    }
    return {
      el: host,
      update: function (n) { for (var k in n) o[k] = n[k]; draw(); measure(); if (!host.isConnected && o.root) o.root.appendChild(host); },
      open: function () { setOpen(true); }, close: function () { setOpen(false); }, remove: remove
    };
  }
  /* The app drawer with no bar under it. */
  function tray(o) {
    if (!read()) return false;
    var b = bar(Object.assign({}, o || {}, { solo: true, root: null }));
    b.open();
    return true;
  }
  W.PurdyHouse = { v: 3, bar: bar, tray: tray, tile: tile, cards: cards, css: TILES, home: homePath, go: go, available: function () { return !!read(); } };
  /* The name the apps knew before v3. */
  W.PurdyHouseDrawer = { v: 3, home: homePath, open: tray, close: function () {}, available: W.PurdyHouse.available };
})();
/* house-nav v3 END */
