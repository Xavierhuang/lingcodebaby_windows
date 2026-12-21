//! One explicit dictation at a time. Never record in the background or submit a turn.
#[cfg(windows)]
mod windows_voice {
    use std::{
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex,
        },
        time::{Duration, Instant},
    };
    use windows::{
        Media::SpeechRecognition::{SpeechRecognitionResultStatus as Status, SpeechRecognizer},
        Win32::System::WinRT::{RoInitialize, RoUninitialize, RO_INIT_MULTITHREADED},
    };
    use windows_future::AsyncStatus;

    // All WinRT objects are created and dropped on the same blocking thread.
    struct Apartment;
    impl Drop for Apartment {
        fn drop(&mut self) {
            unsafe { RoUninitialize() };
        }
    }

    pub fn recognize(cancel: &AtomicBool) -> Result<String, String> {
        let explain = |e: windows::core::Error| {
            format!("Windows speech recognition is unavailable ({e}). Check microphone access, language and Online speech recognition in Windows Settings, or use Win+H.")
        };
        unsafe { RoInitialize(RO_INIT_MULTITHREADED) }.map_err(explain)?;
        let _apartment = Apartment;
        let recognizer = SpeechRecognizer::new().map_err(explain)?;
        let result = (|| {
            let grammar = recognizer
                .CompileConstraintsAsync()
                .map_err(explain)?
                .get()
                .map_err(explain)?;
            if grammar.Status().map_err(explain)? != Status::Success {
                return Err("Windows could not load dictation for this language. Check your speech language in Settings.".into());
            }
            if cancel.load(Ordering::Relaxed) {
                return Ok(String::new());
            }
            let recording = recognizer.RecognizeAsync().map_err(explain)?;
            let start = Instant::now();
            while recording.Status().map_err(explain)? == AsyncStatus::Started {
                if cancel.load(Ordering::Relaxed) || start.elapsed() >= Duration::from_secs(45) {
                    recording.Cancel().map_err(explain)?;
                    return Ok(String::new());
                }
                std::thread::sleep(Duration::from_millis(75));
            }
            let speech = recording.GetResults().map_err(explain)?;
            match speech.Status().map_err(explain)? {
                Status::Success => Ok(speech.Text().map_err(explain)?.to_string()),
                Status::MicrophoneUnavailable => Err(
                    "Check that a microphone is connected and Windows allows microphone access."
                        .into(),
                ),
                Status::NetworkFailure => {
                    Err("Windows dictation could not connect. Check your network.".into())
                }
                _ => Ok(String::new()),
            }
        })();
        recognizer.Close().map_err(explain)?;
        result
    }

    type Session = (String, Arc<AtomicBool>);
    pub static ACTIVE: Mutex<Option<Session>> = Mutex::new(None);

    pub fn cancel(label: &str) {
        if let Ok(active) = ACTIVE.lock() {
            if let Some((owner, cancel)) = &*active {
                if owner == label {
                    cancel.store(true, Ordering::Relaxed);
                }
            }
        }
    }
}

pub fn cancel(label: &str) {
    #[cfg(windows)]
    windows_voice::cancel(label);
    #[cfg(not(windows))]
    let _ = label;
}

#[tauri::command]
pub fn voice_cancel(window: tauri::WebviewWindow) {
    cancel(window.label());
}

#[tauri::command]
pub async fn voice_input(window: tauri::WebviewWindow) -> Result<String, String> {
    #[cfg(windows)]
    {
        use windows_voice::{recognize, ACTIVE};
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        {
            let mut active = ACTIVE.lock().map_err(|e| e.to_string())?;
            if active.is_some() {
                return Err("Dictation is already running.".into());
            }
            *active = Some((window.label().to_owned(), stop.clone()));
        }
        let result = tauri::async_runtime::spawn_blocking(move || recognize(&stop)).await;
        *ACTIVE.lock().map_err(|e| e.to_string())? = None;
        result.map_err(|e| e.to_string())?
    }
    #[cfg(not(windows))]
    {
        let _ = window;
        Err("Windows dictation requires a Windows device.".into())
    }
}
