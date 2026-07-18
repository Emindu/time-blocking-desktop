use std::sync::Arc;
use serde::{Deserialize, Serialize};
use reqwest::Client;
use anyhow::{anyhow, Result};
use url::Url;

use crate::storage::Storage;

const CLIENT_ID: &str = env!("GCAL_CLIENT_ID");
const CLIENT_SECRET: &str = env!("GCAL_CLIENT_SECRET");
const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";

#[derive(Serialize, Deserialize, Debug)]
pub struct TokenResponse {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_in: i64,
    pub scope: String,
    pub token_type: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct GCalEvent {
    pub id: String,
    pub summary: String,
    pub html_link: Option<String>,
    pub start_time: i64, // Unix timestamp in seconds
    pub end_time: i64,
}

#[derive(Clone)]
pub struct GoogleCalClient {
    storage: Arc<Storage>,
    http: Client,
}

impl GoogleCalClient {
    pub fn new(storage: Arc<Storage>) -> Self {
        Self {
            storage,
            http: Client::new(),
        }
    }

    pub fn is_connected(&self) -> bool {
        self.storage.get_kv("gcal_refresh_token").unwrap_or(None).is_some()
    }

    pub fn disconnect(&self) -> Result<()> {
        self.storage.set_kv("gcal_refresh_token", "")?;
        self.storage.set_kv("gcal_access_token", "")?;
        Ok(())
    }

    pub async fn start_oauth_flow(&self) -> Result<()> {
        let port = 3456;
        let redirect_uri = format!("http://127.0.0.1:{}", port);
        
        let mut auth_url = Url::parse("https://accounts.google.com/o/oauth2/v2/auth")?;
        auth_url.query_pairs_mut()
            .append_pair("client_id", CLIENT_ID)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("response_type", "code")
            .append_pair("scope", "https://www.googleapis.com/auth/calendar.events")
            .append_pair("access_type", "offline")
            .append_pair("prompt", "consent");
            
        let url_str = auth_url.to_string();
        
        // Open browser using tauri_plugin_opener if available, or opener crate
        opener::open(&url_str).map_err(|e| anyhow!("Failed to open browser: {}", e))?;

        let server = tiny_http::Server::http(format!("127.0.0.1:{}", port))
            .map_err(|e| anyhow!("Failed to start local server: {}", e))?;
            
        let timeout = std::time::Duration::from_secs(120);
        let start = std::time::Instant::now();
        
        loop {
            if start.elapsed() > timeout {
                return Err(anyhow::anyhow!("Authentication timed out"));
            }
            if let Ok(Some(request)) = server.recv_timeout(std::time::Duration::from_millis(500)) {
                let url = format!("http://127.0.0.1:3456{}", request.url());
                if let Ok(parsed_url) = Url::parse(&url) {
                    let code = parsed_url.query_pairs().find(|(k, _)| k == "code").map(|(_, v)| v.into_owned());
                    let error = parsed_url.query_pairs().find(|(k, _)| k == "error").map(|(_, v)| v.into_owned());
                    
                    if let Some(err_msg) = error {
                        let response = tiny_http::Response::from_string("Authentication failed. You can close this tab.")
                            .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/html"[..]).unwrap());
                        let _ = request.respond(response);
                        return Err(anyhow::anyhow!("Google OAuth error: {}", err_msg));
                    }
                    
                    if let Some(code) = code {
                        let response = tiny_http::Response::from_string("Authentication successful! You can close this tab and return to Time Guardian.")
                            .with_header(tiny_http::Header::from_bytes(&b"Content-Type"[..], &b"text/html"[..]).unwrap());
                        let _ = request.respond(response);
                        
                        self.exchange_code(&code, &redirect_uri).await?;
                        break;
                    }
                }
                
                let _ = request.respond(tiny_http::Response::from_string("Not Found").with_status_code(404));
            }
        }
        
        Ok(())
    }
    
