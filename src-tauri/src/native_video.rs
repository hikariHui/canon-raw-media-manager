use serde::Serialize;

#[repr(C)]
#[derive(Debug, Clone, Copy, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVideoInfo {
    duration: f64,
    width: f64,
    height: f64,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVideoState {
    current_time: f64,
    duration: f64,
    is_playing: bool,
    volume: f64,
    muted: bool,
    ended: bool,
    width: f64,
    height: f64,
    error_message: Option<String>,
    error_is_lut: bool,
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{NativeVideoInfo, NativeVideoState};
    use std::ffi::{c_char, c_void, CStr, CString};

    #[repr(C)]
    #[derive(Default)]
    struct RawNativeVideoState {
        current_time: f64,
        duration: f64,
        volume: f64,
        width: f64,
        height: f64,
        error_message: *mut c_char,
        is_playing: u8,
        muted: u8,
        ended: u8,
        error_is_lut: u8,
    }

    type NativeVideoLoadCallback = Option<
        extern "C" fn(
            status: i32,
            info: *const NativeVideoInfo,
            error_message: *const c_char,
            context: *mut c_void,
        ),
    >;
    type NativeVideoSeekCallback =
        Option<extern "C" fn(status: i32, error_message: *const c_char, context: *mut c_void)>;
    type LoadResult = Result<NativeVideoInfo, String>;
    type LoadResultSender = tauri::async_runtime::Sender<LoadResult>;
    type UnitResultSender = tauri::async_runtime::Sender<Result<(), String>>;

    extern "C" {
        fn dsh_av_player_attach(ns_window: *mut c_void, out_error: *mut *mut c_char) -> i32;
        fn dsh_av_player_detach(out_error: *mut *mut c_char) -> i32;
        fn dsh_av_player_set_frame(
            x: f64,
            y: f64,
            width: f64,
            height: f64,
            clip_x: f64,
            clip_y: f64,
            clip_width: f64,
            clip_height: f64,
            out_error: *mut *mut c_char,
        ) -> i32;
        fn dsh_av_player_load(
            file_path: *const c_char,
            request_generation: u64,
            callback: NativeVideoLoadCallback,
            context: *mut c_void,
        );
        fn dsh_av_player_play(out_error: *mut *mut c_char) -> i32;
        fn dsh_av_player_pause(out_error: *mut *mut c_char) -> i32;
        fn dsh_av_player_seek(
            seconds: f64,
            callback: NativeVideoSeekCallback,
            context: *mut c_void,
        );
        fn dsh_av_player_set_volume(volume: f64, out_error: *mut *mut c_char) -> i32;
        fn dsh_av_player_set_muted(muted: bool, out_error: *mut *mut c_char) -> i32;
        fn dsh_av_player_unload(out_error: *mut *mut c_char) -> i32;
        fn dsh_av_player_get_state(
            out_state: *mut RawNativeVideoState,
            out_error: *mut *mut c_char,
        ) -> i32;
        fn dsh_av_player_set_lut(
            size: u32,
            data: *const u8,
            data_length: usize,
            intensity: f64,
            domain_min: *const f64,
            domain_max: *const f64,
            out_error: *mut *mut c_char,
        ) -> i32;
        fn dsh_av_player_clear_lut(out_error: *mut *mut c_char) -> i32;
        fn dsh_av_player_set_lut_intensity(intensity: f64, out_error: *mut *mut c_char) -> i32;
        fn dsh_av_player_recover_from_lut_error(out_error: *mut *mut c_char) -> i32;
        fn dsh_av_player_free_error(error: *mut c_char);
    }

    // NativeVideoInfo contains only three consecutive f64 values and must
    // exactly match DSHNativeVideoInfo in native/av_player.m.
    const _: [(); 24] = [(); std::mem::size_of::<NativeVideoInfo>()];

    unsafe fn take_owned_string(string: *mut c_char) -> Option<String> {
        if string.is_null() {
            None
        } else {
            // SAFETY: native strings are NUL-terminated and allocated by strdup.
            // Copy before returning ownership to the native allocator.
            let message = unsafe { CStr::from_ptr(string) }
                .to_string_lossy()
                .into_owned();
            unsafe { dsh_av_player_free_error(string) };
            Some(message)
        }
    }

    unsafe fn status(code: i32, error: *mut c_char) -> Result<(), String> {
        let message = unsafe { take_owned_string(error) };

        if code == 0 {
            Ok(())
        } else {
            Err(message.unwrap_or_else(|| "Unknown native video error".to_owned()))
        }
    }

    pub fn attach(window: &tauri::Window) -> Result<bool, String> {
        // Tauri executes its AppKit window getter inline on the main thread and
        // dispatches it from workers. The native attach operation applies the
        // same main-thread guard before touching NSWindow/NSView.
        let window = window
            .ns_window()
            .map_err(|error| format!("Unable to obtain NSWindow: {error}"))?;
        let mut error = std::ptr::null_mut();
        // SAFETY: window is a live NSWindow supplied by Tauri; native code only
        // bridges and uses it synchronously on the main thread.
        unsafe { status(dsh_av_player_attach(window, &mut error), error) }.map(|_| true)
    }

    pub fn detach() -> Result<(), String> {
        let mut error = std::ptr::null_mut();
        unsafe { status(dsh_av_player_detach(&mut error), error) }
    }

    pub fn set_frame(
        x: f64,
        y: f64,
        width: f64,
        height: f64,
        clip_x: f64,
        clip_y: f64,
        clip_width: f64,
        clip_height: f64,
    ) -> Result<(), String> {
        let mut error = std::ptr::null_mut();
        unsafe {
            status(
                dsh_av_player_set_frame(
                    x,
                    y,
                    width,
                    height,
                    clip_x,
                    clip_y,
                    clip_width,
                    clip_height,
                    &mut error,
                ),
                error,
            )
        }
    }

    extern "C" fn load_callback(
        code: i32,
        info: *const NativeVideoInfo,
        error: *const c_char,
        context: *mut c_void,
    ) {
        if context.is_null() {
            return;
        }
        // SAFETY: native owns exactly one boxed sender per request and invokes
        // this callback at most once, including superseded/cancelled requests.
        let sender = unsafe { Box::from_raw(context.cast::<LoadResultSender>()) };
        let result = if code == 0 && !info.is_null() {
            Ok(unsafe { *info })
        } else {
            let message = if error.is_null() {
                None
            } else {
                // Borrowed callback text is valid only for this callback.
                Some(
                    unsafe { CStr::from_ptr(error) }
                        .to_string_lossy()
                        .into_owned(),
                )
            };
            Err(message.unwrap_or_else(|| "Unknown native video load error".to_owned()))
        };
        let _ = sender.try_send(result);
    }

    pub async fn load(
        file_path: String,
        request_generation: u64,
    ) -> Result<NativeVideoInfo, String> {
        let file_path = CString::new(file_path)
            .map_err(|_| "Video path contains an interior NUL byte".to_owned())?;
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        {
            let context = Box::into_raw(Box::new(sender)).cast::<c_void>();
            // SAFETY: native copies file_path before dispatching, retains the
            // opaque context, and completes it through load_callback exactly once.
            unsafe {
                dsh_av_player_load(
                    file_path.as_ptr(),
                    request_generation,
                    Some(load_callback),
                    context,
                )
            };
        }
        drop(file_path);
        receiver
            .recv()
            .await
            .unwrap_or_else(|| Err("Native video load callback channel closed".to_owned()))
    }

    pub fn play() -> Result<(), String> {
        let mut error = std::ptr::null_mut();
        unsafe { status(dsh_av_player_play(&mut error), error) }
    }

    pub fn pause() -> Result<(), String> {
        let mut error = std::ptr::null_mut();
        unsafe { status(dsh_av_player_pause(&mut error), error) }
    }

    extern "C" fn seek_callback(code: i32, error: *const c_char, context: *mut c_void) {
        if context.is_null() {
            return;
        }
        // SAFETY: each native seek owns one boxed sender and AVPlayer invokes
        // its completion handler once. Immediate validation errors also finish once.
        let sender = unsafe { Box::from_raw(context.cast::<UnitResultSender>()) };
        let result = if code == 0 {
            Ok(())
        } else {
            let message = if error.is_null() {
                None
            } else {
                Some(
                    unsafe { CStr::from_ptr(error) }
                        .to_string_lossy()
                        .into_owned(),
                )
            };
            Err(message.unwrap_or_else(|| "Unknown native video seek error".to_owned()))
        };
        let _ = sender.try_send(result);
    }

    pub async fn seek(seconds: f64) -> Result<(), String> {
        let (sender, mut receiver) = tauri::async_runtime::channel(1);
        {
            let context = Box::into_raw(Box::new(sender)).cast::<c_void>();
            // SAFETY: the opaque sender is consumed by seek_callback exactly once.
            unsafe { dsh_av_player_seek(seconds, Some(seek_callback), context) };
        }
        receiver
            .recv()
            .await
            .unwrap_or_else(|| Err("Native video seek callback channel closed".to_owned()))
    }

    pub fn set_volume(volume: f64) -> Result<(), String> {
        let mut error = std::ptr::null_mut();
        unsafe { status(dsh_av_player_set_volume(volume, &mut error), error) }
    }

    pub fn set_muted(muted: bool) -> Result<(), String> {
        let mut error = std::ptr::null_mut();
        unsafe { status(dsh_av_player_set_muted(muted, &mut error), error) }
    }

    pub fn unload() -> Result<(), String> {
        let mut error = std::ptr::null_mut();
        unsafe { status(dsh_av_player_unload(&mut error), error) }
    }

    pub fn get_state() -> Result<NativeVideoState, String> {
        let mut raw = RawNativeVideoState::default();
        let mut error = std::ptr::null_mut();
        let state_result = unsafe { dsh_av_player_get_state(&mut raw, &mut error) };
        // This allocation belongs to the state snapshot, not the status error.
        let error_message = unsafe { take_owned_string(raw.error_message) };
        unsafe { status(state_result, error) }?;
        Ok(NativeVideoState {
            current_time: raw.current_time,
            duration: raw.duration,
            is_playing: raw.is_playing != 0,
            volume: raw.volume,
            muted: raw.muted != 0,
            ended: raw.ended != 0,
            width: raw.width,
            height: raw.height,
            error_message,
            error_is_lut: raw.error_is_lut != 0,
        })
    }

    pub fn set_lut(
        size: u32,
        data: Vec<u8>,
        intensity: f64,
        domain_min: [f64; 3],
        domain_max: [f64; 3],
    ) -> Result<(), String> {
        let mut error = std::ptr::null_mut();
        unsafe {
            status(
                dsh_av_player_set_lut(
                    size,
                    data.as_ptr(),
                    data.len(),
                    intensity,
                    domain_min.as_ptr(),
                    domain_max.as_ptr(),
                    &mut error,
                ),
                error,
            )
        }
    }

    pub fn clear_lut() -> Result<(), String> {
        let mut error = std::ptr::null_mut();
        unsafe { status(dsh_av_player_clear_lut(&mut error), error) }
    }

    pub fn set_lut_intensity(intensity: f64) -> Result<(), String> {
        let mut error = std::ptr::null_mut();
        unsafe {
            status(
                dsh_av_player_set_lut_intensity(intensity, &mut error),
                error,
            )
        }
    }

    pub fn recover_from_lut_error() -> Result<(), String> {
        let mut error = std::ptr::null_mut();
        unsafe { status(dsh_av_player_recover_from_lut_error(&mut error), error) }
    }
}

