mod storage;
mod tracker;
mod google_cal;

use crate::storage::{DailyStat, GoalRow, LimitRow, SessionRow, SessionWithBreakdown, Storage, UsageRow, HeatmapStat};
use crate::tracker::{CurrentApp, Tracker};
use crate::google_cal::{GoogleCalClient, GCalEvent};
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, State,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

struct AppState {
    storage: Arc<Storage>,
    tracker: Arc<Tracker>,
    gcal: GoogleCalClient,
}

// ── IPC commands ─────────────────────────────────────────────

#[tauri::command]
fn get_today_usage(state: State<AppState>) -> Result<Vec<UsageRow>, String> {
    state.storage.get_today_usage().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_usage_for_day(state: State<AppState>, day: String) -> Result<Vec<UsageRow>, String> {
    state.storage.get_usage_for_day(&day).map_err(|e| e.to_string())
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
fn start_session(state: State<AppState>, title: String, label: Option<String>, description: Option<String>, hyperfocus: Option<bool>) -> Result<i64, String> {
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err("session title cannot be empty".into());
    }
    state.storage.start_session(&title, label, description, hyperfocus.unwrap_or(false)).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_session_hyperfocus(state: State<AppState>, id: i64, active: bool) -> Result<(), String> {
    state.storage.set_session_hyperfocus(id, active).map_err(|e| e.to_string())
}

#[tauri::command]
fn update_session(state: State<AppState>, id: i64, title: String, label: Option<String>, description: Option<String>, notes: Option<String>, rating: Option<u8>) -> Result<(), String> {
    let title = title.trim().to_string();
    if title.is_empty() {
        return Err("session title cannot be empty".into());
    }
    state.storage.update_session(id, &title, label, description, notes, rating).map_err(|e| e.to_string())
}

#[tauri::command]
async fn stop_session(state: State<'_, AppState>) -> Result<Option<i64>, String> {
    let active = state.storage.get_active_session().unwrap_or(None);
    let stopped_id = state.storage.stop_session().map_err(|e| e.to_string())?;
    
    if let (Some(session), Some(_)) = (active, stopped_id) {
        if state.gcal.is_connected() {
            let end_sec = chrono::Utc::now().timestamp();
            // Fire and forget
            let _ = state.gcal.add_event(&session.title, session.started_at, end_sec).await;
        }
    }
    Ok(stopped_id)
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
fn get_sessions_for_day(state: State<AppState>, day: String) -> Result<Vec<SessionWithBreakdown>, String> {
    state.storage.get_sessions_for_day(&day).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_days_with_notes(state: State<AppState>, year: i32, month: u32) -> Result<Vec<String>, String> {
    state.storage.get_days_with_notes(year, month).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_sessions_for_month(state: State<AppState>, year: i32, month: u32) -> Result<Vec<SessionWithBreakdown>, String> {
    state.storage.get_sessions_for_month(year, month).map_err(|e| e.to_string())
}

#[tauri::command]
fn get_weekly_stats(state: State<AppState>) -> Result<Vec<DailyStat>, String> {
    state.storage.get_weekly_stats().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_heatmap_stats(state: State<AppState>) -> Result<Vec<HeatmapStat>, String> {
    state.storage.get_heatmap_stats().map_err(|e| e.to_string())
}

/// Force the main window to un-minimize, show, take focus, and flash in the
/// taskbar. Used by Hyper Focus mode to make the warning unignorable when the
/// app is minimized or hidden in the tray.
#[tauri::command]
fn focus_main_window(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
        let _ = win.request_user_attention(Some(tauri::UserAttentionType::Critical));
    }
    Ok(())
}

#[tauri::command]
async fn connect_google_calendar(state: State<'_, AppState>) -> Result<(), String> {
    state.gcal.start_oauth_flow().await.map_err(|e| e.to_string())
}

#[tauri::command]
fn disconnect_google_calendar(state: State<'_, AppState>) -> Result<(), String> {
    state.gcal.disconnect().map_err(|e| e.to_string())
}

#[tauri::command]
fn get_google_calendar_status(state: State<'_, AppState>) -> Result<bool, String> {
    Ok(state.gcal.is_connected())
}

#[tauri::command]
async fn get_google_calendar_events(state: State<'_, AppState>) -> Result<Vec<GCalEvent>, String> {
    state.gcal.get_today_events().await.map_err(|e| e.to_string())
}

#[tauri::command]
async fn get_google_calendar_weekly_events(state: State<'_, AppState>) -> Result<Vec<GCalEvent>, String> {
    state.gcal.get_weekly_events().await.map_err(|e| e.to_string())
}

#[tauri::command]
fn list_daily_goals(state: State<AppState>, day: String) -> Result<Vec<GoalRow>, String> {
    state.storage.list_goals_for_day(&day).map_err(|e| e.to_string())
}

#[tauri::command]
fn add_daily_goal(state: State<AppState>, day: String, text: String) -> Result<i64, String> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err("goal cannot be empty".into());
    }
    state.storage.add_goal(&day, &text).map_err(|e| e.to_string())
}

#[tauri::command]
fn set_daily_goal_done(state: State<AppState>, id: i64, done: bool) -> Result<(), String> {
    state.storage.set_goal_done(id, done).map_err(|e| e.to_string())
}

#[tauri::command]
fn delete_daily_goal(state: State<AppState>, id: i64) -> Result<(), String> {
    state.storage.delete_goal(id).map_err(|e| e.to_string())
}

// ── Entry point ──────────────────────────────────────────────

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .setup(|app| {
            // Storage lives in the platform-appropriate app-data directory.
            let app_data_dir = app.path().app_data_dir().expect("no app data dir");
            let db_path = app_data_dir.join("timeguardian.sqlite");

            let storage = Arc::new(Storage::open(&db_path).expect("failed to open storage"));
            let tracker = Arc::new(Tracker::new(storage.clone(), app.handle().clone()));
            tracker.clone().spawn();

            let gcal = GoogleCalClient::new(storage.clone());

            app.manage(AppState {
                storage: storage.clone(),
                tracker: tracker.clone(),
                gcal,
            });

            // Enable auto-start on first launch (default on). A marker file in the
            // app-data dir records that we've done this once, so the user's later
            // choice via the Settings toggle sticks.
            let autostart_marker = app_data_dir.join(".autostart_initialized");
            if !autostart_marker.exists() {
                let _ = std::fs::create_dir_all(&app_data_dir);
                let _ = app.autolaunch().enable();
                let _ = std::fs::write(&autostart_marker, b"1");
            }

            // If launched via autostart, start hidden in the tray.
            let launched_minimized = std::env::args().any(|arg| arg == "--minimized");
            if launched_minimized {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            }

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
            get_usage_for_day,
            get_limits,
            set_limit,
            delete_limit,
            get_current_app,
            start_session,
            set_session_hyperfocus,
            stop_session,
            update_session,
            get_active_session,
            get_today_sessions,
            get_sessions_for_day,
            get_days_with_notes,
            get_sessions_for_month,
            get_weekly_stats,
            get_heatmap_stats,
            focus_main_window,
            connect_google_calendar,
            disconnect_google_calendar,
            get_google_calendar_status,
            get_google_calendar_events,
            get_google_calendar_weekly_events,
            list_daily_goals,
            add_daily_goal,
            set_daily_goal_done,
            delete_daily_goal,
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
