//! Platform plumbing shared by more than one module (CoreGraphics display
//! FFI, window-level ordering). Modules never import each other; anything
//! two of them need lives here.

pub mod displays;
pub mod window_level;
