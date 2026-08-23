use crate::input::InputShared;
use parking_lot::Mutex;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Instant;
use tauri::menu::MenuItem;

/// Активная сессия записи. Остановка выставляет `stop`,
/// после чего поток захвата финализирует видео и завершается сам.
pub struct SessionHandle {
    pub id: String,
    pub dir: PathBuf,
    pub source_video: PathBuf,
    pub events_file: PathBuf,
    pub geometry_file: PathBuf,
    pub stop: Arc<AtomicBool>,
    pub frames: Arc<AtomicU64>,
    /// QPC первого кадра видео (заполняет поток захвата).
    pub first_frame_qpc: Arc<AtomicI64>,
    /// Общее состояние хука ввода (для чтения start_qpc).
    pub shared_input: Arc<InputShared>,
    pub started: Instant,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub monitor_index: usize,
}

/// Payload события `recording-stopped`, по которому фронтенд запускает
/// анализ и авто-рендер финального видео.
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SessionResult {
    pub session_id: String,
    pub session_dir: String,
    pub source_video: String,
    pub events_file: String,
    pub geometry_file: String,
    pub duration_sec: f64,
    pub frames_recorded: u64,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub monitor_index: usize,
    /// Смещение часов событий относительно видео (сек): видео начинается
    /// на столько позже событий. Анализ вычитает его из t событий.
    pub video_clock_offset_sec: f64,
}

impl SessionHandle {
    pub fn result(&self) -> SessionResult {
        let first = self.first_frame_qpc.load(Ordering::SeqCst);
        let input_start = self.shared_input.start_qpc.load(Ordering::SeqCst);
        let offset = if first > 0 && input_start > 0 && first > input_start {
            (first - input_start) as f64 / 10_000_000.0
        } else {
            0.0
        };
        SessionResult {
            session_id: self.id.clone(),
            session_dir: self.dir.to_string_lossy().into_owned(),
            source_video: self.source_video.to_string_lossy().into_owned(),
            events_file: self.events_file.to_string_lossy().into_owned(),
            geometry_file: self.geometry_file.to_string_lossy().into_owned(),
            duration_sec: self.started.elapsed().as_secs_f64(),
            frames_recorded: self.frames.load(Ordering::Relaxed),
            width: self.width,
            height: self.height,
            fps: self.fps,
            monitor_index: self.monitor_index,
            video_clock_offset_sec: offset,
        }
    }
}

pub struct AppState {
    pub current: Mutex<Option<SessionHandle>>,
    pub shared_input: Arc<InputShared>,
    pub config_path: PathBuf,
    tray_toggle: Mutex<Option<MenuItem<tauri::Wry>>>,
    /// Сессия, ожидающая авто-рендера: окно-рендерер забирает её при загрузке
    /// (событие recording-stopped может прийти до готовности слушателя).
    pub pending_render: Mutex<Option<SessionResult>>,
}

impl AppState {
    pub fn new(config_path: PathBuf, shared_input: Arc<InputShared>) -> Self {
        Self {
            current: Mutex::new(None),
            shared_input,
            config_path,
            tray_toggle: Mutex::new(None),
            pending_render: Mutex::new(None),
        }
    }

    pub fn set_tray_toggle(&self, item: MenuItem<tauri::Wry>) {
        *self.tray_toggle.lock() = Some(item);
    }

    pub fn tray_toggle_text(&self, text: &str) {
        if let Some(item) = self.tray_toggle.lock().as_ref() {
            let _ = item.set_text(text);
        }
    }
}
