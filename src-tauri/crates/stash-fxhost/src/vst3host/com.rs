//! Host-side COM objects a VST3 plugin expects to talk to: the host
//! application (which also allocates messages for controller ↔ processor
//! chatter — JUCE and VSTGUI plugins rely on it), the component handler that
//! receives GUI parameter edits, a memory `IBStream` for state, the
//! `IParameterChanges` we feed into `process()`, and the `IPlugFrame` an
//! editor uses to ask for a resize.

use std::cell::Cell;
use std::collections::HashMap;
use std::ffi::{c_void, CStr, CString};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use vst3::Steinberg::Vst::*;
use vst3::Steinberg::*;
use vst3::{Class, ComPtr, ComWrapper, Interface};

pub fn tuid_eq(a: &TUID, guid: &[u8; 16]) -> bool {
    a.iter().zip(guid.iter()).all(|(x, y)| *x as u8 == *y)
}

pub fn write_wstr(src: &str, dst: &mut [TChar]) {
    let mut n = 0;
    for (s, d) in src.encode_utf16().zip(dst.iter_mut()) {
        *d = s;
        n += 1;
    }
    if n < dst.len() {
        dst[n] = 0;
    } else if let Some(last) = dst.last_mut() {
        *last = 0;
    }
}

pub fn read_wstr(src: &[TChar]) -> String {
    let len = src.iter().position(|c| *c == 0).unwrap_or(src.len());
    String::from_utf16_lossy(&src[..len])
}

pub fn read_cstr(src: &[std::ffi::c_char]) -> String {
    let len = src.iter().position(|c| *c == 0).unwrap_or(src.len());
    let bytes: Vec<u8> = src[..len].iter().map(|c| *c as u8).collect();
    String::from_utf8_lossy(&bytes).into_owned()
}

/// Hand a fresh object out through a COM `**obj` out-parameter.
unsafe fn hand_out<I: Interface>(p: Option<ComPtr<I>>, out: *mut *mut c_void) -> tresult {
    match p {
        Some(p) => {
            *out = p.into_raw() as *mut c_void;
            kResultOk
        }
        None => {
            *out = std::ptr::null_mut();
            kNoInterface
        }
    }
}

// ---------------------------------------------------------------- host app

pub struct HostApp;

impl Class for HostApp {
    type Interfaces = (IHostApplication,);
}

impl IHostApplicationTrait for HostApp {
    unsafe fn getName(&self, name: *mut String128) -> tresult {
        write_wstr("Stash", &mut *name);
        kResultOk
    }

    unsafe fn createInstance(
        &self,
        cid: *mut TUID,
        iid: *mut TUID,
        obj: *mut *mut c_void,
    ) -> tresult {
        let wants = |guid: &[u8; 16]| {
            (!cid.is_null() && tuid_eq(&*cid, guid)) || (!iid.is_null() && tuid_eq(&*iid, guid))
        };
        if wants(&IMessage::IID) {
            return hand_out(ComWrapper::new(HostMessage::new()).to_com_ptr::<IMessage>(), obj);
        }
        if wants(&IAttributeList::IID) {
            return hand_out(ComWrapper::new(AttrList::default()).to_com_ptr::<IAttributeList>(), obj);
        }
        *obj = std::ptr::null_mut();
        kResultFalse
    }
}

// ------------------------------------------------------- messages / attrs

pub struct HostMessage {
    id: Mutex<Option<CString>>,
    attrs: ComPtr<IAttributeList>,
}

impl HostMessage {
    fn new() -> Self {
        Self {
            id: Mutex::new(None),
            attrs: ComWrapper::new(AttrList::default())
                .to_com_ptr::<IAttributeList>()
                .expect("IAttributeList"),
        }
    }
}

impl Class for HostMessage {
    type Interfaces = (IMessage,);
}

