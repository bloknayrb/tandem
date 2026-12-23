//! The Windows window frame: DWM attributes, and removing the row of native
//! title bar that tao leaves above the client area.
//!
//! For an undecorated window with a shadow, tao's `WM_NCCALCSIZE` handler keeps
//! `round(dpi / 96)` rows of non-client area at the top on Windows 11
//! (`calculate_insets_for_dpi`, tao 0.37.1). Windows draws its own title bar
//! into them, so a 1 or 2 pixel light strip showed above Tandem's title bar,
//! with a working native Close button in it. The frame proc here gives those
//! rows back to the client area.
//!
//! **It must be installed before `tauri-plugin-window-state` restores the
//! size**, hence a plugin rather than a call in `setup()`. That plugin saves the
//! client size and restores it through tao's `set_inner_size`, which measures
//! the frame at that moment. Installed later, the restored window would be one
//! inset too tall on every launch, and would save itself that way.

/// The top of the client area, given the window's top edge and where tao put
/// the client's. Undoes exactly tao's inset and nothing else: a maximized
/// window's client is moved by a whole frame, a fullscreen one not at all.
fn client_top(window_top: i32, tao_top: i32, dpi: u32) -> i32 {
    let inset = (dpi as f32 / 96.0).round() as i32;
    if tao_top - window_top == inset {
        window_top
    } else {
        tao_top
    }
}

#[cfg(target_os = "windows")]
pub(crate) use windows::{apply_window_chrome, plugin};

#[cfg(target_os = "windows")]
mod windows {
    use std::sync::atomic::{AtomicBool, Ordering};

