//! End-of-task write coalescing for the JS thread.
//!
//! Every connection that gained corked bytes during the current JS task is
//! listed here; one `queueMicrotask` per task then flushes them all, so a
//! burst of sends costs one syscall per connection instead of one per frame
//! (the `uncork`-on-next-tick idea of Node streams). The flush runs before any
//! awaited continuation of the sending code, so request/response latency only
//! pays one microtask.

use std::{cell::RefCell, ffi::c_void, ptr, sync::Arc};

use napi::{Env, JsValue, Result, check_status, sys};

use super::conn::Shared;

/// `queueMicrotask` and the native flush callback, referenced once per env.
struct FlushFns {
	env:             sys::napi_env,
	queue_microtask: sys::napi_ref,
	flush:           sys::napi_ref,
}

impl FlushFns {
	/// # Safety
	/// `self.env` is alive, and nothing else names these references.
	unsafe fn delete_references(&self) {
		// SAFETY: the caller's.
		unsafe {
			sys::napi_delete_reference(self.env, self.queue_microtask);
			sys::napi_delete_reference(self.env, self.flush);
		}
	}
}

thread_local! {
	/// Connections whose cork flushes at the end of the current JS task.
	static CORKED: RefCell<Vec<Arc<Shared>>> = const { RefCell::new(Vec::new()) };
	/// The flush functions of the env that last queued a flush on this thread.
	/// A host can run several envs on one thread and keep a superseded one
	/// alive (`bun test --isolate` makes one per test file), so the env that
	/// replaces the entry deletes the old env's references, which would keep
	/// that env's whole realm alive. An env's cleanup hook deletes its own
	/// references and empties the entry at teardown, so an entry still here
	/// names a live env.
	static FLUSH_FNS: RefCell<Option<FlushFns>> = const { RefCell::new(None) };
}

/// `FLUSH_FNS`'s env cleanup hook. A runtime does not free an addon's
/// references at env teardown (Node only unlinks them), and the env can still
/// delete them while its cleanup hooks run, so the hook deletes them here.
unsafe extern "C" fn forget_flush_fns(env: *mut c_void) {
	let fns =
		FLUSH_FNS.with_borrow_mut(|cached| cached.take_if(|fns| fns.env.cast::<c_void>() == env));
	if let Some(fns) = fns {
		// SAFETY: cleanup hooks run on the env's thread while it is alive, and
		// the entry just taken was the only holder of these references.
		unsafe { fns.delete_references() };
	}
}

/// Flush `shared`'s cork at the end of the current JS task.
pub fn schedule(env: &Env, shared: &Arc<Shared>) -> Result<()> {
	let first = CORKED.with_borrow_mut(|corked| {
		corked.push(Arc::clone(shared));
		corked.len() == 1
	});
	if first && let Err(error) = queue_flush(env) {
		// Never strand bytes: without a microtask, write them now.
		flush_all();
		return Err(error);
	}
	Ok(())
}

fn flush_all() {
	for shared in CORKED.take() {
		shared.flush_cork();
	}
}

fn queue_flush(env: &Env) -> Result<()> {
	let raw_env = env.raw();
	let (queue_microtask, flush) = match cached_flush_fns(raw_env) {
		Some(refs) => refs,
		None => install_flush_fns(env)?,
	};
	let queue_microtask = dereference(raw_env, queue_microtask)?;
	let flush = dereference(raw_env, flush)?;
	let mut receiver = ptr::null_mut();
	// SAFETY: `raw_env` is the live env of the current JS-thread call.
	let status = unsafe { sys::napi_get_undefined(raw_env, &mut receiver) };
	check_status!(status, "get undefined")?;
	let mut ignored = ptr::null_mut();
	// SAFETY: all handles belong to `raw_env`; `flush` is one valid argument.
	let status = unsafe {
		sys::napi_call_function(raw_env, receiver, queue_microtask, 1, &flush, &mut ignored)
	};
	check_status!(status, "queueMicrotask")
}

/// The references of `FLUSH_FNS`'s entry, when the entry is `env`'s.
fn cached_flush_fns(env: sys::napi_env) -> Option<(sys::napi_ref, sys::napi_ref)> {
	FLUSH_FNS.with_borrow(|cached| {
		cached
			.as_ref()
			.filter(|fns| fns.env == env)
			.map(|fns| (fns.queue_microtask, fns.flush))
	})
}

