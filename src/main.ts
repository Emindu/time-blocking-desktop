import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import Chart from "chart.js/auto";

// ── Types ────────────────────────────────────────────────────

interface UsageRow {
  app: string;
  seconds: number;
  limit_seconds: number | null;
}

interface LimitRow {
  app: string;
  limit_seconds: number;
}

interface CurrentApp {
  app: string;
  title: string;
}

interface SessionRow {
  id: number;
  title: string;
  started_at: number; // unix seconds
  ended_at: number | null;
  day: string;
  label: string | null;
  description: string | null;
  rating?: number | null;
}

interface SessionAppRow {
  app: string;
  seconds: number;
}

interface SessionWithBreakdown {
  id: number;
  title: string;
  started_at: number;
  ended_at: number | null;
  duration_seconds: number;
  apps: SessionAppRow[];
  label: string | null;
  description: string | null;
  rating?: number | null;
}

interface DaySettings {
  isWorkDay: boolean;
  workHours: number;  // 9
  sleepHours: number; // 9
  sleepTime: string;  // "23:00"
  minUsageSeconds: number; // 60
  theme: string; // "dark", "light", "oled", "midnight", "latte"
}

interface DailyStat {
  day: string;
  window_seconds: number;
  focus_seconds: number;
  sessions: { title: string, started_at: number, duration_seconds: number }[];
}

interface HeatmapStat {
  day: string;
  focus_seconds: number;
}

// ── Settings ─────────────────────────────────────────────────

const SETTINGS_KEY = "tg-day-settings";

const DEFAULT_SETTINGS: DaySettings = {
  isWorkDay: false,
  workHours: 9,
  sleepHours: 9,
  sleepTime: "23:00",
  minUsageSeconds: 60,
  theme: "dark",
};

interface WorkState {
  status: "idle" | "working" | "lunch" | "done";
  workStartTimestamp: number | null; // unix seconds
  lunches: { start: number; end: number | null }[];
  workEndTimestamp: number | null; // unix seconds
}

const WORKSTATE_KEY = "tg-work-state";

const DEFAULT_WORKSTATE: WorkState = {
  status: "idle",
  workStartTimestamp: null,
  lunches: [],
  workEndTimestamp: null,
};

function loadSettings(): DaySettings {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(s: DaySettings): void {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}

let settings = loadSettings();

function loadWorkState(): WorkState {
  try {
    const raw = localStorage.getItem(WORKSTATE_KEY);
    if (!raw) return { ...DEFAULT_WORKSTATE };
    const state = JSON.parse(raw) as WorkState;
    const now = new Date();
    if (state.workStartTimestamp) {
        const start = new Date(state.workStartTimestamp * 1000);
        if (start.getDate() !== now.getDate() || start.getMonth() !== now.getMonth() || start.getFullYear() !== now.getFullYear()) {
            return { ...DEFAULT_WORKSTATE };
        }
    }
    const result = { ...DEFAULT_WORKSTATE, ...state };
    
    // Self-heal invalid states from previous bugs
    if (result.status === "done" && !result.workEndTimestamp) {
        result.status = "working";
    }
    if (result.status === "lunch" && result.lunches.length === 0) {
        result.status = "working";
    }
    
    return result;
  } catch {
    return { ...DEFAULT_WORKSTATE };
  }
}

function saveWorkState(s: WorkState): void {
  localStorage.setItem(WORKSTATE_KEY, JSON.stringify(s));
}

let workState = loadWorkState();

// ─── Chart rendering ──────────────────────────────────────────

let usageChart: Chart | null = null;

function renderPieChart(groupedRows: GroupedRow<UsageRow>[]) {
  const ctx = document.getElementById('usage-chart') as HTMLCanvasElement;
  if (!ctx) return;
  
  // Show top 10 apps
  const topRows = groupedRows.slice(0, 10);
  const labels = topRows.map(g => g.name);
  const data = topRows.map(g => g.seconds / 60); // in minutes
  
  const colors = [
    '#9b8bf4', // lavender
    '#6dab8f', // sage
    '#5a9fc9', // sky
    '#df8e73', // peach
    '#f4c375', // yellow
    '#bd93f9', // purple
    '#ff79c6', // pink
    '#8be9fd', // cyan
    '#50fa7b', // green
    '#ffb86c'  // orange
  ];

  if (usageChart) {
    usageChart.data.labels = labels;
    usageChart.data.datasets[0].data = data;
    usageChart.update();
  } else {
    usageChart = new Chart(ctx, {
      type: 'doughnut',
      data: {
        labels: labels,
        datasets: [{
          data: data,
          backgroundColor: colors,
          borderWidth: 0,
          hoverOffset: 4
        }]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: {
            position: 'right',
            labels: {
              color: '#a0a0a0',
              font: {
                family: 'inherit'
              }
            }
          },
          tooltip: {
            callbacks: {
              label: function(context) {
                const val = context.raw as number;
                const m = Math.floor(val);
                const h = Math.floor(m / 60);
                const rm = m % 60;
                return h > 0 ? ` ${h}h ${rm}m` : ` ${m}m`;
              }
            }
          }
        }
      }
    });
  }
}

// ── DOM listeners ──────────────────────────────────────────────────

