//! Plugin editor windows on macOS: a plain `NSWindow` per open editor.
//!
//! VST3 views are attached to the window's content view (`IPlugView`), and
//! their resize requests go through `PlugFrame`. Audio Units try, in order: the
//! AUv2 Cocoa view factory, the AUv3 view controller, and Apple's generic
//! parameter view.

use std::cell::RefCell;
use std::ffi::c_void;
use std::ptr::{self, NonNull};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use dispatch2::DispatchQueue;
use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, ProtocolObject};
use objc2::{define_class, msg_send, DefinedClass, MainThreadMarker, MainThreadOnly};
use objc2_app_kit::{
    NSApplication, NSBackingStoreType, NSView, NSViewController, NSWindow, NSWindowDelegate, NSWindowStyleMask,
};
use objc2_audio_toolbox::{AudioUnit, AudioUnitCocoaViewInfo, AudioUnitGetProperty, AudioUnitGetPropertyInfo};
use objc2_core_foundation::{CFRetained, CFRunLoop, CFString, CFURL, kCFRunLoopDefaultMode};
use objc2_foundation::{NSBundle, NSNotification, NSObject, NSObjectProtocol, NSPoint, NSRect, NSSize, NSString, NSURL};
use vst3::Steinberg::*;
use vst3::{ComPtr, ComWrapper};

use crate::au::AuInstance;
use crate::vst3host::com::PlugFrame;

#[link(name = "CoreAudioKit", kind = "framework")]
extern "C" {}

const PROP_COCOA_UI: u32 = 31;
const PROP_REQUEST_VIEW_CONTROLLER: u32 = 56;

type ResizeHook = Box<dyn Fn(f64, f64)>;

pub struct DelegateIvars {
    key: String,
    on_resize: RefCell<Option<ResizeHook>>,
}

define_class!(
    #[unsafe(super(NSObject))]
    #[thread_kind = MainThreadOnly]
    #[name = "StashFxEditorWindowDelegate"]
    #[ivars = DelegateIvars]
    struct WinDelegate;

    unsafe impl NSObjectProtocol for WinDelegate {}

    unsafe impl NSWindowDelegate for WinDelegate {
        #[unsafe(method(windowWillClose:))]
        fn window_will_close(&self, _n: &NSNotification) {
            // Deferred: the controller drops this delegate in response, which
            // must not happen while AppKit is still inside our method.
            let key = self.ivars().key.clone();
            DispatchQueue::main().exec_async(move || crate::notify_editor_closed(key));
        }

        #[unsafe(method(windowDidResize:))]
        fn window_did_resize(&self, n: &NSNotification) {
            let Some(obj) = n.object() else { return };
            let Ok(win) = obj.downcast::<NSWindow>() else { return };
            if let Some(view) = win.contentView() {
                let s = view.frame().size;
                if let Some(f) = self.ivars().on_resize.borrow().as_ref() {
                    f(s.width, s.height);
                }
            }
        }
    }
);

impl WinDelegate {
    fn new(mtm: MainThreadMarker, key: &str) -> Retained<Self> {
        let this = Self::alloc(mtm).set_ivars(DelegateIvars { key: key.to_string(), on_resize: RefCell::new(None) });
        unsafe { msg_send![super(this), init] }
    }
}

/// Lets the `PlugFrame` resize closure (which must be `Send`) hold the
/// window. It is only ever invoked on the main thread.
struct MainOnly<T>(T);
unsafe impl<T> Send for MainOnly<T> {}
impl<T> MainOnly<T> {
    fn get(&self) -> &T {
        &self.0
    }
}

enum Content {
    Vst3 { view: ComPtr<IPlugView>, frame: ComWrapper<PlugFrame> },
    Au { _view: Retained<NSView>, _owner: Option<Retained<AnyObject>>, dirty: Arc<AtomicBool> },
}

pub struct Editor {
    window: Retained<NSWindow>,
    delegate: Retained<WinDelegate>,
    content: Content,
}

fn mtm() -> Result<MainThreadMarker, String> {
    MainThreadMarker::new().ok_or_else(|| "editor windows must be opened on the main thread".to_string())
}

