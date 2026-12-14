//! Bounded `v8::ArrayBuffer::Allocator` enforcing an isolate-wide byte ceiling
//! across all `ArrayBuffer` and `TypedArray` backing stores.

use std::{
	alloc::{GlobalAlloc, Layout, System, alloc, alloc_zeroed, dealloc},
	cell::Cell,
	ffi::c_void,
	ptr::NonNull,
	sync::{
		Arc,
		atomic::{AtomicUsize, Ordering},
	},
};

const MIN_BOUNDED_ALLOC_BYTES: usize = 4096;

thread_local! {
	static CLONE_ALLOC_LIMIT: Cell<usize> = const { Cell::new(usize::MAX) };
	static CLONE_ALLOC_USED: Cell<usize> = const { Cell::new(0) };
}

/// Scoped per-thread Rust heap allocation limit guarding `v8::ValueSerializer`
/// buffer growth before `serializer.release()`.
pub struct CloneAllocGuard {
	prev_limit: usize,
}

impl CloneAllocGuard {
	pub fn enter(limit: usize) -> Self {
		let prev_limit = CLONE_ALLOC_LIMIT.get();
		if prev_limit == usize::MAX {
			CLONE_ALLOC_USED.set(0);
			CLONE_ALLOC_LIMIT.set(limit);
		} else {
			CLONE_ALLOC_LIMIT.set(prev_limit.min(limit));
		}
		Self { prev_limit }
	}
}

impl Drop for CloneAllocGuard {
	fn drop(&mut self) {
		CLONE_ALLOC_LIMIT.set(self.prev_limit);
		if self.prev_limit == usize::MAX {
			CLONE_ALLOC_USED.set(0);
		}
	}
}

/// RAII guard that temporarily suspends `CloneAllocGuard` tracking while
/// executing guest-reachable native callbacks (e.g. getters invoked during
/// `structuredClone` calling `TextDecoder.decode`).
pub struct SuspendCloneAllocGuard {
	prev_limit: usize,
	prev_used:  usize,
}

pub fn suspend_clone_alloc_guard() -> SuspendCloneAllocGuard {
	let prev_limit = CLONE_ALLOC_LIMIT.replace(usize::MAX);
	let prev_used = if prev_limit == usize::MAX {
		0
	} else {
		CLONE_ALLOC_USED.replace(0)
	};
	SuspendCloneAllocGuard { prev_limit, prev_used }
}

impl Drop for SuspendCloneAllocGuard {
	fn drop(&mut self) {
		if self.prev_limit != usize::MAX {
			CLONE_ALLOC_USED.set(self.prev_used);
		}
		CLONE_ALLOC_LIMIT.set(self.prev_limit);
	}
}

/// System allocator wrapper that enforces `CloneAllocGuard` caps when active
/// while keeping normal allocations lock-free and allocation-free.
pub struct BoundedGlobalAllocator;

impl BoundedGlobalAllocator {
	pub const fn new() -> Self {
		Self
	}

	fn try_reserve(size: usize) -> bool {
		if size < MIN_BOUNDED_ALLOC_BYTES {
			return true;
		}
		CLONE_ALLOC_LIMIT
			.try_with(|lim| {
				let limit = lim.get();
				if limit == usize::MAX {
					return true;
				}
				CLONE_ALLOC_USED
					.try_with(|used_cell| {
						let used = used_cell.get();
						let Some(next) = used.checked_add(size) else {
							return false;
						};
						if next > limit {
							return false;
						}
						used_cell.set(next);
						true
					})
					.unwrap_or(true)
			})
			.unwrap_or(true)
	}

	fn release(size: usize) {
		if size < MIN_BOUNDED_ALLOC_BYTES {
			return;
		}
		let _ = CLONE_ALLOC_LIMIT.try_with(|lim| {
			if lim.get() != usize::MAX {
				let _ = CLONE_ALLOC_USED.try_with(|used| {
					used.set(used.get().saturating_sub(size));
				});
			}
		});
	}