impl IMessageTrait for HostMessage {
    unsafe fn getMessageID(&self) -> FIDString {
        self.id
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|s| s.as_ptr()))
            .unwrap_or(std::ptr::null())
    }

    unsafe fn setMessageID(&self, id: FIDString) {
        if let Ok(mut g) = self.id.lock() {
            *g = (!id.is_null()).then(|| CStr::from_ptr(id).to_owned());
        }
    }

    unsafe fn getAttributes(&self) -> *mut IAttributeList {
        self.attrs.as_ptr()
    }
}

enum Attr {
    Int(i64),
    Float(f64),
    Str(Vec<u16>),
    Bin(Vec<u8>),
}

#[derive(Default)]
pub struct AttrList {
    map: Mutex<HashMap<String, Attr>>,
}

impl Class for AttrList {
    type Interfaces = (IAttributeList,);
}

unsafe fn attr_key(id: IAttributeList_::AttrID) -> Option<String> {
    (!id.is_null()).then(|| CStr::from_ptr(id).to_string_lossy().into_owned())
}

impl IAttributeListTrait for AttrList {
    unsafe fn setInt(&self, id: IAttributeList_::AttrID, value: int64) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        self.map.lock().unwrap().insert(k, Attr::Int(value));
        kResultOk
    }

    unsafe fn getInt(&self, id: IAttributeList_::AttrID, value: *mut int64) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        match self.map.lock().unwrap().get(&k) {
            Some(Attr::Int(v)) => {
                *value = *v;
                kResultOk
            }
            _ => kResultFalse,
        }
    }

    unsafe fn setFloat(&self, id: IAttributeList_::AttrID, value: f64) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        self.map.lock().unwrap().insert(k, Attr::Float(value));
        kResultOk
    }

    unsafe fn getFloat(&self, id: IAttributeList_::AttrID, value: *mut f64) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        match self.map.lock().unwrap().get(&k) {
            Some(Attr::Float(v)) => {
                *value = *v;
                kResultOk
            }
            _ => kResultFalse,
        }
    }

    unsafe fn setString(&self, id: IAttributeList_::AttrID, string: *const TChar) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        if string.is_null() {
            return kInvalidArgument;
        }
        let mut len = 0;
        while *string.add(len) != 0 {
            len += 1;
        }
        let v = std::slice::from_raw_parts(string, len).to_vec();
        self.map.lock().unwrap().insert(k, Attr::Str(v));
        kResultOk
    }

    unsafe fn getString(
        &self,
        id: IAttributeList_::AttrID,
        string: *mut TChar,
        size_in_bytes: uint32,
    ) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        let map = self.map.lock().unwrap();
        let Some(Attr::Str(v)) = map.get(&k) else { return kResultFalse };
        let cap = size_in_bytes as usize / 2;
        if cap == 0 {
            return kResultFalse;
        }
        let n = v.len().min(cap - 1);
        std::ptr::copy_nonoverlapping(v.as_ptr(), string, n);
        *string.add(n) = 0;
        kResultOk
    }

    unsafe fn setBinary(
        &self,
        id: IAttributeList_::AttrID,
        data: *const c_void,
        size_in_bytes: uint32,
    ) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        let v = if data.is_null() {
            Vec::new()
        } else {
            std::slice::from_raw_parts(data as *const u8, size_in_bytes as usize).to_vec()
        };
        self.map.lock().unwrap().insert(k, Attr::Bin(v));
        kResultOk
    }

    unsafe fn getBinary(
        &self,
        id: IAttributeList_::AttrID,
        data: *mut *const c_void,
        size_in_bytes: *mut uint32,
    ) -> tresult {
        let Some(k) = attr_key(id) else { return kInvalidArgument };
        let map = self.map.lock().unwrap();
        let Some(Attr::Bin(v)) = map.get(&k) else { return kResultFalse };
        // The buffer lives as long as the attribute does — the SDK's own host
        // implementation has the same contract.
        *data = v.as_ptr() as *const c_void;
        *size_in_bytes = v.len() as uint32;
        kResultOk
    }
}

// --------------------------------------------------------- component handler