    async fn exchange_code(&self, code: &str, redirect_uri: &str) -> Result<()> {
        let params = [
            ("client_id", CLIENT_ID),
            ("client_secret", CLIENT_SECRET),
            ("code", code),
            ("grant_type", "authorization_code"),
            ("redirect_uri", redirect_uri),
        ];
        
        let res = self.http.post(TOKEN_URL).form(&params).send().await?;
        let token_resp: TokenResponse = res.json().await?;
        
        self.storage.set_kv("gcal_access_token", &token_resp.access_token)?;
        if let Some(rt) = token_resp.refresh_token {
            self.storage.set_kv("gcal_refresh_token", &rt)?;
        }
        
        let expires_at = chrono::Utc::now().timestamp() + token_resp.expires_in - 60;
        self.storage.set_kv("gcal_expires_at", &expires_at.to_string())?;
        
        Ok(())
    }
    
    pub async fn refresh_access_token_if_needed(&self) -> Result<String> {
        let access_token = self.storage.get_kv("gcal_access_token")?.unwrap_or_default();
        let expires_at = self.storage.get_kv("gcal_expires_at")?.unwrap_or_default().parse::<i64>().unwrap_or(0);
        let refresh_token = self.storage.get_kv("gcal_refresh_token")?.unwrap_or_default();
        
        if refresh_token.is_empty() {
            return Err(anyhow!("Not connected to Google Calendar"));
        }
        
        if chrono::Utc::now().timestamp() > expires_at {
            let params = [
                ("client_id", CLIENT_ID),
                ("client_secret", CLIENT_SECRET),
                ("refresh_token", &refresh_token),
                ("grant_type", "refresh_token"),
            ];
            
            let res = self.http.post(TOKEN_URL).form(&params).send().await?;
            let token_resp: TokenResponse = res.json().await?;
            
            self.storage.set_kv("gcal_access_token", &token_resp.access_token)?;
            let new_expires_at = chrono::Utc::now().timestamp() + token_resp.expires_in - 60;
            self.storage.set_kv("gcal_expires_at", &new_expires_at.to_string())?;
            
            Ok(token_resp.access_token)
        } else {
            Ok(access_token)
        }
    }

    pub async fn add_event(&self, title: &str, start_sec: i64, end_sec: i64) -> Result<()> {
        if !self.is_connected() {
            return Ok(());
        }
        
        let token = self.refresh_access_token_if_needed().await?;
        
        let start_time = chrono::DateTime::from_timestamp(start_sec, 0).unwrap_or_default().to_rfc3339();
        let end_time = chrono::DateTime::from_timestamp(end_sec, 0).unwrap_or_default().to_rfc3339();
        
        let payload = serde_json::json!({
            "summary": format!("Focus: {}", title),
            "start": { "dateTime": start_time },
            "end": { "dateTime": end_time }
        });
        
        let url = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
        let res = self.http.post(url)
            .bearer_auth(token)
            .json(&payload)
            .send()
            .await?;
            
        if !res.status().is_success() {
            return Err(anyhow!("Failed to add event: {}", res.text().await?));
        }
        Ok(())
    }

