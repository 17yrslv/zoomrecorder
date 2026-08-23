use parking_lot::Mutex;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use windows_capture::capture::{Context, GraphicsCaptureApiHandler};
use windows_capture::encoder::{
    AudioSettingsBuilder, ContainerSettingsBuilder, VideoEncoder, VideoSettingsBuilder,
    VideoSettingsSubType,
};
use windows_capture::frame::Frame;
use windows_capture::graphics_capture_api::InternalCaptureControl;
use windows_capture::monitor::Monitor;
use windows_capture::settings::{
    ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
    MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
};

/// Обёртка для передачи VideoEncoder между потоками.
///
/// Безопасность: все обращения сериализуются паркованным Mutex;
/// сам крейт уже использует свои объекты кросс-поточно
/// (внутренний transcode-поток и ThreadPool work items).
struct SendEncoder(Mutex<Option<VideoEncoder>>);
unsafe impl Send for SendEncoder {}
unsafe impl Sync for SendEncoder {}

/// Состояние, общее для потока захвата и потока-пейсера.
pub struct EncoderShared {
    encoder: SendEncoder,
    /// QPC-тики (100 нс) последнего отправленного в энкодер кадра.
    last_push: AtomicI64,
    /// Интервал кадра в тиках 100 нс.
    interval_ticks: i64,
    stop: Arc<AtomicBool>,
    frames: Arc<AtomicU64>,
}

/// Параметры, передаваемые в поток захвата.
pub struct SessionFlags {
    pub stop: Arc<AtomicBool>,
    pub frames: Arc<AtomicU64>,
    /// QPC-тики (100нс) первого кадра — для компенсации смещения часов
    /// событий относительно видеопотока.
    pub first_frame_qpc: Arc<AtomicI64>,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate: u32,
    pub video_path: String,
}

pub struct RecorderHandler {
    shared: Arc<EncoderShared>,
    first_frame_qpc: Arc<AtomicI64>,
    count: u64,
}

impl GraphicsCaptureApiHandler for RecorderHandler {
    type Flags = SessionFlags;
    type Error = Box<dyn std::error::Error + Send + Sync>;

    fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
        let f = ctx.flags;
        let encoder = VideoEncoder::new(
            VideoSettingsBuilder::new(f.width, f.height)
                // H.264 декодируется в WebView2/WebCodecs гарантированно
                // (HEVC зависит от платформенных расширений)
                .sub_type(VideoSettingsSubType::H264)
                .frame_rate(f.fps)
                .bitrate(f.bitrate),
            AudioSettingsBuilder::default().disabled(true),
            ContainerSettingsBuilder::default(),
            &f.video_path,
        )?;

        let shared = Arc::new(EncoderShared {
            encoder: SendEncoder(Mutex::new(Some(encoder))),
            last_push: AtomicI64::new(0),
            interval_ticks: 10_000_000 / f.fps.max(1) as i64,
            stop: f.stop.clone(),
            frames: f.frames.clone(),
        });

        // Пейсер: WGC присылает кадры только при изменениях экрана —
        // на статичных сценах дублируем последний кадр, иначе таймлайн
        // видео схлопнется.
        std::thread::Builder::new()
            .name("frame-pacer".into())
            .spawn({
                let shared = shared.clone();
                move || pacer_loop(shared)
            })
            .ok();

        Ok(Self {
            shared,
            first_frame_qpc: f.first_frame_qpc.clone(),
            count: 0,
        })
    }

    fn on_frame_arrived(
        &mut self,
        frame: &mut Frame,
        control: InternalCaptureControl,
    ) -> Result<(), Self::Error> {
        let shared = &self.shared;

        if shared.stop.load(Ordering::Relaxed) {
            // Финализацию выполняет пейсер (см. pacer_loop): он корректно
            // дождётся освобождения энкодера даже если кадров больше нет.
            control.stop();
            return Ok(());
        }

        let ts = frame.timestamp()?.Duration;
        if self.count == 0 {
            // Первый кадр: фиксируем QPC для синхронизации часов событий и видео
            self.first_frame_qpc.store(ts, Ordering::SeqCst);
        }
        let interval = shared.interval_ticks;
        let last = shared.last_push.load(Ordering::Relaxed);
        // На мониторах с частотой выше целевой отбрасываем лишние кадры,
        // иначе видео «ускорится» относительно реального времени.
        if last != 0 && ts.saturating_sub(last) < interval * 9 / 10 {
            return Ok(());
        }

        {
            let mut guard = shared.encoder.0.lock();
            match guard.as_mut() {
                Some(enc) => {
                    if enc.send_frame(frame).is_err() {
                        guard.take();
                        shared.stop.store(true, Ordering::SeqCst);
                        control.stop();
                        return Ok(());
                    }
                }
                None => {
                    shared.stop.store(true, Ordering::SeqCst);
                    control.stop();
                    return Ok(());
                }
            }
        }

        shared.last_push.store(ts, Ordering::Relaxed);
        self.count += 1;
        shared.frames.store(self.count, Ordering::Relaxed);
        Ok(())
    }

    fn on_closed(&mut self) -> Result<(), Self::Error> {
        // Монитор/источник пропал — останавливаемся так же, как по хоткею.
        self.shared.stop.store(true, Ordering::SeqCst);
        Ok(())
    }
}

/// Поток-пейсер: без дублирования (Buffer-путь транскодера ненадёжен),
/// только корректная финализация файла при остановке — даже если новых
/// кадров нет и on_frame_arrived больше не вызовется.
fn pacer_loop(shared: Arc<EncoderShared>) {
    loop {
        if shared.stop.load(Ordering::Relaxed) {
            let taken = shared.encoder.0.lock().take();
            if let Some(enc) = taken {
                if let Err(e) = enc.finish() {
                    eprintln!("[zoom-recorder] ошибка финализации видео: {e}");
                }
            }
            return;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

/// Запускает захват монитора на отдельном потоке (крейт управляет потоком сам).
pub fn start_capture(flags: SessionFlags, monitor: Monitor) -> Result<(), String> {
    let settings = Settings::new(
        monitor,
        // Системный курсор в кадр не пишем: курсор рендерится отдельным
        // слоем при пост-обработке и остаётся резким при любом зуме.
        // (Полноэкранные borderless-topmost окна могут уходить на MPO-план
        // и не попадать в захват — известная особенность WGC, как в OBS.)
        CursorCaptureSettings::WithoutCursor,
        DrawBorderSettings::Default,
        SecondaryWindowSettings::Default,
        MinimumUpdateIntervalSettings::Default,
        DirtyRegionSettings::Default,
        ColorFormat::Bgra8,
        flags,
    );
    RecorderHandler::start_free_threaded(settings)
        .map_err(|e| format!("не удалось запустить захват: {e}"))?;
    Ok(())
}
