use parking_lot::Mutex;
use rdev::{listen, Button, Event, EventType, Key};
use serde::Serialize;
use std::cell::RefCell;
use std::collections::HashSet;
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, TrySendError};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Геометрия захвата в логических пикселях рабочего стола —
/// для нормализации координат курсора в u,v ∈ [0,1].
pub struct GeomParams {
    pub origin_x: f64,
    pub origin_y: f64,
    pub logical_w: f64,
    pub logical_h: f64,
}

/// Одно событие ввода в events.jsonl. t — секунды от начала записи,
/// x/y — нормализованные координаты относительно записываемого монитора.
#[derive(Serialize, Clone, Debug)]
#[serde(tag = "type")]
pub enum InputEvent {
    #[serde(rename = "pointerMove")]
    PointerMove {
        t: f64,
        x: f64,
        y: f64,
        #[serde(rename = "out")]
        out: bool,
    },
    #[serde(rename = "mouseDown")]
    MouseDown {
        t: f64,
        button: String,
        x: f64,
        y: f64,
        modifiers: Vec<&'static str>,
    },
    #[serde(rename = "mouseUp")]
    MouseUp {
        t: f64,
        button: String,
        x: f64,
        y: f64,
    },
    #[serde(rename = "wheel")]
    Wheel {
        t: f64,
        #[serde(rename = "deltaY")]
        delta_y: i64,
        x: f64,
        y: f64,
    },
    #[serde(rename = "keyDown")]
    KeyDown {
        t: f64,
        #[serde(rename = "keyClass")]
        key_class: &'static str,
        modifiers: Vec<&'static str>,
    },
}

/// Состояние, общее для хук-потока и сессий записи.
pub struct InputShared {
    pub active: Arc<AtomicBool>,
    start: Mutex<Option<Instant>>,
    /// t0 событий в QPC-тиках 100нс — тот же масштаб, что у таймстампов
    /// кадров WGC. Разница first_frame_qpc − start_qpc = смещение часов
    /// событий относительно видеопотока (компенсируется при анализе).
    pub start_qpc: AtomicI64,
    geom: Mutex<Option<Arc<GeomParams>>>,
    tx: Mutex<Option<SyncSender<InputEvent>>>,
}

/// QPC-время в единицах 100 нс (тот же масштаб, что TimeSpan кадров WGC).
pub fn qpc_ticks_100ns() -> i64 {
    use std::sync::OnceLock;
    use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
    static FREQ: OnceLock<i128> = OnceLock::new();
    unsafe {
        let freq = *FREQ.get_or_init(|| {
            let mut f = 0i64;
            QueryPerformanceFrequency(&mut f);
            f as i128
        });
        let mut now = 0i64;
        QueryPerformanceCounter(&mut now);
        ((now as i128 * 10_000_000) / freq) as i64
    }
}

/// Запускает глобальный хук мыши/клавиатуры на выделенный поток.
/// Поток живёт весь сеанс приложения; запись включается/выключается
/// флагом active, чтобы не переустанавливать системный хук.
pub fn start_hook() -> Arc<InputShared> {
    let shared = Arc::new(InputShared {
        active: Arc::new(AtomicBool::new(false)),
        start: Mutex::new(None),
        start_qpc: AtomicI64::new(0),
        geom: Mutex::new(None),
        tx: Mutex::new(None),
    });
    let s = shared.clone();
    let _ = std::thread::Builder::new()
        .name("input-hook".into())
        .spawn(move || {
            crate::dlog("input hook thread started");
            // listen() блокирует поток до конца процесса — это ожидаемо
            let res = listen(move |e: Event| on_event(&s, e));
            crate::dlog(&format!("input hook exited: {res:?}"));
        });
    shared
}

/// Активирует запись событий: подменяет канал и геометрию, фиксирует t0.
pub fn begin_session(shared: &Arc<InputShared>, tx: SyncSender<InputEvent>, geom: GeomParams) {
    *shared.geom.lock() = Some(Arc::new(geom));
    *shared.tx.lock() = Some(tx);
    *shared.start.lock() = Some(Instant::now());
    shared.start_qpc.store(qpc_ticks_100ns(), Ordering::SeqCst);
    shared.active.store(true, Ordering::SeqCst);
    crate::dlog("input session begin");
}