    pub async fn get_today_events(&self) -> Result<Vec<GCalEvent>> {
        if !self.is_connected() {
            return Ok(vec![]);
        }
        
        let token = self.refresh_access_token_if_needed().await?;
        
        let now = chrono::Utc::now();
        let start_of_day = now.date_naive().and_hms_opt(0, 0, 0).unwrap().and_utc().to_rfc3339();
        let end_of_day = now.date_naive().and_hms_opt(23, 59, 59).unwrap().and_utc().to_rfc3339();
        
        let url = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
        let res = self.http.get(url)
            .bearer_auth(token)
            .query(&[
                ("timeMin", &start_of_day),
                ("timeMax", &end_of_day),
                ("singleEvents", &"true".to_string()),
                ("orderBy", &"startTime".to_string()),
            ])
            .send()
            .await?;
            
        if !res.status().is_success() {
            return Err(anyhow!("Failed to fetch events: {}", res.text().await?));
        }
        
        let json: serde_json::Value = res.json().await?;
        let mut events = Vec::new();
        
        if let Some(items) = json.get("items").and_then(|i| i.as_array()) {
            for item in items {
                let id = item.get("id").and_then(|i| i.as_str()).unwrap_or_default().to_string();
                let summary = item.get("summary").and_then(|s| s.as_str()).unwrap_or("Untitled Event").to_string();
                
                if summary.starts_with("Focus: ") {
                    continue;
                }

                let html_link = item.get("htmlLink").and_then(|l| l.as_str()).map(|s| s.to_string());
                
                let start_time = item.get("start").and_then(|s| s.get("dateTime").or_else(|| s.get("date"))).and_then(|d| d.as_str())
                    .and_then(|d| chrono::DateTime::parse_from_rfc3339(d).ok())
                    .map(|d| d.timestamp())
                    .unwrap_or(0);
                    
                let end_time = item.get("end").and_then(|e| e.get("dateTime").or_else(|| e.get("date"))).and_then(|d| d.as_str())
                    .and_then(|d| chrono::DateTime::parse_from_rfc3339(d).ok())
                    .map(|d| d.timestamp())
                    .unwrap_or(0);
                    
                events.push(GCalEvent {
                    id, summary, html_link, start_time, end_time
                });
            }
        }
        
        Ok(events)
    }

    pub async fn get_weekly_events(&self) -> Result<Vec<GCalEvent>> {
        if !self.is_connected() {
            return Ok(vec![]);
        }
        
        let token = self.refresh_access_token_if_needed().await?;
        
        let now = chrono::Utc::now();
        let today = now.date_naive();
        use chrono::Datelike;
        let monday = today - chrono::Duration::days(today.weekday().num_days_from_monday() as i64);
        let sunday = monday + chrono::Duration::days(6);
        
        let start_of_week = monday.and_hms_opt(0, 0, 0).unwrap().and_utc().to_rfc3339();
        let end_of_week = sunday.and_hms_opt(23, 59, 59).unwrap().and_utc().to_rfc3339();
        
        let url = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
        let res = self.http.get(url)
            .bearer_auth(token)
            .query(&[
                ("timeMin", &start_of_week),
                ("timeMax", &end_of_week),
                ("singleEvents", &"true".to_string()),
                ("orderBy", &"startTime".to_string()),
            ])
            .send()
            .await?;
            
        if !res.status().is_success() {
            return Err(anyhow!("Failed to fetch events: {}", res.text().await?));
        }
        
        let json: serde_json::Value = res.json().await?;
        let mut events = Vec::new();
        
        if let Some(items) = json.get("items").and_then(|i| i.as_array()) {
            for item in items {
                let id = item.get("id").and_then(|i| i.as_str()).unwrap_or_default().to_string();
                let summary = item.get("summary").and_then(|s| s.as_str()).unwrap_or("Untitled Event").to_string();
                
                if summary.starts_with("Focus: ") {
                    continue;
                }

                let html_link = item.get("htmlLink").and_then(|l| l.as_str()).map(|s| s.to_string());
                
                let start_time = item.get("start").and_then(|s| s.get("dateTime").or_else(|| s.get("date"))).and_then(|d| d.as_str())
                    .and_then(|d| chrono::DateTime::parse_from_rfc3339(d).ok())
                    .map(|d| d.timestamp())
                    .unwrap_or(0);
                    
                let end_time = item.get("end").and_then(|e| e.get("dateTime").or_else(|| e.get("date"))).and_then(|d| d.as_str())
                    .and_then(|d| chrono::DateTime::parse_from_rfc3339(d).ok())
                    .map(|d| d.timestamp())
                    .unwrap_or(0);
                    
                events.push(GCalEvent {
                    id, summary, html_link, start_time, end_time
                });
            }
        }
        
        Ok(events)
    }
}
