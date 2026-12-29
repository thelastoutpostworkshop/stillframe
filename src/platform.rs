use std::{
    cell::RefCell,
    collections::VecDeque,
    ffi::OsString,
    os::windows::ffi::{OsStrExt, OsStringExt},
    path::{Path, PathBuf},
    ptr,
    rc::Rc,
};

use eframe::egui::{self, Pos2, Rect};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use windows::{
    Win32::{
        Foundation::{CloseHandle, HANDLE, HWND, POINT, POINTL, RECT},
        Graphics::Gdi::{
            GetMonitorInfoW, MONITOR_DEFAULTTONEAREST, MONITORINFO, MonitorFromWindow,
            ScreenToClient,
        },
        System::{
            Com::{
                COINIT_APARTMENTTHREADED, CoInitializeEx, CoTaskMemFree, CoUninitialize,
                DVASPECT_CONTENT, FORMATETC, IDataObject, STGMEDIUM, TYMED_HGLOBAL,
            },
            Ole::{
                CF_HDROP, DROPEFFECT, DROPEFFECT_COPY, DROPEFFECT_NONE, IDropTarget,
                IDropTarget_Impl, OleInitialize, OleUninitialize, RegisterDragDrop,
                ReleaseStgMedium, RevokeDragDrop,
            },
            Power::{
                PowerClearRequest, PowerCreateRequest, PowerRequestDisplayRequired,
                PowerRequestSystemRequired, PowerSetRequest,
            },
            SystemServices::{MODIFIERKEYS_FLAGS, POWER_REQUEST_CONTEXT_VERSION},
            Threading::{POWER_REQUEST_CONTEXT_SIMPLE_STRING, REASON_CONTEXT, REASON_CONTEXT_0},
        },
        UI::Shell::{DragQueryFileW, HDROP, SHOpenFolderAndSelectItems, SHParseDisplayName},
    },
    core::{PCWSTR, PWSTR, Ref, implement},
};

pub fn show_in_explorer(path: &Path) -> Result<(), String> {
    let wide_path: Vec<u16> = path.as_os_str().encode_wide().chain([0]).collect();
    let result = unsafe {
        CoInitializeEx(None, COINIT_APARTMENTTHREADED)
            .ok()
            .map_err(|err| format!("Could not initialize File Explorer: {err}"))?;

        let mut item = ptr::null_mut();
        // An empty selection array tells Explorer to open the item's parent and select it.
        let result = SHParseDisplayName(PCWSTR(wide_path.as_ptr()), None, &mut item, 0, None)
            .and_then(|()| SHOpenFolderAndSelectItems(item, None, 0));
        CoTaskMemFree(Some(item.cast()));
        CoUninitialize();
        result
    };
    result.map_err(|err| format!("Could not show the image in File Explorer: {err}"))
}

fn window_handle(window: &impl HasWindowHandle) -> Result<HWND, String> {
    let window_handle = window.window_handle().map_err(|err| err.to_string())?;
    match window_handle.as_raw() {
        RawWindowHandle::Win32(window) => Ok(HWND(window.hwnd.get() as *mut _)),
        _ => Err("The app window is unavailable.".into()),
    }
}

pub struct FileDrop {
    pub position: Pos2,
    pub paths: Vec<PathBuf>,
}

struct DragState {
    enabled: bool,
    supports_files: bool,
    hover: Option<Pos2>,
    drops: VecDeque<FileDrop>,
}

/// Registers the organizer as a shell drop target on its GUI thread.
pub struct ExplorerDropTarget {
    hwnd: HWND,
    state: Rc<RefCell<DragState>>,
}

impl ExplorerDropTarget {
    pub fn install(window: &impl HasWindowHandle, ctx: &egui::Context) -> Result<Self, String> {
        let hwnd = window_handle(window)?;
        let state = Rc::new(RefCell::new(DragState {
            enabled: true,
            supports_files: false,
            hover: None,
            drops: VecDeque::new(),
        }));
        let target: IDropTarget = DropTarget {
            hwnd,
            ctx: ctx.clone(),
            state: Rc::clone(&state),
        }
        .into();

        // OLE keeps its own interface reference while the target is registered.
        unsafe {
            OleInitialize(None).map_err(|err| format!("Could not initialize file drops: {err}"))?;
            if let Err(err) = RegisterDragDrop(hwnd, &target) {
                OleUninitialize();
                return Err(format!("Could not enable Explorer file drops: {err}"));
            }
        }
        Ok(Self { hwnd, state })
    }