/// Receives parameter edits from the plugin's own GUI. Each edit is queued for
/// the processor (split controller/processor plugins only see GUI moves through
/// `inputParameterChanges`) and flags the slot dirty so the app re-reads the
/// state before it persists the chain.
pub struct ComponentHandler {
    pub to_processor: Arc<Mutex<rtrb::Producer<(u32, f64)>>>,
    pub dirty: Arc<AtomicBool>,
}

impl Class for ComponentHandler {
    type Interfaces = (IComponentHandler,);
}

impl IComponentHandlerTrait for ComponentHandler {
    unsafe fn beginEdit(&self, _id: ParamID) -> tresult {
        kResultOk
    }

    unsafe fn performEdit(&self, id: ParamID, value: ParamValue) -> tresult {
        if let Ok(mut q) = self.to_processor.lock() {
            let _ = q.push((id, value));
        }
        self.dirty.store(true, Ordering::Relaxed);
        kResultOk
    }

    unsafe fn endEdit(&self, _id: ParamID) -> tresult {
        self.dirty.store(true, Ordering::Relaxed);
        kResultOk
    }

    unsafe fn restartComponent(&self, _flags: int32) -> tresult {
        // Latency / IO / param-title changes: nothing to rebuild for a live
        // monitoring chain; preset loads from the plugin's own browser mark
        // the slot dirty so the new state gets persisted.
        self.dirty.store(true, Ordering::Relaxed);
        kResultOk
    }
}

// ------------------------------------------------------------------ stream

/// In-memory `IBStream` used for `getState` / `setState`.
#[derive(Default)]
pub struct MemStream {
    inner: Mutex<(Vec<u8>, usize)>,
}

impl MemStream {
    pub fn with_data(data: Vec<u8>) -> Self {
        Self {
            inner: Mutex::new((data, 0)),
        }
    }
}

impl Class for MemStream {
    type Interfaces = (IBStream,);
}

/// A COM stream plus a handle to read the bytes back once the plugin is done.
pub fn new_stream(data: Vec<u8>) -> (ComWrapper<MemStream>, ComPtr<IBStream>) {
    let w = ComWrapper::new(MemStream::with_data(data));
    let p = w.to_com_ptr::<IBStream>().expect("IBStream");
    (w, p)
}

pub fn stream_bytes(w: &ComWrapper<MemStream>) -> Vec<u8> {
    w.inner.lock().unwrap().0.clone()
}

impl IBStreamTrait for MemStream {
    unsafe fn read(&self, buffer: *mut c_void, num_bytes: int32, num_read: *mut int32) -> tresult {
        let mut g = self.inner.lock().unwrap();
        let (data, pos) = &mut *g;
        let n = (num_bytes.max(0) as usize).min(data.len().saturating_sub(*pos));
        if n > 0 {
            std::ptr::copy_nonoverlapping(data.as_ptr().add(*pos), buffer as *mut u8, n);
        }
        *pos += n;
        if !num_read.is_null() {
            *num_read = n as int32;
        }
        kResultOk
    }

    unsafe fn write(
        &self,
        buffer: *mut c_void,
        num_bytes: int32,
        num_written: *mut int32,
    ) -> tresult {
        let mut g = self.inner.lock().unwrap();
        let (data, pos) = &mut *g;
        let n = num_bytes.max(0) as usize;
        let end = *pos + n;
        if data.len() < end {
            data.resize(end, 0);
        }
        if n > 0 {
            std::ptr::copy_nonoverlapping(buffer as *const u8, data.as_mut_ptr().add(*pos), n);
        }
        *pos = end;
        if !num_written.is_null() {
            *num_written = n as int32;
        }
        kResultOk
    }

    unsafe fn seek(&self, pos: int64, mode: int32, result: *mut int64) -> tresult {
        let mut g = self.inner.lock().unwrap();
        let (data, cur) = &mut *g;
        let base = match mode {
            0 => 0i64,
            1 => *cur as i64,
            2 => data.len() as i64,
            _ => return kInvalidArgument,
        };
        let next = base + pos;
        if next < 0 {
            return kInvalidArgument;
        }
        *cur = next as usize;
        if !result.is_null() {
            *result = next;
        }
        kResultOk
    }

