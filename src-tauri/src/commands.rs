use crate::config;
use crate::session;
use crate::state::{AppState, SessionResult};
use tauri::{AppHandle, Emitter, Manager};

/// Переключение записи (вызывается хоткеем, треем и UI).
#[tauri::command]
pub fn toggle_recording(app: AppHandle) -> String {
    toggle_impl(&app)
}

pub fn toggle_impl(app: &AppHandle) -> String {
    let state = app.state::<AppState>();
    {
        let mut cur = state.current.lock();
        if let Some(sess) = cur.take() {
            // Остановка: хук ввода выключаем сразу, захват финализирует
            // видео на своём потоке и остановится сам.
            crate::input::end_session(&state.shared_input);
            sess.stop
                .store(true, std::sync::atomic::Ordering::SeqCst);
            let result: SessionResult = sess.result();
            drop(cur);
            // pending_render: окно-рендерер заберёт сессию при загрузке,
            // даже если событие прийдёт до готовности слушателя
            *app.state::<AppState>().pending_render.lock() = Some(result.clone());
            let _ = app.emit("recording-stopped", result);
            // Окно-рендерер: там живёт авто-пайплайн (WebCodecs + mediabunny)
            ensure_render_window(app);
            update_tray(
                app,
                "Начать запись (Ctrl+Alt+R)",
                "ZoomRecorder — запись завершена, видео обрабатывается",
            );
            return "idle".into();
        }
    }
    match session::start(app) {
        Ok(s) => {
            let label = format!("{}×{} @{}fps", s.width, s.height, s.fps);
            *state.current.lock() = Some(s);
            update_tray(
                app,
                "Остановить запись (Ctrl+Alt+R)",
                &format!("ZoomRecorder — идёт запись ({label})"),
            );
            "recording".into()
        }
        Err(e) => {
            eprintln!("[zoom-recorder] ошибка старта записи: {e}");
            update_tray(
                app,
                "Начать запись (Ctrl+Alt+R)",
                &format!("ZoomRecorder — ошибка: {e}"),
            );
            format!("error:{e}")
        }
    }
}

fn update_tray(app: &AppHandle, toggle_text: &str, tooltip: &str) {
    app.state::<AppState>().tray_toggle_text(toggle_text);
    if let Some(tray) = app.tray_by_id("main-tray") {
        let _ = tray.set_tooltip(Some(tooltip));
    }
}

/// Скрытое окно, в котором работает авто-рендер после записи.
pub fn ensure_render_window(app: &AppHandle) {
    if app.get_webview_window("main").is_some() {
        return;
    }
    crate::dlog("создаём окно-рендерер");
    match tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
        .title("ZoomRecorder Render")
        .visible(false)
        .skip_taskbar(true)
        .build()
    {
        Ok(_) => crate::dlog("окно-рендерер создано"),
        Err(e) => crate::dlog(&format!("ошибка создания окна-рендерера: {e}")),
    }
}

#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StatusInfo {
    pub state: String,
    pub duration_sec: f64,
    pub frames: u64,
    pub session_id: Option<String>,
    pub session_dir: Option<String>,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
}

#[tauri::command]
pub fn get_status(app: AppHandle) -> StatusInfo {
    let state = app.state::<AppState>();
    let cur = state.current.lock();
    match cur.as_ref() {
        Some(s) => StatusInfo {
            state: "recording".into(),
            duration_sec: s.started.elapsed().as_secs_f64(),
            frames: s
                .frames
                .load(std::sync::atomic::Ordering::Relaxed),
            session_id: Some(s.id.clone()),
            session_dir: Some(s.dir.to_string_lossy().into_owned()),
            width: s.width,
            height: s.height,
            fps: s.fps,
        },
        None => StatusInfo {
            state: "idle".into(),
            duration_sec: 0.0,
            frames: 0,
            session_id: None,
            session_dir: None,
            width: 0,
            height: 0,
            fps: 0,
        },
    }
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub index: usize,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub is_primary: bool,
}