fn make_window(mtm: MainThreadMarker, key: &str, title: &str, w: f64, h: f64, resizable: bool) -> (Retained<NSWindow>, Retained<WinDelegate>) {
    let mut style = NSWindowStyleMask::Titled | NSWindowStyleMask::Closable | NSWindowStyleMask::Miniaturizable;
    if resizable {
        style |= NSWindowStyleMask::Resizable;
    }
    let rect = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(w.max(120.0), h.max(60.0)));
    let window = unsafe {
        NSWindow::initWithContentRect_styleMask_backing_defer(NSWindow::alloc(mtm), rect, style, NSBackingStoreType::Buffered, false)
    };
    unsafe { window.setReleasedWhenClosed(false) };
    window.setTitle(&NSString::from_str(title));
    let delegate = WinDelegate::new(mtm, key);
    window.setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    (window, delegate)
}

fn show(mtm: MainThreadMarker, window: &NSWindow) {
    window.center();
    window.makeKeyAndOrderFront(None);
    #[allow(deprecated)]
    NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
}

impl Editor {
    pub fn open_vst3(key: &str, title: &str, view: ComPtr<IPlugView>) -> Result<Editor, String> {
        let mtm = mtm()?;
        unsafe {
            if view.isPlatformTypeSupported(kPlatformTypeNSView) != kResultOk {
                return Err("this plugin's editor does not support macOS windows".into());
            }
            let mut r = ViewRect { left: 0, top: 0, right: 0, bottom: 0 };
            view.getSize(&mut r);
            let (w, h) = ((r.right - r.left) as f64, (r.bottom - r.top) as f64);
            let resizable = view.canResize() == kResultTrue;
            let (window, delegate) = make_window(mtm, key, title, w, h, resizable);

            let win = MainOnly(window.clone());
            let frame = ComWrapper::new(PlugFrame {
                resize: Mutex::new(Some(Box::new(move |w, h| {
                    win.get().setContentSize(NSSize::new(w as f64, h as f64));
                    true
                }))),
            });
            if let Some(f) = frame.to_com_ptr::<IPlugFrame>() {
                view.setFrame(f.as_ptr());
            }
            let content_view = window.contentView().ok_or("window has no content view")?;
            let parent = Retained::as_ptr(&content_view) as *mut c_void;
            if view.attached(parent, kPlatformTypeNSView) != kResultOk {
                view.setFrame(ptr::null_mut());
                window.setDelegate(None);
                window.close();
                return Err("the plugin failed to open its editor".into());
            }
            if resizable {
                let v = view.clone();
                *delegate.ivars().on_resize.borrow_mut() = Some(Box::new(move |w, h| {
                    let mut r = ViewRect { left: 0, top: 0, right: w as i32, bottom: h as i32 };
                    v.onSize(&mut r);
                }));
            }
            show(mtm, &window);
            Ok(Editor { window, delegate, content: Content::Vst3 { view, frame } })
        }
    }

    pub fn open_au(key: &str, title: &str, inst: &AuInstance) -> Result<Editor, String> {
        let mtm = mtm()?;
        let unit = inst.raw();
        let (view, owner) = unsafe {
            cocoa_view(unit)
                .or_else(|| view_controller(unit))
                .or_else(|| generic_view(unit))
                .ok_or("this Audio Unit has no editor window")?
        };
        let size = view.frame().size;
        let (window, delegate) = make_window(mtm, key, title, size.width, size.height, false);
        window.setContentView(Some(&view));
        show(mtm, &window);
        // The UI may change anything; have the parent re-read the preset.
        inst.dirty.store(true, Ordering::Relaxed);
        Ok(Editor {
            window,
            delegate,
            content: Content::Au { _view: view, _owner: owner, dirty: inst.dirty.clone() },
        })
    }

    pub fn focus(&self) {
        self.window.makeKeyAndOrderFront(None);
        if let Some(mtm) = MainThreadMarker::new() {
            #[allow(deprecated)]
            NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
        }
    }
}

impl Drop for Editor {
    fn drop(&mut self) {
        // Detach first so `close()` doesn't call back into the controller.
        self.window.setDelegate(None);
        self.delegate.ivars().on_resize.borrow_mut().take();
        match &self.content {
            Content::Vst3 { view, frame } => unsafe {
                view.removed();
                view.setFrame(ptr::null_mut());
                if let Ok(mut r) = frame.resize.lock() {
                    r.take();
                }
            },
            Content::Au { dirty, .. } => {
                self.window.setContentView(None);
                dirty.store(true, Ordering::Relaxed);
            }
        }
        self.window.close();
    }
}