    pub fn set_enabled(&self, enabled: bool) {
        let mut state = self.state.borrow_mut();
        state.enabled = enabled;
        if !enabled {
            state.hover = None;
            state.drops.clear();
        }
    }

    pub fn hover(&self) -> Option<Pos2> {
        self.state.borrow().hover
    }

    pub fn take_drop(&self) -> Option<FileDrop> {
        self.state.borrow_mut().drops.pop_front()
    }
}

impl Drop for ExplorerDropTarget {
    fn drop(&mut self) {
        // Rc keeps registration and cleanup on the GUI thread that initialized OLE.
        unsafe {
            let _ = RevokeDragDrop(self.hwnd);
            OleUninitialize();
        }
    }
}

// Shell callbacks and our Rc state must stay in the registering STA.
#[implement(IDropTarget, Agile = false)]
struct DropTarget {
    hwnd: HWND,
    ctx: egui::Context,
    state: Rc<RefCell<DragState>>,
}

impl DropTarget {
    fn client_position(&self, screen: &POINTL) -> Option<Pos2> {
        // OLE gives screen coordinates. egui uses window-local logical points.
        let mut client = POINT {
            x: screen.x,
            y: screen.y,
        };
        if !unsafe { ScreenToClient(self.hwnd, &mut client) }.as_bool() {
            return None;
        }
        let scale = self.ctx.pixels_per_point();
        Some(egui::pos2(client.x as f32 / scale, client.y as f32 / scale))
    }

    fn update_hover(&self, screen: &POINTL, effect: &mut DROPEFFECT) {
        let may_copy = {
            let state = self.state.borrow();
            state.enabled && state.supports_files && effect.contains(DROPEFFECT_COPY)
        };
        let position = if may_copy {
            self.client_position(screen)
        } else {
            None
        };
        *effect = if position.is_some() {
            DROPEFFECT_COPY
        } else {
            DROPEFFECT_NONE
        };
        let previous = std::mem::replace(&mut self.state.borrow_mut().hover, position);
        if previous != position {
            self.ctx.request_repaint_of(egui::ViewportId::ROOT);
        }
    }

    fn finish_drag(&self) {
        let mut state = self.state.borrow_mut();
        state.supports_files = false;
        let was_hovering = state.hover.take().is_some();
        drop(state);
        if was_hovering {
            self.ctx.request_repaint_of(egui::ViewportId::ROOT);
        }
    }
}

#[allow(non_snake_case)]
impl IDropTarget_Impl for DropTarget_Impl {
    fn DragEnter(
        &self,
        object: Ref<IDataObject>,
        _modifiers: MODIFIERKEYS_FLAGS,
        screen: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        let supports_files = object
            .as_ref()
            .is_some_and(|object| unsafe { object.QueryGetData(&file_format()).is_ok() });
        self.state.borrow_mut().supports_files = supports_files;
        // OLE owns this in/out pointer for the duration of the callback.
        if let Some(effect) = unsafe { effect.as_mut() } {
            self.update_hover(screen, effect);
        }
        Ok(())
    }

    fn DragOver(
        &self,
        _modifiers: MODIFIERKEYS_FLAGS,
        screen: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        if let Some(effect) = unsafe { effect.as_mut() } {
            self.update_hover(screen, effect);
        }
        Ok(())
    }

    fn DragLeave(&self) -> windows::core::Result<()> {
        self.finish_drag();
        Ok(())
    }

    fn Drop(
        &self,
        object: Ref<IDataObject>,
        _modifiers: MODIFIERKEYS_FLAGS,
        screen: &POINTL,
        effect: *mut DROPEFFECT,
    ) -> windows::core::Result<()> {
        let may_copy = {
            let state = self.state.borrow();
            state.enabled && state.supports_files
        };
        self.finish_drag();
        if let Some(effect) = unsafe { effect.as_mut() } {
            let can_drop = may_copy && effect.contains(DROPEFFECT_COPY);
            *effect = DROPEFFECT_NONE;
            if can_drop
                && let Some(position) = self.client_position(screen)
                && let Some(object) = object.as_ref()
            {
                let paths = shell_paths(object);
                if !paths.is_empty() && self.state.borrow().enabled {
                    self.state
                        .borrow_mut()
                        .drops
                        .push_back(FileDrop { position, paths });
                    *effect = DROPEFFECT_COPY;
                    self.ctx.request_repaint_of(egui::ViewportId::ROOT);
                }
            }
        }
        Ok(())
    }
}