#[tauri::command]
pub fn list_monitors() -> Vec<MonitorInfo> {
    use windows_capture::monitor::Monitor;

    let primary = Monitor::primary().ok();
    match Monitor::enumerate() {
        Ok(monitors) => monitors
            .iter()
            .enumerate()
            .map(|(i, m)| {
                let is_primary = primary
                    .as_ref()
                    .map(|p| p.as_raw_hmonitor() == m.as_raw_hmonitor())
                    .unwrap_or(false);
                MonitorInfo {
                    index: i,
                    name: m.name().unwrap_or_else(|_| format!("Монитор {}", i + 1)),
                    width: m.width().unwrap_or(0),
                    height: m.height().unwrap_or(0),
                    is_primary,
                }
            })
            .collect(),
        Err(_) => vec![],
    }
}

/// Возвращает конфиг как raw JSON (фронтенд сам мерджит дефолты).
#[tauri::command]
pub fn load_config(app: AppHandle) -> serde_json::Value {
    let state = app.state::<AppState>();
    std::fs::read_to_string(&state.config_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .unwrap_or_else(|| serde_json::to_value(config::RecorderConfig::default()).unwrap())
}

#[tauri::command]
pub fn save_config(app: AppHandle, config: serde_json::Value) -> Result<(), String> {
    // Валидация типизированной частью: монитор/fps/битрейт должны быть корректны
    serde_json::from_value::<config::RecorderConfig>(config.clone())
        .map_err(|e| format!("некорректный конфиг: {e}"))?;
    let state = app.state::<AppState>();
    let pretty = serde_json::to_string_pretty(&config).map_err(|e| e.to_string())?;
    std::fs::write(&state.config_path, pretty)
        .map_err(|e| format!("не удалось сохранить конфиг: {e}"))
}

#[tauri::command]
pub fn open_folder(app: AppHandle) -> Result<(), String> {
    open_folder_impl(&app)
}

pub fn open_folder_impl(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let cfg = config::load_config(&state.config_path);
    let target = config::output_base(&cfg);
    std::fs::create_dir_all(&target).ok();
    tauri_plugin_opener::open_path(&target, None::<&str>)
        .map_err(|e| e.to_string())
}

/// Лог из JavaScript (диагностика пайплайна в скрытом окне).
#[tauri::command]
pub fn js_log(message: String) {
    let clean: String = message.chars().filter(|c| *c != '\n' && *c != '\r').collect();
    crate::dlog(&format!("[js] {clean}"));
}

/// Рендер завершён: обновляем трей и подсказку.
#[tauri::command]
pub fn render_done(app: AppHandle, output_path: String) {
    let clean = output_path.replace(['\r', '\n'], " ");
    update_tray(
        &app,
        "Начать запись (Ctrl+Alt+R)",
        &format!("ZoomRecorder — видео готово: {clean}"),
    );
    crate::dlog(&format!("рендер завершён: {clean}"));
}

/// Забирает ожидающую рендера сессию (вызывается окном-рендерером при загрузке).
#[tauri::command]
pub fn take_pending_render(app: AppHandle) -> Option<SessionResult> {
    app.state::<AppState>().pending_render.lock().take()
}

/// Окно-рендерер готово сообщить, что живо (диагностика).
#[tauri::command]
pub fn render_window_ready(app: AppHandle) {
    let _ = app;
}

#[tauri::command]
pub fn show_settings(app: AppHandle) {
    crate::ensure_settings_window(&app);
}

/// Потолок одного бинарного чтения: фронтенд читает чанками по 4 МиБ,
/// большего запроса быть не должно (защита от исчерпания памяти).
const MAX_READ_CHUNK: u32 = 64 << 20;

/// Пути от вебвью допустимы только внутри папки вывода из конфига
/// (там живут sessions/<id>/*) — иначе файловые IPC превращаются
/// в произвольное чтение/запись диска при компрометации вебвью.
/// Сравнение после canonicalize: на Windows обе стороны в форме \\?\C:\...
fn resolve_within_output(app: &AppHandle, path: &str) -> Result<std::path::PathBuf, String> {
    let state = app.state::<AppState>();
    let cfg = config::load_config(&state.config_path);
    let base = config::output_base(&cfg);
    let base = std::fs::canonicalize(&base)
        .map_err(|e| format!("папка вывода недоступна ({}): {e}", base.display()))?;

    let target = std::path::PathBuf::from(path);
    // final.mp4 может ещё не существовать — канонизируем существующего родителя
    let (parent, name) = match (target.parent(), target.file_name()) {
        (Some(p), Some(n)) if !p.as_os_str().is_empty() => (p.to_path_buf(), Some(n.to_owned())),
        _ => (target.clone(), None),
    };
    let parent =
        std::fs::canonicalize(parent).map_err(|e| format!("путь недоступен: {path}: {e}"))?;
    let resolved = match name {
        Some(n) => parent.join(n),
        None => parent,
    };
    if !resolved.starts_with(&base) {
        return Err("путь вне папки вывода".into());
    }
    Ok(resolved)
}

/// Чтение текстового файла сессии (events.jsonl, geometry.json).
#[tauri::command]
pub fn read_text_file(app: AppHandle, path: String) -> Result<String, String> {
    let path = resolve_within_output(&app, &path)?;
    std::fs::read_to_string(&path)
        .map_err(|e| format!("не удалось прочитать {}: {e}", path.display()))
}

/// Размер файла в байтах (для CustomSource mediabunny).
#[tauri::command]
pub fn get_file_size(app: AppHandle, path: String) -> Result<u64, String> {
    use std::io::Seek;
    let path = resolve_within_output(&app, &path)?;
    let mut file = std::fs::File::open(&path)
        .map_err(|e| format!("не удалось открыть {}: {e}", path.display()))?;
    let len = file.seek(std::io::SeekFrom::End(0)).map_err(|e| e.to_string())?;
    Ok(len)
}

/// Чтение диапазона байтов файла — бинарный ответ (для CustomSource mediabunny).
#[tauri::command]
pub fn read_range(
    app: AppHandle,
    path: String,
    start: u64,
    len: u32,
) -> Result<tauri::ipc::Response, String> {
    use std::io::{Read, Seek};
    if len > MAX_READ_CHUNK {
        return Err(format!("диапазон {len} байт больше лимита {MAX_READ_CHUNK}"));
    }
    let path = resolve_within_output(&app, &path)?;
    let mut file = std::fs::File::open(&path)
        .map_err(|e| format!("не удалось открыть {}: {e}", path.display()))?;
    file.seek(std::io::SeekFrom::Start(start))
        .map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; len as usize];
    file.read_exact(&mut buf).map_err(|e| e.to_string())?;
    Ok(tauri::ipc::Response::new(buf))
}

