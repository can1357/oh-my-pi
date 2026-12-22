//! Closes the connections of a JS environment that ends.
//!
//! Connection actors run on the process-wide Tokio runtime, which outlives a
//! worker as long as another thread has the addon loaded. Without this, a
//! terminated worker's sockets stay open with nobody left to read or close
//! them, and the peer goes on treating the worker as connected.

use std::{
	cell::RefCell,
	sync::{Arc, Weak},
};

use napi::{Env, Result, sys};

use super::conn::Shared;

/// The started connections of one environment.
struct Owned {
	env:         sys::napi_env,
	connections: Vec<Weak<Shared>>,
}

thread_local! {
	/// One entry per live environment on this JS thread that started a
	/// connection. Its cleanup hook removes it.
	static OWNED: RefCell<Vec<Owned>> = const { RefCell::new(Vec::new()) };
}

/// Close `shared` when `env` ends, if it is still open by then.
///
/// One hook serves the whole environment: a hook per connection would have to
/// be removed at each close, and a server accepts connections without bound.
pub fn close_with_env(env: &Env, shared: &Arc<Shared>) -> Result<()> {
	let raw_env = env.raw();
	OWNED.with_borrow_mut(|owned| {
		if let Some(entry) = owned.iter_mut().find(|entry| entry.env == raw_env) {
			let connections = &mut entry.connections;
			// Drop closed connections before growing, so the list tracks open
			// ones.
			if connections.len() == connections.capacity() {
				connections.retain(|connection| {
					connection
						.upgrade()
						.is_some_and(|connection| !connection.is_closed())
				});
			}
			connections.push(Arc::downgrade(shared));
			return Ok(());
		}
		env.add_env_cleanup_hook(raw_env, close_all)?;
		owned.push(Owned { env: raw_env, connections: vec![Arc::downgrade(shared)] });
		Ok(())
	})
}

/// Cleanup hook of `env`, on its JS thread.
fn close_all(env: sys::napi_env) {
	let ended = OWNED.with_borrow_mut(|owned| {
		let index = owned.iter().position(|entry| entry.env == env)?;
		Some(owned.swap_remove(index))
	});
	for connection in ended.into_iter().flat_map(|entry| entry.connections) {
		if let Some(connection) = connection.upgrade() {
			connection.abandon();
		}
	}
}