function formatDuration(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const sec = s % 60;
  if (m < 60) return sec ? `${m}m ${sec}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const rm = m % 60;
  return rm ? `${h}h ${rm}m` : `${h}h`;
}

function formatClock(unixSeconds: number): string {
  const d = new Date(unixSeconds * 1000);
  return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default:  return "&#39;";
    }
  });
}

function showToast(msg: string, kind: "info" | "error" = "info") {
  const toast = document.getElementById("toast");
  if (!toast) return;
  toast.textContent = msg;
  toast.className = `toast toast-${kind}`;
  toast.hidden = false;
  window.setTimeout(() => { toast.hidden = true; }, 3000);
}

// ── Time utilities ────────────────────────────────────────────

function parseTimeToMins(t: string): number {
  const [h, m] = t.split(":").map(Number);
  return h * 60 + (m || 0);
}

interface GroupedRow<T> {
    name: string;
    seconds: number;
    isGroup: boolean;
    children: { name: string; seconds: number; originalName: string; data: T }[];
    data?: T;
}

function groupUsage<T extends { app: string, seconds: number }>(rows: T[]): GroupedRow<T>[] {
    const groups = new Map<string, GroupedRow<T>>();
    const browsers = ["Chrome", "Edge", "Firefox", "Brave", "Opera", "Vivaldi", "Arc"];
    
    for (const row of rows) {
        let matchedBrowser = null;
        let siteName = row.app;
        
        for (const b of browsers) {
            const suffix = ` (${b})`;
            if (row.app.endsWith(suffix)) {
                matchedBrowser = b;
                siteName = row.app.substring(0, row.app.length - suffix.length);
                break;
            }
            if (row.app === `Google Chrome` && b === "Chrome") {
                matchedBrowser = "Chrome";
                siteName = "Other";
                break;
            }
            if (row.app === `Microsoft Edge` && b === "Edge") {
                matchedBrowser = "Edge";
                siteName = "Other";
                break;
            }
            if (row.app === `Mozilla Firefox` && b === "Firefox") {
                matchedBrowser = "Firefox";
                siteName = "Other";
                break;
            }
            if (row.app === b) { 
                matchedBrowser = b;
                siteName = "Other";
                break;
            }
        }
        
        if (matchedBrowser) {
            let g = groups.get(matchedBrowser);
            if (!g) {
                g = { name: matchedBrowser, seconds: 0, isGroup: true, children: [] };
                groups.set(matchedBrowser, g);
            }
            g.seconds += row.seconds;
            const existingChild = g.children.find(c => c.name === siteName);
            if (existingChild) {
                existingChild.seconds += row.seconds;
            } else {
                g.children.push({ name: siteName, seconds: row.seconds, originalName: row.app, data: row });
            }
        } else {
            groups.set(row.app, { name: row.app, seconds: row.seconds, isGroup: false, children: [], data: row });
        }
    }
    
    const threshold = settings.minUsageSeconds ?? 60;

    const result = Array.from(groups.values()).sort((a, b) => b.seconds - a.seconds);
    for (const g of result) {
        if (g.isGroup) {
            if (g.name !== "Google Chrome") {
                g.children = g.children.filter(c => c.seconds >= threshold);
            }
            g.children.sort((a, b) => b.seconds - a.seconds);
        }
    }
    
    return result.filter(g => g.seconds >= threshold);
}

function timeInputToUnixTimestamp(timeStr: string): number | null {
    if (!timeStr) return null;
    const [h, m] = timeStr.split(":").map(Number);
    const now = new Date();
    now.setHours(h, m, 0, 0);
    return Math.floor(now.getTime() / 1000);
}

function unixTimestampToTimeInput(unixSecs: number): string {
    const d = new Date(unixSecs * 1000);
    const h = String(d.getHours()).padStart(2, "0");
    const m = String(d.getMinutes()).padStart(2, "0");
    return `${h}:${m}`;
}

/**
 * Wake time = (sleepTime + sleepHours) % 24h.
 * e.g. sleep at 23:00 for 9h → wake at 08:00.
 */
function getWakeMins(s: DaySettings): number {
  return (parseTimeToMins(s.sleepTime) + s.sleepHours * 60) % (24 * 60);
}

function getTotalWakingMins(s: DaySettings): number {
  const w = getWakeMins(s);
  const sl = parseTimeToMins(s.sleepTime);
  return sl > w ? sl - w : (24 * 60 - w) + sl;
}

/** Convert an absolute minutes-from-midnight value to a 0–100% position in the day bar. */
function barPct(minsFromMidnight: number, wakeMins: number, wakingMins: number): number {
  const offset = minsFromMidnight >= wakeMins
    ? minsFromMidnight - wakeMins
    : (24 * 60 - wakeMins) + minsFromMidnight;
  return Math.max(0, Math.min(100, (offset / wakingMins) * 100));
}

function formatHourLabel(minsFromMidnight: number): string {
  const h = Math.floor(minsFromMidnight / 60) % 24;
  const ampm = h < 12 ? "am" : "pm";
  const h12 = h === 0 ? 12 : h > 12 ? h - 12 : h;
  return `${h12}${ampm}`;
}

// ── Existing rendering ────────────────────────────────────────

function renderUsage(rows: UsageRow[]) {
  const container = document.getElementById("usage-list");
  if (!container) return;
  if (rows.length === 0) {
    container.innerHTML = '<p class="empty">No activity recorded yet.</p>';
    return;
  }
  const grouped = groupUsage(rows);
  renderPieChart(grouped);
  const maxSeconds = Math.max(...grouped.map((g) => g.seconds), 1);
  
  const expandedNames = new Set(
    Array.from(container.querySelectorAll('.app-group.expanded'))
         .map(el => el.getAttribute('data-group-name'))
  );

  container.innerHTML = grouped
    .map((g) => {
      const barPctVal = Math.min(100, (g.seconds / maxSeconds) * 100);
      
      if (!g.isGroup || g.children.length === 0) {
          const r = g.data as UsageRow;
          const overLimit = r.limit_seconds != null && r.seconds >= r.limit_seconds;
          const nearLimit = !overLimit && r.limit_seconds != null && r.seconds / r.limit_seconds >= 0.75;
          const statusClass = overLimit ? "over" : nearLimit ? "warn" : "";
          const limitLabel = r.limit_seconds != null ? ` / ${formatDuration(r.limit_seconds)}` : "";
          return `
            <div class="usage-row ${statusClass}">
              <div class="usage-head">
                <span class="usage-app">${escapeHtml(g.name)}</span>
                <span class="usage-time">${formatDuration(g.seconds)}${limitLabel}</span>
              </div>
              <div class="usage-bar">
                <div class="usage-bar-fill" style="width: ${barPctVal}%"></div>
              </div>
            </div>`;
      } else {
          const isExpanded = expandedNames.has(g.name) ? "expanded" : "";
          return `
            <div class="app-group ${isExpanded}" data-group-name="${escapeHtml(g.name)}">
              <div class="usage-row app-group-header" onclick="this.parentElement.classList.toggle('expanded')" style="padding-bottom: 8px;">
                <div class="usage-head" style="margin-bottom: 5px;">
                  <span class="usage-app">${escapeHtml(g.name)} <span class="chevron">▼</span></span>
                  <span class="usage-time">${formatDuration(g.seconds)}</span>
                </div>
                <div class="usage-bar">
                  <div class="usage-bar-fill" style="width: ${barPctVal}%"></div>
                </div>
              </div>
              <div class="app-group-children">
                ${g.children.map(c => {
                    const r = c.data as UsageRow;
                    const childPctVal = Math.min(100, (c.seconds / g.seconds) * 100);
                    const overLimit = r.limit_seconds != null && r.seconds >= r.limit_seconds;
                    const nearLimit = !overLimit && r.limit_seconds != null && r.seconds / r.limit_seconds >= 0.75;
                    const statusClass = overLimit ? "over" : nearLimit ? "warn" : "";
                    const limitLabel = r.limit_seconds != null ? ` / ${formatDuration(r.limit_seconds)}` : "";
                    return `
                        <div class="usage-row child-row ${statusClass}" style="padding: 6px 8px; margin-top: 2px;">
                          <div class="usage-head" style="margin-bottom: 4px;">
                            <span class="usage-app" style="font-size: 11.5px; color: var(--text-2);">${escapeHtml(c.name)}</span>
                            <span class="usage-time" style="font-size: 10.5px;">${formatDuration(c.seconds)}${limitLabel}</span>
                          </div>
                          <div class="usage-bar mini">
                            <div class="usage-bar-fill" style="width: ${childPctVal}%"></div>
                          </div>
                        </div>
                    `;
                }).join("")}
              </div>
            </div>`;
      }
    })
    .join("");
}

function renderLimits(rows: LimitRow[]) {
  const container = document.getElementById("limits-list");
  if (!container) return;
  if (rows.length === 0) {
    container.innerHTML = '<p class="empty">No limits set.</p>';
    return;
  }
  container.innerHTML = rows
    .map(
      (r) => `
        <div class="limit-row">
          <span class="limit-app">${escapeHtml(r.app)}</span>
          <span class="limit-value">${formatDuration(r.limit_seconds)} / day</span>
          <button class="ghost-btn danger" data-app="${escapeHtml(r.app)}">Remove</button>
        </div>`
    )
    .join("");
  container.querySelectorAll<HTMLButtonElement>("button[data-app]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const app = btn.getAttribute("data-app");
      if (!app) return;
      try {
        await invoke("delete_limit", { app });
        await refreshAll();
        showToast(`Removed limit for ${app}`);
      } catch (e) {
        showToast(`Failed: ${e}`, "error");
      }
    });
  });
}

function renderCurrentApp(cur: CurrentApp) {
  const el = document.getElementById("current-app-text");
  if (!el) return;
  if (!cur.app) {
    el.textContent = "Detecting active window…";
    return;
  }
  const suffix = cur.title ? ` — ${cur.title}` : "";
  el.textContent = `${cur.app}${suffix}`;
}

// ── Focus session rendering ───────────────────────────────────

function renderFocusPanel(active: SessionRow | null, activeBreakdown: SessionAppRow[]) {
  const idleEl = document.getElementById("focus-idle");
  const activeEl = document.getElementById("focus-active");
  const titleEl = document.getElementById("focus-active-title");
  const descEl = document.getElementById("focus-active-desc");
  const appsEl = document.getElementById("focus-active-apps");

  const focusPanel = document.querySelector(".focus-panel");

  if (!active) {
    if (idleEl) idleEl.hidden = false;
    if (activeEl) activeEl.hidden = true;
    document.body.classList.remove("is-focusing");
    return;
  }

  if (idleEl) idleEl.hidden = true;
  if (activeEl) activeEl.hidden = false;
  document.body.classList.add("is-focusing");

  let titleHtml = escapeHtml(active.title);
  if (active.label) {
      const cls = active.label.toLowerCase() === "personal" ? "personal" : "work";
      titleHtml += ` <span class="session-label-badge ${cls}">${escapeHtml(active.label)}</span>`;
  }
  if (titleEl) titleEl.innerHTML = titleHtml;
  
  if (descEl) {
    if (active.description) {
        descEl.textContent = active.description;
        descEl.hidden = false;
    } else {
        descEl.hidden = true;
    }
  }

  updateFocusElapsed();
  renderFocusApps(activeBreakdown, appsEl);
}

function updateFocusElapsed() {
  const el = document.getElementById("focus-elapsed");
  if (!el) return;
  const active = cachedSessions.find((s) => s.ended_at === null);
  if (!active) return;
  const now = Math.floor(Date.now() / 1000);
  el.textContent = formatDuration(now - active.started_at);
}

function renderFocusApps(apps: SessionAppRow[], container: HTMLElement | null) {
  if (!container) return;
  if (apps.length === 0) {
    container.innerHTML = '<p class="empty small">Tracking… app breakdown appears as you work.</p>';
    return;
  }
  const grouped = groupUsage(apps);
  const total = grouped.reduce((sum, g) => sum + g.seconds, 0) || 1;
  
  const expandedNames = new Set(
    Array.from(container.querySelectorAll('.app-group.expanded'))
         .map(el => el.getAttribute('data-group-name'))
  );

  container.innerHTML = grouped
    .map((g) => {
      const pct = (g.seconds / total) * 100;
      if (!g.isGroup || g.children.length === 0) {
          return `
            <div class="focus-app-row">
              <div class="focus-app-head">
                <span>${escapeHtml(g.name)}</span>
                <span class="mono">${formatDuration(g.seconds)}</span>
              </div>
              <div class="usage-bar"><div class="usage-bar-fill" style="width:${pct}%"></div></div>
            </div>`;
      } else {
          const isExpanded = expandedNames.has(g.name) ? "expanded" : "";
          return `
            <div class="app-group ${isExpanded}" data-group-name="${escapeHtml(g.name)}">
              <div class="focus-app-row app-group-header" onclick="this.parentElement.classList.toggle('expanded')">
                <div class="focus-app-head">
                  <span>${escapeHtml(g.name)} <span class="chevron">▼</span></span>
                  <span class="mono">${formatDuration(g.seconds)}</span>
                </div>
                <div class="usage-bar"><div class="usage-bar-fill" style="width:${pct}%"></div></div>
              </div>
              <div class="app-group-children">
                 ${g.children.map(c => {
                     const childPct = (c.seconds / g.seconds) * 100;
                     return `
                        <div class="focus-app-row">
                          <div class="focus-app-head">
                            <span>${escapeHtml(c.name)}</span>
                            <span class="mono">${formatDuration(c.seconds)}</span>
                          </div>
                          <div class="usage-bar mini"><div class="usage-bar-fill" style="width:${childPct}%"></div></div>
                        </div>
                     `;
                 }).join("")}
              </div>
            </div>`;
      }
    })
    .join("");
}

function renderTimeline(sessions: SessionWithBreakdown[]) {
  const container = document.getElementById("timeline");
  if (!container) return;
  if (sessions.length === 0) {
    container.innerHTML = '<p class="empty">No focus sessions today. Start one above to begin logging.</p>';
    return;
  }
  container.innerHTML = sessions
    .map((s) => {
      const isActive = s.ended_at == null;
      const endLabel = isActive ? "now" : formatClock(s.ended_at!);
      const total = s.apps.reduce((sum, a) => sum + a.seconds, 0) || 1;
      const grouped = groupUsage(s.apps);
      
      const expandedNames = new Set(
        Array.from(container.querySelectorAll(`.timeline-item[data-session-id="${s.id}"] .app-group.expanded`))
             .map(el => el.getAttribute('data-group-name'))
      );

      const appsHtml = grouped.length
        ? grouped
            .map((g) => {
              const pct = (g.seconds / total) * 100;
              if (!g.isGroup || g.children.length === 0) {
                  return `
                    <div class="timeline-app-row">
                      <div class="timeline-app-head">
                        <span class="timeline-app-name">${escapeHtml(g.name)}</span>
                        <span class="mono muted">${formatDuration(g.seconds)}</span>
                      </div>
                      <div class="usage-bar mini"><div class="usage-bar-fill" style="width:${pct}%"></div></div>
                    </div>`;
              } else {
                  const isExpanded = expandedNames.has(g.name) ? "expanded" : "";
                  return `
                    <div class="app-group ${isExpanded}" data-group-name="${escapeHtml(g.name)}">
                      <div class="timeline-app-row app-group-header" onclick="this.parentElement.classList.toggle('expanded')">
                        <div class="timeline-app-head">
                          <span class="timeline-app-name">${escapeHtml(g.name)} <span class="chevron">▼</span></span>
                          <span class="mono muted">${formatDuration(g.seconds)}</span>
                        </div>
                        <div class="usage-bar mini"><div class="usage-bar-fill" style="width:${pct}%"></div></div>
                      </div>
                      <div class="app-group-children">
                         ${g.children.map(c => {
                             const childPct = (c.seconds / g.seconds) * 100;
                             return `
                                <div class="timeline-app-row">
                                  <div class="timeline-app-head">
                                    <span class="timeline-app-name">${escapeHtml(c.name)}</span>
                                    <span class="mono muted">${formatDuration(c.seconds)}</span>
                                  </div>
                                  <div class="usage-bar mini"><div class="usage-bar-fill" style="width:${childPct}%"></div></div>
                                </div>
                             `;
                         }).join("")}
                      </div>
                    </div>`;
              }
            })
            .join("")
        : '<p class="empty small">No window activity recorded for this session yet.</p>';

      let titleHtml = escapeHtml(s.title);
      if (s.label) {
          const cls = s.label.toLowerCase() === "personal" ? "personal" : "work";
          titleHtml += ` <span class="session-label-badge ${cls}">${escapeHtml(s.label)}</span>`;
      }
      
      const descHtml = s.description ? `<div class="timeline-desc">${escapeHtml(s.description)}</div>` : "";
      const emojiMap = ["", "😫 Terrible", "😕 Bad", "😐 Okay", "🙂 Good", "🤩 Great"];
      const ratingStr = (s.rating && s.rating >= 1 && s.rating <= 5) ? emojiMap[s.rating] : "";
      const parts = ratingStr.split(" ");
      const emojiChar = parts[0] || "";
      const emojiTitle = parts[1] || "";
      const ratingHtml = s.rating ? `<span class="timeline-rating-top" title="${emojiTitle}">${emojiChar}</span>` : "";

      return `
        <div class="timeline-item ${isActive ? "active" : ""}" data-session-id="${s.id}">
          <div class="timeline-time-axis mono">${formatClock(s.started_at)}</div>
          <div class="timeline-marker">
            <div class="timeline-dot"></div>
            <div class="timeline-line"></div>
          </div>
          <div class="timeline-body">
            <div class="timeline-head">
              <div class="timeline-head-left">
                <span class="timeline-time mono">Started – ${endLabel}</span>
                <span class="timeline-duration mono">${formatDuration(s.duration_seconds)}</span>
              </div>
              <div class="timeline-head-right">
                ${ratingHtml}
                <button class="ghost-btn small-btn edit-session-btn" title="Edit Session">Edit</button>
              </div>
            </div>
            <div class="timeline-title">${titleHtml}</div>
            ${descHtml}
            <div class="timeline-apps">${appsHtml}</div>
          </div>
        </div>`;
    })
    .join("");
}

// ── Day Overview ──────────────────────────────────────────────

let cachedSessions: SessionWithBreakdown[] = [];

function renderDayOverview(sessions: SessionWithBreakdown[]) {
  cachedSessions = sessions;
  applyWorkDayUI();
  renderDayBar(sessions);
  renderDayBarLabels();
  updateDayCounters(sessions);
}

function updateWorkControlsUI() {
  const wc = document.getElementById("work-controls");
  if (!wc) return;
  if (!settings.isWorkDay) {
    wc.style.display = "none";
    return;
  }
  wc.style.display = "flex";
  
  const bStart = document.getElementById("btn-start-work");
  const bLunch = document.getElementById("btn-lunch");
  const bResume = document.getElementById("btn-resume-work");
  const bStop = document.getElementById("btn-stop-work");
  
  if (bStart) bStart.style.display = workState.status === "idle" ? "block" : "none";
  if (bLunch) bLunch.style.display = workState.status === "working" ? "block" : "none";
  if (bResume) bResume.style.display = workState.status === "lunch" ? "block" : "none";
  if (bStop) bStop.style.display = (workState.status === "working" || workState.status === "lunch") ? "block" : "none";
}

function saveAndRedrawWorkState() {
    saveWorkState(workState);
    updateWorkControlsUI();
    renderDayBar(cachedSessions);
    updateDayCounters(cachedSessions);
    renderWorkTimesEdit();
}

function renderWorkTimesEdit() {
    const container = document.getElementById("work-times-edit");
    const grid = document.getElementById("work-times-grid");
    if (!container || !grid) return;
    
    if (workState.status === "idle" || !settings.isWorkDay) {
        container.style.display = "none";
        return;
    }
    container.style.display = "block";
    
    // Do not re-render if the user is currently typing/focused in one of these inputs
    if (grid.contains(document.activeElement)) {
        return;
    }
    
    let html = "";
    if (workState.workStartTimestamp) {
        html += `<label class="setting-item">
            <span class="setting-label">Work Started</span>
            <input type="time" id="edit-work-start" value="${unixTimestampToTimeInput(workState.workStartTimestamp)}" />
        </label>`;
    }
    if (workState.lunches.length > 0) {
        const lunch = workState.lunches[0];
        html += `<label class="setting-item">
            <span class="setting-label">Break Started</span>
            <input type="time" id="edit-lunch-start" value="${unixTimestampToTimeInput(lunch.start)}" />
        </label>`;
        if (lunch.end) {
            html += `<label class="setting-item">
                <span class="setting-label">Break Ended</span>
                <input type="time" id="edit-lunch-end" value="${unixTimestampToTimeInput(lunch.end)}" />
            </label>`;
        }
    }
    if (workState.workEndTimestamp) {
        html += `<label class="setting-item">
            <span class="setting-label">Work Ended</span>
            <input type="time" id="edit-work-end" value="${unixTimestampToTimeInput(workState.workEndTimestamp)}" />
        </label>`;
    }
    
    grid.innerHTML = html;
    
    document.getElementById("edit-work-start")?.addEventListener("change", (e) => {
        const t = timeInputToUnixTimestamp((e.target as HTMLInputElement).value);
        if (t === null) {
            workState.status = "idle";
            workState.workStartTimestamp = null;
            workState.lunches = [];
            workState.workEndTimestamp = null;
        } else {
            workState.workStartTimestamp = t;
        }
        saveAndRedrawWorkState();
    });
    document.getElementById("edit-lunch-start")?.addEventListener("change", (e) => {
        if(workState.lunches.length > 0) {
            const t = timeInputToUnixTimestamp((e.target as HTMLInputElement).value);
            if (t === null) {
                workState.lunches.shift();
                if (workState.status === "lunch") workState.status = "working";
            } else {
                workState.lunches[0].start = t;
            }
            saveAndRedrawWorkState();
        }
    });
    document.getElementById("edit-lunch-end")?.addEventListener("change", (e) => {
        if(workState.lunches.length > 0) {
            const t = timeInputToUnixTimestamp((e.target as HTMLInputElement).value);
            if (t === null) {
                workState.lunches[0].end = null;
                workState.status = "lunch";
            } else {
                workState.lunches[0].end = t;
            }
            saveAndRedrawWorkState();
        }
    });
    document.getElementById("edit-work-end")?.addEventListener("change", (e) => {
        const t = timeInputToUnixTimestamp((e.target as HTMLInputElement).value);
        if (t === null) {
            workState.workEndTimestamp = null;
            workState.status = "working";
        } else {
            workState.workEndTimestamp = t;
            workState.status = "done";
        }
        saveAndRedrawWorkState();
    });
}

function applyWorkDayUI() {
  // Date label
  const dateEl = document.getElementById("day-date");
  if (dateEl) {
    dateEl.textContent = new Date().toLocaleDateString([], {
      weekday: "long", month: "short", day: "numeric",
    });
  }
  // Toggle button state
  const toggle = document.getElementById("work-day-toggle");
  if (toggle) toggle.setAttribute("aria-checked", settings.isWorkDay ? "true" : "false");
  // Work counter visibility
  const workBlock = document.getElementById("counter-work-block");
  if (workBlock) workBlock.style.display = settings.isWorkDay ? "flex" : "none";
  
  updateWorkControlsUI();
  renderWorkTimesEdit();
  
  const focusLabelToggle = document.getElementById("focus-label-toggle");
  if (focusLabelToggle) {
    const segments = focusLabelToggle.querySelectorAll(".segment") as NodeListOf<HTMLElement>;
    segments.forEach(s => s.classList.remove("active"));
    const targetValue = settings.isWorkDay ? "Work" : "Personal";
    const targetSegment = Array.from(segments).find(s => s.dataset.value === targetValue);
    if (targetSegment) targetSegment.classList.add("active");
  }
}

function renderDayBar(sessions: SessionWithBreakdown[]) {
  const bar = document.getElementById("day-bar");
  if (!bar) return;

  const wakeMins   = getWakeMins(settings);
  const wakingMins = getTotalWakingMins(settings);
  let html = "";

  // Work band
  if (settings.isWorkDay && workState.workStartTimestamp) {
    const wStartD = new Date(workState.workStartTimestamp * 1000);
    const wStartMins = wStartD.getHours() * 60 + wStartD.getMinutes();
    
    const endSecs = workState.workEndTimestamp ?? Math.floor(Date.now() / 1000);
    const wEndD = new Date(endSecs * 1000);
    const wEndMins = wEndD.getHours() * 60 + wEndD.getMinutes();
    
    const left = barPct(wStartMins, wakeMins, wakingMins);
    const right = barPct(wEndMins, wakeMins, wakingMins);
    const w = Math.max(0, right - left);
    if (w > 0) {
      html += `<div class="dbar-work" style="left:${left}%;width:${w}%"></div>`;
      
      // Render lunch blocks
      workState.lunches.forEach((lunch) => {
          const lStartD = new Date(lunch.start * 1000);
          const lStartMins = lStartD.getHours() * 60 + lStartD.getMinutes();
          const lEndSecs = lunch.end ?? Math.floor(Date.now() / 1000);
          const lEndD = new Date(lEndSecs * 1000);
          const lEndMins = lEndD.getHours() * 60 + lEndD.getMinutes();
          
          const lLeft = barPct(lStartMins, wakeMins, wakingMins);
          const lRight = barPct(lEndMins, wakeMins, wakingMins);
          const lW = Math.max(0, lRight - lLeft);
          if (lW > 0) {
              html += `<div class="dbar-lunch" style="left:${lLeft}%;width:${lW}%"></div>`;
          }
      });
    }
  }

  // Focus session blocks
  sessions.forEach((s) => {
    const startD  = new Date(s.started_at * 1000);
    const endD    = s.ended_at ? new Date(s.ended_at * 1000) : new Date();
    const sMins   = startD.getHours() * 60 + startD.getMinutes();
    const eMins   = endD.getHours()   * 60 + endD.getMinutes();
    const left    = barPct(sMins, wakeMins, wakingMins);
    const right   = barPct(eMins, wakeMins, wakingMins);
    const w       = Math.max(0.6, right - left);
    const isActive = s.ended_at === null;
    let labelCls = "";
    if (s.label) {
        labelCls = s.label.toLowerCase() === "personal" ? " is-personal" : " is-work";
    }
    html += `<div
      class="dbar-session${isActive ? " is-active" : ""}${labelCls}"
      style="left:${left}%;width:${w}%"
      title="${escapeHtml(s.title)}: ${formatDuration(s.duration_seconds)}"
    ></div>`;
  });

  // Current time indicator
  const now    = new Date();
  const nowMins = now.getHours() * 60 + now.getMinutes();
  const nowP   = barPct(nowMins, wakeMins, wakingMins);
  if (nowP >= 0 && nowP <= 100) {
    html += `<div class="dbar-now" style="left:${nowP}%"></div>`;
  }

  bar.innerHTML = html;
}

function renderDayBarLabels() {
  const labelsEl = document.getElementById("day-bar-labels");
  if (!labelsEl) return;

  const wakeMins   = getWakeMins(settings);
  const wakingMins = getTotalWakingMins(settings);

  const labels: { pct: number; label: string }[] = [];
  for (let h = 0; h < 24; h += 2) {
    const m = h * 60;
    const pct = barPct(m, wakeMins, wakingMins);
    if (pct > 1 && pct < 99) {
      labels.push({ pct, label: formatHourLabel(m) });
    }
  }

  labelsEl.innerHTML = labels
    .map((l) => `<span class="dbar-label" style="left:${l.pct}%">${l.label}</span>`)
    .join("");
}

function getProductiveSeconds(): number {
    if (!workState.workStartTimestamp) return 0;
    const end = workState.workEndTimestamp ?? Math.floor(Date.now() / 1000);
    let total = end - workState.workStartTimestamp;
    
    workState.lunches.forEach(lunch => {
        const lEnd = lunch.end ?? Math.floor(Date.now() / 1000);
        total -= (lEnd - lunch.start);
    });
    
    return Math.max(0, total);
}

// Called every second for live counter updates
function updateDayCounters(sessions: SessionWithBreakdown[]) {
  const now     = new Date();
  const nowMins = now.getHours() * 60 + now.getMinutes();
  const nowSecs = Math.floor(Date.now() / 1000);
  const sleepMins = parseTimeToMins(settings.sleepTime);

  // ── Day remaining ──────────────────────────────────────────
  const dayRemEl = document.getElementById("counter-day-remaining");
  if (dayRemEl) {
    const remMins = sleepMins > nowMins ? sleepMins - nowMins : 0;
    dayRemEl.textContent = remMins > 0 ? formatDuration(remMins * 60) : "Sleep time";
  }

  // ── Work remaining ─────────────────────────────────────────
  const workBlock = document.getElementById("counter-work-block");
  if (workBlock) workBlock.style.display = settings.isWorkDay ? "flex" : "none";
  const workRemEl = document.getElementById("counter-work-remaining");
  const workLblEl = document.getElementById("counter-work-label");

  if (settings.isWorkDay && workRemEl && workLblEl) {
    if (workState.status === "idle") {
        workRemEl.textContent = formatDuration(settings.workHours * 3600);
        workLblEl.textContent = "Work target";
    } else if (workState.status === "done") {
        workRemEl.textContent = "Done";
        workLblEl.textContent = "Work finished";
    } else {
        const prodSecs = getProductiveSeconds();
        const targetSecs = settings.workHours * 3600;
        const remSecs = Math.max(0, targetSecs - prodSecs);
        workRemEl.textContent = formatDuration(remSecs);
        workLblEl.textContent = workState.status === "lunch" ? "On break" : "Work remaining";
    }
  }

  // ── Focus total ────────────────────────────────────────────
  const focusTotalEl = document.getElementById("counter-focus-total");
  if (focusTotalEl) {
    const total = sessions.reduce((sum, s) => {
      const end = s.ended_at ?? nowSecs;
      return sum + Math.max(0, end - s.started_at);
    }, 0);
    focusTotalEl.textContent = total > 0 ? formatDuration(total) : "0m";
  }
}

/** Update only the "now" line position each second — no full re-render. */
function tickNowLine() {
  const line = document.querySelector<HTMLElement>(".dbar-now");
  if (!line) return;
  const now     = new Date();
  const nowMins = now.getHours() * 60 + now.getMinutes();
  const wakeMins   = getWakeMins(settings);
  const wakingMins = getTotalWakingMins(settings);
  line.style.left = `${barPct(nowMins, wakeMins, wakingMins)}%`;
}

function updateTimeEmoji() {
  const el = document.getElementById("time-illustration");
  const panel = document.getElementById("day-panel");
  if (!el || !panel) return;
  const hour = new Date().getHours();
  let emoji = "🌙";
  let theme = "theme-night";
  if (hour >= 5 && hour < 12) {
    emoji = "☕"; // Morning
    theme = "theme-morning";
  } else if (hour >= 12 && hour < 17) {
    emoji = "☀️"; // Afternoon
    theme = "theme-afternoon";
  } else if (hour >= 17 && hour < 21) {
    emoji = "🌇"; // Evening
    theme = "theme-evening";
  }
  
  if (el.textContent !== emoji) {
    el.textContent = emoji;
    panel.classList.remove("theme-morning", "theme-afternoon", "theme-evening", "theme-night");
    panel.classList.add(theme);
  }
}

// ── Data loading ──────────────────────────────────────────────

async function refreshAll() {
  try {
    const [usage, limits, current, sessions, active, weeklyStats, heatmapStats] = await Promise.all([
      invoke<UsageRow[]>("get_today_usage"),
      invoke<LimitRow[]>("get_limits"),
      invoke<CurrentApp>("get_current_app"),
      invoke<SessionWithBreakdown[]>("get_today_sessions"),
      invoke<SessionRow | null>("get_active_session"),
      invoke<DailyStat[]>("get_weekly_stats"),
      invoke<HeatmapStat[]>("get_heatmap_stats").catch(() => []),
    ]);
    renderUsage(usage);
    renderLimits(limits);
    renderCurrentApp(current);
    renderTimeline(sessions);
    renderDayOverview(sessions);
    renderWeeklyView(weeklyStats);
    renderHeatmap(heatmapStats);
    renderLineChart(heatmapStats);

    const activeBreakdown = active
      ? sessions.find((s) => s.id === active.id)?.apps ?? []
      : [];
    renderFocusPanel(active, activeBreakdown);

    // ── Focus Health Banner ───────────────────────────────────
    const banner = document.getElementById("focus-health-banner");
    if (banner) {
      let todayWindowSecs = usage.reduce((sum, u) => sum + u.seconds, 0);
      let todayFocusSecs = sessions.reduce((sum, s) => sum + s.duration_seconds, 0);
      
      // Also add any active session's running duration
      if (active) {
         const now = Math.floor(Date.now() / 1000);
         todayFocusSecs += (now - active.started_at);
      }
      
      banner.hidden = false;
      banner.className = "focus-health-banner";
      
      if (todayWindowSecs >= 3600 && todayFocusSecs < todayWindowSecs * 0.4) {
        banner.classList.add("alert");
        banner.innerHTML = `🚨 High Distraction: You've been active for ${formatDuration(todayWindowSecs)} but only focused for ${formatDuration(todayFocusSecs)}! Get back to work!`;
      } else if (todayFocusSecs > 0) {
        banner.classList.add("success");
        banner.innerHTML = `🔥 Great focus today!`;
      } else {
        banner.hidden = true;
      }
    }

  } catch (e) {
    showToast(`Load failed: ${e}`, "error");
  }
}