/// Сырая запись чанка рендера, формат: [u64 position LE][u16 pathLen][path][data].
#[tauri::command]
pub fn write_render_chunk(app: AppHandle, request: tauri::ipc::Request) -> Result<(), String> {
    use std::io::{Seek, Write};
    let raw = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.as_slice(),
        _ => return Err("ожидается raw-тело запроса".into()),
    };
    if raw.len() < 10 {
        return Err("короткий чанк".into());
    }
    let position = u64::from_le_bytes(raw[0..8].try_into().unwrap());
    let path_len = u16::from_le_bytes(raw[8..10].try_into().unwrap()) as usize;
    if raw.len() < 10 + path_len {
        return Err("короткий путь в чанке".into());
    }
    let raw_path = String::from_utf8(raw[10..10 + path_len].to_vec()).map_err(|e| e.to_string())?;
    let path = resolve_within_output(&app, &raw_path)?;
    let data = &raw[10 + path_len..];
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(&path)
        .map_err(|e| format!("не удалось открыть {}: {e}", path.display()))?;
    file.seek(std::io::SeekFrom::Start(position))
        .map_err(|e| e.to_string())?;
    file.write_all(data).map_err(|e| e.to_string())
}

/// Финализация рендера: final.mp4 из папки сессии → папка вывода/<id>.mp4.
#[tauri::command]
pub fn finish_render(app: AppHandle, session_dir: String) -> Result<String, String> {
    let state = app.state::<AppState>();
    let cfg = config::load_config(&state.config_path);
    let base = config::output_base(&cfg);

    let dir = resolve_within_output(&app, &session_dir)?;
    let src = dir.join("final.mp4");
    let id = dir
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "session".into());

    std::fs::create_dir_all(&base).ok();
    let dst = base.join(format!("ZoomRecorder_{id}.mp4"));
    std::fs::copy(&src, &dst).map_err(|e| format!("не удалось скопировать видео: {e}"))?;
    Ok(dst.to_string_lossy().into_owned())
}

