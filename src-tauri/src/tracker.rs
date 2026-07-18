use crate::storage::Storage;
use parking_lot::RwLock;
use serde::Serialize;
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

const POLL_INTERVAL_SECS: u64 = 2;

/// Known browsers: (process/app name as reported by the OS, short display label).
/// Listed longest-first so more specific names match before generic ones.
const BROWSERS: &[(&str, &str)] = &[
    ("Google Chrome",    "Chrome"),
    ("Chrome",           "Chrome"),
    ("Microsoft Edge",   "Edge"),
    ("Msedge",           "Edge"),
    ("Mozilla Firefox",  "Firefox"),
    ("Firefox",          "Firefox"),
    ("Brave Browser",    "Brave"),
    ("Brave",            "Brave"),
    ("Opera",            "Opera"),
    ("Vivaldi",          "Vivaldi"),
    ("Arc",              "Arc"),
];

/// Suffixes that browsers append to every window title.
/// Listed longest / most specific first.
const BROWSER_SUFFIXES: &[&str] = &[
    " - Google Chrome",
    " – Google Chrome",
    " — Google Chrome",
    " - Microsoft Edge",
    " – Microsoft Edge",
    " — Microsoft Edge",
    " - Mozilla Firefox",
    " – Mozilla Firefox",
    " — Mozilla Firefox",
    " - Brave",
    " – Brave",
    " — Brave",
    " - Opera",
    " – Opera",
    " — Opera",
    " - Vivaldi",
    " – Vivaldi",
    " — Vivaldi",
    " - Arc",
    " – Arc",
    " — Arc",
];

/// Generic page titles that carry no useful site information.
const GENERIC_TITLES: &[&str] = &[
    "new tab",
    "neuer tab",         // German Chrome
    "about:blank",
    "about:newtab",
    "",
];

#[cfg(target_os = "windows")]
fn get_idle_time_secs() -> u64 {
    use windows::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    use windows::Win32::System::SystemInformation::GetTickCount;
    
    let mut lii = LASTINPUTINFO {
        cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32,
        dwTime: 0,
    };
    unsafe {
        if GetLastInputInfo(&mut lii).as_bool() {
            let ticks_now = GetTickCount();
            return (ticks_now.wrapping_sub(lii.dwTime) / 1000) as u64;
        }
    }
    0
}