#[tauri::command]
pub fn native_video_attach(window: tauri::Window) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    {
        platform::attach(&window)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = window;
        Ok(false)
    }
}

#[tauri::command]
pub fn native_video_detach() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::detach()
    }
    #[cfg(not(target_os = "macos"))]
    {
        unsupported()
    }
}

#[tauri::command]
pub fn native_video_set_frame(
    x: f64,
    y: f64,
    width: f64,
    height: f64,
    clip_x: f64,
    clip_y: f64,
    clip_width: f64,
    clip_height: f64,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::set_frame(x, y, width, height, clip_x, clip_y, clip_width, clip_height)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (x, y, width, height, clip_x, clip_y, clip_width, clip_height);
        unsupported()
    }
}

#[tauri::command]
pub async fn native_video_load(
    file_path: String,
    request_generation: u64,
) -> Result<NativeVideoInfo, String> {
    #[cfg(target_os = "macos")]
    {
        platform::load(file_path, request_generation).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (file_path, request_generation);
        unsupported()
    }
}

#[tauri::command]
pub fn native_video_play() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::play()
    }
    #[cfg(not(target_os = "macos"))]
    {
        unsupported()
    }
}

#[tauri::command]
pub fn native_video_pause() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::pause()
    }
    #[cfg(not(target_os = "macos"))]
    {
        unsupported()
    }
}

