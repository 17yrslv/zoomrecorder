mod capture;
mod commands;
mod config;
mod input;
mod session;
mod state;

use global_hotkey::{
    hotkey::{Code, HotKey, Modifiers},
    GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState,
};
use tauri::{
    menu::{MenuBuilder, MenuItem, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager,
};

/// Создаёт (или показывает) окно настроек. Все окна создаются по требованию:
/// приложение живёт в трее и не показывает окно при запуске.
pub fn ensure_settings_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("settings") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        return;
    }
    let _ = tauri::WebviewWindowBuilder::new(app, "settings", tauri::WebviewUrl::default())
        .title("ZoomRecorder")
        .inner_size(640.0, 780.0)
        .min_inner_size(540.0, 640.0)
        .resizable(true)
        .center()
        .build();
}

/// Простой файл-лог рядом с exe для диагностики (лог пишется в zoom-recorder.log).
pub fn dlog(msg: &str) {
    use std::io::Write;
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(dir.join("zoom-recorder.log"))
            {
                let ts = chrono::Local::now().format("%H:%M:%S%.3f");
                let _ = writeln!(f, "[{ts}] {msg}");
            }
        }
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            commands::toggle_recording,
            commands::get_status,
            commands::list_monitors,
            commands::load_config,
            commands::save_config,
            commands::open_folder,
            commands::show_settings,
            commands::read_text_file,
            commands::get_file_size,
            commands::read_range,
            commands::write_render_chunk,
            commands::finish_render,
            commands::take_pending_render,
            commands::js_log,
            commands::render_done
        ])
        .setup(|app| {
            // Координаты хуков ввода и геометрия захвата должны быть в одних
            // физических пикселях — форсируем per-monitor DPI awareness.
            unsafe {
                use windows::Win32::UI::HiDpi::{
                    SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
                };
                let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            }

            let config_path = config::resolve_config_path();
            let shared_input = input::start_hook();
            app.manage(state::AppState::new(config_path, shared_input));

            // --- Иконка в трее ---
            let toggle: MenuItem<tauri::Wry> =
                MenuItemBuilder::with_id("toggle", "Начать запись (Ctrl+Alt+R)").build(app)?;
            let settings: MenuItem<tauri::Wry> =
                MenuItemBuilder::with_id("settings", "Настройки").build(app)?;
            let folder: MenuItem<tauri::Wry> =
                MenuItemBuilder::with_id("folder", "Открыть папку записей").build(app)?;
            let quit: MenuItem<tauri::Wry> = MenuItemBuilder::with_id("quit", "Выход").build(app)?;

            let menu = MenuBuilder::new(app)
                .item(&toggle)
                .item(&settings)
                .item(&folder)
                .separator()
                .item(&quit)
                .build()?;

            TrayIconBuilder::with_id("main-tray")
                .icon(app.default_window_icon().unwrap().clone())
                .tooltip("ZoomRecorder")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "toggle" => {
                        commands::toggle_impl(app);
                    }
                    "settings" => {
                        ensure_settings_window(app);
                    }
                    "folder" => {
                        let _ = commands::open_folder_impl(app);
                    }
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
                        ensure_settings_window(tray.app_handle());
                    }
                })
                .build(app)?;

            app.state::<state::AppState>().set_tray_toggle(toggle);

            // --- Глобальная горячая клавиша Ctrl+Alt+R ---
            let manager = GlobalHotKeyManager::new()?;
            let hotkey = HotKey::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyR);
            manager.register(hotkey)?;
            // Менеджер содержит HWND (не Send) и должен жить весь сеанс —
            // сознательно оставляем его в памяти до завершения процесса.
            std::mem::forget(manager);

            let hotkey_app = app.handle().clone();
            std::thread::spawn(move || loop {
                if let Ok(ev) = GlobalHotKeyEvent::receiver().recv() {
                    if ev.state() == HotKeyState::Pressed {
                        commands::toggle_impl(&hotkey_app);
                    }
                }
            });

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
