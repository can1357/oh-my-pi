//! Bounded `v8::ArrayBuffer::Allocator` enforcing an isolate-wide byte ceiling
//! across all `ArrayBuffer` and `TypedArray` backing stores.

use std::{
	alloc::{Layout, alloc, alloc_zeroed, dealloc},
	ffi::c_void,
	ptr::NonNull,
	sync::{
		Arc,
		atomic::{AtomicUsize, Ordering},
	},
};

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