// ── Weekly View ───────────────────────────────────────────────
let isCalendarScrollInitialized = false;

function renderWeeklyView(stats: DailyStat[]) {
  const container = document.getElementById("weekly-chart");
  if (!container) return;

  if (stats.length === 0) {
    container.innerHTML = '<p class="empty">No data for this week.</p>';
    return;
  }

  // Generate hours (1 AM to 11 PM) for the Y-axis
  const hours = Array.from({ length: 23 }, (_, i) => i + 1);
  const timeLabelsHtml = hours.map(h => {
    const ampm = h >= 12 ? 'PM' : 'AM';
    const hour12 = h > 12 ? h - 12 : h;
    const topPct = (h / 24) * 100;
    return `<div class="calendar-time-label" style="top: ${topPct}%">${hour12} ${ampm}</div>`;
  }).join("");

  const gridLinesHtml = hours.map(h => {
    const topPct = (h / 24) * 100;
    return `<div class="calendar-grid-line" style="top: ${topPct}%"></div>`;
  }).join("");

  const headersHtml = stats.map(s => {
    const date = new Date(s.day);
    const dayName = isNaN(date.getTime()) ? s.day : date.toLocaleDateString(undefined, { weekday: 'short' });
    const dayDate = isNaN(date.getTime()) ? '' : date.getDate();
    return `
      <div class="calendar-day-header">
        <div>${dayName}</div>
        <div style="font-size: 13px; margin-top: 4px; color: var(--text)">${dayDate}</div>
      </div>
    `;
  }).join("");

  const columnsHtml = stats.map(s => {
    let eventsHtml = '';
    if (s.sessions && s.sessions.length > 0) {
      eventsHtml = s.sessions.map(sess => {
        const d = new Date(sess.started_at * 1000);
        const startHour = d.getHours() + d.getMinutes() / 60;
        const durationHours = sess.duration_seconds / 3600;
        
        const topPct = (startHour / 24) * 100;
        const heightPct = (durationHours / 24) * 100;
        
        const endD = new Date((sess.started_at + sess.duration_seconds) * 1000);
        const formatTime = (dt: Date) => {
          let h = dt.getHours();
          const m = dt.getMinutes();
          const ampm = h >= 12 ? 'pm' : 'am';
          h = h % 12 || 12;
          const min = m < 10 ? '0' + m : m;
          return `${h}:${min}${ampm}`;
        };
        const timeRange = `${formatTime(d)} - ${formatTime(endD)}`;
        
        return `
          <div class="calendar-event" style="top: ${topPct}%; height: ${heightPct}%;" title="${escapeHtml(sess.title)}&#10;${timeRange}">
            <div class="calendar-event-title">${escapeHtml(sess.title)}</div>
            <div class="calendar-event-time">${timeRange}</div>
          </div>
        `;
      }).join("");
    }
    return `<div class="calendar-day-col">${eventsHtml}</div>`;
  }).join("");

  const existingBody = container.querySelector('.calendar-body');
  const scrollTop = existingBody ? existingBody.scrollTop : 0;

  container.innerHTML = `
    <div class="calendar-header">
      <div class="calendar-time-col"></div>
      <div class="calendar-days-header">${headersHtml}</div>
    </div>
    <div class="calendar-body">
      <div class="calendar-time-labels">${timeLabelsHtml}</div>
      <div class="calendar-grid">
        <div class="calendar-grid-lines">${gridLinesHtml}</div>
        ${columnsHtml}
      </div>
    </div>
  `;

  const newBody = container.querySelector('.calendar-body');
  if (newBody) {
    if (!isCalendarScrollInitialized) {
      // 48px per hour, 9 AM = 9 hours
      newBody.scrollTop = 9 * 48;
      isCalendarScrollInitialized = true;
    } else if (scrollTop > 0) {
      newBody.scrollTop = scrollTop;
    }
  }
}