fn file_format() -> FORMATETC {
    FORMATETC {
        cfFormat: CF_HDROP.0,
        ptd: ptr::null_mut(),
        dwAspect: DVASPECT_CONTENT.0 as u32,
        lindex: -1,
        tymed: TYMED_HGLOBAL.0 as u32,
    }
}

struct StorageMedium(STGMEDIUM);

impl Drop for StorageMedium {
    fn drop(&mut self) {
        unsafe { ReleaseStgMedium(&mut self.0) };
    }
}

fn shell_paths(object: &IDataObject) -> Vec<PathBuf> {
    let Ok(medium) = (unsafe { object.GetData(&file_format()) }) else {
        return Vec::new();
    };
    let medium = StorageMedium(medium);
    if medium.0.tymed != TYMED_HGLOBAL.0 as u32 {
        return Vec::new();
    }
    // The CF_HDROP format represents a shell-owned DROPFILES block in hGlobal.
    let drop = HDROP(unsafe { medium.0.u.hGlobal }.0);
    if drop.0.is_null() {
        return Vec::new();
    }
    let count = unsafe { DragQueryFileW(drop, u32::MAX, None) };
    (0..count)
        .filter_map(|index| {
            let length = unsafe { DragQueryFileW(drop, index, None) } as usize;
            if length == 0 {
                return None;
            }
            let mut path = vec![0; length + 1];
            let written = unsafe { DragQueryFileW(drop, index, Some(&mut path)) } as usize;
            (written == length).then(|| PathBuf::from(OsString::from_wide(&path[..written])))
        })
        .collect()
}

pub struct DisplayWakeGuard(HANDLE);

impl DisplayWakeGuard {
    pub fn new() -> Result<Self, String> {
        let mut reason: Vec<u16> = "Stillframe is displaying a slideshow.\0"
            .encode_utf16()
            .collect();
        let context = REASON_CONTEXT {
            Version: POWER_REQUEST_CONTEXT_VERSION,
            Flags: POWER_REQUEST_CONTEXT_SIMPLE_STRING,
            Reason: REASON_CONTEXT_0 {
                SimpleReasonString: PWSTR(reason.as_mut_ptr()),
            },
        };
        unsafe {
            let handle = PowerCreateRequest(&context)
                .map_err(|err| format!("Could not keep your display awake: {err}"))?;
            if let Err(err) = PowerSetRequest(handle, PowerRequestDisplayRequired) {
                let _ = CloseHandle(handle);
                return Err(format!("Could not keep your display awake: {err}"));
            }
            // The display request alone does not prevent automatic system sleep on some PCs.
            if let Err(err) = PowerSetRequest(handle, PowerRequestSystemRequired) {
                let _ = PowerClearRequest(handle, PowerRequestDisplayRequired);
                let _ = CloseHandle(handle);
                return Err(format!("Could not keep your display awake: {err}"));
            }
            Ok(Self(handle))
        }
    }
}

impl Drop for DisplayWakeGuard {
    fn drop(&mut self) {
        unsafe {
            let _ = PowerClearRequest(self.0, PowerRequestSystemRequired);
            let _ = PowerClearRequest(self.0, PowerRequestDisplayRequired);
            let _ = CloseHandle(self.0);
        }
    }
}

fn window_monitor(window: &impl HasWindowHandle) -> Option<MONITORINFO> {
    let hwnd = window_handle(window).ok()?;
    let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
    let mut info = MONITORINFO {
        cbSize: std::mem::size_of::<MONITORINFO>() as u32,
        ..Default::default()
    };
    unsafe { GetMonitorInfoW(monitor, &mut info) }
        .as_bool()
        .then_some(info)
}

fn point_rect(rect: RECT, ctx: &egui::Context) -> Rect {
    let scale = ctx.pixels_per_point();
    Rect::from_min_max(
        egui::pos2(rect.left as f32 / scale, rect.top as f32 / scale),
        egui::pos2(rect.right as f32 / scale, rect.bottom as f32 / scale),
    )
}

pub fn work_area(window: &impl HasWindowHandle, ctx: &egui::Context) -> Option<Rect> {
    window_monitor(window).map(|info| point_rect(info.rcWork, ctx))
}

pub fn monitor_rect(window: &impl HasWindowHandle, ctx: &egui::Context) -> Option<Rect> {
    window_monitor(window).map(|info| point_rect(info.rcMonitor, ctx))
}
