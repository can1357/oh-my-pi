//! Blocking work scheduling for N-API exports.
//!
//! # Overview
//! Runs CPU-bound or blocking Rust work off the JavaScript thread via napi's
//! `Task` trait, with cancellation support. Native builds execute on libuv's
//! thread pool with profiling; WebAssembly builds use the same N-API task
//! contract without host-only runtime dependencies.
//!
//! # Cancellation
//! Pass a `CancelToken` to blocking tasks. Work must check
//! `CancelToken::heartbeat()` periodically to respect cancellation.

#[cfg(not(target_family = "wasm"))]
mod native;
#[cfg(not(target_family = "wasm"))]
pub use native::*;
#[cfg(not(target_family = "wasm"))]
pub(crate) use native::{
	catch_worker_panic, dispose_panic_payload, filesystem_runtime, on_filesystem_runtime,
};

#[cfg(target_family = "wasm")]
mod wasm;
#[cfg(target_family = "wasm")]
pub use wasm::*;