/// Деактивирует запись событий. Writer завершится на следующем flush-таймауте.
pub fn end_session(shared: &Arc<InputShared>) {
    shared.active.store(false, Ordering::SeqCst);
    *shared.tx.lock() = None;
}

/// Поток записи событий в events.jsonl. Периодический flush;
/// завершение — когда active стал false (или канал закрыт).
pub fn spawn_writer(rx: Receiver<InputEvent>, path: PathBuf, active: Arc<AtomicBool>) {
    let _ = std::thread::Builder::new()
        .name("events-writer".into())
        .spawn(move || {
            let Ok(file) = std::fs::File::create(&path) else {
                eprintln!("[zoom-recorder] не удалось создать {}", path.display());
                return;
            };
            let mut w = BufWriter::with_capacity(1 << 20, file);
            let mut written = 0usize;
            loop {
                match rx.recv_timeout(Duration::from_millis(150)) {
                    Ok(ev) => {
                        if let Ok(line) = serde_json::to_string(&ev) {
                            let _ = w.write_all(line.as_bytes());
                            let _ = w.write_all(b"\n");
                            written += 1;
                        }
                    }
                    Err(RecvTimeoutError::Timeout) => {
                        let _ = w.flush();
                        if !active.load(Ordering::Relaxed) {
                            break;
                        }
                    }
                    Err(RecvTimeoutError::Disconnected) => break,
                }
            }
            let _ = w.flush();
            crate::dlog(&format!("events writer done: {written} строк"));
        });
}

fn on_event(shared: &Arc<InputShared>, e: Event) {
    thread_local! {
        static MODS: RefCell<HashSet<Key>> = RefCell::new(HashSet::new());
        static LAST_POS: RefCell<(f64, f64)> = const { RefCell::new((0.0, 0.0)) };
    }
    if !shared.active.load(Ordering::Relaxed) {
        // модификаторы отслеживаем всегда, чтобы к старту записи состояние было верным
        if let EventType::KeyPress(k) = &e.event_type {
            MODS.with(|m| m.borrow_mut().insert(*k));
        } else if let EventType::KeyRelease(k) = &e.event_type {
            MODS.with(|m| m.borrow_mut().remove(k));
        }
        return;
    }
    match e.event_type {
        EventType::MouseMove { x, y } => {
            LAST_POS.with(|p| *p.borrow_mut() = (x, y));
            let t = now(shared);
            let (nx, ny, out) = normalize(shared, x, y);
            send(shared, InputEvent::PointerMove { t, x: nx, y: ny, out });
        }
        EventType::ButtonPress(b) => {
            let (x, y) = LAST_POS.with(|p| *p.borrow());
            let t = now(shared);
            let (nx, ny, _) = normalize(shared, x, y);
            let modifiers = MODS.with(|m| modifiers_of(&m.borrow()));
            send(shared, InputEvent::MouseDown {
                t,
                button: button_name(b),
                x: nx,
                y: ny,
                modifiers,
            });
        }
        EventType::ButtonRelease(b) => {
            let (x, y) = LAST_POS.with(|p| *p.borrow());
            let t = now(shared);
            let (nx, ny, _) = normalize(shared, x, y);
            send(shared, InputEvent::MouseUp { t, button: button_name(b), x: nx, y: ny });
        }
        EventType::Wheel { delta_y, .. } => {
            let (x, y) = LAST_POS.with(|p| *p.borrow());
            let t = now(shared);
            let (nx, ny, _) = normalize(shared, x, y);
            send(shared, InputEvent::Wheel { t, delta_y, x: nx, y: ny });
        }
        EventType::KeyPress(k) => {
            MODS.with(|m| m.borrow_mut().insert(k));
            //Privacy: сохраняем только класс клавиши, не символ
            let t = now(shared);
            let modifiers = MODS.with(|m| modifiers_of(&m.borrow()));
            send(shared, InputEvent::KeyDown {
                t,
                key_class: key_class(&k),
                modifiers,
            });
        }
        EventType::KeyRelease(k) => {
            MODS.with(|m| m.borrow_mut().remove(&k));
        }
    }
}