    unsafe fn tell(&self, pos: *mut int64) -> tresult {
        if !pos.is_null() {
            *pos = self.inner.lock().unwrap().1 as int64;
        }
        kResultOk
    }
}

// -------------------------------------------------------- parameter changes

/// One parameter's single point (we flush GUI / API edits at sample 0).
pub struct ParamQueue {
    id: Cell<u32>,
    value: Cell<f64>,
}

impl Class for ParamQueue {
    type Interfaces = (IParamValueQueue,);
}

impl IParamValueQueueTrait for ParamQueue {
    unsafe fn getParameterId(&self) -> ParamID {
        self.id.get()
    }
    unsafe fn getPointCount(&self) -> int32 {
        1
    }
    unsafe fn getPoint(&self, index: int32, offset: *mut int32, value: *mut ParamValue) -> tresult {
        if index != 0 {
            return kInvalidArgument;
        }
        *offset = 0;
        *value = self.value.get();
        kResultOk
    }
    unsafe fn addPoint(&self, _offset: int32, _value: ParamValue, _index: *mut int32) -> tresult {
        kResultFalse
    }
}

pub const MAX_PARAM_CHANGES: usize = 64;

/// Preallocated change list — filled on the audio thread every block without
/// allocating.
pub struct ParamChanges {
    queues: Vec<ComWrapper<ParamQueue>>,
    count: Cell<usize>,
}

impl ParamChanges {
    pub fn new() -> Self {
        Self {
            queues: (0..MAX_PARAM_CHANGES)
                .map(|_| {
                    ComWrapper::new(ParamQueue {
                        id: Cell::new(0),
                        value: Cell::new(0.0),
                    })
                })
                .collect(),
            count: Cell::new(0),
        }
    }

    pub fn clear(&self) {
        self.count.set(0);
    }

    pub fn len(&self) -> usize {
        self.count.get()
    }

    /// Last write per id wins within a block.
    pub fn set(&self, id: u32, value: f64) {
        let n = self.count.get();
        for q in &self.queues[..n] {
            if q.id.get() == id {
                q.value.set(value);
                return;
            }
        }
        if n < self.queues.len() {
            self.queues[n].id.set(id);
            self.queues[n].value.set(value);
            self.count.set(n + 1);
        }
    }
}

impl Class for ParamChanges {
    type Interfaces = (IParameterChanges,);
}

impl IParameterChangesTrait for ParamChanges {
    unsafe fn getParameterCount(&self) -> int32 {
        self.count.get() as int32
    }
    unsafe fn getParameterData(&self, index: int32) -> *mut IParamValueQueue {
        if index < 0 || index as usize >= self.count.get() {
            return std::ptr::null_mut();
        }
        self.queues[index as usize]
            .as_com_ref::<IParamValueQueue>()
            .map(|r| r.as_ptr())
            .unwrap_or(std::ptr::null_mut())
    }
    unsafe fn addParameterData(&self, _id: *const ParamID, _index: *mut int32) -> *mut IParamValueQueue {
        std::ptr::null_mut()
    }
}

// ---------------------------------------------------------------- plug frame

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub type ResizeFn = Box<dyn Fn(i32, i32) -> bool + Send>;

/// Lets an editor ask its host window to resize.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub struct PlugFrame {
    pub resize: Mutex<Option<ResizeFn>>,
}

impl Class for PlugFrame {
    type Interfaces = (IPlugFrame,);
}

impl IPlugFrameTrait for PlugFrame {
    unsafe fn resizeView(&self, view: *mut IPlugView, new_size: *mut ViewRect) -> tresult {
        if new_size.is_null() {
            return kInvalidArgument;
        }
        let r = *new_size;
        let ok = self
            .resize
            .lock()
            .ok()
            .and_then(|g| g.as_ref().map(|f| f(r.right - r.left, r.bottom - r.top)))
            .unwrap_or(false);
        if ok && !view.is_null() {
            let mut r = r;
            ((*(*view).vtbl).onSize)(view, &mut r);
        }
        if ok {
            kResultOk
        } else {
            kResultFalse
        }
    }
}
