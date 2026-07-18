import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { enable as enableAutostart, disable as disableAutostart, isEnabled as isAutostartEnabled } from "@tauri-apps/plugin-autostart";
import Chart from "chart.js/auto";
import { marked } from "marked";
import { Editor as TiptapEditor, Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import Placeholder from "@tiptap/extension-placeholder";
import { Markdown } from "tiptap-markdown";

// Sync mode so we can inline results into template strings.
marked.setOptions({ gfm: true, breaks: true, async: false });

// Extension to color hashtags in the editor as you type
const hashtagPluginKey = new PluginKey("hashtag");
const HashtagExtension = Extension.create({
  name: "hashtag",
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: hashtagPluginKey,
        state: {
          init() {
            return DecorationSet.empty;
          },
          apply(tr) {
            const { doc } = tr;
            const decorations: Decoration[] = [];
            const regex = /(?:^|\s)(#[a-zA-Z0-9_]+)/g;

            doc.descendants((node, pos) => {
              if (node.isText && node.text) {
                let match;
                while ((match = regex.exec(node.text)) !== null) {
                  const tag = match[1];
                  const start = pos + match.index + match[0].indexOf(tag);
                  const end = start + tag.length;
                  decorations.push(
                    Decoration.inline(start, end, {
                      class: "hashtag-tag",
                    })
                  );
                }
              }
            });
            return DecorationSet.create(doc, decorations);
          },
        },
        props: {
          decorations(state) {
            return hashtagPluginKey.getState(state);
          },
        },
      }),
    ];
  },
});

// Notes are user-authored, stored locally in the app's own SQLite; marked's
// default output escapes text nodes. HTML embedded in a note will pass through
// — acceptable trade-off for a single-user desktop journal.
function renderMarkdown(text: string): string {
  try {
    const rawHtml = marked.parse(text) as string;
    
    const parser = new DOMParser();
    const doc = parser.parseFromString(rawHtml, "text/html");
    
    const walk = document.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT, null);
    let node;
    const regex = /(?:^|\s)(#[a-zA-Z0-9_]+)(?=[^a-zA-Z0-9_]|$)/g;
    
    const nodesToReplace: {node: Node, newHtml: string}[] = [];
    
    while ((node = walk.nextNode())) {
       if (node.parentElement && (node.parentElement.tagName === 'CODE' || node.parentElement.tagName === 'PRE' || node.parentElement.tagName === 'A')) continue;
       
       if (node.nodeValue && regex.test(node.nodeValue)) {
           const escaped = escapeHtml(node.nodeValue);
           const replaced = escaped.replace(regex, (match, p1) => {
               const prefix = match.substring(0, match.length - p1.length);
               return `${prefix}<span class="hashtag-tag">${p1}</span>`;
           });
           nodesToReplace.push({ node, newHtml: replaced });
       }
    }
    
    for (const {node, newHtml} of nodesToReplace) {
        const span = document.createElement("span");
        span.innerHTML = newHtml;
        node.parentNode?.replaceChild(span, node);
    }
    
    return doc.body.innerHTML;
  } catch {
    return escapeHtml(text);
  }
}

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
  notes?: string | null;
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
  notes?: string | null;
  rating?: number | null;
  hyperfocus?: boolean;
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
  sessions: { title: string, started_at: number, duration_seconds: number, label: string | null }[];
}

interface HeatmapStat {
  day: string;
  focus_seconds: number;
}

interface DailyGoal {
  id: number;
  day: string;
  text: string;
  done: boolean;
  position: number;
  created_at: number;
}