#[cfg(not(target_os = "windows"))]
fn get_idle_time_secs() -> u64 {
    0
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct CurrentApp {
    pub app: String,
    pub title: String,
}

pub struct Tracker {
    storage: Arc<Storage>,
    current: Arc<RwLock<CurrentApp>>,
    app_handle: AppHandle,
    prev_key: Arc<parking_lot::Mutex<String>>,
}

impl Tracker {
    pub fn new(storage: Arc<Storage>, app_handle: AppHandle) -> Self {
        Self {
            storage,
            current: Arc::new(RwLock::new(CurrentApp::default())),
            app_handle,
            prev_key: Arc::new(parking_lot::Mutex::new(String::new())),
        }
    }

    pub fn current_snapshot(&self) -> CurrentApp {
        self.current.read().clone()
    }

    pub fn spawn(self: Arc<Self>) {
        std::thread::spawn(move || {
            self.run_loop();
        });
    }

    fn run_loop(&self) {
        loop {
            self.tick();
            std::thread::sleep(Duration::from_secs(POLL_INTERVAL_SECS));
        }
    }

    fn tick(&self) {
        let (tracking_key, title) = if get_idle_time_secs() >= 180 {
            ("Idle".to_string(), "Away from keyboard".to_string())
        } else {
            let (app_name, title) = match active_win_pos_rs::get_active_window() {
                Ok(win) => {
                    let name = normalize_app_name(&win.app_name, &win.process_path);
                    (name, win.title)
                }
                Err(_) => return,
            };

            if app_name.is_empty() {
                return;
            }

            let key = browser_site_key(&app_name, &title).unwrap_or_else(|| app_name.clone());
            (key, title)
        };

        {
            let mut cur = self.current.write();
            cur.app = tracking_key.clone();
            cur.title = title.clone();
        }



        if let Err(e) = self.storage.add_seconds(&tracking_key, POLL_INTERVAL_SECS as i64) {
            eprintln!("[tracker] failed to record usage: {e}");
            return;
        }

        // Also record against the active focus session, if one is running.
        if let Ok(Some(session_id)) = self.storage.active_session_id() {
            if let Err(e) = self
                .storage
                .add_session_seconds(session_id, &tracking_key, POLL_INTERVAL_SECS as i64)
            {
                eprintln!("[tracker] failed to record session usage: {e}");
            }
        }

        // Detect context switch and emit focus-switch event.
        {
            let mut prev = self.prev_key.lock();
            if *prev != tracking_key && !prev.is_empty() {
                let from = prev.clone();
                let _ = self.app_handle.emit(
                    "focus-switch",
                    serde_json::json!({
                        "from": from,
                        "to":   tracking_key,
                    }),
                );
            }
            *prev = tracking_key.clone();
        }

        // Emit tick event so the UI can refresh live.
        let _ = self.app_handle.emit(
            "usage-tick",
            serde_json::json!({
                "app":   tracking_key,
                "title": title,
            }),
        );

        // Enforcement: emit limit-exceeded if the user is over their daily cap.
        if let Ok(Some(limit)) = self.storage.get_limit(&tracking_key) {
            if let Ok(used) = self.storage.get_today_seconds(&tracking_key) {
                if used >= limit {
                    let _ = self.app_handle.emit(
                        "limit-exceeded",
                        serde_json::json!({
                            "app":   tracking_key,
                            "used":  used,
                            "limit": limit,
                        }),
                    );
                }
            }
        }
    }
}

// ── Browser title parsing ─────────────────────────────────────────────────────

/// If `app_name` matches a known browser, derive a site-level tracking key
/// from the window `title` by stripping the browser suffix and extracting
/// the site/service name.
///
/// # Examples
/// ```text
/// "Google Chrome" + "YouTube - Google Chrome"                   → Some("YouTube (Chrome)")
/// "Google Chrome" + "My PR · GitHub - Google Chrome"            → Some("GitHub (Chrome)")
/// "Google Chrome" + "Inbox (3) - user@gmail.com - Gmail - …"   → Some("Gmail (Chrome)")
/// "Mozilla Firefox" + "Stack Overflow — Mozilla Firefox"        → Some("Stack Overflow (Firefox)")
/// "Google Chrome" + "New Tab - Google Chrome"                   → None  (falls back to app name)
/// "Visual Studio Code" + "main.rs – project"                    → None  (not a browser)
/// ```
fn browser_site_key(app_name: &str, title: &str) -> Option<String> {
    // Match against known browser list.
    let short_label = BROWSERS.iter().find_map(|(pattern, short)| {
        if app_name.eq_ignore_ascii_case(pattern) {
            Some(*short)
        } else {
            None
        }
    })?;

    // Strip the trailing browser name that every browser appends to its title.
    let stripped = strip_browser_suffix(title).trim();

    // Skip generic / empty new-tab pages.
    if GENERIC_TITLES
        .iter()
        .any(|g| stripped.eq_ignore_ascii_case(g))
    {
        return None;
    }

    let site = extract_site_name(stripped);

    if site.is_empty() {
        return None;
    }

    Some(format!("{} ({})", site, short_label))
}

/// Remove the browser-name suffix from the end of a raw window title.
///
/// "YouTube - Google Chrome"  →  "YouTube"
/// "Stack Overflow — Mozilla Firefox"  →  "Stack Overflow"
fn strip_browser_suffix(title: &str) -> &str {
    for suffix in BROWSER_SUFFIXES {
        if let Some(s) = title.strip_suffix(suffix) {
            return s;
        }
    }
    title
}

/// Given a title with the browser suffix already stripped, extract the
/// site / service name that most naturally identifies the website.
///
/// Strategy:
///  1. Split by " - " and take the **last** non-empty segment  →  handles
///     titles like "My Video - YouTube" → "YouTube".
///  2. Within that segment also check for the " · " separator (GitHub, etc.)
///     and take the part after the last " · "  →  handles
///     "react/react · GitHub" → "GitHub".
///  3. Trim and return.
fn extract_site_name(stripped: &str) -> &str {
    // Step 1: last " - " segment.
    let after_dash = stripped
        .split(" - ")
        .filter(|s| !s.trim().is_empty())
        .last()
        .unwrap_or(stripped)
        .trim();

    // Step 2: last " · " sub-segment (GitHub, npm, etc.).
    if let Some((_, after_dot)) = after_dash.rsplit_once(" · ") {
        let candidate = after_dot.trim();
        if !candidate.is_empty() {
            return candidate;
        }
    }

    after_dash
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/// Turn OS-specific noisy names into something human-readable.
/// Falls back to the executable stem when `app_name` is empty.
fn normalize_app_name(app_name: &str, process_path: &std::path::Path) -> String {
    let trimmed = app_name.trim();
    if !trimmed.is_empty() {
        return trimmed.to_string();
    }
    process_path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string()
}