// ---------------------------------------------------------------- AU views

/// AUv2 custom Cocoa UI via the plugin's `AUCocoaUIBase` factory class.
unsafe fn cocoa_view(unit: AudioUnit) -> Option<(Retained<NSView>, Option<Retained<AnyObject>>)> {
    let mut size = 0u32;
    if AudioUnitGetPropertyInfo(unit, PROP_COCOA_UI, 0, 0, &mut size, ptr::null_mut()) != 0
        || (size as usize) < size_of::<AudioUnitCocoaViewInfo>()
    {
        return None;
    }
    // Variable-length struct: URL followed by N class names.
    let mut buf = vec![0u8; size as usize];
    if AudioUnitGetProperty(unit, PROP_COCOA_UI, 0, 0, NonNull::new_unchecked(buf.as_mut_ptr() as *mut c_void), NonNull::from(&mut size)) != 0 {
        return None;
    }
    let count = (size as usize - size_of::<*const c_void>()) / size_of::<*const c_void>();
    let words = buf.as_ptr() as *const *mut c_void;
    let url = CFRetained::from_raw(NonNull::new(*words as *mut CFURL)?);
    let classes: Vec<CFRetained<CFString>> = (0..count)
        .filter_map(|i| NonNull::new(*words.add(1 + i) as *mut CFString).map(|p| CFRetained::from_raw(p)))
        .collect();
    let class_name = classes.first()?;
    // CFURL / CFString are toll-free bridged with NSURL / NSString.
    let ns_url = &*(CFRetained::as_ptr(&url).as_ptr() as *const NSURL);
    let ns_name = &*(CFRetained::as_ptr(class_name).as_ptr() as *const NSString);
    let bundle = NSBundle::bundleWithURL(ns_url)?;
    let cls: &AnyClass = bundle.classNamed(ns_name)?;
    let factory: Retained<AnyObject> = msg_send![cls, new];
    let view: Option<Retained<NSView>> =
        msg_send![&*factory, uiViewForAudioUnit: unit, withSize: NSSize::new(800.0, 500.0)];
    Some((view?, Some(factory)))
}

/// AUv3 (and bridged v2) view controller, delivered asynchronously.
unsafe fn view_controller(unit: AudioUnit) -> Option<(Retained<NSView>, Option<Retained<AnyObject>>)> {
    let slot: Arc<Mutex<Option<MainOnly<Option<Retained<NSViewController>>>>>> = Arc::new(Mutex::new(None));
    let s2 = slot.clone();
    let block = block2::RcBlock::new(move |vc: *mut NSViewController| {
        let vc = Retained::retain(vc);
        if let Ok(mut g) = s2.lock() {
            *g = Some(MainOnly(vc));
        }
    });
    let raw: *const block2::Block<dyn Fn(*mut NSViewController)> = &*block;
    let st = objc2_audio_toolbox::AudioUnitSetProperty(
        unit,
        PROP_REQUEST_VIEW_CONTROLLER,
        0,
        0,
        &raw as *const _ as *const c_void,
        size_of::<*const c_void>() as u32,
    );
    if st != 0 {
        return None;
    }
    let deadline = Instant::now() + Duration::from_secs(5);
    let vc = loop {
        if let Some(MainOnly(vc)) = slot.lock().ok()?.take() {
            break vc?;
        }
        if Instant::now() > deadline {
            return None;
        }
        CFRunLoop::run_in_mode(kCFRunLoopDefaultMode, 0.02, true);
    };
    let view = vc.view();
    let mut size = vc.preferredContentSize();
    if size.width < 1.0 || size.height < 1.0 {
        size = view.frame().size;
    }
    if size.width < 1.0 || size.height < 1.0 {
        size = NSSize::new(640.0, 400.0);
    }
    view.setFrameSize(size);
    Some((view, Some(Retained::into_super(Retained::into_super(vc)).into())))
}

/// Apple's generic slider UI (CoreAudioKit `AUGenericView`).
unsafe fn generic_view(unit: AudioUnit) -> Option<(Retained<NSView>, Option<Retained<AnyObject>>)> {
    let cls = AnyClass::get(c"AUGenericView")?;
    let obj: *mut AnyObject = msg_send![cls, alloc];
    let view: *mut NSView = msg_send![obj, initWithAudioUnit: unit];
    Some((Retained::from_raw(view)?, None))
}