interface GCalEvent {
  id: string;
  summary: string;
  html_link: string | null;
  start_time: number;
  end_time: number;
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

interface PausedFocusSession {
  baseTitle: string;
  currentSequence: number;
  label: string | null;
  description: string | null;
  hyperfocus: boolean;
}

const PAUSED_SESSION_KEY = "tg-paused-session";

function loadPausedSession(): PausedFocusSession | null {
  try {
    const raw = localStorage.getItem(PAUSED_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function savePausedSession(s: PausedFocusSession | null): void {
  if (s) {
    localStorage.setItem(PAUSED_SESSION_KEY, JSON.stringify(s));
  } else {
    localStorage.removeItem(PAUSED_SESSION_KEY);
  }
}

let pausedFocusSession = loadPausedSession();

// ── Day navigation state ──────────────────────────────────────
// Which day the dashboard tab is currently showing (YYYY-MM-DD).
// Defaults to today; the prev/next/today buttons on the "Your day"
// panel mutate it and trigger a refreshAll().
function currentTodayISO(): string {
  const d = new Date();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return `${d.getFullYear()}-${m < 10 ? "0" + m : m}-${day < 10 ? "0" + day : day}`;
}
let viewedDay: string = currentTodayISO();
function isViewingToday(): boolean { return viewedDay === currentTodayISO(); }

function shiftViewedDay(days: number): void {
  const [y, m, d] = viewedDay.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + days);
  const mm = dt.getMonth() + 1;
  const dd = dt.getDate();
  viewedDay = `${dt.getFullYear()}-${mm < 10 ? "0" + mm : mm}-${dd < 10 ? "0" + dd : dd}`;
  const todayIso = currentTodayISO();
  if (viewedDay > todayIso) viewedDay = todayIso;
}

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

// ── Hyper Focus Learning Mode ─────────────────────────────────

const HF_SWITCH_THRESHOLD  = 5;   // switches
const HF_WINDOW_SECS       = 60;  // rolling time window
const HF_COOLDOWN_SECS     = 30;  // min seconds between warnings

let hyperFocusActive = localStorage.getItem("hyperFocusActive") === "true";
let hfSwitchLog: number[] = [];   // unix timestamps of recent switches
let hfLastWarnTime = 0;
let hfWarnCount = 0;              // total warnings this session
let lastPunishmentTime = 0;       // unix timestamp of the last punishment modal
let lastDistractionNotifTime = 0;
let distractionNotifInterval = 5 * 60;

function setHyperFocus(active: boolean) {
  hyperFocusActive = active;
  localStorage.setItem("hyperFocusActive", String(active));
  const btn = document.getElementById("hyperfocus-toggle") as HTMLButtonElement | null;
  btn?.setAttribute("aria-checked", String(active));
  if (!active) {
    hfSwitchLog = [];
  }
  
  const liveNotesContainer = document.getElementById("live-notes-container");
  if (liveNotesContainer) {
    const isSessionActive = cachedSessions.some((s) => s.ended_at === null);
    liveNotesContainer.hidden = !(active && isSessionActive);
    if (active && isSessionActive) ensureLiveNotesEditor();
  }
  // If a session is currently running, persist the flag on it so we can
  // enforce mandatory-note behaviour at stop-time and badge it later.
  const activeSession = cachedSessions.find((s) => s.ended_at === null);
  if (activeSession) {
    invoke("set_session_hyperfocus", { id: activeSession.id, active }).catch(() => {});
    activeSession.hyperfocus = active;
  }
}

function showHyperFocusWarning(switchCount: number, toApp: string) {
  hfWarnCount++;
  const overlay = document.getElementById("hyperfocus-overlay");
  const stats   = document.getElementById("hyperfocus-stats");
  if (overlay) {
    if (stats) {
      stats.textContent =
        `${switchCount} switches in 60 s → now on: ${toApp}  ·  Warning #${hfWarnCount} this session`;
    }
    overlay.hidden = false;
    // pulse animation: remove and re-add class to restart it
    overlay.classList.remove("hf-shake");
    void (overlay as HTMLElement).offsetWidth; // reflow
    overlay.classList.add("hf-shake");
  }
}

function dismissHyperFocusOverlay() {
  const overlay = document.getElementById("hyperfocus-overlay");
  if (overlay) overlay.hidden = true;
  hfSwitchLog = []; // give them a clean slate after acknowledging
}

async function handleFocusSwitch(_from: string, to: string) {
  if (!hyperFocusActive) return;

  // Only monitor during an active focus session
  const isSessionActive = cachedSessions.some((s) => s.ended_at === null);
  if (!isSessionActive) return;

  const now = Math.floor(Date.now() / 1000);
  hfSwitchLog.push(now);
  // Trim to rolling window
  hfSwitchLog = hfSwitchLog.filter((t) => now - t <= HF_WINDOW_SECS);

  if (hfSwitchLog.length >= HF_SWITCH_THRESHOLD &&
      now - hfLastWarnTime >= HF_COOLDOWN_SECS) {
    hfLastWarnTime = now;
    const count = hfSwitchLog.length;
    hfSwitchLog = []; // reset after warning

    // In-app overlay (visible when window is open or when brought to front)
    showHyperFocusWarning(count, to);

    // OS notification (fires even when minimized)
    let permissionGranted = await isPermissionGranted();
    if (!permissionGranted) {
      const permission = await requestPermission();
      permissionGranted = permission === "granted";
    }
    if (permissionGranted) {
      sendNotification({
        title: "⚠️ STOP SWITCHING — FOCUS!",
        body: `You switched ${count} times in 60 s. Get back to what matters!`,
      });
    }

    // Yank Time Guardian in front of whatever they're doing so the overlay
    // is unignorable — even if the window was minimized to the tray.
    try { await invoke("focus_main_window"); } catch { /* window may not exist yet */ }
  }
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
      
      if (g.isGroup && g.children.length === 0) {
          return ""; // group with all children filtered out; g.data is undefined so skip
      }
      if (!g.isGroup) {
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


// ── Focus Session Rendering ──────────────────────────────────────────────────────────────────────

function renderFocusPanel(active: SessionRow | null, activeBreakdown: SessionAppRow[]) {
  const idleEl = document.getElementById("focus-idle");
  const activeEl = document.getElementById("focus-active");
  const titleEl = document.getElementById("focus-active-title");
  const descEl = document.getElementById("focus-active-desc");
  const appsEl = document.getElementById("focus-active-apps");

  if (!active) {
    if (pausedFocusSession) {
      if (idleEl) idleEl.hidden = true;
      if (activeEl) activeEl.hidden = false;
      document.body.classList.add("is-focusing");
      
      let titleHtml = escapeHtml(pausedFocusSession.baseTitle + "_" + pausedFocusSession.currentSequence + " (Paused)");
      if (pausedFocusSession.label) {
          const cls = pausedFocusSession.label.toLowerCase() === "personal" ? "personal" : "work";
          titleHtml += ` <span class="session-label-badge ${cls}">${escapeHtml(pausedFocusSession.label)}</span>`;
      }
      if (titleEl) titleEl.innerHTML = titleHtml;
      
      if (descEl) {
        if (pausedFocusSession.description) {
            descEl.textContent = pausedFocusSession.description;
            descEl.hidden = false;
        } else {
            descEl.hidden = true;
        }
      }
      
      const liveNotesContainer = document.getElementById("live-notes-container");
      if (liveNotesContainer) liveNotesContainer.hidden = true;
      if (appsEl) appsEl.innerHTML = "";
      
      const elapsedEl = document.getElementById("focus-elapsed");
      if (elapsedEl) elapsedEl.textContent = "PAUSED";
      
      const pauseBtn = document.getElementById("focus-pause");
      const resumeBtn = document.getElementById("focus-resume");
      if (pauseBtn) pauseBtn.hidden = true;
      if (resumeBtn) resumeBtn.hidden = false;
      
      return;
    }

    if (idleEl) idleEl.hidden = false;
    if (activeEl) activeEl.hidden = true;
    document.body.classList.remove("is-focusing");
    // Reset hyper-focus switch counter when session ends
    hfSwitchLog = [];
    hfLastWarnTime = 0;
    hfWarnCount = 0;
    dismissHyperFocusOverlay();
    return;
  }

  if (idleEl) idleEl.hidden = true;
  if (activeEl) activeEl.hidden = false;
  document.body.classList.add("is-focusing");

  const pauseBtn = document.getElementById("focus-pause");
  const resumeBtn = document.getElementById("focus-resume");
  if (pauseBtn) pauseBtn.hidden = false;
  if (resumeBtn) resumeBtn.hidden = true;

  // Sync hyper-focus toggle state
  const hfBtn = document.getElementById("hyperfocus-toggle") as HTMLButtonElement | null;
  if (hfBtn) hfBtn.setAttribute("aria-checked", String(hyperFocusActive));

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

  const liveNotesContainer = document.getElementById("live-notes-container");
  const liveNotesToggle = document.getElementById("live-notes-toggle");
  if (liveNotesContainer) {
    const hasNotes = !!active.notes;
    const showNotes = hyperFocusActive || hasNotes || manualLiveNotesVisible;
    
    liveNotesContainer.hidden = !showNotes;
    if (liveNotesToggle) {
        liveNotesToggle.style.display = showNotes ? 'none' : 'block';
    }

    if (showNotes) {
      const editor = ensureLiveNotesEditor();
      if (editor && active.id !== currentLiveNoteSessionId) {
        currentLiveNoteSessionId = active.id;
        currentLiveNotes = active.notes || "";
        manualLiveNotesVisible = false;
        if (currentLiveNotes) editor.commands.setContent(currentLiveNotes);
        else editor.commands.clearContent();
      }
    }
  }

  updateFocusElapsed();
  renderFocusApps(activeBreakdown, appsEl);
}

function updateFocusElapsed() {
  const el = document.getElementById("focus-elapsed");
  if (!el) return;
  const active = cachedActiveSession
    ?? cachedSessions.find((s) => s.ended_at === null)
    ?? null;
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
    container.innerHTML = isViewingToday()
      ? '<p class="empty">No focus sessions today. Start one above to begin logging.</p>'
      : '<p class="empty">No focus sessions on this day.</p>';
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
      if (s.hyperfocus) {
          titleHtml += ` <span class="hf-badge-inline">⚡ Hyper Focus</span>`;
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
let cachedUsageRows: UsageRow[] = [];
let cachedActiveSession: SessionRow | null = null;
let labelManuallyChanged = false;

let currentPunishmentAnswer = "";

function generatePunishmentQuestion(): { question: string, answer: string } {
  const types = ["math", "math2", "prob"];
  const type = types[Math.floor(Math.random() * types.length)];
  
  if (type === "math") {
    const a = Math.floor(Math.random() * 80) + 10;
    const b = Math.floor(Math.random() * 80) + 10;
    return { question: `What is ${a} + ${b}?`, answer: (a + b).toString() };
  } else if (type === "math2") {
    const a = Math.floor(Math.random() * 12) + 2;
    const b = Math.floor(Math.random() * 12) + 2;
    return { question: `What is ${a} × ${b}?`, answer: (a * b).toString() };
  } else {
    // Probability / logic
    const coinFlips = Math.floor(Math.random() * 3) + 2;
    const total = Math.pow(2, coinFlips);
    return { question: `If you flip a fair coin ${coinFlips} times, what is the probability of getting all heads? (Format: 1/X)`, answer: `1/${total}` };
  }
}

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
  // Date label — reflects the currently viewed day, not "today".
  const dateEl = document.getElementById("day-date");
  if (dateEl) {
    const [y, m, d] = viewedDay.split("-").map(Number);
    const dt = new Date(y, m - 1, d);
    const pretty = dt.toLocaleDateString([], {
      weekday: "long", month: "short", day: "numeric",
    });
    dateEl.textContent = isViewingToday() ? pretty : `${pretty} · viewing`;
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
  if (focusLabelToggle && !labelManuallyChanged) {
    const segments = focusLabelToggle.querySelectorAll(".segment") as NodeListOf<HTMLElement>;
    segments.forEach(s => s.classList.remove("active"));
    const now = new Date();
    const isWeekend = now.getDay() === 0 || now.getDay() === 6;
    const targetValue = isWeekend ? "Personal" : (settings.isWorkDay ? "Work" : "Personal");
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

  // Work band (only meaningful for today — workState is not stored per past day)
  if (isViewingToday() && settings.isWorkDay && workState.workStartTimestamp) {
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

  // Current time indicator (only when viewing today)
  if (isViewingToday()) {
    const now    = new Date();
    const nowMins = now.getHours() * 60 + now.getMinutes();
    const nowP   = barPct(nowMins, wakeMins, wakingMins);
    if (nowP >= 0 && nowP <= 100) {
      html += `<div class="dbar-now" style="left:${nowP}%"></div>`;
    }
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
    if (!isViewingToday()) {
      dayRemEl.textContent = "—";
    } else {
      const remMins = sleepMins > nowMins ? sleepMins - nowMins : 0;
      dayRemEl.textContent = remMins > 0 ? formatDuration(remMins * 60) : "Sleep time";
    }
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

  // ── Focus total & Focus Tank ───────────────────────────────
  const focusTotalEl = document.getElementById("counter-focus-total");
  const totalFocused = sessions.reduce((sum, s) => {
    const end = s.ended_at ?? nowSecs;
    return sum + Math.max(0, end - s.started_at);
  }, 0);
  
  if (focusTotalEl) {
    focusTotalEl.textContent = totalFocused > 0 ? formatDuration(totalFocused) : "0m";
  }
  
  // Calculate Time Leaking (Focus Tank)
  // Wasted = Total active screen time - total focused
  const totalActive = cachedUsageRows.reduce((acc, row) => acc + row.seconds, 0);
  const wastedSecs = Math.max(0, totalActive - totalFocused);
  
  // Potential is total wake time today
  const totalPotential = getTotalWakingMins(settings) * 60;
  
  const focusPct = Math.min(100, (totalFocused / totalPotential) * 100);
  const wastedPct = Math.min(100, (wastedSecs / totalPotential) * 100);
  
  const tankSolid = document.getElementById("tank-solid");
  const tankSludge = document.getElementById("tank-sludge");
  if (tankSolid) tankSolid.style.width = `${focusPct}%`;
  // Sludge grows rightward, starting from where solid focus ends
  if (tankSludge) {
    tankSludge.style.left = `${focusPct}%`;
    tankSludge.style.width = `${wastedPct}%`;
  }
}

function getLocalDayStr(d: Date): string {
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function calculateStreak(stats: HeatmapStat[]): number {
  if (!stats || stats.length === 0) return 0;
  const map = new Map(stats.map(s => [s.day, s.focus_seconds]));
  let streak = 0;
  
  let date = new Date();
  const todayStr = getLocalDayStr(date);
  
  date.setDate(date.getDate() - 1);
  const yesterdayStr = getLocalDayStr(date);

  // If we focused today, the streak is alive and starts at 1
  if ((map.get(todayStr) || 0) >= 300) {
    streak = 1;
    // Count backwards from yesterday
    while (true) {
      if ((map.get(getLocalDayStr(date)) || 0) >= 300) {
        streak++;
        date.setDate(date.getDate() - 1);
      } else {
        break;
      }
    }
  } 
  // If we haven't focused today, but focused yesterday, our streak is still "active" from yesterday
  else if ((map.get(yesterdayStr) || 0) >= 300) {
    streak = 1;
    // Count backwards from the day before yesterday
    date.setDate(date.getDate() - 1);
    while (true) {
      if ((map.get(getLocalDayStr(date)) || 0) >= 300) {
        streak++;
        date.setDate(date.getDate() - 1);
      } else {
        break;
      }
    }
  }
  // If neither today nor yesterday had focus, streak is 0.
  
  return streak;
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
    const day = viewedDay;
    const isToday = isViewingToday();

    const usageP    = isToday
      ? invoke<UsageRow[]>("get_today_usage")
      : invoke<UsageRow[]>("get_usage_for_day", { day });
    const sessionsP = isToday
      ? invoke<SessionWithBreakdown[]>("get_today_sessions")
      : invoke<SessionWithBreakdown[]>("get_sessions_for_day", { day });
    const activeP   = isToday
      ? invoke<SessionRow | null>("get_active_session")
      : Promise.resolve<SessionRow | null>(null);

    const [usage, limits, current, sessions, active, weeklyStats, heatmapStats, gcalEvents, gcalWeeklyEvents] = await Promise.all([
      usageP,
      invoke<LimitRow[]>("get_limits"),
      invoke<CurrentApp>("get_current_app"),
      sessionsP,
      activeP,
      invoke<DailyStat[]>("get_weekly_stats"),
      invoke<HeatmapStat[]>("get_heatmap_stats").catch(() => []),
      invoke<GCalEvent[]>("get_google_calendar_events").catch(() => []),
      invoke<GCalEvent[]>("get_google_calendar_weekly_events").catch(() => []),
    ]);

    // Toggle the "viewing past day" body class + update nav buttons.
    document.body.classList.toggle("viewing-past", !isToday);
    updateDayNavUI();

    cachedUsageRows = usage;
    
    renderUsage(usage);
    renderLimits(limits);
    renderCurrentApp(current);
    renderDayOverview(sessions);
    renderDailyNotes(sessions);
    refreshDailyGoals();
    renderWeeklyView(weeklyStats, gcalWeeklyEvents);
    renderHeatmap(heatmapStats);
    renderLineChart(heatmapStats);
    
    // Update streak badge
    const streak = calculateStreak(heatmapStats);
    const streakBadge = document.getElementById("streak-badge");
    const streakCount = document.getElementById("streak-count");
    if (streakBadge && streakCount) {
      if (streak > 0) {
        streakBadge.style.display = "flex";
        streakCount.textContent = streak.toString();
      } else {
        streakBadge.style.display = "none";
      }
    }

    // Real-time focus panel only reflects today. When viewing a past day the
    // panel keeps working normally so the user can still start / stop focus.
    const currentActive = isToday
      ? active
      : await invoke<SessionRow | null>("get_active_session").catch(() => null);
    let activeBreakdown: SessionAppRow[] = [];
    if (currentActive) {
      if (isToday) {
        activeBreakdown = sessions.find((s) => s.id === currentActive.id)?.apps ?? [];
      } else {
        const todaySessions = await invoke<SessionWithBreakdown[]>("get_today_sessions").catch(() => [] as SessionWithBreakdown[]);
        activeBreakdown = todaySessions.find((s) => s.id === currentActive.id)?.apps ?? [];
      }
    }
    cachedActiveSession = currentActive;
    renderFocusPanel(currentActive, activeBreakdown);

    // GCal events: for today use "today's" endpoint, otherwise filter the
    // weekly cache so days in the current week still get events.
    const gcalForView = isToday
      ? gcalEvents
      : gcalWeeklyEvents.filter((e) => sameDayIso(e.start_time, day));
    renderDailyTimeline(sessions, gcalForView);
    renderTimeline(sessions);

    updateDayCounters(sessions);

    // ── Focus Health Banner (only today) ──────────────────────
    const banner = document.getElementById("focus-health-banner");
    const dashboardBanner = document.getElementById("dashboard-health-banner");
    if (banner || dashboardBanner) {
      if (!isToday) {
        if (banner) banner.hidden = true;
        if (dashboardBanner) dashboardBanner.hidden = true;
      } else {
        let todayWindowSecs = usage.reduce((sum, u) => sum + u.seconds, 0);
        let todayFocusSecs = sessions.reduce((sum, s) => sum + s.duration_seconds, 0);

        // Also add any active session's running duration
        if (active) {
           const now = Math.floor(Date.now() / 1000);
           todayFocusSecs += (now - active.started_at);
        }

        const isPoorRatio = todayWindowSecs >= 3600 && todayFocusSecs < todayWindowSecs * 0.4;
        const isPunishmentActive = !active && isPoorRatio;
        const isSuccess = !isPoorRatio && todayFocusSecs > 0;
        
        let htmlContent = "";
        let classList = "focus-health-banner";
        
        // ── Visual Degradation & Shaking Button ──
        document.body.classList.toggle("theme-danger", isPunishmentActive);
        const focusStartBtn = document.getElementById("focus-start-btn");
        if (focusStartBtn) {
           focusStartBtn.classList.toggle("shaking-btn", isPunishmentActive);
        }
        
        if (isPoorRatio) {
          classList += " alert";
          htmlContent = `🚨 High Distraction: You've been active for ${formatDuration(todayWindowSecs)} but only focused for ${formatDuration(todayFocusSecs)}! Get back to work!`;
          
          if (!isPunishmentActive) {
            // Reset intervals while actively focusing so it triggers again if they stop
            lastDistractionNotifTime = 0;
            distractionNotifInterval = 5 * 60;
          } else {
            const now = Math.floor(Date.now() / 1000);
            
            // 1. Trigger Punishment Modal
            if (now - lastPunishmentTime > 15 * 60) {
              const punishmentModal = document.getElementById("punishment-modal");
              if (punishmentModal && punishmentModal.hidden) {
                const q = generatePunishmentQuestion();
                currentPunishmentAnswer = q.answer;
                const questionEl = document.getElementById("punishment-question");
                if (questionEl) questionEl.textContent = q.question;
                
                punishmentModal.hidden = false;
                // Force window to front
                const win = getCurrentWindow();
                win.unminimize();
                win.setFocus();
              }
            }
            
            // 2. Trigger System Notification
            if (now - lastDistractionNotifTime > distractionNotifInterval) {
               sendNotification({
                   title: "🚨 High Distraction Detected",
                   body: `You've been distracted for ${formatDuration(todayWindowSecs - todayFocusSecs)}. Start a focus session now!`
               });
               lastDistractionNotifTime = now;
            }
          }
        } else {
          lastDistractionNotifTime = 0;
          distractionNotifInterval = 5 * 60;
          
          if (isSuccess) {
            classList += " success";
            htmlContent = `🔥 Great focus today!`;
          }
        }

        if (banner) {
          banner.hidden = !isPoorRatio && !isSuccess;
          banner.className = classList;
          banner.innerHTML = htmlContent;
        }
        if (dashboardBanner) {
          dashboardBanner.hidden = !isPoorRatio && !isSuccess;
          dashboardBanner.className = classList;
          dashboardBanner.innerHTML = htmlContent;
          dashboardBanner.style.marginBottom = "16px";
        }
      }
    }

  } catch (e) {
    showToast(`Load failed: ${e}`, "error");
  }
}

function sameDayIso(unixSec: number, iso: string): boolean {
  const d = new Date(unixSec * 1000);
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const cand = `${d.getFullYear()}-${m < 10 ? "0" + m : m}-${day < 10 ? "0" + day : day}`;
  return cand === iso;
}

function updateDayNavUI(): void {
  const nextBtn = document.getElementById("day-next") as HTMLButtonElement | null;
  const todayBtn = document.getElementById("day-today") as HTMLButtonElement | null;
  const isToday = isViewingToday();
  if (nextBtn) nextBtn.disabled = isToday;
  if (todayBtn) todayBtn.hidden = isToday;

  const notesHeading = document.querySelector<HTMLElement>(".daily-notes-panel .panel-header h2");
  if (notesHeading) notesHeading.textContent = isToday ? "Today's notes" : "Notes";

  const timelineEmpty = document.querySelector<HTMLElement>("#timeline .empty");
  if (timelineEmpty && !isToday) {
    timelineEmpty.textContent = "No focus sessions on this day.";
  }
}
// ── Daily Timeline ──

function renderDailyTimeline(sessions: SessionWithBreakdown[], gcalEvents: GCalEvent[] = []) {
  const container = document.getElementById("daily-timeline");
  if (!container) return;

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

  let eventsHtml = '';
  
  const formatTime = (dt: Date) => {
    let h = dt.getHours();
    const m = dt.getMinutes();
    const ampm = h >= 12 ? 'pm' : 'am';
    h = h % 12 || 12;
    const min = m < 10 ? '0' + m : m;
    return `${h}:${min}${ampm}`;
  };

  // 1. Focus Sessions
  if (sessions && sessions.length > 0) {
    eventsHtml += sessions.map(sess => {
      const d = new Date(sess.started_at * 1000);
      const startHour = d.getHours() + d.getMinutes() / 60;
      
      let durationSecs = sess.duration_seconds;
      if (sess.ended_at === null) {
         const now = Math.floor(Date.now() / 1000);
         durationSecs = now - sess.started_at;
      }
      
      const durationHours = durationSecs / 3600;
      const topPct = (startHour / 24) * 100;
      const heightPct = (durationHours / 24) * 100;
      
      const endD = new Date((sess.started_at + durationSecs) * 1000);
      const timeRange = `${formatTime(d)} - ${formatTime(endD)}`;
      
      const labelClass = sess.label === "Personal" ? "personal" : "work";
      return `
        <div class="calendar-event ${labelClass}" style="top: ${topPct}%; height: ${heightPct}%;" title="${escapeHtml(sess.title)}&#10;${timeRange}" onclick="openSessionEditModal('${sess.id}')">
          <div class="calendar-event-title">${escapeHtml(sess.title)}</div>
          <div class="calendar-event-time">${timeRange}</div>
        </div>
      `;
    }).join("");
  }
  
  // 2. Google Calendar Events (filter to the viewed day, not "today").
  const [vy, vm, vd] = viewedDay.split("-").map(Number);
  const todaysGCalEvents = gcalEvents.filter(e => {
      const d = new Date(e.start_time * 1000);
      return d.getFullYear() === vy && d.getMonth() === (vm - 1) && d.getDate() === vd;
  });

  if (todaysGCalEvents.length > 0) {
    eventsHtml += todaysGCalEvents.map(e => {
      const d = new Date(e.start_time * 1000);
      const startHour = d.getHours() + d.getMinutes() / 60;
      const durationHours = Math.max(15*60, e.end_time - e.start_time) / 3600; 
      
      const topPct = (startHour / 24) * 100;
      const heightPct = (durationHours / 24) * 100;
      
      const endD = new Date(e.end_time * 1000);
      const timeRange = `${formatTime(d)} - ${formatTime(endD)}`;
      
      return `
        <div class="calendar-event gcal" style="top: ${topPct}%; height: ${heightPct}%;" title="Google Calendar: ${escapeHtml(e.summary)}&#10;${timeRange}">
          <div class="calendar-event-title" style="display: flex; align-items: center; gap: 4px;">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink: 0"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
            <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(e.summary)}</span>
          </div>
          <div class="calendar-event-time">${timeRange}</div>
        </div>
      `;
    }).join("");
  }
  
  // 3. Now Indicator (only when viewing today)
  const now = new Date();
  const nowHour = now.getHours() + now.getMinutes() / 60;
  const nowTopPct = (nowHour / 24) * 100;
  const nowIndicatorHtml = isViewingToday()
    ? `<div class="now-indicator" id="now-indicator" style="top: ${nowTopPct}%"></div>`
    : "";

  const existingBody = container.querySelector('.calendar-body');
  const scrollTop = existingBody ? existingBody.scrollTop : 0;

  container.innerHTML = `
    <div class="calendar-body">
      <div class="calendar-time-labels">${timeLabelsHtml}</div>
      <div class="calendar-grid">
        <div class="calendar-grid-lines">${gridLinesHtml}</div>
        <div class="calendar-day-col">
          ${eventsHtml}
          ${nowIndicatorHtml}
        </div>
      </div>
    </div>
  `;

  if (existingBody) {
    const newBody = container.querySelector('.calendar-body');
    if (newBody) newBody.scrollTop = scrollTop;
  } else {
    const newBody = container.querySelector('.calendar-body');
    if (newBody) {
        const scrollPx = (nowTopPct / 100) * newBody.scrollHeight - (newBody.clientHeight / 2);
        newBody.scrollTop = Math.max(0, scrollPx);
    }
  }
}

function editSession(session: any) {
    const editId = document.getElementById("edit-session-id") as HTMLInputElement | null;
    const editTitle = document.getElementById("edit-session-title") as HTMLInputElement | null;
    const editDesc = document.getElementById("edit-session-desc") as HTMLInputElement | null;
    const editModalOverlay = document.getElementById("edit-modal-overlay");
    const editLabelToggle = document.getElementById("edit-session-label-toggle");

    if (editId) editId.value = session.id.toString();
    if (editTitle) editTitle.value = session.title || "";
    if (editDesc) editDesc.value = session.description || "";
    
    const editor = ensureEditSessionEditor();
    if (editor) {
      if (session.notes) {
        editor.commands.setContent(session.notes);
      } else {
        editor.commands.clearContent();
      }
    }
    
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

// window function to open edit modal from HTML string onclick
(window as any).openSessionEditModal = (sessionId: string | number) => {
    const id = Number(sessionId);
    const sess = cachedSessions.find(s => s.id === id);
    if (sess) {
        editSession(sess);
    } else {
        console.warn("Session not found in cachedSessions:", id);
    }
};

// ── Weekly View ───────────────────────────────────────────────


function renderWeeklyView(stats: DailyStat[], gcalEvents: GCalEvent[] = []) {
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
    
    const formatTime = (dt: Date) => {
      let h = dt.getHours();
      const m = dt.getMinutes();
      const ampm = h >= 12 ? 'pm' : 'am';
      h = h % 12 || 12;
      const min = m < 10 ? '0' + m : m;
      return `${h}:${min}${ampm}`;
    };

    if (s.sessions && s.sessions.length > 0) {
      eventsHtml += s.sessions.map(sess => {
        const d = new Date(sess.started_at * 1000);
        const startHour = d.getHours() + d.getMinutes() / 60;
        const durationHours = sess.duration_seconds / 3600;
        
        const topPct = (startHour / 24) * 100;
        const heightPct = (durationHours / 24) * 100;
        
        const endD = new Date((sess.started_at + sess.duration_seconds) * 1000);
        const timeRange = `${formatTime(d)} - ${formatTime(endD)}`;
        
        const labelClass = sess.label === "Personal" ? "personal" : "work";
        return `
          <div class="calendar-event ${labelClass}" style="top: ${topPct}%; height: ${heightPct}%;" title="${escapeHtml(sess.title)}&#10;${timeRange}">
            <div class="calendar-event-title">${escapeHtml(sess.title)}</div>
            <div class="calendar-event-time">${timeRange}</div>
          </div>
        `;
      }).join("");
    }
    
    // Google Calendar events
    const dayDateObj = new Date(s.day);
    const dayDate = dayDateObj.getDate();
    const dayMonth = dayDateObj.getMonth();
    
    const todaysGCalEvents = gcalEvents.filter(e => {
        const d = new Date(e.start_time * 1000);
        return d.getDate() === dayDate && d.getMonth() === dayMonth;
    });

    if (todaysGCalEvents.length > 0) {
      eventsHtml += todaysGCalEvents.map(e => {
        const d = new Date(e.start_time * 1000);
        const startHour = d.getHours() + d.getMinutes() / 60;
        const durationHours = Math.max(15*60, e.end_time - e.start_time) / 3600; // minimum 15 mins height for visibility
        
        const topPct = (startHour / 24) * 100;
        const heightPct = (durationHours / 24) * 100;
        
        const endD = new Date(e.end_time * 1000);
        const timeRange = `${formatTime(d)} - ${formatTime(endD)}`;
        
        return `
          <div class="calendar-event gcal" style="top: ${topPct}%; height: ${heightPct}%;" title="Google Calendar: ${escapeHtml(e.summary)}&#10;${timeRange}">
            <div class="calendar-event-title" style="display: flex; align-items: center; gap: 4px;">
              <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink: 0"><rect x="3" y="4" width="18" height="18" rx="2" ry="2"></rect><line x1="16" y1="2" x2="16" y2="6"></line><line x1="8" y1="2" x2="8" y2="6"></line><line x1="3" y1="10" x2="21" y2="10"></line></svg>
              <span style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${escapeHtml(e.summary)}</span>
            </div>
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

  // Restore scroll position (set on first view via tab-click handler)
  const newBody = container.querySelector('.calendar-body');
  if (newBody && scrollTop > 0) {
    newBody.scrollTop = scrollTop;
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

// ── Notes rendering ───────────────────────────────────────────

/** Trimmed note text or empty string. Notes are now their own DB column. */
function noteText(s: { notes?: string | null }): string {
  return (s.notes ?? "").trim();
}

function renderSessionNoteCard(s: SessionWithBreakdown): string {
  const note = noteText(s);
  if (!note) return "";
  const labelBadge = s.label
    ? `<span class="session-label-badge ${s.label.toLowerCase() === "personal" ? "personal" : "work"}">${escapeHtml(s.label)}</span>`
    : "";
  const hfBadge = s.hyperfocus ? `<span class="hf-badge-inline">⚡ Hyper Focus</span>` : "";
  const endLabel = s.ended_at ? formatClock(s.ended_at) : "now";
  const dur = formatDuration(s.duration_seconds);
  return `
    <article class="note-card" data-session-id="${s.id}">
      <header class="note-card-head">
        <div class="note-card-title">${escapeHtml(s.title)} ${labelBadge} ${hfBadge}</div>
        <div class="note-card-meta mono" style="display:flex; align-items:center; gap: 8px;">
          <span>${formatClock(s.started_at)}–${endLabel} · ${dur}</span>
          <button class="ghost-btn small-btn edit-session-btn" title="Edit Session">Edit</button>
        </div>
      </header>
      <div class="md-body note-card-body">${renderMarkdown(note)}</div>
    </article>`;
}

// ── Daily goals panel ─────────────────────────────────────────

function renderDailyGoals(goals: DailyGoal[]) {
  const list  = document.getElementById("goals-list");
  const count = document.getElementById("goals-count");
  if (!list) return;

  const doneCount = goals.filter(g => g.done).length;
  if (count) {
    count.textContent = goals.length
      ? `${doneCount}/${goals.length} done`
      : "";
  }

  if (goals.length === 0) {
    list.innerHTML = '<li class="empty">No goals yet. Add one to get started.</li>';
    return;
  }

  list.innerHTML = goals.map(g => `
    <li class="goal-item ${g.done ? "done" : ""}" data-goal-id="${g.id}">
      <label class="goal-check">
        <input type="checkbox" class="goal-toggle" ${g.done ? "checked" : ""} />
        <span class="goal-text">${escapeHtml(g.text)}</span>
      </label>
      <button type="button" class="goal-del ghost-btn small-btn" title="Delete goal">✕</button>
    </li>
  `).join("");
}

async function refreshDailyGoals() {
  const day = viewedDay;
  try {
    const goals = await invoke<DailyGoal[]>("list_daily_goals", { day });
    renderDailyGoals(goals);
  } catch (e) {
    console.error("Failed to load daily goals", e);
  }
}

function renderDailyNotes(sessions: SessionWithBreakdown[]) {
  const container = document.getElementById("daily-notes");
  const count = document.getElementById("daily-notes-count");
  if (!container) return;
  const withNotes = sessions.filter((s) => noteText(s).length > 0);
  if (count) count.textContent = withNotes.length ? `${withNotes.length} entr${withNotes.length === 1 ? "y" : "ies"}` : "";
  if (withNotes.length === 0) {
    container.innerHTML = isViewingToday()
      ? '<p class="empty">No notes yet today. Write one when a focus session ends.</p>'
      : '<p class="empty">No notes on this day.</p>';
    return;
  }
  // Oldest-first reads more like a journal.
  const ordered = [...withNotes].sort((a, b) => a.started_at - b.started_at);
  container.innerHTML = ordered.map(renderSessionNoteCard).join("");
}

// ── Notes tab (monthly calendar + reader) ─────────────────────

// Currently viewed month on the Notes tab. Initialised lazily.
let notesViewYear  = new Date().getFullYear();
let notesViewMonth = new Date().getMonth() + 1; // 1-12
let notesSelectedDay: string | null = null;     // "YYYY-MM-DD"

type NotesScope = "all" | "hyperfocus";
type NotesLabel = "all" | "Work" | "Personal";
let notesFilterScope: NotesScope = "all";
let notesFilterLabel: NotesLabel = "all";
let notesFilterTag: string = "all";

// Sessions for the currently-viewed month. Cached so filter changes don't
// re-hit the backend.
let notesMonthSessions: SessionWithBreakdown[] = [];

function dayOf(unixSecs: number): string {
  const d = new Date(unixSecs * 1000);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function passesNotesFilter(s: SessionWithBreakdown): boolean {
  if (notesFilterScope === "hyperfocus" && !s.hyperfocus) return false;
  if (notesFilterLabel !== "all") {
    const lbl = (s.label ?? "").toLowerCase();
    if (lbl !== notesFilterLabel.toLowerCase()) return false;
  }
  if (notesFilterTag !== "all") {
    const note = noteText(s);
    const regex = new RegExp(`(?:^|\\s)(${escapeHtmlRegex(notesFilterTag)})(?=[^a-zA-Z0-9_]|$)`, 'i');
    if (!regex.test(note)) return false;
  }
  return true;
}

function escapeHtmlRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const MONTH_NAMES = ["January","February","March","April","May","June","July","August","September","October","November","December"];

function pad2(n: number): string { return n < 10 ? `0${n}` : String(n); }

function todayISO(): string {
  const d = new Date();
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

async function loadNotesMonth() {
  const title = document.getElementById("notes-cal-title");
  const grid  = document.getElementById("notes-cal-grid");
  if (!title || !grid) return;
  title.textContent = `${MONTH_NAMES[notesViewMonth - 1]} ${notesViewYear}`;

  try {
    notesMonthSessions = await invoke<SessionWithBreakdown[]>("get_sessions_for_month", { year: notesViewYear, month: notesViewMonth });
  } catch (e) {
    notesMonthSessions = [];
    grid.innerHTML = `<p class="empty">Failed to load notes: ${escapeHtml(String(e))}</p>`;
    return;
  }

  // Extract unique tags
  const allTags = new Set<string>();
  const regex = /(?:^|\s)(#[a-zA-Z0-9_]+)/g;
  notesMonthSessions.forEach(s => {
      const note = noteText(s);
      let match;
      while ((match = regex.exec(note)) !== null) {
          allTags.add(match[1]);
      }
  });

  const tagGroup = document.getElementById("notes-filter-tags");
  if (tagGroup) {
      const sortedTags = Array.from(allTags).sort();
      let html = `<button type="button" class="filter-chip ${notesFilterTag === 'all' ? 'active' : ''}" data-value="all">Any Tag</button>`;
      sortedTags.forEach(t => {
          html += `<button type="button" class="filter-chip ${notesFilterTag === t ? 'active' : ''}" data-value="${t}">${escapeHtml(t)}</button>`;
      });
      tagGroup.innerHTML = html;
      
      tagGroup.querySelectorAll<HTMLButtonElement>(".filter-chip").forEach((chip) => {
         chip.addEventListener("click", () => {
             tagGroup.querySelectorAll(".filter-chip").forEach((c) => c.classList.remove("active"));
             chip.classList.add("active");
             notesFilterTag = chip.getAttribute("data-value") ?? "all";
             renderNotesMonth();
         });
      });
  }

  renderNotesMonth();
}

/**
 * Re-render the calendar + reader using the cached `notesMonthSessions` and
 * the current filter state. Cheap — no I/O — so filter chips can call this
 * directly for instant feedback.
 */
function renderNotesMonth() {
  const grid = document.getElementById("notes-cal-grid");
  if (!grid) return;

  // Compute the set of days that have at least one matching note.
  const daysWithMatch = new Set<string>();
  for (const s of notesMonthSessions) {
    if (!passesNotesFilter(s)) continue;
    if (noteText(s).length === 0) continue;
    daysWithMatch.add(dayOf(s.started_at));
  }

  const firstOfMonth = new Date(notesViewYear, notesViewMonth - 1, 1);
  const jsDow = firstOfMonth.getDay(); // 0=Sun..6=Sat
  const leading = (jsDow + 6) % 7;     // shift so Mon=0
  const daysInMonth = new Date(notesViewYear, notesViewMonth, 0).getDate();
  const today = todayISO();

  const cells: string[] = [];
  for (let i = 0; i < leading; i++) cells.push(`<div class="notes-cal-cell blank"></div>`);
  for (let d = 1; d <= daysInMonth; d++) {
    const iso = `${notesViewYear}-${pad2(notesViewMonth)}-${pad2(d)}`;
    const has = daysWithMatch.has(iso);
    const isToday = iso === today;
    const isSelected = iso === notesSelectedDay;
    const cls = [
      "notes-cal-cell",
      has ? "has-notes" : "",
      isToday ? "today" : "",
      isSelected ? "selected" : "",
    ].filter(Boolean).join(" ");
    cells.push(
      `<button type="button" class="${cls}" data-day="${iso}" title="${iso}${has ? "" : " · no matching notes"}">
         <span class="notes-cal-num">${d}</span>
         ${has ? '<span class="notes-cal-dot"></span>' : ""}
       </button>`
    );
  }
  grid.innerHTML = cells.join("");

  grid.querySelectorAll<HTMLButtonElement>(".notes-cal-cell[data-day]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const day = btn.getAttribute("data-day");
      if (day) selectNotesDay(day);
    });
  });

  // Auto-select: prefer the sticky selection if it still fits this month,
  // otherwise fall back to today.
  if (notesSelectedDay && notesSelectedDay.startsWith(`${notesViewYear}-${pad2(notesViewMonth)}`)) {
    selectNotesDay(notesSelectedDay);
  } else if (today.startsWith(`${notesViewYear}-${pad2(notesViewMonth)}`)) {
    selectNotesDay(today);
  }
}

function renderSessionEmptyCard(s: SessionWithBreakdown): string {
  const endLabel = s.ended_at ? formatClock(s.ended_at) : "now";
  const hfBadge = s.hyperfocus ? `<span class="hf-badge-inline">⚡ Hyper Focus</span>` : "";
  return `
    <article class="note-card note-card-empty" data-session-id="${s.id}">
      <header class="note-card-head">
        <div class="note-card-title">${escapeHtml(s.title)} ${hfBadge}</div>
        <div class="note-card-meta mono" style="display:flex; align-items:center; gap: 8px;">
          <span>${formatClock(s.started_at)}–${endLabel} · ${formatDuration(s.duration_seconds)}</span>
          <button class="ghost-btn small-btn edit-session-btn" title="Edit Session">Edit</button>
        </div>
      </header>
      <div class="note-card-nonote">No note written for this session.</div>
    </article>`;
}

function selectNotesDay(iso: string) {
  notesSelectedDay = iso;
  document.querySelectorAll(".notes-cal-cell.selected").forEach((el) => el.classList.remove("selected"));
  document.querySelector(`.notes-cal-cell[data-day="${iso}"]`)?.classList.add("selected");

  const titleEl = document.getElementById("notes-reader-title");
  const countEl = document.getElementById("notes-reader-count");
  const reader  = document.getElementById("notes-reader");
  if (!reader) return;

  const [yStr, mStr, dStr] = iso.split("-");
  const dateObj = new Date(Number(yStr), Number(mStr) - 1, Number(dStr));
  const pretty = dateObj.toLocaleDateString(undefined, { weekday: "long", month: "long", day: "numeric", year: "numeric" });
  if (titleEl) titleEl.textContent = pretty;

  const daySessionsAll = notesMonthSessions.filter((s) => dayOf(s.started_at) === iso);
  const daySessions = daySessionsAll.filter(passesNotesFilter);

  if (daySessions.length === 0) {
    if (countEl) countEl.textContent = "";
    if (daySessionsAll.length === 0) {
      reader.innerHTML = '<p class="empty">No focus sessions on this day.</p>';
    } else {
      reader.innerHTML = `<p class="empty">${daySessionsAll.length} session${daySessionsAll.length === 1 ? "" : "s"} on this day, but none match the current filters.</p>`;
    }
    return;
  }

  const withNotesCount = daySessions.filter((s) => noteText(s).length > 0).length;
  if (countEl) {
    countEl.textContent =
      `${daySessions.length} session${daySessions.length === 1 ? "" : "s"} · ` +
      `${withNotesCount} note${withNotesCount === 1 ? "" : "s"}`;
  }
  const ordered = [...daySessions].sort((a, b) => a.started_at - b.started_at);
  reader.innerHTML = ordered.map((s) =>
    noteText(s).length > 0
      ? renderSessionNoteCard(s)
      : renderSessionEmptyCard(s)
  ).join("");
}

// ── Reflection modal ──────────────────────────────────────────

// Lazily-constructed WYSIWYG markdown editor for the reflection modal.
// TipTap renders markdown syntax inline as the user types (bold, italic,
// headings, lists, code, quotes, etc.) via StarterKit's input rules.
let reflectionEditor: TiptapEditor | null = null;
let editSessionEditor: TiptapEditor | null = null;

let liveNotesEditor: TiptapEditor | null = null;
let currentLiveNotes = "";
let currentLiveNoteSessionId: number | null = null;
let manualLiveNotesVisible = false;

function ensureLiveNotesEditor(): TiptapEditor | null {
  if (liveNotesEditor) return liveNotesEditor;
  const mount = document.getElementById("live-notes-editor");
  if (!mount) return null;
  liveNotesEditor = new TiptapEditor({
    element: mount,
    extensions: [
      StarterKit,
      Markdown.configure({ html: false, breaks: true, tightLists: true }),
      Placeholder.configure({ placeholder: "Capture thoughts live..." }),
      HashtagExtension,
    ],
    content: "",
    editorProps: {
      attributes: { class: "md-body reflection-editor-content" },
    },
    onUpdate: ({ editor }) => {
      const storage = (editor.storage as any).markdown;
      if (storage && typeof storage.getMarkdown === "function") {
         currentLiveNotes = storage.getMarkdown() as string;
      } else {
         currentLiveNotes = editor.getText();
      }
    }
  });
  return liveNotesEditor;
}

function ensureEditSessionEditor(): TiptapEditor | null {
  if (editSessionEditor) return editSessionEditor;
  const mount = document.getElementById("edit-session-notes");
  if (!mount) return null;
  editSessionEditor = new TiptapEditor({
    element: mount,
    extensions: [
      StarterKit,
      Markdown.configure({ html: false, breaks: true, tightLists: true }),
      Placeholder.configure({ placeholder: "What did you focus on?" }),
      HashtagExtension,
    ],
    content: "",
    editorProps: {
      attributes: { class: "md-body reflection-editor-content" },
    },
  });
  return editSessionEditor;
}

const OPTIONAL_PLACEHOLDER = "Add a note (optional). Markdown supported.";
const REQUIRED_PLACEHOLDER =
  "You just crushed a Hyper Focus session — capture what you did.\n\nStart with # What I shipped, - a list, **bold**, `code`… all rendered live.";

function ensureReflectionEditor(saveBtn: HTMLButtonElement | null, requiredRef: () => boolean): TiptapEditor | null {
  if (reflectionEditor) return reflectionEditor;
  const mount = document.getElementById("reflection-editor");
  if (!mount) return null;
  reflectionEditor = new TiptapEditor({
    element: mount,
    extensions: [
      StarterKit,
      Markdown.configure({ html: false, breaks: true, tightLists: true }),
      Placeholder.configure({ placeholder: OPTIONAL_PLACEHOLDER }),
      HashtagExtension,
    ],
    content: "",
    editorProps: {
      attributes: { class: "md-body reflection-editor-content" },
    },
    onUpdate: ({ editor }) => {
      if (!saveBtn) return;
      const md = (editor.storage as any).markdown.getMarkdown() as string;
      saveBtn.disabled = requiredRef() ? md.trim().length === 0 : false;
    },
  });
  return reflectionEditor;
}

/**
 * Show the post-session reflection prompt. If the session had Hyper Focus
 * enabled, the note is mandatory: Skip is hidden, Save is disabled until
 * the note has content, and the modal can't be dismissed via Esc or backdrop.
 */
function openReflectionModal(sessionId: number) {
  const modal    = document.getElementById("reflection-modal-overlay");
  const content  = modal?.querySelector(".reflection-modal") as HTMLElement | null;
  const idEl     = document.getElementById("reflection-session-id") as HTMLInputElement | null;
  const ratingEl = document.getElementById("reflection-rating-val") as HTMLInputElement | null;
  const subEl    = document.getElementById("reflection-sub");
  const saveBtn  = document.getElementById("reflection-save") as HTMLButtonElement | null;
  const skipBtn  = document.getElementById("reflection-skip") as HTMLButtonElement | null;
  const hintEl   = document.getElementById("reflection-hint");
  if (!modal || !idEl) return;

  const session = cachedSessions.find((x) => x.id === sessionId);
  const required = !!session?.hyperfocus;

  idEl.value = String(sessionId);
  if (ratingEl) ratingEl.value = "";
  document.querySelectorAll("#reflection-rating .star").forEach((s) => s.classList.remove("active"));

  if (subEl) {
    if (session && session.ended_at) {
      const badge = required ? ' <span class="hf-badge-inline">⚡ Hyper Focus</span>' : "";
      subEl.innerHTML = `${escapeHtml(session.title)} · ${formatDuration(session.ended_at - session.started_at)}${badge}`;
    } else {
      subEl.textContent = "";
    }
  }

  content?.classList.toggle("required-note", required);
  if (skipBtn) skipBtn.hidden = required;
  if (saveBtn) saveBtn.disabled = required; // enabled once the note has text
  const headingEl = modal.querySelector(".reflection-head h2") as HTMLElement | null;
  if (headingEl) headingEl.textContent = required ? "Log what you focused on ⚡" : "How did that go?";
  if (hintEl) {
    hintEl.innerHTML = required
      ? "Note required · <kbd>Cmd</kbd>/<kbd>Ctrl</kbd>+<kbd>Enter</kbd> to save"
      : "<kbd>Esc</kbd> to skip · <kbd>Cmd</kbd>/<kbd>Ctrl</kbd>+<kbd>Enter</kbd> to save";
  }

  const editor = ensureReflectionEditor(saveBtn, () => !!content?.classList.contains("required-note"));
  if (editor) {
    const existing = noteText(session ?? { notes: null });
    if (existing) {
      editor.commands.setContent(existing);
    } else {
      editor.commands.clearContent();
    }
    // Swap the placeholder text on the fly by patching the extension option.
    const ph = editor.extensionManager.extensions.find((e) => e.name === "placeholder");
    if (ph) {
      ph.options.placeholder = required ? REQUIRED_PLACEHOLDER : OPTIONAL_PLACEHOLDER;
      editor.view.dispatch(editor.state.tr); // trigger placeholder re-render
    }
    // If we pre-populated, enable Save immediately in required mode.
    if (saveBtn && existing && required) saveBtn.disabled = false;
  }

  modal.hidden = false;
  setTimeout(() => editor?.commands.focus("end"), 30);
}

function getEditSessionMarkdown(): string {
  if (!editSessionEditor) return "";
  try {
    const storage = (editSessionEditor.storage as any).markdown;
    if (storage && typeof storage.getMarkdown === "function") {
      const md = storage.getMarkdown();
      if (typeof md === "string" && md.trim().length > 0) return md.trim();
    }
  } catch { /* fall through */ }
  return editSessionEditor.getText().trim();
}

function getReflectionMarkdown(): string {
  if (!reflectionEditor) return "";
  try {
    const storage = (reflectionEditor.storage as any).markdown;
    if (storage && typeof storage.getMarkdown === "function") {
      const md = storage.getMarkdown();
      if (typeof md === "string" && md.trim().length > 0) return md.trim();
    }
  } catch { /* fall through */ }
  // Fallback: if the markdown serializer isn't wired up (e.g. because a
  // package version mismatch drops the storage), grab plain text so the
  // note is never silently lost.
  return reflectionEditor.getText().trim();
}

// ── Wire up ───────────────────────────────────────────────────

window.addEventListener("DOMContentLoaded", () => {

  // ── Punishment Modal ──
  const punishmentModal = document.getElementById("punishment-modal");
  const punishmentInput = document.getElementById("punishment-input") as HTMLInputElement | null;
  const punishmentDismissBtn = document.getElementById("punishment-dismiss-btn") as HTMLButtonElement | null;
  
  if (punishmentInput && punishmentDismissBtn) {
    punishmentInput.addEventListener("input", () => {
      punishmentDismissBtn.disabled = punishmentInput.value.trim().toLowerCase() !== currentPunishmentAnswer.toLowerCase();
    });
    
    punishmentDismissBtn.addEventListener("click", () => {
      if (punishmentModal) {
        punishmentModal.hidden = true;
        punishmentInput.value = "";
        punishmentDismissBtn.disabled = true;
        lastPunishmentTime = Math.floor(Date.now() / 1000);
      }
    });
  }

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
  const focusPauseBtn = document.getElementById("focus-pause");
  const focusResumeBtn = document.getElementById("focus-resume");

  if (focusLabelToggle) {
    focusLabelToggle.addEventListener("click", (e) => {
      const target = e.target as HTMLElement;
      if (target.classList.contains("segment")) {
        focusLabelToggle.querySelectorAll(".segment").forEach(s => s.classList.remove("active"));
        target.classList.add("active");
        labelManuallyChanged = true;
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

      // Scroll weekly calendar to 7 AM on first open (tab is now visible)
      if (targetId === "tab-weekly") {
        const calBody = document.querySelector<HTMLElement>(".calendar-body");
        if (calBody && calBody.scrollTop === 0) {
          // 48px per hour → 7 AM = 336px
          calBody.scrollTop = 7 * 48;
        }
      }

      if (targetId === "tab-notes") {
        loadNotesMonth();
      }
    });
  });

  // ── Notes tab month navigation ───────────────────────────────
  document.getElementById("notes-prev")?.addEventListener("click", () => {
    notesViewMonth -= 1;
    if (notesViewMonth < 1) { notesViewMonth = 12; notesViewYear -= 1; }
    notesSelectedDay = null;
    loadNotesMonth();
  });
  document.getElementById("notes-next")?.addEventListener("click", () => {
    notesViewMonth += 1;
    if (notesViewMonth > 12) { notesViewMonth = 1; notesViewYear += 1; }
    notesSelectedDay = null;
    loadNotesMonth();
  });
  document.getElementById("notes-today")?.addEventListener("click", () => {
    const d = new Date();
    notesViewYear = d.getFullYear();
    notesViewMonth = d.getMonth() + 1;
    notesSelectedDay = todayISO();
    loadNotesMonth();
  });
  document.getElementById("notes-refresh")?.addEventListener("click", () => {
    loadNotesMonth();
  });

  // Filter chips — click sets the active value in its group and re-renders
  // from the cached month data.
  document.querySelectorAll<HTMLElement>(".notes-filters .filter-group").forEach((group) => {
    const kind = group.getAttribute("data-filter"); // "scope" | "label"
    group.querySelectorAll<HTMLButtonElement>(".filter-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        group.querySelectorAll(".filter-chip").forEach((c) => c.classList.remove("active"));
        chip.classList.add("active");
        const value = chip.getAttribute("data-value") ?? "all";
        if (kind === "scope")      notesFilterScope = value as NotesScope;
        else if (kind === "label") notesFilterLabel = value as NotesLabel;
        renderNotesMonth();
      });
    });
  });

  const liveNotesToggleBtn = document.getElementById("live-notes-toggle");
  liveNotesToggleBtn?.addEventListener("click", (e) => {
    e.preventDefault();
    manualLiveNotesVisible = true;
    refreshAll();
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
      await invoke("start_session", { title, label, description, hyperfocus: hyperFocusActive });
      focusTitle.value = "";
      labelManuallyChanged = false; // Reset after starting a session
      if (focusDesc) {
        focusDesc.value = "";
        focusDesc.hidden = true;
      }
      if (descToggle && descToggle.parentElement) {
        descToggle.parentElement.hidden = false;
      }
      // Starting a session always records against today — jump back so the
      // new session shows up in the timeline the user is looking at.
      if (!isViewingToday()) viewedDay = currentTodayISO();
      await refreshAll();
      showToast(`Focus started: ${title}`);
    } catch (e) { showToast(`Failed: ${e}`, "error"); }
  });

  focusPauseBtn?.addEventListener("click", async () => {
    try {
      const activeSession = cachedSessions.find((s) => s.ended_at === null);
      if (activeSession) {
          if (currentLiveNotes) {
              try {
                  await invoke("update_session", {
                      id: activeSession.id,
                      title: activeSession.title,
                      label: activeSession.label,
                      description: activeSession.description,
                      notes: currentLiveNotes,
                      rating: activeSession.rating
                  });
              } catch (e) { console.error("Failed to save live notes before pause", e); }
          }
          
          const match = activeSession.title.match(/^(.*)_(\d+)$/);
          let baseTitle = activeSession.title;
          let seq = 1;
          if (match) {
             baseTitle = match[1];
             seq = parseInt(match[2], 10);
          }
          
          pausedFocusSession = {
              baseTitle,
              currentSequence: seq,
              label: activeSession.label,
              description: activeSession.description,
              hyperfocus: !!activeSession.hyperfocus
          };
          savePausedSession(pausedFocusSession);
          
          await invoke("stop_session");
          await refreshAll();
          showToast("Focus session paused");
      }
    } catch (e) { showToast(`Failed: ${e}`, "error"); }
  });

  focusResumeBtn?.addEventListener("click", async () => {
     if (!pausedFocusSession) return;
     try {
       const newTitle = `${pausedFocusSession.baseTitle}_${pausedFocusSession.currentSequence + 1}`;
       await invoke("start_session", {
           title: newTitle,
           label: pausedFocusSession.label,
           description: pausedFocusSession.description,
           hyperfocus: pausedFocusSession.hyperfocus
       });
       savePausedSession(null);
       pausedFocusSession = null;
       await refreshAll();
       showToast(`Resumed: ${newTitle}`);
     } catch(e) { showToast(`Failed to resume: ${e}`, "error"); }
  });

  focusStopBtn?.addEventListener("click", async () => {
    try {
      const originalText = focusStopBtn.textContent;
      focusStopBtn.classList.add("focus-stop-success");
      focusStopBtn.textContent = "✓ Done!";
      
      setTimeout(async () => {
        focusStopBtn.classList.remove("focus-stop-success");
        if (originalText) focusStopBtn.textContent = originalText;
        
        // Grant a 15 minute grace period before any distraction punishments can trigger
        lastPunishmentTime = Math.floor(Date.now() / 1000);
        lastDistractionNotifTime = Math.floor(Date.now() / 1000);
        
        if (pausedFocusSession) {
           savePausedSession(null);
           pausedFocusSession = null;
           await refreshAll();
           showToast("Focus session ended");
           return;
        }
        
        const activeSession = cachedSessions.find((s) => s.ended_at === null);
        if (activeSession && currentLiveNotes) {
            try {
                await invoke("update_session", {
                    id: activeSession.id,
                    title: activeSession.title,
                    label: activeSession.label,
                    description: activeSession.description,
                    notes: currentLiveNotes,
                    rating: activeSession.rating
                });
            } catch (e) { console.error("Failed to save live notes before stop", e); }
        }
        
        const stoppedId: number | null = await invoke("stop_session");
        await refreshAll();
        showToast("Focus session ended");
        if (stoppedId) {
            openReflectionModal(stoppedId);
        }
      }, 600);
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

  // ── Day navigation (prev / next / today) ─────────────────────
  document.getElementById("day-prev")?.addEventListener("click", () => {
    shiftViewedDay(-1);
    refreshAll();
  });
  document.getElementById("day-next")?.addEventListener("click", () => {
    if (isViewingToday()) return;
    shiftViewedDay(1);
    refreshAll();
  });
  document.getElementById("day-today")?.addEventListener("click", () => {
    if (isViewingToday()) return;
    viewedDay = currentTodayISO();
    refreshAll();
  });

  // ── Daily goals ──────────────────────────────────────────────
  const goalsForm  = document.getElementById("goals-form")  as HTMLFormElement | null;
  const goalsInput = document.getElementById("goals-input") as HTMLInputElement | null;
  const goalsList  = document.getElementById("goals-list");

  goalsForm?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!goalsInput) return;
    const text = goalsInput.value.trim();
    if (!text) return;
    try {
      await invoke("add_daily_goal", { day: viewedDay, text });
      goalsInput.value = "";
      await refreshDailyGoals();
    } catch (err) { showToast(`Failed: ${err}`, "error"); }
  });

  goalsList?.addEventListener("change", async (e) => {
    const target = e.target as HTMLInputElement;
    if (!target.classList.contains("goal-toggle")) return;
    const li = target.closest<HTMLElement>(".goal-item");
    const id = Number(li?.dataset.goalId);
    if (!id) return;
    try {
      await invoke("set_daily_goal_done", { id, done: target.checked });
      await refreshDailyGoals();
    } catch (err) { showToast(`Failed: ${err}`, "error"); }
  });

  goalsList?.addEventListener("click", async (e) => {
    const target = e.target as HTMLElement;
    if (!target.classList.contains("goal-del")) return;
    const li = target.closest<HTMLElement>(".goal-item");
    const id = Number(li?.dataset.goalId);
    if (!id) return;
    try {
      await invoke("delete_daily_goal", { id });
      await refreshDailyGoals();
    } catch (err) { showToast(`Failed: ${err}`, "error"); }
  });

  // ── Work day toggle ──────────────────────────────────────────

  const workDayToggle = document.getElementById("work-day-toggle");
  workDayToggle?.addEventListener("click", () => {
    settings.isWorkDay = !settings.isWorkDay;
    saveSettings(settings);
    labelManuallyChanged = false;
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
  const sAutostart  = document.getElementById("s-autostart")   as HTMLButtonElement | null;

  // Populate with saved values
  if (sWorkHours)  sWorkHours.value  = String(settings.workHours);
  if (sSleepHours) sSleepHours.value = String(settings.sleepHours);
  if (sSleepTime)  sSleepTime.value  = settings.sleepTime;
  if (sMinUsage)   sMinUsage.value   = String(settings.minUsageSeconds ?? 60);
  if (sTheme)      sTheme.value      = settings.theme ?? "dark";

  if (sAutostart) {
    isAutostartEnabled()
      .then((on) => { sAutostart.setAttribute("aria-checked", String(on)); })
      .catch(() => {});
    sAutostart.addEventListener("click", async () => {
      const next = sAutostart.getAttribute("aria-checked") !== "true";
      try {
        if (next) {
          await enableAutostart();
        } else {
          await disableAutostart();
        }
        sAutostart.setAttribute("aria-checked", String(next));
      } catch (err) {
        console.error("autostart toggle failed", err);
        const actual = await isAutostartEnabled().catch(() => next);
        sAutostart.setAttribute("aria-checked", String(actual));
      }
    });
  }

  // Google Calendar Integration
  const btnGcalConnect = document.getElementById("btn-gcal-connect") as HTMLButtonElement | null;
  const gcalStatus = document.getElementById("gcal-status") as HTMLDivElement | null;

  async function updateGcalStatus() {
    try {
      const isConnected: boolean = await invoke("get_google_calendar_status");
      if (btnGcalConnect && gcalStatus) {
        if (isConnected) {
          btnGcalConnect.textContent = "Disconnect";
          btnGcalConnect.classList.remove("primary-btn");
          btnGcalConnect.classList.add("outline-btn");
          gcalStatus.style.display = "block";
        } else {
          btnGcalConnect.textContent = "Connect";
          btnGcalConnect.classList.remove("outline-btn");
          btnGcalConnect.classList.add("primary-btn");
          gcalStatus.style.display = "none";
        }
      }
    } catch (e) { console.error("Failed to fetch gcal status", e); }
  }

  if (btnGcalConnect) {
    updateGcalStatus();
    btnGcalConnect.addEventListener("click", async () => {
      try {
        const isConnected: boolean = await invoke("get_google_calendar_status");
        if (isConnected) {
          await invoke("disconnect_google_calendar");
        } else {
          btnGcalConnect.textContent = "Connecting...";
          btnGcalConnect.disabled = true;
          await invoke("connect_google_calendar");
          btnGcalConnect.disabled = false;
        }
        await updateGcalStatus();
      } catch (e) {
        console.error("GCal connection error", e);
        if (btnGcalConnect) {
           btnGcalConnect.disabled = false;
        }
        await updateGcalStatus();
      }
    });
  }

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
      const item = target.closest(".timeline-item, .note-card") as HTMLElement;
      if (!item) return;
      const idStr = item.getAttribute("data-session-id");
      if (!idStr) return;
      
      const id = parseInt(idStr, 10);
      const session = cachedSessions.find(s => s.id === id) || notesMonthSessions.find(s => s.id === id);
      if (!session) return;
      
      if (editId) editId.value = session.id.toString();
      if (editTitle) editTitle.value = session.title || "";
      if (editDesc) editDesc.value = session.description || "";
      
      const editor = ensureEditSessionEditor();
      if (editor) {
        if (session.notes) {
          editor.commands.setContent(session.notes);
        } else {
          editor.commands.clearContent();
        }
      }
      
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
    const notes = getEditSessionMarkdown() || null;
    const ratingInput = document.getElementById("edit-session-rating-val") as HTMLInputElement;
    const rating = ratingInput?.value ? parseInt(ratingInput.value, 10) : null;

    // Guard: if this was a Hyper Focus session, we still require a note.
    const currentSession = cachedSessions.find(s => s.id === id);
    if (currentSession?.hyperfocus && !notes) {
      showToast("Hyper Focus sessions must keep a note", "error");
      ensureEditSessionEditor()?.commands.focus("end");
      return;
    }

    try {
      await invoke("update_session", { id, title, label, description, notes, rating });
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

  // ── Hyper Focus wiring ────────────────────────────────────────
  // The switch-detection logic and warning UI live at module scope
  // (see setHyperFocus / handleFocusSwitch / dismissHyperFocusOverlay).
  // Here we just wire the DOM controls and the Rust focus-switch event.
  const hfToggleBtn = document.getElementById("hyperfocus-toggle") as HTMLButtonElement | null;
  hfToggleBtn?.setAttribute("aria-checked", String(hyperFocusActive));
  hfToggleBtn?.addEventListener("click", async () => {
    const next = !hyperFocusActive;
    setHyperFocus(next);
    if (next) {
      // Warnings when minimized rely on OS notifications — ask now, not later.
      try {
        const granted = await isPermissionGranted();
        if (!granted) await requestPermission();
      } catch { /* ignore */ }
      showToast("⚡ Hyper Focus on — I'll drag you back if you switch too much");
    } else {
      dismissHyperFocusOverlay();
      showToast("Hyper Focus off");
    }
  });

  document.getElementById("hyperfocus-dismiss")?.addEventListener("click", () => {
    dismissHyperFocusOverlay();
  });

  listen<{ from: string; to: string }>("focus-switch", (evt) => {
    handleFocusSwitch(evt.payload.from, evt.payload.to);
  });

  // ── Reflection Modal ─────────────────────────────────────────
  const reflectionModal = document.getElementById("reflection-modal-overlay");
  const reflectionForm = document.getElementById("reflection-form") as HTMLFormElement;

  const isReflectionRequired = () =>
    !!reflectionModal?.querySelector(".reflection-modal.required-note");

  // Note-content changes drive Save enablement via TipTap's onUpdate — see
  // ensureReflectionEditor(). No textarea listener needed here.

  document.getElementById("reflection-skip")?.addEventListener("click", () => {
      if (isReflectionRequired()) return; // guard: hidden but be defensive
      if (reflectionModal) reflectionModal.hidden = true;
  });

  reflectionModal?.addEventListener("click", (e) => {
      if (e.target === reflectionModal && !isReflectionRequired()) {
          reflectionModal.hidden = true;
      }
  });

  reflectionForm?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const idInput = document.getElementById("reflection-session-id") as HTMLInputElement;
      const ratingInput = document.getElementById("reflection-rating-val") as HTMLInputElement;

      if (!idInput || !idInput.value) return;
      const id = parseInt(idInput.value, 10);
      const session = cachedSessions.find(s => s.id === id);
      if (!session) return;

      const rating = ratingInput.value ? parseInt(ratingInput.value, 10) : session.rating;
      const note = getReflectionMarkdown();

      if (isReflectionRequired() && !note) {
          showToast("A note is required for Hyper Focus sessions", "error");
          reflectionEditor?.commands.focus("end");
          return;
      }

      // Notes and description are independent fields — the reflection modal
      // only touches notes; description stays as whatever the user set at
      // session start.
      const description = session.description ?? null;
      const notes = note || null;
      
      try {
          await invoke("update_session", {
              id,
              title: session.title,
              label: session.label,
              description,
              notes,
              rating,
          });
          if (reflectionModal) reflectionModal.hidden = true;
          await refreshAll();
          // If the Notes tab is currently visible, re-pull the month so today's
          // brand-new note appears on the calendar without needing a tab switch.
          if (document.getElementById("tab-notes")?.classList.contains("active")) {
            loadNotesMonth();
          }
          showToast("Reflection saved!");
      } catch (err) {
          showToast(`Failed to save reflection: ${err}`, "error");
      }
  });

  // ── Global Keyboard Shortcuts ──────────────
  // Handles Esc for dismissing modals, and app-level keyboard shortcuts
  // (Start/Stop focus, Work controls, etc.)
  let lastGTime = 0;

  document.addEventListener("keydown", (e) => {
    const activeNode = document.activeElement?.nodeName.toLowerCase();
    const isEditable = activeNode === "input" || activeNode === "textarea" || document.activeElement?.getAttribute("contenteditable") === "true";

    // 1. Unmodified Keys & Shift Modifiers
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === "Escape") {
        if (isEditable && document.activeElement instanceof HTMLElement) {
          document.activeElement.blur();
        }
        const hfOverlay = document.getElementById("hyperfocus-overlay");
        if (hfOverlay && !hfOverlay.hidden) {
          dismissHyperFocusOverlay();
          e.preventDefault();
          return;
        }
        if (reflectionModal && !reflectionModal.hidden) {
          if (isReflectionRequired()) {
            reflectionEditor?.commands.focus("end");
          } else {
            reflectionModal.hidden = true;
          }
          e.preventDefault();
          return;
        }
        if (editModalOverlay && !editModalOverlay.hidden) {
          editModalOverlay.hidden = true;
          e.preventDefault();
          return;
        }
        return;
      }

      if (!isEditable) {
        if (e.key === "/") {
          e.preventDefault();
          document.getElementById("focus-title")?.focus();
          return;
        }

        switch (e.key) {
          case "j":
            window.scrollBy({ top: 100, behavior: "smooth" });
            break;
          case "k":
            window.scrollBy({ top: -100, behavior: "smooth" });
            break;
          case "G":
            window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" });
            break;
          case "g": {
            const now = Date.now();
            if (now - lastGTime < 500) {
              window.scrollTo({ top: 0, behavior: "smooth" });
              lastGTime = 0;
            } else {
              lastGTime = now;
            }
            break;
          }
          case "h":
            document.getElementById("day-prev")?.click();
            break;
          case "l":
            document.getElementById("day-next")?.click();
            break;
          case "i": {
            const activeEl = document.getElementById("focus-active");
            if (activeEl && !activeEl.hidden) {
              e.preventDefault();
              document.getElementById("live-notes-toggle")?.click();
              setTimeout(() => {
                const pm = document.querySelector("#live-notes-editor .ProseMirror") as HTMLElement;
                if (pm) pm.focus();
              }, 50);
            }
            break;
          }
          case "J": {
            const tabs = Array.from(document.querySelectorAll<HTMLElement>(".tab-btn"));
            const activeIdx = tabs.findIndex(t => t.classList.contains("active"));
            if (activeIdx > 0) {
              tabs[activeIdx - 1].click();
            } else if (activeIdx === 0) {
              tabs[tabs.length - 1].click();
            }
            break;
          }
          case "K": {
            const tabs = Array.from(document.querySelectorAll<HTMLElement>(".tab-btn"));
            const activeIdx = tabs.findIndex(t => t.classList.contains("active"));
            if (activeIdx !== -1 && activeIdx < tabs.length - 1) {
              tabs[activeIdx + 1].click();
            } else if (activeIdx !== -1) {
              tabs[0].click();
            }
            break;
          }
        }
      }
    }

    // 2. Alt/Option + Number for Tab Navigation
    if (e.altKey && !e.ctrlKey && !e.metaKey) {
      const match = e.key.match(/^[1-6]$/);
      if (match) {
        e.preventDefault();
        const tabBtns = document.querySelectorAll(".tab-btn");
        const idx = parseInt(match[0]) - 1;
        if (tabBtns[idx]) {
          (tabBtns[idx] as HTMLElement).click();
        }
        return;
      }
    }

    // 3. Command/Ctrl shortcuts
    const cmdOrCtrl = navigator.userAgent.toLowerCase().includes("mac") ? e.metaKey : e.ctrlKey;

    if (cmdOrCtrl) {
      // Cmd/Ctrl + C: Stop Focus Session (like terminal interrupt)
      if (e.key.toLowerCase() === "c" && !e.shiftKey) {
        const selection = window.getSelection()?.toString().trim() || "";
        if (selection === "") {
          const focusActive = document.getElementById("focus-active");
          if (focusActive && !focusActive.hidden) {
            e.preventDefault();
            document.getElementById("focus-stop")?.click();
            return;
          }
        }
      }

      // Cmd/Ctrl + D: Stop Work Day (like terminal EOF)
      if (e.key.toLowerCase() === "d" && !e.shiftKey) {
        if (workState.status === "working" || workState.status === "lunch") {
           e.preventDefault();
           document.getElementById("btn-stop-work")?.click();
           return;
        }
      }

      // Cmd/Ctrl + Z: Toggle Break (like terminal suspend)
      if (e.key.toLowerCase() === "z" && !e.shiftKey) {
        if (workState.status === "working" || workState.status === "lunch") {
           const activeNode = document.activeElement?.nodeName.toLowerCase();
           const isEditable = activeNode === "input" || activeNode === "textarea" || document.activeElement?.getAttribute("contenteditable") === "true";
           if (!isEditable) {
             e.preventDefault();
             if (workState.status === "working") {
                document.getElementById("btn-lunch")?.click();
             } else if (workState.status === "lunch") {
                document.getElementById("btn-resume-work")?.click();
             }
             return;
           }
        }
      }

      // Cmd/Ctrl + U: Clear input (like bash clear line)
      if (e.key.toLowerCase() === "u" && !e.shiftKey) {
        if (document.activeElement?.id === "focus-title") {
           e.preventDefault();
           (document.activeElement as HTMLInputElement).value = "";
           return;
        }
      }

      // Cmd/Ctrl + Enter: Save/Submit modals
      if (e.key === "Enter") {
        if (reflectionModal && !reflectionModal.hidden) {
          e.preventDefault();
          reflectionForm?.requestSubmit();
          return;
        }
        if (editModalOverlay && !editModalOverlay.hidden) {
          e.preventDefault();
          const editForm = document.getElementById("edit-session-form") as HTMLFormElement | null;
          editForm?.requestSubmit();
          return;
        }
      }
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

  // ── Weekly Calendar Zoom ──────────────────────────────────────
  let calendarZoom = 48; // px per hour (default)

  const updateCalendarZoom = () => {
      const totalHeight = calendarZoom * 24;
      document.documentElement.style.setProperty('--calendar-height', `${totalHeight}px`);
  };

  document.getElementById('zoom-in-btn')?.addEventListener('click', () => {
      calendarZoom = Math.min(calendarZoom + 12, 144); // Max zoom: 144px per hour
      updateCalendarZoom();
  });

  document.getElementById('zoom-out-btn')?.addEventListener('click', () => {
      calendarZoom = Math.max(calendarZoom - 12, 24); // Min zoom: 24px per hour
      updateCalendarZoom();
  });

  document.getElementById('refresh-timeline-btn')?.addEventListener('click', refreshAll);

  document.getElementById('daily-zoom-in-btn')?.addEventListener('click', () => {
      calendarZoom = Math.min(calendarZoom + 12, 144);
      updateCalendarZoom();
  });

  document.getElementById('daily-zoom-out-btn')?.addEventListener('click', () => {
      calendarZoom = Math.max(calendarZoom - 12, 24);
      updateCalendarZoom();
  });

  // ── Init ──────────────────────────────────────────────────────

  refreshAll();

  // Refresh data every 5s as a fallback.
  window.setInterval(refreshAll, 5000);

  // Live updates every second: focus elapsed, counters, "now" line, emoji.
  
  let lastNotifiedMinute = 0;
  
  async function checkProlongedFocus() {
    const active = cachedActiveSession
      ?? cachedSessions.find((s) => s.ended_at === null)
      ?? null;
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

  function updateNowIndicator() {
      const nowIndicator = document.getElementById("now-indicator");
      if (nowIndicator) {
          const now = new Date();
          const nowHour = now.getHours() + now.getMinutes() / 60;
          const nowTopPct = (nowHour / 24) * 100;
          nowIndicator.style.top = `${nowTopPct}%`;
      }
  }

  window.setInterval(() => {
    updateFocusElapsed();
    updateDayCounters(cachedSessions);
    tickNowLine();
    updateNowIndicator();
    updateTimeEmoji();
    checkProlongedFocus();
  }, 1000);
});