// ── Monthly Heatmap ───────────────────────────────────────────

function renderHeatmap(stats: HeatmapStat[]) {
  const container = document.getElementById("heatmap-chart");
  if (!container) return;

  if (stats.length === 0) {
    container.innerHTML = '<p class="empty">No data available.</p>';
    return;
  }

  // Determine padding for the first element
  // stats[0] is the oldest day
  const firstDate = new Date(stats[0].day);
  // getDay() returns 0 (Sun) to 6 (Sat)
  // We'll use Monday=0 to Sunday=6 for consistency with Weekly
  let firstDayIndex = firstDate.getDay() - 1;
  if (firstDayIndex === -1) firstDayIndex = 6; // Sunday

  let cellsHtml = '';

  // Add empty filler cells at the start
  for (let i = 0; i < firstDayIndex; i++) {
    cellsHtml += `<div class="heatmap-cell" style="background: transparent; cursor: default;"></div>`;
  }

  // Generate cells
  stats.forEach(s => {
    let level = 0;
    const hours = s.focus_seconds / 3600;
    if (hours > 0) level = 1;
    if (hours >= 1) level = 2;
    if (hours >= 3) level = 3;

    // Date formatted for tooltip
    const dateObj = new Date(s.day);
    const dateStr = isNaN(dateObj.getTime()) ? s.day : dateObj.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    const tooltipText = `${dateStr}: ${formatDuration(s.focus_seconds)} focus`;

    cellsHtml += `
      <div class="heatmap-cell level-${level}">
        <div class="heatmap-tooltip">${tooltipText}</div>
      </div>
    `;
  });

  container.innerHTML = `<div class="heatmap-grid">${cellsHtml}</div>`;
}

