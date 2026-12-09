//! Plugin editor windows. Real implementation is macOS-only (`editor_mac`);
//! elsewhere opening an editor reports a clear error.

#[cfg(target_os = "macos")]
pub use crate::editor_mac::Editor;

#[cfg(not(target_os = "macos"))]
pub struct Editor;

#[cfg(not(target_os = "macos"))]
impl Editor {
    pub fn open_vst3(
        _key: &str,
        _title: &str,
        _view: vst3::ComPtr<vst3::Steinberg::IPlugView>,
    ) -> Result<Editor, String> {
        Err("plugin windows are only supported on macOS".into())
    }
    pub fn focus(&self) {}
}