#[tauri::command]
pub async fn native_video_seek(seconds: f64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::seek(seconds).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = seconds;
        unsupported()
    }
}

#[tauri::command]
pub fn native_video_set_volume(volume: f64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::set_volume(volume)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = volume;
        unsupported()
    }
}

#[tauri::command]
pub fn native_video_set_muted(muted: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::set_muted(muted)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = muted;
        unsupported()
    }
}

#[tauri::command]
pub fn native_video_unload() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::unload()
    }
    #[cfg(not(target_os = "macos"))]
    {
        unsupported()
    }
}

#[tauri::command]
pub fn native_video_get_state() -> Result<NativeVideoState, String> {
    #[cfg(target_os = "macos")]
    {
        platform::get_state()
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(NativeVideoState::default())
    }
}

#[tauri::command]
pub fn native_video_set_lut(
    size: u32,
    data: Vec<u8>,
    intensity: f64,
    domain_min: [f64; 3],
    domain_max: [f64; 3],
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::set_lut(size, data, intensity, domain_min, domain_max)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (size, data, intensity, domain_min, domain_max);
        unsupported()
    }
}

#[tauri::command]
pub fn native_video_clear_lut() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::clear_lut()
    }
    #[cfg(not(target_os = "macos"))]
    {
        unsupported()
    }
}

#[tauri::command]
pub fn native_video_set_lut_intensity(intensity: f64) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::set_lut_intensity(intensity)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = intensity;
        unsupported()
    }
}

#[tauri::command]
pub fn native_video_recover_from_lut_error() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        platform::recover_from_lut_error()
    }
    #[cfg(not(target_os = "macos"))]
    {
        unsupported()
    }
}

#[cfg(not(target_os = "macos"))]
fn unsupported<T>() -> Result<T, String> {
    Err("Native AVPlayer video is only available on macOS; use the Web fallback".to_owned())
}