// ── Monthly Line Chart ────────────────────────────────────────

function renderLineChart(stats: HeatmapStat[]) {
  const container = document.getElementById("line-chart");
  if (!container) return;

  if (stats.length === 0) {
    container.innerHTML = '<p class="empty">No data available.</p>';
    return;
  }

  // Filter out future days or just use stats as is
  // stats is in order from oldest (index 0) to today (index length - 1)
  
  const width = container.clientWidth || 800;
  const height = container.clientHeight || 250;
  const padX = 40;
  const padY = 30;
  
  const innerWidth = width - padX * 2;
  const innerHeight = height - padY * 2;
  
  const maxSeconds = Math.max(...stats.map(s => s.focus_seconds), 3600); // minimum 1 hour scale
  const maxHours = Math.ceil(maxSeconds / 3600);
  
  let pathD = "";
  let areaD = "";
  let hoverBarsHtml = "";
  
  const getX = (index: number) => padX + (index / (stats.length - 1)) * innerWidth;
  const getY = (seconds: number) => padY + innerHeight - (seconds / (maxHours * 3600)) * innerHeight;

  stats.forEach((s, i) => {
    const x = getX(i);
    const y = getY(s.focus_seconds);
    
    if (i === 0) {
      pathD += `M ${x},${y} `;
      areaD += `M ${x},${padY + innerHeight} L ${x},${y} `;
    } else {
      pathD += `L ${x},${y} `;
      areaD += `L ${x},${y} `;
    }
    
    // Hover bar (invisible vertical rect for capturing mouse events)
    const barWidth = innerWidth / stats.length;
    
    // Tooltip data
    const dateObj = new Date(s.day);
    const dateStr = isNaN(dateObj.getTime()) ? s.day : dateObj.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    const tooltipText = `${dateStr}: ${formatDuration(s.focus_seconds)}`;
    
    hoverBarsHtml += `
      <rect class="line-chart-hover-bar" 
            x="${x - barWidth / 2}" y="${padY}" 
            width="${barWidth}" height="${innerHeight}" 
            data-tooltip="${tooltipText}"
            data-x="${x}" data-y="${y}">
      </rect>
      <circle class="line-chart-point" cx="${x}" cy="${y}" r="4"></circle>
    `;
  });
  
  areaD += `L ${getX(stats.length - 1)},${padY + innerHeight} Z`;

  // Grid lines
  let gridHtml = '';
  // Draw 3 horizontal grid lines (bottom, middle, top)
  for (let i = 0; i <= 2; i++) {
    const h = (maxHours / 2) * i;
    const y = getY(h * 3600);
    gridHtml += `
      <line class="line-chart-grid-line" x1="${padX}" y1="${y}" x2="${width - padX}" y2="${y}"></line>
      <text class="line-chart-grid-label" x="${padX - 8}" y="${y + 4}" text-anchor="end">${h}h</text>
    `;
  }

  container.innerHTML = `
    <svg class="line-chart-svg" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none">
      <defs>
        <linearGradient id="chartGradient" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="rgba(167, 139, 250, 0.5)" />
          <stop offset="100%" stop-color="rgba(167, 139, 250, 0)" />
        </linearGradient>
      </defs>
      ${gridHtml}
      <path class="line-chart-area" d="${areaD}"></path>
      <path class="line-chart-path" d="${pathD}"></path>
      ${hoverBarsHtml}
    </svg>
    <div class="line-chart-tooltip" id="line-chart-tooltip"></div>
  `;

  // Setup JS tooltip interactions
  const svg = container.querySelector('.line-chart-svg');
  const tooltip = container.querySelector('#line-chart-tooltip') as HTMLElement;
  
  if (svg && tooltip) {
    svg.addEventListener('mousemove', (e) => {
      const target = e.target as SVGElement;
      if (target.classList.contains('line-chart-hover-bar')) {
        const text = target.getAttribute('data-tooltip') || '';
        const cx = target.getAttribute('data-x') || '0';
        const cy = target.getAttribute('data-y') || '0';
        
        tooltip.textContent = text;
        tooltip.style.opacity = '1';
        tooltip.style.left = `${cx}px`;
        tooltip.style.top = `${cy}px`;
      }
    });
    
    svg.addEventListener('mouseleave', () => {
      tooltip.style.opacity = '0';
    });
  }
}