fn now(shared: &InputShared) -> f64 {
    shared
        .start
        .lock()
        .as_ref()
        .map(|s| s.elapsed().as_secs_f64())
        .unwrap_or(0.0)
}

fn normalize(shared: &InputShared, x: f64, y: f64) -> (f64, f64, bool) {
    let g = shared.geom.lock();
    if let Some(g) = g.as_ref() {
        let nx = (x - g.origin_x) / g.logical_w;
        let ny = (y - g.origin_y) / g.logical_h;
        let out = !(nx >= 0.0 && nx <= 1.0 && ny >= 0.0 && ny <= 1.0);
        (nx, ny, out)
    } else {
        (x, y, false)
    }
}

fn send(shared: &InputShared, ev: InputEvent) {
    if let Some(tx) = shared.tx.lock().as_ref() {
        match tx.try_send(ev) {
            Ok(()) | Err(TrySendError::Full(_)) | Err(TrySendError::Disconnected(_)) => {}
        }
    }
}

fn button_name(b: Button) -> String {
    match b {
        Button::Left => "left".into(),
        Button::Right => "right".into(),
        Button::Middle => "middle".into(),
        _ => "other".into(),
    }
}

/// Классификация по Debug-имени клавиши — устойчива к различиям
/// вариантов enum между версиями rdev.
fn key_debug(k: &Key) -> String {
    format!("{k:?}")
}

fn key_class(k: &Key) -> &'static str {
    let name = key_debug(k);
    match name.as_str() {
        "Return" | "Enter" | "KpEnter" | "NumPadEnter" => "enter",
        "Backspace" => "backspace",
        "Tab" => "tab",
        "Escape" => "escape",
        "Space" => "printable",
        "UpArrow" | "DownArrow" | "LeftArrow" | "RightArrow" | "ArrowUp" | "ArrowDown"
        | "ArrowLeft" | "ArrowRight" => "arrow",
        "Delete" | "Insert" | "Home" | "End" | "PageUp" | "PageDown" => "navigation",
        "Alt" | "AltGr" | "LeftAlt" | "RightAlt" | "ControlLeft" | "LeftControl"
        | "ControlRight" | "RightControl" | "MetaLeft" | "LeftMeta" | "MetaRight" | "RightMeta"
        | "ShiftLeft" | "LeftShift" | "ShiftRight" | "RightShift" => "modifier",
        "Comma" | "Period" | "Dot" | "SemiColon" | "Semicolon" | "Slash" | "BackSlash"
        | "Backslash" | "Backquote" | "BackQuote" | "Quote" | "Minus" | "Equal" | "Equals"
        | "OpenBracket" | "CloseBracket" | "LeftBracket" | "RightBracket" => "printable",
        _ => {
            if name.len() == 4 && name.starts_with("Key") {
                // KeyA..KeyZ
                "printable"
            } else if name.len() == 4 && name.starts_with("Num") {
                // Num0..Num9
                "printable"
            } else if name.starts_with("NumPad") || name.starts_with("Kp") {
                "printable"
            } else if name.len() >= 2 && name.starts_with('F') && name[1..].chars().all(|c| c.is_ascii_digit()) {
                "function"
            } else {
                "other"
            }
        }
    }
}

fn modifiers_of(mods: &HashSet<Key>) -> Vec<&'static str> {
    let mut out: Vec<&'static str> = Vec::new();
    let mut push = |s: &'static str| {
        if !out.contains(&s) {
            out.push(s);
        }
    };
    for k in mods {
        let name = key_debug(k);
        if name.contains("Control") {
            push("ctrl");
        } else if name.contains("Alt") {
            push("alt");
        } else if name.contains("Shift") {
            push("shift");
        } else if name.contains("Meta") {
            push("meta");
        }
    }
    out
}