    use windows_sys::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows_sys::Win32::UI::HiDpi::GetDpiForWindow;
    use windows_sys::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IsZoomed, SetWindowPos, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER,
        SWP_NOSIZE, SWP_NOZORDER, WM_NCCALCSIZE, WM_NCDESTROY,
    };

    const FRAME_PROC_ID: usize = 1;

    /// The log plugin is not up yet when the frame proc is installed, so
    /// `apply_window_chrome` reports a failure on its next call.
    static FRAME_PROC_FAILED: AtomicBool = AtomicBool::new(false);

    /// Prepares the main window's frame as soon as it exists, while it is still
    /// hidden. Register it before `tauri-plugin-window-state`.
    pub(crate) fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
        tauri::plugin::Builder::new("window-chrome")
            .on_window_ready(|window| {
                if window.label() != crate::MAIN_WINDOW_LABEL {
                    return;
                }
                match window.raw_hwnd() {
                    Ok(hwnd) => install_frame_proc(hwnd),
                    Err(_) => FRAME_PROC_FAILED.store(true, Ordering::Relaxed),
                }
                apply_window_chrome(&window);
            })
            .build()
    }

    fn install_frame_proc(hwnd: HWND) {
        // SAFETY: `hwnd` is this process's live window and ready hooks run on
        // the thread that owns it, as SetWindowSubclass requires. `frame_proc`
        // carries no reference data and removes itself on WM_NCDESTROY.
        unsafe {
            if SetWindowSubclass(hwnd, Some(frame_proc), FRAME_PROC_ID, 0) == 0 {
                FRAME_PROC_FAILED.store(true, Ordering::Relaxed);
                return;
            }
            // Recalculate the frame now, so the size restore measures the new one.
            SetWindowPos(
                hwnd,
                std::ptr::null_mut(),
                0,
                0,
                0,
                0,
                SWP_FRAMECHANGED
                    | SWP_NOMOVE
                    | SWP_NOSIZE
                    | SWP_NOZORDER
                    | SWP_NOOWNERZORDER
                    | SWP_NOACTIVATE,
            );
        }
    }

    unsafe extern "system" fn frame_proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        if msg == WM_NCDESTROY {
            RemoveWindowSubclass(hwnd, Some(frame_proc), FRAME_PROC_ID);
        }
        if msg != WM_NCCALCSIZE || lparam == 0 {
            return DefSubclassProc(hwnd, msg, wparam, lparam);
        }
        // Both forms of the message start with the window rect, which the
        // handler replaces with the client rect.
        let rect = lparam as *mut RECT;
        let window_top = (*rect).top;
        let result = DefSubclassProc(hwnd, msg, wparam, lparam);
        if IsZoomed(hwnd) == 0 {
            (*rect).top = super::client_top(window_top, (*rect).top, GetDpiForWindow(hwnd));
        }
        result
    }

    /// Abstracts over the Tauri window types that expose a native `hwnd()` on
    /// Windows. `setup()` hands us a `WebviewWindow`; the `on_window_event` handler
    /// hands us a `Window`. Both expose `hwnd()` returning a `windows`-crate `HWND`
    /// (`pub struct HWND(pub *mut core::ffi::c_void)`); `.0` extracts the raw pointer,
    /// which is the same underlying type as `windows-sys`'s `type HWND = *mut c_void`,
    /// so no cast is needed at either end.
    pub(crate) trait RawHwnd {
        fn raw_hwnd(&self) -> Result<*mut core::ffi::c_void, String>;
    }

    impl RawHwnd for tauri::WebviewWindow {
        fn raw_hwnd(&self) -> Result<*mut core::ffi::c_void, String> {
            self.hwnd().map(|h| h.0).map_err(|e| e.to_string())
        }
    }

    impl RawHwnd for tauri::Window {
        fn raw_hwnd(&self) -> Result<*mut core::ffi::c_void, String> {
            self.hwnd().map(|h| h.0).map_err(|e| e.to_string())
        }
    }

    /// Force rounded window corners and suppress the borderless-window outline via
    /// the Desktop Window Manager. See issue #984.
    ///
    /// Windows 11 rounds normal windows by default but **squares the corners when
    /// the window is snapped or maximized**, and the `decorations: false`
    /// borderless window can draw a thin 1px outline. We explicitly opt in to
    /// `DWMWCP_ROUND` (so snapped/maximized windows stay rounded) and set the
    /// border color to `DWMWA_COLOR_NONE` (so no outline is drawn). Both attributes
    /// reset on some window-state transitions, so this is invoked before the window first
    /// shows, at setup, AND re-asserted from the window-event handler on `Resized`.
    ///
    /// All DWM calls are best-effort: a failing `DwmSetWindowAttribute` (e.g. an
    /// older Windows 10 build that predates these attributes — they require Win11
    /// build 22000+) is silently ignored so startup is never aborted. A `debug`-level
    /// log is emitted, but the shipping log filter is Info/Warn (and the log plugin is
    /// absent under the `devtools` feature), so in practice the failure leaves no trace
    /// — that is intentional: a pre-Win11 fallback is expected, not actionable.
    ///
    /// Generic over the window type so it accepts both the `WebviewWindow` from
    /// `setup()` and the `Window` delivered to the `on_window_event` handler — both
    /// expose `hwnd()` on Windows.
    pub(crate) fn apply_window_chrome<W: RawHwnd>(window: &W) {
        use windows_sys::Win32::Graphics::Dwm::{
            DwmSetWindowAttribute, DWMWA_BORDER_COLOR, DWMWA_COLOR_NONE,
            DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND,
        };

        if FRAME_PROC_FAILED.swap(false, Ordering::Relaxed) {
            log::warn!(
                "apply_window_chrome: a row of the native title bar will show above the window"
            );
        }

        let hwnd: HWND = match window.raw_hwnd() {
            Ok(v) => v,
            Err(e) => {
                log::warn!("apply_window_chrome: hwnd() unavailable: {e}");
                return;
            }
        };

        // SAFETY: `hwnd` is a live top-level window handle owned by this process for
        // the lifetime of the call. Each attribute value is a stack local whose size
        // we pass exactly; DwmSetWindowAttribute only reads `cbAttribute` bytes.
        unsafe {
            let corner_pref: i32 = DWMWCP_ROUND;
            let hr = DwmSetWindowAttribute(
                hwnd,
                DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                std::ptr::addr_of!(corner_pref).cast(),
                std::mem::size_of::<i32>() as u32,
            );
            if hr != 0 {
                log::debug!("DwmSetWindowAttribute(CORNER_PREFERENCE) failed: hr=0x{hr:08x}");
            }

            let border_color: u32 = DWMWA_COLOR_NONE;
            let hr = DwmSetWindowAttribute(
                hwnd,
                DWMWA_BORDER_COLOR as u32,
                std::ptr::addr_of!(border_color).cast(),
                std::mem::size_of::<u32>() as u32,
            );
            if hr != 0 {
                log::debug!("DwmSetWindowAttribute(BORDER_COLOR) failed: hr=0x{hr:08x}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::client_top;

    #[test]
    fn removes_tao_inset_at_every_scale() {
        for (dpi, inset) in [(96, 1), (120, 1), (144, 2), (168, 2), (192, 2), (288, 3)] {
            assert_eq!(client_top(300, 300 + inset, dpi), 300, "dpi {dpi}");
        }
        // Monitors above or left of the primary one have negative coordinates.
        assert_eq!(client_top(-1080, -1079, 96), -1080);
    }

    #[test]
    fn leaves_every_other_frame_alone() {
        // Fullscreen, or Windows 10: no inset.
        assert_eq!(client_top(0, 0, 96), 0);
        // Maximized: the client starts at the work area, a whole frame down.
        assert_eq!(client_top(-8, 0, 96), 0);
        assert_eq!(client_top(-16, 0, 192), 0);
        // A full native title bar.
        assert_eq!(client_top(300, 331, 96), 331);
    }
}