/// Makes `env`'s flush functions `FLUSH_FNS`'s entry and returns their
/// references.
fn install_flush_fns(env: &Env) -> Result<(sys::napi_ref, sys::napi_ref)> {
	let raw_env = env.raw();
	let mut global = ptr::null_mut();
	// SAFETY: `raw_env` is the live env of the current JS-thread call.
	let status = unsafe { sys::napi_get_global(raw_env, &mut global) };
	check_status!(status, "get global")?;
	let mut queue_microtask = ptr::null_mut();
	// SAFETY: `global` is a live object of `raw_env`; the key is
	// NUL-terminated.
	let status = unsafe {
		sys::napi_get_named_property(
			raw_env,
			global,
			c"queueMicrotask".as_ptr(),
			&mut queue_microtask,
		)
	};
	check_status!(status, "get queueMicrotask")?;
	// That read runs any getter JS put there, which can queue a flush in any
	// env: this env's entry may be in place now.
	if let Some(refs) = cached_flush_fns(raw_env) {
		return Ok(refs);
	}
	let flush = env.create_function_from_closure::<(), (), _>("ipcFlushCorks", |_| {
		flush_all();
		Ok(())
	})?;
	let queue_microtask = reference(raw_env, queue_microtask)?;
	let flush = match reference(raw_env, flush.value().value) {
		Ok(flush) => flush,
		Err(error) => {
			// SAFETY: `queue_microtask` was just made on the live `raw_env`, and
			// nothing else names it.
			unsafe { sys::napi_delete_reference(raw_env, queue_microtask) };
			return Err(error);
		},
	};
	let fns = FlushFns { env: raw_env, queue_microtask, flush };
	let refs = (fns.queue_microtask, fns.flush);
	// SAFETY: `raw_env` is the live env of the current JS-thread call. The
	// hook runs while that env is still alive: it takes the entry only if the
	// entry is still this env's, then deletes the references it took.
	let status =
		unsafe { sys::napi_add_env_cleanup_hook(raw_env, Some(forget_flush_fns), raw_env.cast()) };
	if let Err(error) = check_status!(status, "add flush cleanup hook") {
		// SAFETY: both references were just made on the live `raw_env`.
		unsafe { fns.delete_references() };
		return Err(error);
	}
	// The entry is taken where its references pass to this call: an entry read
	// before a call that runs JS can be replaced, and its references deleted,
	// by a flush queued in another env during that JS.
	if let Some(previous) = FLUSH_FNS.replace(Some(fns)) {
		// SAFETY: an entry still present names a live env (its cleanup hook
		// would have emptied it), whose hook and references these are; taking
		// it out of `FLUSH_FNS` made this call their only holder. It is another
		// env's: nothing since the check above runs JS. Removing the hook keeps
		// the env's `(hook, arg)` pair unique if it queues a flush again.
		unsafe {
			sys::napi_remove_env_cleanup_hook(
				previous.env,
				Some(forget_flush_fns),
				previous.env.cast(),
			);
			previous.delete_references();
		}
	}
	Ok(refs)
}

fn reference(env: sys::napi_env, value: sys::napi_value) -> Result<sys::napi_ref> {
	let mut reference = ptr::null_mut();
	// SAFETY: `value` is a live handle of `env`, the current JS-thread env.
	let status = unsafe { sys::napi_create_reference(env, value, 1, &mut reference) };
	check_status!(status, "reference flush function")?;
	Ok(reference)
}

fn dereference(env: sys::napi_env, reference: sys::napi_ref) -> Result<sys::napi_value> {
	let mut value = ptr::null_mut();
	// SAFETY: `reference` was made on `env`. Only the code that takes its entry
	// out of `FLUSH_FNS` deletes it (a replacing env, or this env's cleanup
	// hook), and `queue_flush` runs no JS between reading the entry and this
	// read, so the reference is alive.
	let status = unsafe { sys::napi_get_reference_value(env, reference, &mut value) };
	check_status!(status, "load flush function")?;
	Ok(value)
}