	fn try_realloc_reserve(old_size: usize, new_size: usize) -> bool {
		if old_size == 0 && new_size == 0 {
			return true;
		}
		CLONE_ALLOC_LIMIT
			.try_with(|lim| {
				let limit = lim.get();
				if limit == usize::MAX {
					return true;
				}
				if new_size > limit {
					return false;
				}
				CLONE_ALLOC_USED
					.try_with(|used_cell| {
						let base = used_cell.get().saturating_sub(old_size);
						let Some(next) = base.checked_add(new_size) else {
							return false;
						};
						if next > limit {
							return false;
						}
						used_cell.set(next);
						true
					})
					.unwrap_or(true)
			})
			.unwrap_or(true)
	}
}

// SAFETY: Every method delegates directly to `std::alloc::System` with
// identical layout/pointer arguments, only enforcing optional TLS byte caps via
// non-allocating `const` `Cell` TLS slots.
unsafe impl GlobalAlloc for BoundedGlobalAllocator {
	unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
		if !Self::try_reserve(layout.size()) {
			return std::ptr::null_mut();
		}
		// SAFETY: Caller upholds `GlobalAlloc::alloc`; delegated unchanged to
		// `System`.
		let ptr = unsafe { System.alloc(layout) };
		if ptr.is_null() {
			Self::release(layout.size());
		}
		ptr
	}

	unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
		if !Self::try_reserve(layout.size()) {
			return std::ptr::null_mut();
		}
		// SAFETY: Caller upholds `GlobalAlloc::alloc_zeroed`; delegated unchanged
		// to `System`.
		let ptr = unsafe { System.alloc_zeroed(layout) };
		if ptr.is_null() {
			Self::release(layout.size());
		}
		ptr
	}

	unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
		Self::release(layout.size());
		// SAFETY: Caller upholds `GlobalAlloc::dealloc`; delegated unchanged to
		// `System`. `v8` 158.1.0 `ValueSerializer` updates `buffer_size` before
		// `realloc` succeeds, which is safe with `std::alloc::System` because
		// `System::dealloc` delegates to `free(ptr)` ignoring `layout.size()`.
		unsafe { System.dealloc(ptr, layout) }
	}

	unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
		let old_size = layout.size();
		let tracked_old = if old_size >= MIN_BOUNDED_ALLOC_BYTES {
			old_size
		} else {
			0
		};
		let tracked_new = if new_size >= MIN_BOUNDED_ALLOC_BYTES {
			new_size
		} else {
			0
		};
		if !Self::try_realloc_reserve(tracked_old, tracked_new) {
			return std::ptr::null_mut();
		}
		// SAFETY: Caller upholds `GlobalAlloc::realloc`; delegated unchanged to
		// `System`.
		let new_ptr = unsafe { System.realloc(ptr, layout, new_size) };
		if new_ptr.is_null() && (tracked_old != 0 || tracked_new != 0) {
			let _ = CLONE_ALLOC_LIMIT.try_with(|lim| {
				if lim.get() != usize::MAX {
					let _ = CLONE_ALLOC_USED.try_with(|used| {
						used.set(
							used
								.get()
								.saturating_sub(tracked_new)
								.saturating_add(tracked_old),
						);
					});
				}
			});
		}
		new_ptr
	}
}

/// 16-byte (`max_align_t`) alignment expected by V8 `ArrayBuffer` backing
/// stores (SIMD lanes, `Float64Array`, `BigInt64Array`).
const BACKING_STORE_ALIGN: usize = align_of::<u128>();

pub struct ArrayBufferBudget {
	allocated: AtomicUsize,
	limit:     usize,
}

impl ArrayBufferBudget {
	pub const fn new(limit: usize) -> Self {
		Self { allocated: AtomicUsize::new(0), limit }
	}

	pub const fn limit(&self) -> usize {
		self.limit
	}

	pub fn allocated(&self) -> usize {
		self.allocated.load(Ordering::Acquire)
	}

	pub fn remaining(&self) -> usize {
		self
			.limit
			.saturating_sub(self.allocated.load(Ordering::Acquire))
	}

	fn try_reserve(&self, len: usize) -> bool {
		self
			.allocated
			.try_update(Ordering::AcqRel, Ordering::Acquire, |cur| {
				cur.checked_add(len).filter(|&next| next <= self.limit)
			})
			.is_ok()
	}

