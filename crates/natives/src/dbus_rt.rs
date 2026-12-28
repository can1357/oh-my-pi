//! Shared Tokio runtime for the crate's Linux D-Bus calls.
//!
//! `zbus::blocking` runs every call through `zbus::utils::block_on`, which,
//! with `zbus/tokio` enabled (`ashpd` and `atspi` turn it on), builds a
//! process-wide multi-thread runtime with one worker per CPU. Power
//! assertions, desktop application lookups, and xdg-desktop-portal calls
//! instead drive async `zbus` on this one-worker runtime, built on the first
//! D-Bus call. Cached connections (the power buses, `ashpd`'s portal
//! connection) keep their I/O tasks on the runtime that created them, so it
//! lives for the whole process. `atspi` also enables `zbus/async-io`, and zbus
//! picks Tokio only when a Tokio handle is current, so build and call zbus
//! connections inside [`run`] (or this runtime's `block_on`).

use std::{future::Future, sync::LazyLock};

use tokio::runtime::{Builder, Runtime};

static RUNTIME: LazyLock<Result<Runtime, String>> = LazyLock::new(|| {
	Builder::new_multi_thread()
		.worker_threads(1)
		.enable_all()
		.build()
		.map_err(|err| err.to_string())
});

/// Borrow the shared D-Bus runtime, surfacing a one-time build failure.
pub(crate) fn runtime() -> Result<&'static Runtime, &'static str> {
	RUNTIME.as_ref().map_err(String::as_str)
}

/// Drive a D-Bus operation to completion on the shared D-Bus runtime. Like the
/// `zbus::blocking` calls it replaces, it must not run inside a Tokio context.
pub(crate) fn run<T>(operation: impl Future<Output = zbus::Result<T>>) -> zbus::Result<T> {
	runtime()
		.map_err(|error| zbus::Error::Failure(format!("D-Bus runtime unavailable: {error}")))?
		.block_on(operation)
}