// ── Wire up ───────────────────────────────────────────────────

window.addEventListener("DOMContentLoaded", () => {

  // ── Existing focus session controls ─────────────────────────

  const limitForm   = document.getElementById("limit-form")   as HTMLFormElement | null;
  const appInput    = document.getElementById("limit-app")    as HTMLInputElement | null;
  const minInput    = document.getElementById("limit-minutes") as HTMLInputElement | null;
  const refreshBtn  = document.getElementById("refresh-btn");
  const focusForm   = document.getElementById("focus-form")   as HTMLFormElement | null;
  const focusTitle  = document.getElementById("focus-title")  as HTMLInputElement | null;
  const focusDesc   = document.getElementById("focus-desc")   as HTMLInputElement | null;
  const focusLabelToggle = document.getElementById("focus-label-toggle");
  const focusStopBtn = document.getElementById("focus-stop");

  if (focusLabelToggle) {
    focusLabelToggle.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (target.classList.contains("segment")) {
        focusLabelToggle.querySelectorAll(".segment").forEach(s => s.classList.remove("active"));
        target.classList.add("active");
      }
    });
  }

  // Tab Switching
  const tabBtns = document.querySelectorAll(".tab-btn");
  tabBtns.forEach(btn => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach(b => b.classList.remove("active"));
      document.querySelectorAll(".tab-content").forEach(c => c.classList.remove("active"));
      
      btn.classList.add("active");
      const targetId = btn.getAttribute("data-tab");
      if (targetId) {
        document.getElementById(targetId)?.classList.add("active");
      }
    });
  });

  const descToggle = document.getElementById("focus-desc-toggle");
  descToggle?.addEventListener("click", (e) => {
    e.preventDefault();
    if (focusDesc) {
      focusDesc.hidden = false;
      focusDesc.focus();
    }
    descToggle.parentElement!.hidden = true;
  });

  focusForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!focusTitle) return;
    const title = focusTitle.value.trim();
    const activeSegment = focusLabelToggle?.querySelector(".segment.active") as HTMLElement;
    const label = activeSegment ? activeSegment.dataset.value || null : null;
    if (!title) { showToast("Give this focus session a title", "error"); return; }
    const description = focusDesc?.value.trim() || null;
    try {
      await invoke("start_session", { title, label, description });
      focusTitle.value = "";
      if (focusDesc) {
        focusDesc.value = "";
        focusDesc.hidden = true;
      }
      if (descToggle && descToggle.parentElement) {
        descToggle.parentElement.hidden = false;
      }
      await refreshAll();
      showToast(`Focus started: ${title}`);
    } catch (e) { showToast(`Failed: ${e}`, "error"); }
  });

  focusStopBtn?.addEventListener("click", async () => {
    try {
      const stoppedId: number | null = await invoke("stop_session");
      await refreshAll();
      showToast("Focus session ended");
      if (stoppedId) {
          const reflectionModal = document.getElementById("reflection-modal-overlay");
          const reflectionId = document.getElementById("reflection-session-id") as HTMLInputElement;
          const reflectionNote = document.getElementById("reflection-note") as HTMLTextAreaElement;
          const reflectionRatingVal = document.getElementById("reflection-rating-val") as HTMLInputElement;
          if (reflectionModal && reflectionId) {
              reflectionId.value = stoppedId.toString();
              if (reflectionNote) reflectionNote.value = "";
              if (reflectionRatingVal) reflectionRatingVal.value = "";
              document.querySelectorAll("#reflection-rating .star").forEach(s => s.classList.remove("active"));
              reflectionModal.hidden = false;
          }
      }
    } catch (e) { showToast(`Failed: ${e}`, "error"); }
  });

  limitForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!appInput || !minInput) return;
    const app = appInput.value.trim();
    const minutes = parseInt(minInput.value, 10);
    if (!app || !Number.isFinite(minutes) || minutes <= 0) {
      showToast("Provide an app name and a positive minute count", "error");
      return;
    }
    try {
      await invoke("set_limit", { app, limitSeconds: minutes * 60 });
      appInput.value = "";
      minInput.value = "";
      await refreshAll();
      showToast(`Limit saved for ${app}`);
    } catch (e) { showToast(`Failed: ${e}`, "error"); }
  });

  refreshBtn?.addEventListener("click", () => refreshAll());

  // ── Work day toggle ──────────────────────────────────────────

  const workDayToggle = document.getElementById("work-day-toggle");
  workDayToggle?.addEventListener("click", () => {
    settings.isWorkDay = !settings.isWorkDay;
    saveSettings(settings);
    applyWorkDayUI();
    renderDayBar(cachedSessions);
    updateDayCounters(cachedSessions);
  });

  // ── Work controls ──────────────────────────────────────────────

  document.getElementById("btn-start-work")?.addEventListener("click", () => {
    workState.status = "working";
    workState.workStartTimestamp = Math.floor(Date.now() / 1000);
    saveAndRedrawWorkState();
  });

  document.getElementById("btn-lunch")?.addEventListener("click", () => {
    workState.status = "lunch";
    workState.lunches.push({ start: Math.floor(Date.now() / 1000), end: null });
    saveAndRedrawWorkState();
  });

  document.getElementById("btn-resume-work")?.addEventListener("click", () => {
    workState.status = "working";
    const currentLunch = workState.lunches[workState.lunches.length - 1];
    if (currentLunch && currentLunch.end === null) {
        currentLunch.end = Math.floor(Date.now() / 1000);
    }
    saveAndRedrawWorkState();
  });

  document.getElementById("btn-stop-work")?.addEventListener("click", () => {
    workState.status = "done";
    workState.workEndTimestamp = Math.floor(Date.now() / 1000);
    const currentLunch = workState.lunches[workState.lunches.length - 1];
    if (currentLunch && currentLunch.end === null) {
        currentLunch.end = Math.floor(Date.now() / 1000);
    }
    saveAndRedrawWorkState();
  });

  // ── Settings inputs ───────────────────────────────────────────

  const sWorkHours  = document.getElementById("s-work-hours")  as HTMLInputElement | null;
  const sSleepHours = document.getElementById("s-sleep-hours") as HTMLInputElement | null;
  const sSleepTime  = document.getElementById("s-sleep-time")  as HTMLInputElement | null;
  const sMinUsage   = document.getElementById("s-min-usage")   as HTMLInputElement | null;
  const sTheme      = document.getElementById("s-theme")       as HTMLSelectElement | null;

  // Populate with saved values
  if (sWorkHours)  sWorkHours.value  = String(settings.workHours);
  if (sSleepHours) sSleepHours.value = String(settings.sleepHours);
  if (sSleepTime)  sSleepTime.value  = settings.sleepTime;
  if (sMinUsage)   sMinUsage.value   = String(settings.minUsageSeconds ?? 60);
  if (sTheme)      sTheme.value      = settings.theme ?? "dark";

  function applyTheme() {
    document.documentElement.dataset.theme = settings.theme ?? "dark";
  }
  
  applyTheme();

  function onSettingChange() {
    settings = {
      ...settings,
      workHours:  Number(sWorkHours?.value)  || settings.workHours,
      sleepHours: Number(sSleepHours?.value) || settings.sleepHours,
      sleepTime:  sSleepTime?.value  ?? settings.sleepTime,
      minUsageSeconds: sMinUsage?.value ? Number(sMinUsage.value) : (settings.minUsageSeconds ?? 60),
      theme:      sTheme?.value ?? settings.theme ?? "dark",
    };
    saveSettings(settings);
    applyTheme();
    renderDayBar(cachedSessions);
    renderDayBarLabels();
    updateDayCounters(cachedSessions);
    refreshAll(); // To re-render lists based on new threshold
  }

  [sWorkHours, sSleepHours, sSleepTime, sMinUsage, sTheme].forEach(
    (input) => input?.addEventListener("change", onSettingChange)
  );

  // ── Edit Session Modal ───────────────────────────────────────

  const editModalOverlay = document.getElementById("edit-modal-overlay");
  const editForm = document.getElementById("edit-session-form") as HTMLFormElement | null;
  const editTitle = document.getElementById("edit-session-title") as HTMLInputElement | null;
  const editDesc = document.getElementById("edit-session-desc") as HTMLInputElement | null;
  const editId = document.getElementById("edit-session-id") as HTMLInputElement | null;
  const editLabelToggle = document.getElementById("edit-session-label-toggle");
  const editCancelBtn = document.getElementById("edit-session-cancel");

  if (editLabelToggle) {
    editLabelToggle.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (target.classList.contains("segment")) {
        editLabelToggle.querySelectorAll(".segment").forEach(s => s.classList.remove("active"));
        target.classList.add("active");
      }
    });
  }

  document.addEventListener("click", (e) => {
    const target = e.target as HTMLElement;
    if (target.classList.contains("edit-session-btn")) {
      const item = target.closest(".timeline-item") as HTMLElement;
      if (!item) return;
      const idStr = item.getAttribute("data-session-id");
      if (!idStr) return;
      
      const id = parseInt(idStr, 10);
      const session = cachedSessions.find(s => s.id === id);
      if (!session) return;
      
      if (editId) editId.value = session.id.toString();
      if (editTitle) editTitle.value = session.title || "";
      if (editDesc) editDesc.value = session.description || "";
      
      if (editLabelToggle) {
        editLabelToggle.querySelectorAll(".segment").forEach(s => {
          s.classList.remove("active");
          if (s.getAttribute("data-value") === session.label) {
            s.classList.add("active");
          }
        });
      }
      
      const ratingInput = document.getElementById("edit-session-rating-val") as HTMLInputElement;
      if (ratingInput) ratingInput.value = session.rating ? session.rating.toString() : "";
      document.querySelectorAll("#edit-session-rating .star").forEach(s => {
        s.classList.remove("active");
        if (session.rating && parseInt(s.getAttribute("data-value") || "0") === session.rating) {
           s.classList.add("active");
        }
      });
      
      if (editModalOverlay) editModalOverlay.hidden = false;
    }
  });

  editCancelBtn?.addEventListener("click", () => {
    if (editModalOverlay) editModalOverlay.hidden = true;
  });

  editModalOverlay?.addEventListener("click", (e) => {
    if (e.target === editModalOverlay) {
      editModalOverlay.hidden = true;
    }
  });

  editForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!editId || !editTitle) return;
    
    const id = parseInt(editId.value, 10);
    const title = editTitle.value.trim();
    if (!title) { showToast("Title cannot be empty", "error"); return; }
    
    const activeSegment = editLabelToggle?.querySelector(".segment.active") as HTMLElement;
    const label = activeSegment ? activeSegment.dataset.value || null : null;
    const description = editDesc?.value.trim() || null;
    const ratingInput = document.getElementById("edit-session-rating-val") as HTMLInputElement;
    const rating = ratingInput?.value ? parseInt(ratingInput.value, 10) : null;
    
    try {
      await invoke("update_session", { id, title, label, description, rating });
      if (editModalOverlay) editModalOverlay.hidden = true;
      await refreshAll();
      showToast(`Log updated`);
    } catch (err) {
      showToast(`Update failed: ${err}`, "error");
    }
  });

  // ── Star Rating Interactions ──────────────────────────────────
  document.querySelectorAll(".star-rating").forEach(container => {
      container.addEventListener("click", (e) => {
          const target = e.target as HTMLElement;
          if (target.classList.contains("star")) {
              const val = parseInt(target.getAttribute("data-value") || "0");
              const inputId = container.id === "edit-session-rating" ? "edit-session-rating-val" : "reflection-rating-val";
              const input = document.getElementById(inputId) as HTMLInputElement;
              if (input) input.value = val.toString();
              
              container.querySelectorAll(".star").forEach(s => {
                  if (parseInt(s.getAttribute("data-value") || "0") === val) {
                      s.classList.add("active");
                  } else {
                      s.classList.remove("active");
                  }
              });
          }
      });
  });

  // ── Reflection Modal ─────────────────────────────────────────
  const reflectionModal = document.getElementById("reflection-modal-overlay");
  const reflectionForm = document.getElementById("reflection-form") as HTMLFormElement;
  
  document.getElementById("reflection-skip")?.addEventListener("click", () => {
      if (reflectionModal) reflectionModal.hidden = true;
  });

  reflectionModal?.addEventListener("click", (e) => {
      if (e.target === reflectionModal) {
          reflectionModal.hidden = true;
      }
  });

  reflectionForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const idInput = document.getElementById("reflection-session-id") as HTMLInputElement;
      const noteInput = document.getElementById("reflection-note") as HTMLTextAreaElement;
      const ratingInput = document.getElementById("reflection-rating-val") as HTMLInputElement;
      
      if (!idInput || !idInput.value) return;
      const id = parseInt(idInput.value, 10);
      const session = cachedSessions.find(s => s.id === id);
      if (!session) return;
      
      const rating = ratingInput.value ? parseInt(ratingInput.value, 10) : session.rating;
      let description = session.description || "";
      const note = noteInput.value.trim();
      
      if (note) {
          description = description ? `${description}\n\nReflection: ${note}` : `Reflection: ${note}`;
      }
      
      try {
          await invoke("update_session", { 
              id, 
              title: session.title, 
              label: session.label, 
              description: description || null,
              rating 
          });
          if (reflectionModal) reflectionModal.hidden = true;
          await refreshAll();
          showToast("Reflection saved!");
      } catch (err) {
          showToast(`Failed to save reflection: ${err}`, "error");
      }
  });

  // ── Tauri event listeners ─────────────────────────────────────

  listen("usage-tick", () => refreshAll());
  listen<{ app: string; used: number; limit: number }>("limit-exceeded", (event) => {
    showToast(
      `${event.payload.app} is over its daily limit (${formatDuration(event.payload.used)})`,
      "error"
    );
  });

  // ── Init ──────────────────────────────────────────────────────

  refreshAll();

  // Refresh data every 5s as a fallback.
  window.setInterval(refreshAll, 5000);

  // Live updates every second: focus elapsed, counters, "now" line, emoji.
  
  let lastNotifiedMinute = 0;
  
  async function checkProlongedFocus() {
    const active = cachedSessions.find((s) => s.ended_at === null);
    if (!active) {
      lastNotifiedMinute = 0;
      return;
    }
    
    const nowSecs = Math.floor(Date.now() / 1000);
    const durationMins = Math.floor((nowSecs - active.started_at) / 60);
    
    // Notify every 50 minutes (e.g. 50, 100, 150)
    if (durationMins > 0 && durationMins % 50 === 0) {
      if (lastNotifiedMinute !== durationMins) {
        lastNotifiedMinute = durationMins;
        
        let permissionGranted = await isPermissionGranted();
        if (!permissionGranted) {
          const permission = await requestPermission();
          permissionGranted = permission === 'granted';
        }
        
        if (permissionGranted) {
          sendNotification({
            title: 'Time Guardian',
            body: `You've been focusing on "${active.title}" for ${durationMins} minutes. Are you still working?`,
          });
        }
      }
    }
  }

  window.setInterval(() => {
    updateFocusElapsed();
    updateDayCounters(cachedSessions);
    tickNowLine();
    updateTimeEmoji();
    checkProlongedFocus();
  }, 1000);
});
