use crate::models::image_info::AppSettings;
use std::fs;

fn settings_path() -> std::path::PathBuf {
    let dir = dirs::home_dir().unwrap_or_default().join(".wiphoto");
    let _ = fs::create_dir_all(&dir);
    dir.join("settings.json")
}

/// Load settings from disk
pub fn load_settings() -> AppSettings {
    let path = settings_path();
    if path.exists() {
        if let Ok(content) = fs::read_to_string(&path) {
            if let Ok(settings) = serde_json::from_str::<AppSettings>(&content) {
                return settings;
            }
        }
    }
    AppSettings::default()
}

/// Non-blocking IPC command to load settings from disk
#[tauri::command(rename = "load_settings")]
pub async fn load_settings_cmd() -> AppSettings {
    tauri::async_runtime::spawn_blocking(load_settings)
        .await
        .unwrap_or_default()
}

/// Save settings to disk atomically
pub fn save_settings(settings: AppSettings) -> Result<(), String> {
    let path = settings_path();
    let content =
        serde_json::to_string_pretty(&settings).map_err(|e| format!("Serialize error: {}", e))?;
    let tmp_path = path.with_extension(format!("json.{}.tmp", uuid::Uuid::new_v4()));
    fs::write(&tmp_path, content).map_err(|e| format!("Write error: {}", e))?;
    if let Err(e) = super::export::atomic_replace_file(&tmp_path, &path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("Atomic replace error: {}", e));
    }

    // Ensure cache directory exists
    if !settings.thumbnail_cache_path.trim().is_empty() {
        let _ = fs::create_dir_all(&settings.thumbnail_cache_path);
    }

    Ok(())
}

#[tauri::command(rename = "save_settings")]
pub async fn save_settings_cmd(settings: AppSettings) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || save_settings(settings))
        .await
        .map_err(|e| format!("Task join error: {}", e))?
}

/// Get app version
#[tauri::command]
pub fn get_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Get app info
#[tauri::command]
pub fn get_app_info() -> AppInfo {
    AppInfo {
        version: env!("CARGO_PKG_VERSION").to_string(),
        author: "Widlily Corporation".to_string(),
        email: "widlily.corp@gmail.com".to_string(),
        description: "WiPhoto - Ваш умный менеджер фотографий.".to_string(),
        copyright: "© 2026, Widlily Corporation. Все права защищены.".to_string(),
    }
}

#[derive(serde::Serialize)]
pub struct AppInfo {
    pub version: String,
    pub author: String,
    pub email: String,
    pub description: String,
    pub copyright: String,
}
