//! Raw N-API reads for walking a message's JS object graph.
//!
//! The message walk ([`super::messages`]) and the JSON writer
//! ([`super::json`]) read every property they touch, so they bypass napi-rs'
//! typed conversions: property keys are interned once per env in a referenced
//! table, short discriminants (`role`, `type`, `stopReason`)
//! decode into a stack buffer, and text borrows the scratch arena
//! ([`js::utf16_raw`]). A read allocates nothing on the Rust side.

use std::{cell::Cell, ffi::c_void, io::Write as _, ptr};

use napi::{
	Env, JsValue, Result, ValueType,
	bindgen_prelude::{Function, FunctionRef, Unknown},
	check_pending_exception, check_status, sys,
	threadsafe_function::UnknownReturnValue,
};

use crate::js;

/// A JS callback taken from options. Hooks are called raw with one argument,
/// so the type parameters only satisfy napi-rs.
pub type Hook<'a> = Function<'a, Unknown<'static>, UnknownReturnValue>;

/// A [`Hook`] kept alive past its constructor call.
pub type HookRef = FunctionRef<Unknown<'static>, UnknownReturnValue>;

/// Property names the walk reads.
#[derive(Clone, Copy)]
pub enum Key {
	Role,
	Content,
	Type,
	Text,
	Thinking,
	ThinkingSignature,
	Data,
	Name,
	Arguments,
	Block,
	StopReason,
	Summary,
	Blocks,
	Images,
	Command,
	Code,
	Output,
	ExcludeFromContext,
	Files,
	Path,
	Image,
	RetainedPrompts,
}

/// JS spelling of each [`Key`], in declaration order.
const KEY_NAMES: [&str; KEY_COUNT] = [
	"role",
	"content",
	"type",
	"text",
	"thinking",
	"thinkingSignature",
	"data",
	"name",
	"arguments",
	"block",
	"stopReason",
	"summary",
	"blocks",
	"images",
	"command",
	"code",
	"output",
	"excludeFromContext",
	"files",
	"path",
	"image",
	"retainedPrompts",
];

const KEY_COUNT: usize = Key::RetainedPrompts as usize + 1;

/// Longest discriminant [`Js::tag`] decodes (`anthropicServerTool` is 19).
const TAG_MAX: usize = 24;

/// Table slot of `Object.prototype`, after the keys.
const OBJECT_PROTOTYPE: usize = KEY_COUNT;
/// Table slot of `Array.prototype`.
const ARRAY_PROTOTYPE: usize = KEY_COUNT + 1;
const TABLE_LEN: usize = KEY_COUNT + 2;

/// A JS array holding each [`Key`]'s string at its discriminant, then the
/// intrinsic prototypes the JSON writer compares against. One referenced
/// array, because Node-API references objects but not strings.
#[derive(Clone, Copy)]
struct Interned {
	env:   sys::napi_env,
	table: sys::napi_ref,
}

thread_local! {
	/// The interned table of the env that last walked a message on this
	/// thread. A host can run several envs on one thread and keep a superseded
	/// one alive (`bun test --isolate` makes one per test file), so the env
	/// that replaces the entry deletes the old env's reference: the table holds
	/// that env's intrinsic prototypes, and through them its whole realm. An
	/// env's cleanup hook deletes its own reference and empties the entry at
	/// teardown, so an entry still here names a live env.
	static INTERNED: Cell<Option<Interned>> = const { Cell::new(None) };
}

/// `INTERNED`'s env cleanup hook. A runtime does not free an addon's
/// references at env teardown (Node only unlinks them), and the env can still
/// delete them while its cleanup hooks run, so the hook deletes the table here.
unsafe extern "C" fn forget_interned(env: *mut c_void) {
	let Some(interned) = INTERNED
		.get()
		.filter(|interned| interned.env.cast::<c_void>() == env)
	else {
		return;
	};
	INTERNED.set(None);
	// SAFETY: cleanup hooks run on the env's thread while it is alive, and the
	// entry just emptied was the only holder of this reference.
	unsafe { sys::napi_delete_reference(interned.env, interned.table) };
}

/// A short ASCII string value — a discriminant such as `role` or `type` —
/// decoded on the stack. Any other value (not a string, too long, non-ASCII)
/// reads as the empty tag, which matches no discriminant.
pub struct Tag {
	buf: [u8; TAG_MAX],
	len: u8,
}

impl Tag {
	pub const EMPTY: Self = Self { buf: [0; TAG_MAX], len: 0 };

	pub fn as_bytes(&self) -> &[u8] {
		&self.buf[..usize::from(self.len)]
	}
}

