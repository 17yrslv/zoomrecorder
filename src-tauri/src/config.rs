use serde::{Deserialize, Serialize};
use std::path::PathBuf;

/// Конфигурация приложения. Файл лежит рядом с exe (портативно);
/// поля zoom/cursor — «прозрачные» для Rust: их читает TS-анализ.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct RecorderConfig {
    /// None — основной монитор
    pub monitor_index: Option<usize>,
    pub fps: u32,
    /// Мбит/с; 0 = авто по разрешению
    pub bitrate_mbps: f64,
    pub output_dir: Option<String>,
    pub zoom: serde_json::Value,
    pub cursor: serde_json::Value,
}

impl Default for RecorderConfig {
    fn default() -> Self {
        Self {
            monitor_index: None,
            fps: 60,
            bitrate_mbps: 0.0,
            output_dir: None,
            zoom: serde_json::json!({
                "enabled": true,
                "trigger": "allClicks",
                "defaultZoom": 1.6,
                "maxZoom": 3.0,
                "profile": "smooth"
            }),
            cursor: serde_json::json!({
                "style": "default",
                "sizeScale": 1.0,
                "smoothing": "default",
                "idleHideMs": 1200
            }),
        }
    }
}

/// config.json рядом с exe; если рядом с exe писать нельзя — в %APPDATA%.
pub fn resolve_config_path() -> PathBuf {
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            let p = dir.join("config.json");
            if p.exists() {
                return p;
            }
            if let Ok(cfg) = serde_json::to_string_pretty(&RecorderConfig::default()) {
                if std::fs::write(&p, cfg).is_ok() {
                    return p;
                }
            }
        }
    }
    let dir = dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("com.zoomrecorder.app");
    let _ = std::fs::create_dir_all(&dir);
    dir.join("config.json")
}

pub fn load_config(path: &PathBuf) -> RecorderConfig {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

/// Папка вывода: из конфига или Видео/ZoomRecorder.
pub fn output_base(cfg: &RecorderConfig) -> PathBuf {
    if let Some(d) = &cfg.output_dir {
        if !d.trim().is_empty() {
            return PathBuf::from(d);
        }
    }
    dirs::video_dir()
        .unwrap_or_else(|| dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")))
        .join("ZoomRecorder")
}
