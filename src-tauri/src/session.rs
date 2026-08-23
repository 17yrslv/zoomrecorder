use crate::capture::{self, SessionFlags};
use crate::config;
use crate::input::{self, GeomParams};
use crate::state::{AppState, SessionHandle};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64};
use std::sync::Arc;
use std::time::Instant;
use tauri::{AppHandle, Manager};
use windows_capture::monitor::Monitor;

/// Запускает новую сессию записи: папка, метаданные геометрии,
/// запись событий ввода, захват + кодирование видео.
pub fn start(app: &AppHandle) -> Result<SessionHandle, String> {
    let state = app.state::<AppState>();
    let cfg = config::load_config(&state.config_path);

    let monitor = match cfg.monitor_index {
        Some(i) => Monitor::from_index(i).map_err(|e| format!("монитор #{i} не найден: {e}"))?,
        None => Monitor::primary().map_err(|e| format!("основной монитор не найден: {e}"))?,
    };
    let width = monitor.width().map_err(|e| format!("не удалось получить размер монитора: {e}"))?;
    let height = monitor.height().map_err(|e| format!("не удалось получить размер монитора: {e}"))?;
    let (origin_x, origin_y, logical_w, logical_h, dpi_scale) =
        monitor_geometry(monitor.as_raw_hmonitor(), width, height);

    let base = config::output_base(&cfg);
    let id = chrono::Local::now().format("%Y-%m-%d_%H-%M-%S").to_string();
    let dir = base.join("sessions").join(&id);
    std::fs::create_dir_all(&dir).map_err(|e| format!("не удалось создать папку сессии: {e}"))?;

    let source_video = dir.join("source.mp4");
    let events_file = dir.join("events.jsonl");
    let geometry_file = dir.join("geometry.json");

    let geometry_json = serde_json::json!({
        "monitorIndex": cfg.monitor_index.unwrap_or(0),
        "physicalWidth": width,
        "physicalHeight": height,
        "logicalOriginX": origin_x,
        "logicalOriginY": origin_y,
        "logicalWidth": logical_w,
        "logicalHeight": logical_h,
        "dpiScale": dpi_scale,
        "frameRate": cfg.fps,
        "cursorHiddenInSource": true,
    });
    std::fs::write(
        &geometry_file,
        serde_json::to_vec_pretty(&geometry_json).map_err(|e| e.to_string())?,
    )
    .map_err(|e| format!("не удалось записать geometry.json: {e}"))?;

    let fps = cfg.fps;
    let bitrate = auto_bitrate(width, height, fps, cfg.bitrate_mbps);

    // События ввода: активируем запись в существующем хук-потоке
    let (tx, rx) = std::sync::mpsc::sync_channel(8192);
    input::begin_session(
        &state.shared_input,
        tx,
        GeomParams {
            origin_x,
            origin_y,
            logical_w,
            logical_h,
        },
    );
    input::spawn_writer(rx, events_file.clone(), state.shared_input.active.clone());

    // Захват + кодирование на отдельном потоке
    let stop = Arc::new(AtomicBool::new(false));
    let frames = Arc::new(AtomicU64::new(0));
    let first_frame_qpc = Arc::new(AtomicI64::new(0));
    let flags = SessionFlags {
        stop: stop.clone(),
        frames: frames.clone(),
        first_frame_qpc: first_frame_qpc.clone(),
        width,
        height,
        fps,
        bitrate,
        video_path: source_video.to_string_lossy().into_owned(),
    };
    capture::start_capture(flags, monitor)?;

    Ok(SessionHandle {
        id,
        dir,
        source_video,
        events_file,
        geometry_file,
        stop,
        frames,
        first_frame_qpc,
        shared_input: state.shared_input.clone(),
        started: Instant::now(),
        width,
        height,
        fps,
        monitor_index: cfg.monitor_index.unwrap_or(0),
    })
}

/// Логический прямоугольник монитора и DPI (GetMonitorInfoW).
/// Логические координаты совпадают с системой координат rdev-хука.
fn monitor_geometry(hmon: *mut core::ffi::c_void, phys_w: u32, phys_h: u32) -> (f64, f64, f64, f64, f64) {
    use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, HMONITOR, MONITORINFO};

    unsafe {
        let mut mi = MONITORINFO::default();
        mi.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        let h = HMONITOR(hmon as _);
        if GetMonitorInfoW(h, &mut mi).as_bool() {
            let r = mi.rcMonitor;
            let logical_w = (r.right - r.left) as f64;
            let logical_h = (r.bottom - r.top) as f64;
            let dpi = if logical_w > 0.0 {
                phys_w as f64 / logical_w
            } else {
                1.0
            };
            (r.left as f64, r.top as f64, logical_w, logical_h, dpi)
        } else {
            (0.0, 0.0, phys_w as f64, phys_h as f64, 1.0)
        }
    }
}

/// 0 в конфиге = авто: ~0.2 бита на пиксель-кадр, с зажимом 8–60 Мбит/с.
fn auto_bitrate(w: u32, h: u32, fps: u32, configured: f64) -> u32 {
    if configured > 0.0 {
        return (configured * 1_000_000.0) as u32;
    }
    let auto = w as f64 * h as f64 * fps as f64 * 0.2;
    auto.clamp(8_000_000.0, 60_000_000.0) as u32
}