/// Raw reads within one N-API callback.
pub struct Js<'e> {
	env:   &'e Env,
	raw:   sys::napi_env,
	table: sys::napi_value,
	/// Table slots read so far in this callback.
	slots: [Cell<sys::napi_value>; TABLE_LEN],
}

impl<'e> Js<'e> {
	pub fn new(env: &'e Env) -> Result<Self> {
		let raw = env.raw();
		let interned = match INTERNED.get() {
			Some(interned) if interned.env == raw => interned,
			_ => {
				let interned = Interned { env: raw, table: intern(raw)? };
				// SAFETY: `raw` is the live env of the current callback. The hook
				// runs while that env is alive: it takes the entry only if the
				// entry is still this env's, then deletes the reference it took.
				let status =
					unsafe { sys::napi_add_env_cleanup_hook(raw, Some(forget_interned), raw.cast()) };
				if let Err(error) =
					check_status!(status, "Failed to add the interned keys cleanup hook")
				{
					// SAFETY: the reference was just made on `raw`; nothing else
					// names it.
					unsafe { sys::napi_delete_reference(raw, interned.table) };
					return Err(error);
				}
				// The entry is taken where its reference passes to this call: an
				// entry read before a call that runs JS can be replaced, and its
				// reference deleted, by a call in another env during that JS.
				if let Some(previous) = INTERNED.replace(Some(interned)) {
					// SAFETY: an entry still present names a live env (its cleanup
					// hook would have emptied it), whose hook and reference these
					// are; taking it out of `INTERNED` made this call their only
					// holder. It is another env's: neither `intern` nor the hook's
					// registration runs JS, so nothing put this env's entry there
					// since the check above. Removing the hook keeps the env's
					// `(hook, arg)` pair unique if it walks a message again.
					unsafe {
						sys::napi_remove_env_cleanup_hook(
							previous.env,
							Some(forget_interned),
							previous.env.cast(),
						);
						sys::napi_delete_reference(previous.env, previous.table);
					}
				}
				interned
			},
		};
		let mut table = ptr::null_mut();
		// SAFETY: `interned.table` was made on `raw`. Only the code that takes
		// its entry out of `INTERNED` deletes it (a replacing env, or this env's
		// cleanup hook), and no JS has run since `interned` was read from the
		// entry or put there, so the reference is alive.
		let status = unsafe { sys::napi_get_reference_value(raw, interned.table, &mut table) };
		check_status!(status, "Failed to load the interned keys")?;
		Ok(Self { env, raw, table, slots: [const { Cell::new(ptr::null_mut()) }; TABLE_LEN] })
	}

	fn slot(&self, index: usize) -> Result<sys::napi_value> {
		let slot = &self.slots[index];
		if slot.get().is_null() {
			slot.set(self.element(self.table, index as u32)?);
		}
		Ok(slot.get())
	}

	fn key(&self, key: Key) -> Result<sys::napi_value> {
		self.slot(key as usize)
	}

	/// `object[key]` for an object handle; getters run.
	pub fn get(&self, object: sys::napi_value, key: Key) -> Result<sys::napi_value> {
		self.get_value(object, self.key(key)?)
	}

	/// `object[key]` for a key handle; getters run.
	pub fn get_value(
		&self,
		object: sys::napi_value,
		key: sys::napi_value,
	) -> Result<sys::napi_value> {
		let mut value = ptr::null_mut();
		// SAFETY: `object` and `key` are live handles of this callback.
		let status = unsafe { sys::napi_get_property(self.raw, object, key, &mut value) };
		check_pending_exception!(self.raw, status, "Failed to read a message property")?;
		Ok(value)
	}

	pub fn kind(&self, value: sys::napi_value) -> Result<ValueType> {
		let mut kind = 0;
		// SAFETY: `value` is a live handle of this callback.
		let status = unsafe { sys::napi_typeof(self.raw, value, &mut kind) };
		check_status!(status, "typeof")?;
		Ok(ValueType::from(kind))
	}

	/// Whether `value` has `typeof value === "object"` and is not `null`.
	pub fn is_object(&self, value: sys::napi_value) -> Result<bool> {
		Ok(self.kind(value)? == ValueType::Object)
	}

	/// `value.length` when `value` is an array.
	pub fn array_len(&self, value: sys::napi_value) -> Result<Option<u32>> {
		let mut len = 0;
		// SAFETY: `value` is a live handle of this callback; a non-array reports
		// `napi_array_expected` without throwing.
		let status = unsafe { sys::napi_get_array_length(self.raw, value, &mut len) };
		if status == sys::Status::napi_array_expected {
			return Ok(None);
		}
		check_status!(status, "length")?;
		Ok(Some(len))
	}

