# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project overview

Time Guardian is a Windows-first desktop screen-time tracker built with **Tauri 2 + Vanilla TS + Rust**. It polls the active OS window every 2 seconds, aggregates usage into a local SQLite DB, and surfaces the data through a Vite-served single-page UI. There is no framework layer (no React/Vue) — all frontend logic lives in one `src/main.ts` file (~3700 lines).

## Commands

Frontend-only tasks run via npm; anything touching Rust must go through the Tauri CLI so the sidecar Rust process rebuilds.

```bash
npm run dev              # Vite dev server on http://localhost:1420 (frontend only)
npm run build            # tsc + vite build → dist/
npm run tauri dev        # Full desktop app in dev mode (this is what you almost always want)
npm run tauri build      # Bundled production installer
```

There is **no test suite and no linter** configured. `tsc` runs as part of `npm run build` and is the only type-check step. Do not add tests or lint config unless asked.

## Architecture

### Two-process split (Rust ↔ TS via Tauri IPC)

- **Rust backend** (`src-tauri/src/`): `main.rs` is a thin `run()` shim. All real code is in `lib.rs`, which wires modules together, registers IPC commands, and sets up the tray icon + auto-start. Compiled as `timeguardiandesktop_lib` (see `Cargo.toml` — the `_lib` suffix is a Windows-specific workaround, don't rename it).
- **Frontend** (`src/main.ts`, `index.html`, `src/styles.css`): Vanilla TS. Talks to Rust via `invoke("command_name", { args })` and `listen("event-name", cb)` from `@tauri-apps/api`.

### Rust module responsibilities

| Module | Role |
| --- | --- |
| `storage.rs` | SQLite (rusqlite, bundled). Owns the `Storage` struct, a `Mutex<Connection>` wrapper. All schema is defined in one `execute_batch` at `Storage::open`, followed by idempotent `ALTER TABLE ... ADD COLUMN` calls that intentionally ignore errors — that's how migrations work here, do not replace with a version table. |
| `tracker.rs` | Background thread polling `active_win_pos_rs::get_active_window()` every 2s. On Windows also reads `GetLastInputInfo` — after 180s idle the tracking key becomes `"Idle"`. Emits three Tauri events the UI listens for: `usage-tick`, `focus-switch`, `limit-exceeded`. |
| `google_cal.rs` | OAuth2 loopback flow on `127.0.0.1:3456`, tokens stashed in the `key_value` table via `Storage::{get,set}_kv`. Client ID/secret are hard-coded (public installed-app pattern). |
| `lib.rs` | `AppState { storage, tracker, gcal }`, ~30 `#[tauri::command]` handlers, and the tray + auto-start setup in `run()`. |

**Adding a new IPC command** requires two edits in `lib.rs`: define the `#[tauri::command] fn` and add its name to the `tauri::generate_handler![...]` list at the bottom of `run()`. Forgetting the second step causes silent runtime failures on the JS side.

### Tracker key derivation

`tracker.rs` doesn't just record the raw process name. For browsers (Chrome/Edge/Firefox/Brave/Opera/Vivaldi/Arc) it parses the window title through `browser_site_key` → `strip_browser_suffix` → `extract_site_name` to produce site-level keys like `"YouTube (Chrome)"` or `"GitHub (Chrome)"`. Generic titles like "New Tab" fall back to the app name. If you're changing how apps are labeled, this is the pipeline to touch — everything downstream (usage rows, limits, session breakdowns) keys off the string this produces.

### Storage schema (single source of truth: `storage.rs::open`)

- `usage(day, app, seconds)` — daily per-app aggregation, upsert-incremented every tick.
- `limits(app, limit_seconds)` — daily caps that drive the `limit-exceeded` event.
- `sessions(id, title, started_at, ended_at, day, label, description, notes, rating, hyperfocus)` — focus sessions. Everything after `day` was added via later `ALTER TABLE` calls.
- `session_usage(session_id, app, seconds)` — per-session app breakdown, written by the tracker when a session is active.
- `key_value(key, value)` — kv store, used for gcal tokens and could be used for other opaque blobs.
- `goals(id, day, text, done, position, created_at)` — daily to-do items.

The DB file lives at `app_data_dir()/timeguardian.sqlite` (per-user; on Windows: `%APPDATA%\com.timeguardian.desktop\`).

### Frontend structure (single-file SPA)

`index.html` defines all tabs statically (Dashboard / App Usage / Weekly / Monthly / Notes / Settings). `src/main.ts` wires the DOM, subscribes to Tauri events, calls `invoke`, and renders. State is a mix of in-memory globals and `localStorage` (see `SETTINGS_KEY`, `WORKSTATE_KEY`, `PAUSED_SESSION_KEY` for the keys). Notes use Tiptap + `tiptap-markdown` for the rich editor and `marked` for read-only rendering. Charts are Chart.js. Because it's a single file, use `Grep` to locate handlers rather than trying to trace imports.

### Window / tray lifecycle

Closing the window does **not** exit — `on_window_event` intercepts `CloseRequested` and hides instead. Real exit is only via the tray menu's "Quit" item. First launch enables auto-start (marker file at `app_data_dir/.autostart_initialized`); the `--minimized` CLI flag (passed by the autostart entry) starts the app hidden in the tray. When Hyper Focus mode fires, the frontend calls the `focus_main_window` IPC command to un-minimize + flash the taskbar.

### Tauri capability model

`src-tauri/capabilities/default.json` is the allowlist. Any new plugin API used from the frontend (e.g. a new autostart method, a new notification permission) must be added there or it fails at runtime with a permission error, not a compile error.
