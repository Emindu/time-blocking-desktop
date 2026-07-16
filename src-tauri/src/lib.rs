mod storage;
mod tracker;

use crate::storage::{DailyStat, LimitRow, SessionRow, SessionWithBreakdown, Storage, UsageRow, HeatmapStat};
use crate::tracker::{CurrentApp, Tracker};
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, State,
};

struct AppState {
    storage: Arc<Storage>,
    tracker: Arc<Tracker>,
}

// ── IPC commands ─────────────────────────────────────────────

#[tauri::command]
fn get_today_usage(state: State<AppState>) -> Result<Vec<UsageRow>, String> {
    state.storage.get_today_usage().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_limits(state: State<AppState>) -> Result<Vec<LimitRow>, String> {
    state.storage.list_limits().map_err(|e| e.to_string())
}

#[tauri::command]
fn set_limit(state: State<AppState>, app: String, limit_seconds: i64) -> Result<(), String> {
    if app.trim().is_empty() {
        return Err("app name cannot be empty".into());
    }
    if limit_seconds <= 0 {
        return Err("limit must be positive".into());
    }
    state
        .storage
        .set_limit(app.trim(), limit_seconds)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_limit(state: State<AppState>, app: String) -> Result<(), String> {
    state
        .storage
        .delete_limit(&app)
        .map_err(|e| e.to_string())
}

#[tauri::command]
fn get_current_app(state: State<AppState>) -> CurrentApp {
    state.tracker.current_snapshot()
}

#[tauri::command]
fn start_session(state: State<AppState>, title: String, label: Option<String>, description: Option<String>) -> Result<i64, String> {
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err("session title cannot be empty".into());
    }
    state.storage.start_session(&title, label, description).map_err(|e| e.to_string())
}

#[tauri::command]
fn update_session(state: State<AppState>, id: i64, title: String, label: Option<String>, description: Option<String>, rating: Option<u8>) -> Result<(), String> {
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err("session title cannot be empty".into());
    }
    state.storage.update_session(id, &title, label, description, rating).map_err(|e| e.to_string())
}

#[tauri::command]
fn stop_session(state: State<AppState>) -> Result<Option<i64>, String> {
    state.storage.stop_session().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_active_session(state: State<AppState>) -> Result<Option<SessionRow>, String> {
    state.storage.get_active_session().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_today_sessions(state: State<AppState>) -> Result<Vec<SessionWithBreakdown>, String> {
    state.storage.get_today_sessions().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_weekly_stats(state: State<AppState>) -> Result<Vec<DailyStat>, String> {
    state.storage.get_weekly_stats().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_heatmap_stats(state: State<AppState>) -> Result<Vec<HeatmapStat>, String> {
    state.storage.get_heatmap_stats().map_err(|e| e.to_string())
}

// ── Entry point ──────────────────────────────────────────────

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            // Storage lives in the platform-appropriate app-data directory.
            let db_path = app
                .path()
                .app_data_dir()
                .expect("no app data dir")
                .join("timeguardian.sqlite");

            let storage = Arc::new(Storage::open(&db_path).expect("failed to open storage"));
            let tracker = Arc::new(Tracker::new(storage.clone(), app.handle().clone()));
            tracker.clone().spawn();

            app.manage(AppState {
                storage: storage.clone(),
                tracker: tracker.clone(),
            });

            build_tray(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Minimize to tray on close instead of exiting the process.
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let _ = window.hide();
                api.prevent_close();
            }
        })
        .invoke_handler(tauri::generate_handler![
            get_today_usage,
            get_limits,
            set_limit,
            delete_limit,
            get_current_app,
            start_session,
            stop_session,
            update_session,
            get_active_session,
            get_today_sessions,
            get_weekly_stats,
            get_heatmap_stats,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

fn build_tray(app: &mut tauri::App) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "Show dashboard", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "Quit Time Guardian", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

    let _tray = TrayIconBuilder::with_id("main")
        .icon(app.default_window_icon().unwrap().clone())
        .tooltip("Time Guardian")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id.as_ref() {
            "show" => reveal_main_window(app),
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                reveal_main_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn reveal_main_window(app: &tauri::AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.set_focus();
        let _ = win.unminimize();
    }
}