	/// `array[index]`; a hole reads as `undefined`.
	pub fn element(&self, array: sys::napi_value, index: u32) -> Result<sys::napi_value> {
		let mut value = ptr::null_mut();
		// SAFETY: `array` is a live array handle of this callback.
		let status = unsafe { sys::napi_get_element(self.raw, array, index, &mut value) };
		check_pending_exception!(self.raw, status, "Failed to read an array element")?;
		Ok(value)
	}

	/// JS truthiness of `value`.
	pub fn truthy(&self, value: sys::napi_value) -> Result<bool> {
		let mut coerced = ptr::null_mut();
		// SAFETY: `value` is a live handle of this callback; ToBoolean runs no
		// JS.
		let status = unsafe { sys::napi_coerce_to_bool(self.raw, value, &mut coerced) };
		check_status!(status, "ToBoolean")?;
		self.boolean(coerced)
	}

	pub fn boolean(&self, value: sys::napi_value) -> Result<bool> {
		let mut flag = false;
		// SAFETY: `value` is a live handle of this callback.
		let status = unsafe { sys::napi_get_value_bool(self.raw, value, &mut flag) };
		check_status!(status, "expected a boolean")?;
		Ok(flag)
	}

	pub fn number(&self, value: sys::napi_value) -> Result<f64> {
		let mut number = 0.0;
		// SAFETY: `value` is a live handle of this callback.
		let status = unsafe { sys::napi_get_value_double(self.raw, value, &mut number) };
		check_status!(status, "expected a number")?;
		Ok(number)
	}

	/// The discriminant `value` spells, or [`Tag::EMPTY`].
	pub fn tag(&self, value: sys::napi_value) -> Result<Tag> {
		// One spare unit shows the string ran past `TAG_MAX`; one more holds
		// Node-API's NUL.
		let mut units = [0_u16; TAG_MAX + 2];
		let mut written = 0;
		// SAFETY: `value` is a live handle of this callback; Node-API writes at
		// most `units.len() - 1` units plus a NUL, and reports a non-string as
		// `napi_string_expected` without throwing.
		let status = unsafe {
			sys::napi_get_value_string_utf16(
				self.raw,
				value,
				units.as_mut_ptr(),
				units.len(),
				&mut written,
			)
		};
		if status == sys::Status::napi_string_expected {
			return Ok(Tag::EMPTY);
		}
		check_status!(status, "Failed to read a discriminant")?;
		let mut tag = Tag::EMPTY;
		if written > TAG_MAX {
			return Ok(tag);
		}
		for (byte, &unit) in tag.buf.iter_mut().zip(&units[..written]) {
			let Ok(ascii) = u8::try_from(unit) else {
				return Ok(Tag::EMPTY);
			};
			*byte = ascii;
		}
		tag.len = written as u8;
		Ok(tag)
	}

	/// Borrow `value`'s code units when it is a string.
	pub fn text(&self, value: sys::napi_value) -> Result<Option<js::Utf16>> {
		if self.kind(value)? != ValueType::String {
			return Ok(None);
		}
		self.string(value).map(Some)
	}

	/// Borrow the code units of `value`, already known to be a string.
	pub fn string(&self, value: sys::napi_value) -> Result<js::Utf16> {
		// SAFETY: `value` is a live handle of this callback; a non-string fails
		// the read with `napi_string_expected`.
		unsafe { js::utf16_raw(self.raw, value) }
	}

	/// `hook(arg)` with `this` undefined; a throw propagates.
	pub fn call(&self, hook: &HookRef, arg: sys::napi_value) -> Result<sys::napi_value> {
		let function = hook.borrow_back(self.env)?.raw();
		let mut receiver = ptr::null_mut();
		// SAFETY: `self.raw` is the live env of this callback.
		let status = unsafe { sys::napi_get_undefined(self.raw, &mut receiver) };
		check_status!(status, "undefined")?;
		let mut result = ptr::null_mut();
		// SAFETY: every handle belongs to this callback; `arg` is one argument.
		let status =
			unsafe { sys::napi_call_function(self.raw, receiver, function, 1, &arg, &mut result) };
		check_pending_exception!(self.raw, status, "Message counter hook failed")?;
		Ok(result)
	}

	pub fn prototype(&self, object: sys::napi_value) -> Result<sys::napi_value> {
		let mut prototype = ptr::null_mut();
		// SAFETY: `object` is a live object handle of this callback.
		let status = unsafe { sys::napi_get_prototype(self.raw, object, &mut prototype) };
		check_pending_exception!(self.raw, status, "Failed to read a prototype")?;
		Ok(prototype)
	}

	pub fn object_prototype(&self) -> Result<sys::napi_value> {
		self.slot(OBJECT_PROTOTYPE)
	}

	pub fn array_prototype(&self) -> Result<sys::napi_value> {
		self.slot(ARRAY_PROTOTYPE)
	}