	fn release(&self, len: usize) {
		self.allocated.fetch_sub(len, Ordering::AcqRel);
	}
}

fn alloc_backing_store(budget: &ArrayBufferBudget, len: usize, zeroed: bool) -> *mut c_void {
	if len == 0 {
		return NonNull::<u128>::dangling().as_ptr().cast();
	}
	let Ok(layout) = Layout::from_size_align(len, BACKING_STORE_ALIGN) else {
		return std::ptr::null_mut();
	};
	if !budget.try_reserve(len) {
		return std::ptr::null_mut();
	}
	// SAFETY: Cannot avoid `unsafe`: V8's `RustAllocatorVtable` requires raw
	// 16-byte-aligned heap allocations whose ownership transfers to C++ until
	// `ab_free` (safe `Vec<u8>` only guarantees 1-byte alignment). `layout` has
	// verified non-zero `len` and power-of-two `BACKING_STORE_ALIGN`.
	let ptr = unsafe {
		if zeroed {
			alloc_zeroed(layout)
		} else {
			alloc(layout)
		}
	};
	if ptr.is_null() {
		budget.release(len);
		return std::ptr::null_mut();
	}
	ptr.cast()
}

// SAFETY: `RustAllocatorVtable` mandates `unsafe extern "C" fn` signatures for
// all four C++ `v8::ArrayBuffer::Allocator` virtual methods.
unsafe extern "C" fn ab_allocate(budget: &ArrayBufferBudget, len: usize) -> *mut c_void {
	alloc_backing_store(budget, len, true)
}

unsafe extern "C" fn ab_allocate_uninitialized(
	budget: &ArrayBufferBudget,
	len: usize,
) -> *mut c_void {
	alloc_backing_store(budget, len, false)
}

unsafe extern "C" fn ab_free(budget: &ArrayBufferBudget, data: *mut c_void, len: usize) {
	if len == 0 || data.is_null() {
		return;
	}
	if let Ok(layout) = Layout::from_size_align(len, BACKING_STORE_ALIGN) {
		// SAFETY: Cannot avoid `unsafe`: V8 returns raw `(data, len)` pairs
		// previously allocated by `alloc_backing_store` with the identical
		// non-zero `len` and `BACKING_STORE_ALIGN`, and guarantees single-free
		// semantics when a `BackingStore` is destroyed.
		unsafe { dealloc(data.cast(), layout) };
		budget.release(len);
	}
}

const unsafe extern "C" fn ab_max_allocation_size(budget: &ArrayBufferBudget) -> usize {
	budget.limit()
}

unsafe extern "C" fn ab_drop(budget: *const ArrayBufferBudget) {
	if !budget.is_null() {
		// SAFETY: Cannot avoid `unsafe`: `v8::new_rust_allocator` takes ownership
		// of a raw `*const ArrayBufferBudget` created via `Arc::into_raw` below
		// and invokes `ab_drop` exactly once when V8's `shared_ptr<Allocator>`
		// refcount reaches zero.
		unsafe { drop(Arc::from_raw(budget)) };
	}
}

static AB_VTABLE: v8::RustAllocatorVtable<ArrayBufferBudget> = v8::RustAllocatorVtable {
	allocate:               ab_allocate,
	allocate_uninitialized: ab_allocate_uninitialized,
	free:                   ab_free,
	drop:                   ab_drop,
	max_allocation_size:    Some(ab_max_allocation_size),
};

pub fn bounded_allocator(budget: Arc<ArrayBufferBudget>) -> v8::UniqueRef<v8::Allocator> {
	// SAFETY: Cannot avoid `unsafe`: `v8::new_rust_allocator` is an `unsafe` FFI
	// constructor; `Arc::into_raw(budget)` yields a valid, `'static` `Send +
	// Sync` `ArrayBufferBudget` pointer matched to `AB_VTABLE` and reclaimed in
	// `ab_drop`.
	unsafe { v8::new_rust_allocator(Arc::into_raw(budget), &AB_VTABLE) }
}
