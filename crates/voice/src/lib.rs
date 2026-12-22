//! Native voice engine: microphone capture, speaker playback, and the WebRTC
//! live-conversation peer.
//!
//! napi-free by design. `omp-natives` wraps these types in thin `#[napi]`
//! adapters, so the webrtc/opus dependency graph compiles once into this
//! rlib and rebuilds only when voice code changes — never when the N-API
//! surface elsewhere in the addon does.
//!
//! # Architecture
//! ```text
//! JS (packages/natives) -> #[napi] adapters (omp-natives audio.rs / live.rs)
//!   -> omp_voice::device (host device enumeration; ids to open devices by)
//!   -> omp_voice::audio  (capture/playback engine over in-house OS backends)
//!   -> omp_voice::live   (WebRTC peer + Opus media, feeds audio playback)
//! ```
//!
//! Other hosts (Tern) depend on this crate directly: [`device::list_inputs`]
//! and [`device::list_outputs`] for pickers, [`audio::CaptureStream`] for the
//! microphone, and [`live::LivePeerCore`] for the peer and its speaker.
//!
//! Async entry points ([`live::LivePeerCore::create_offer`] and friends) run
//! on the caller's ambient tokio runtime — napi-rs's `tokio_rt` inside the
//! addon. Callback fields ([`live::LiveCallbacks`]) are invoked from tokio
//! worker threads and must not block.

pub mod audio;
pub mod device;
pub mod dump;
mod input_mute;
pub mod live;
pub mod loopback;
pub mod processing;

/// Engine-level result: a human-readable failure message the N-API layer maps
/// to a JS error verbatim.
pub type VoiceResult<T> = std::result::Result<T, String>;