	/// `a === b`.
	pub fn same(&self, a: sys::napi_value, b: sys::napi_value) -> Result<bool> {
		let mut equal = false;
		// SAFETY: both are live handles of this callback.
		let status = unsafe { sys::napi_strict_equals(self.raw, a, b, &mut equal) };
		check_status!(status, "===")?;
		Ok(equal)
	}

	/// `Object.keys(object)`: own enumerable string keys in property order,
	/// integer keys as strings.
	pub fn own_keys(&self, object: sys::napi_value) -> Result<sys::napi_value> {
		let mut keys = ptr::null_mut();
		// SAFETY: `object` is a live object handle of this callback.
		let status = unsafe {
			sys::napi_get_all_property_names(
				self.raw,
				object,
				sys::KeyCollectionMode::own_only,
				sys::KeyFilter::enumerable | sys::KeyFilter::skip_symbols,
				sys::KeyConversion::numbers_to_strings,
				&mut keys,
			)
		};
		check_pending_exception!(self.raw, status, "Failed to list object keys")?;
		Ok(keys)
	}

	/// `String(value)` for a primitive.
	pub fn to_string(&self, value: sys::napi_value) -> Result<sys::napi_value> {
		let mut string = ptr::null_mut();
		// SAFETY: `value` is a live handle of this callback.
		let status = unsafe { sys::napi_coerce_to_string(self.raw, value, &mut string) };
		check_pending_exception!(self.raw, status, "ToString")?;
		Ok(string)
	}
}

/// Build the [`Interned`] table on `env` and reference it. Runs no JS: each
/// element is an own data property ([`define_element`]), and nothing else here
/// reads or writes a property.
fn intern(env: sys::napi_env) -> Result<sys::napi_ref> {
	let mut table = ptr::null_mut();
	// SAFETY: `env` is the live env of the current callback.
	let status = unsafe { sys::napi_create_array_with_length(env, TABLE_LEN, &mut table) };
	check_status!(status, "[]")?;
	let set = |index: usize, value| define_element(env, table, index as u32, value);
	for (index, name) in KEY_NAMES.iter().enumerate() {
		let mut key = ptr::null_mut();
		// SAFETY: `name` is ASCII of the given length; `env` is the live env.
		let status = unsafe {
			sys::napi_create_string_latin1(env, name.as_ptr().cast(), name.len() as isize, &mut key)
		};
		check_status!(status, "intern {name}")?;
		set(index, key)?;
	}
	let mut object = ptr::null_mut();
	// SAFETY: `env` is the live env of the current callback.
	let status = unsafe { sys::napi_create_object(env, &mut object) };
	check_status!(status, "{{}}")?;
	set(OBJECT_PROTOTYPE, intrinsic_prototype(env, object)?)?;
	set(ARRAY_PROTOTYPE, intrinsic_prototype(env, table)?)?;
	let mut reference = ptr::null_mut();
	// SAFETY: `table` is a live object handle of `env`, the current JS-thread
	// env.
	let status = unsafe { sys::napi_create_reference(env, table, 1, &mut reference) };
	check_status!(status, "reference")?;
	Ok(reference)
}

fn intrinsic_prototype(env: sys::napi_env, value: sys::napi_value) -> Result<sys::napi_value> {
	let mut prototype = ptr::null_mut();
	// SAFETY: `value` is a fresh object of `env`.
	let status = unsafe { sys::napi_get_prototype(env, value, &mut prototype) };
	check_status!(status, "prototype")?;
	Ok(prototype)
}

/// Defines `array[index] = value` as an own data property, the element an
/// array literal makes. An assignment (`napi_set_element`) would run a setter
/// that JS put on `Array.prototype` at `index`: one can drop the element, or
/// call into the addon before the caller has finished.
fn define_element(
	env: sys::napi_env,
	array: sys::napi_value,
	index: u32,
	value: sys::napi_value,
) -> Result<()> {
	// Node-API defines a property by its name, and an element's name is its
	// index in decimal. A `u32` has at most 10 digits: the last byte stays NUL.
	let mut name = [0_u8; 11];
	write!(&mut name[..10], "{index}")?;
	let property = sys::napi_property_descriptor {
		utf8name: name.as_ptr().cast(),
		name: ptr::null_mut(),
		method: None,
		getter: None,
		setter: None,
		value,
		attributes: sys::PropertyAttributes::writable
			| sys::PropertyAttributes::enumerable
			| sys::PropertyAttributes::configurable,
		data: ptr::null_mut(),
	};
	// SAFETY: `array` and `value` are live handles of `env`, and `name` is
	// NUL-terminated and outlives the call.
	let status = unsafe { sys::napi_define_properties(env, array, 1, &property) };
	check_status!(status, "Failed to define element {index}")
}
