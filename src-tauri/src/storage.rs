use anyhow::Result;
use chrono::{Datelike, Local, Duration};
use parking_lot::Mutex;
use rusqlite::{params, Connection};
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::Arc;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageRow {
    pub app: String,
    pub seconds: i64,
    pub limit_seconds: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LimitRow {
    pub app: String,
    pub limit_seconds: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionRow {
    pub id: i64,
    pub title: String,
    pub started_at: i64, // unix seconds
    pub ended_at: Option<i64>,
    pub day: String,
    pub label: Option<String>,
    pub description: Option<String>,
    pub rating: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionAppRow {
    pub app: String,
    pub seconds: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SessionWithBreakdown {
    pub id: i64,
    pub title: String,
    pub started_at: i64,
    pub ended_at: Option<i64>,
    pub duration_seconds: i64,
    pub apps: Vec<SessionAppRow>,
    pub label: Option<String>,
    pub description: Option<String>,
    pub rating: Option<u8>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WeeklySessionSummary {
    pub title: String,
    pub started_at: i64,
    pub duration_seconds: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DailyStat {
    pub day: String,
    pub window_seconds: i64,
    pub focus_seconds: i64,
    pub sessions: Vec<WeeklySessionSummary>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct HeatmapStat {
    pub day: String,
    pub focus_seconds: i64,
}

pub struct Storage {
    conn: Arc<Mutex<Connection>>,
}

impl Storage {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)?;
        }
        let conn = Connection::open(path)?;
        conn.execute_batch(
            r#"
            CREATE TABLE IF NOT EXISTS usage (
                day     TEXT NOT NULL,
                app     TEXT NOT NULL,
                seconds INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (day, app)
            );
            CREATE TABLE IF NOT EXISTS limits (
                app            TEXT PRIMARY KEY,
                limit_seconds  INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_usage_day ON usage(day);

            CREATE TABLE IF NOT EXISTS sessions (
                id         INTEGER PRIMARY KEY AUTOINCREMENT,
                title      TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                ended_at   INTEGER,
                day        TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_day ON sessions(day);
            CREATE INDEX IF NOT EXISTS idx_sessions_active
                ON sessions(ended_at) WHERE ended_at IS NULL;

            CREATE TABLE IF NOT EXISTS session_usage (
                session_id INTEGER NOT NULL,
                app        TEXT NOT NULL,
                seconds    INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (session_id, app),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            "#,
        )?;
        
        // Safely add columns if they don't exist for existing databases
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN label TEXT", []);
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN description TEXT", []);
        let _ = conn.execute("ALTER TABLE sessions ADD COLUMN rating INTEGER", []);
        
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn add_seconds(&self, app: &str, seconds: i64) -> Result<()> {
        let day = today();
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO usage(day, app, seconds) VALUES(?1, ?2, ?3)
             ON CONFLICT(day, app) DO UPDATE SET seconds = seconds + excluded.seconds",
            params![day, app, seconds],
        )?;
        Ok(())
    }

    pub fn get_today_usage(&self) -> Result<Vec<UsageRow>> {
        let day = today();
        let conn = self.conn.lock();
        let mut stmt = conn.prepare(
            "SELECT u.app, u.seconds, l.limit_seconds
             FROM usage u
             LEFT JOIN limits l ON l.app = u.app
             WHERE u.day = ?1
             ORDER BY u.seconds DESC",
        )?;
        let rows = stmt
            .query_map(params![day], |row| {
                Ok(UsageRow {
                    app: row.get(0)?,
                    seconds: row.get(1)?,
                    limit_seconds: row.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_today_seconds(&self, app: &str) -> Result<i64> {
        let day = today();
        let conn = self.conn.lock();
        let seconds: i64 = conn
            .query_row(
                "SELECT seconds FROM usage WHERE day = ?1 AND app = ?2",
                params![day, app],
                |row| row.get(0),
            )
            .unwrap_or(0);
        Ok(seconds)
    }

    pub fn list_limits(&self) -> Result<Vec<LimitRow>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT app, limit_seconds FROM limits ORDER BY app")?;
        let rows = stmt
            .query_map([], |row| {
                Ok(LimitRow {
                    app: row.get(0)?,
                    limit_seconds: row.get(1)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    pub fn get_limit(&self, app: &str) -> Result<Option<i64>> {
        let conn = self.conn.lock();
        let res = conn
            .query_row(
                "SELECT limit_seconds FROM limits WHERE app = ?1",
                params![app],
                |row| row.get::<_, i64>(0),
            )
            .ok();
        Ok(res)
    }

    pub fn set_limit(&self, app: &str, limit_seconds: i64) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO limits(app, limit_seconds) VALUES(?1, ?2)
             ON CONFLICT(app) DO UPDATE SET limit_seconds = excluded.limit_seconds",
            params![app, limit_seconds],
        )?;
        Ok(())
    }

    pub fn delete_limit(&self, app: &str) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute("DELETE FROM limits WHERE app = ?1", params![app])?;
        Ok(())
    }

    // ── Sessions ─────────────────────────────────────────────

    pub fn get_weekly_stats(&self) -> Result<Vec<DailyStat>> {
        let conn = self.conn.lock();
        let mut stats = Vec::new();
        let today = Local::now().date_naive();
        let monday = today - Duration::days(today.weekday().num_days_from_monday() as i64);
        
        // Return stats from Monday to Sunday of the current week (7 days)
        for i in 0..7 {
            let target_date = monday + Duration::days(i);
            let day_str = target_date.format("%Y-%m-%d").to_string();
            
            let window_seconds: i64 = conn.query_row(
                "SELECT IFNULL(SUM(seconds), 0) FROM usage WHERE day = ?1",
                params![day_str],
                |row| row.get(0)
            ).unwrap_or(0);
            
            let mut focus_seconds = 0;
            let mut sessions = Vec::new();
            
            if let Ok(mut stmt) = conn.prepare("SELECT title, started_at, IFNULL(ended_at, strftime('%s', 'now')) - started_at FROM sessions WHERE day = ?1") {
                let sessions_iter = stmt.query_map(params![day_str], |row| {
                    Ok(WeeklySessionSummary {
                        title: row.get(0)?,
                        started_at: row.get(1)?,
                        duration_seconds: row.get(2)?,
                    })
                });
                
                if let Ok(iter) = sessions_iter {
                    for s in iter {
                        if let Ok(summary) = s {
                            focus_seconds += summary.duration_seconds;
                            sessions.push(summary);
                        }
                    }
                }
            }
            
            stats.push(DailyStat {
                day: day_str,
                window_seconds,
                focus_seconds,
                sessions,
            });
        }
        
        Ok(stats)
    }

    pub fn get_heatmap_stats(&self) -> Result<Vec<HeatmapStat>> {
        let conn = self.conn.lock();
        let mut stats = Vec::new();
        let today = Local::now().date_naive();
        
        // Fetch last 180 days
        for i in (0..180).rev() {
            let target_date = today - Duration::days(i);
            let day_str = target_date.format("%Y-%m-%d").to_string();
            
            let focus_seconds: i64 = conn.query_row(
                "SELECT IFNULL(SUM(IFNULL(ended_at, strftime('%s', 'now')) - started_at), 0) FROM sessions WHERE day = ?1",
                params![day_str],
                |row| row.get(0)
            ).unwrap_or(0);
            
            stats.push(HeatmapStat {
                day: day_str,
                focus_seconds,
            });
        }
        
        Ok(stats)
    }

    /// Stop any active session, then start a new one. Returns new session id.
    pub fn start_session(&self, title: &str, label: Option<String>, description: Option<String>) -> Result<i64> {
        let now = now_secs();
        let day = today();
        let conn = self.conn.lock();
        // Close any existing active session first (one-at-a-time invariant).
        conn.execute(
            "UPDATE sessions SET ended_at = ?1 WHERE ended_at IS NULL",
            params![now],
        )?;
        conn.execute(
            "INSERT INTO sessions(title, started_at, ended_at, day, label, description) VALUES(?1, ?2, NULL, ?3, ?4, ?5)",
            params![title, now, day, label, description],
        )?;
        Ok(conn.last_insert_rowid())
    }

    /// Stop the currently active session (if any). Returns the ID of the stopped session.
    pub fn stop_session(&self) -> Result<Option<i64>> {
        let now = now_secs();
        let conn = self.conn.lock();
        
        let active_id: Option<i64> = conn.query_row(
            "SELECT id FROM sessions WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1",
            [],
            |row| row.get(0)
        ).ok();

        if active_id.is_some() {
            conn.execute(
                "UPDATE sessions SET ended_at = ?1 WHERE ended_at IS NULL",
                params![now],
            )?;
        }
        
        Ok(active_id)
    }

    /// Update an existing session's metadata.
    pub fn update_session(&self, id: i64, title: &str, label: Option<String>, description: Option<String>, rating: Option<u8>) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "UPDATE sessions SET title = ?1, label = ?2, description = ?3, rating = ?4 WHERE id = ?5",
            params![title, label, description, rating, id],
        )?;
        Ok(())
    }

    /// Return the currently active session's id (if any).
    pub fn active_session_id(&self) -> Result<Option<i64>> {
        let conn = self.conn.lock();
        let id: Option<i64> = conn
            .query_row(
                "SELECT id FROM sessions WHERE ended_at IS NULL LIMIT 1",
                [],
                |row| row.get(0),
            )
            .ok();
        Ok(id)
    }

    pub fn get_active_session(&self) -> Result<Option<SessionRow>> {
        let conn = self.conn.lock();
        let mut stmt = conn.prepare("SELECT id, title, started_at, ended_at, day, label, description, rating FROM sessions WHERE ended_at IS NULL ORDER BY id DESC LIMIT 1")?;
        let row = stmt.query_row([], |row| {
            Ok(SessionRow {
                id: row.get(0)?,
                title: row.get(1)?,
                started_at: row.get(2)?,
                ended_at: row.get(3)?,
                day: row.get(4)?,
                label: row.get(5)?,
                description: row.get(6)?,
                rating: row.get(7)?,
            })
        }).ok();
        Ok(row)
    }

    /// Record seconds against a session's per-app breakdown.
    pub fn add_session_seconds(&self, session_id: i64, app: &str, seconds: i64) -> Result<()> {
        let conn = self.conn.lock();
        conn.execute(
            "INSERT INTO session_usage(session_id, app, seconds) VALUES(?1, ?2, ?3)
             ON CONFLICT(session_id, app) DO UPDATE SET seconds = seconds + excluded.seconds",
            params![session_id, app, seconds],
        )?;
        Ok(())
    }

    /// Return today's sessions ordered by most recent first, each with per-app breakdown.
    pub fn get_today_sessions(&self) -> Result<Vec<SessionWithBreakdown>> {
        let day = today();
        let conn = self.conn.lock();
        let mut sess_stmt = conn.prepare(
            "SELECT id, title, started_at, ended_at, label, description, rating
             FROM sessions WHERE day = ?1 ORDER BY started_at DESC",
        )?;
        let sessions: Vec<(i64, String, i64, Option<i64>, Option<String>, Option<String>, Option<u8>)> = sess_stmt
            .query_map(params![day], |row| {
                Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?, row.get(4)?, row.get(5)?, row.get(6)?))
            })?
            .collect::<Result<Vec<_>, _>>()?;

        let mut apps_stmt = conn.prepare(
            "SELECT app, seconds FROM session_usage
             WHERE session_id = ?1 ORDER BY seconds DESC",
        )?;

        let now = now_secs();
        let mut out = Vec::with_capacity(sessions.len());
        for (id, title, started_at, ended_at, label, description, rating) in sessions {
            let apps = apps_stmt
                .query_map(params![id], |row| {
                    Ok(SessionAppRow {
                        app: row.get(0)?,
                        seconds: row.get(1)?,
                    })
                })?
                .collect::<Result<Vec<_>, _>>()?;
            let duration = ended_at.unwrap_or(now) - started_at;
            out.push(SessionWithBreakdown {
                id,
                title,
                started_at,
                ended_at,
                duration_seconds: duration.max(0),
                apps,
                label,
                description,
                rating,
            });
        }
        Ok(out)
    }
}

fn now_secs() -> i64 {
    Local::now().timestamp()
}

fn today() -> String {
    Local::now().date_naive().format("%Y-%m-%d").to_string()
}
