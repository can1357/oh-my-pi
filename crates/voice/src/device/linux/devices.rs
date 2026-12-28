//! Linux device enumeration and id parsing.
//!
//! Ids name the backend that owns the device: `pulse:<sink or source name>`
//! when a `PulseAudio` (or `PipeWire`-pulse) server answers, otherwise
//! `alsa:<PCM name>` from ALSA's device hints. Both libraries load at runtime,
//! like the streaming backends.

use std::{
	ffi::{CStr, CString, c_char, c_int, c_void},
	ptr,
	sync::LazyLock,
	thread,
	time::{Duration, Instant},
};

use super::{PaSampleSpec, cstring_lossy, open_library, symbol};
use crate::{
	VoiceResult,
	device::{AudioDevice, DeviceKind},
};

const PULSE_ID_PREFIX: &str = "pulse:";
const ALSA_ID_PREFIX: &str = "alsa:";
/// Longest wait for the pulse server during enumeration.
const PULSE_TIMEOUT: Duration = Duration::from_secs(2);
const PULSE_POLL: Duration = Duration::from_millis(2);

const PA_CONTEXT_NOAUTOSPAWN: c_int = 1;
const PA_CONTEXT_READY: c_int = 4;
const PA_CONTEXT_FAILED: c_int = 5;
const PA_CONTEXT_TERMINATED: c_int = 6;
const PA_OPERATION_RUNNING: c_int = 0;

/// The stream backend and device name a device id selects.
#[derive(Debug, PartialEq, Eq)]
pub(super) enum Selection {
	/// The system default: `PulseAudio` first, then ALSA.
	Default,
	/// A `PulseAudio` sink or source by name.
	Pulse(CString),
	/// An ALSA PCM by name.
	Alsa(CString),
}

impl Selection {
	pub(super) fn parse(id: Option<&str>) -> VoiceResult<Self> {
		let Some(id) = id else {
			return Ok(Self::Default);
		};
		let named = |name: &str| {
			CString::new(name).map_err(|_| format!("Audio device id \"{id}\" contains a NUL byte"))
		};
		if let Some(name) = id.strip_prefix(PULSE_ID_PREFIX)
			&& !name.is_empty()
		{
			return Ok(Self::Pulse(named(name)?));
		}
		if let Some(name) = id.strip_prefix(ALSA_ID_PREFIX)
			&& !name.is_empty()
		{
			return Ok(Self::Alsa(named(name)?));
		}
		Err(format!(
			"Audio device id \"{id}\" names no Linux backend; expected {PULSE_ID_PREFIX}<name> or \
			 {ALSA_ID_PREFIX}<name>"
		))
	}
}

/// `PulseAudio` devices when a server answers, otherwise ALSA's.
pub fn list_devices(kind: DeviceKind) -> VoiceResult<Vec<AudioDevice>> {
	let pulse_error = match pulse_devices(kind) {
		Ok(devices) => return Ok(devices),
		Err(error) => error,
	};
	alsa_devices(kind).map_err(|alsa_error| {
		format!(
			"no Linux audio backend could list devices; PulseAudio: {pulse_error}; ALSA: {alsa_error}"
		)
	})
}

#[repr(C)]
struct PaDeviceInfoHead {
	name:        *const c_char,
	index:       u32,
	description: *const c_char,
}

#[repr(C)]
struct PaServerInfoHead {
	user_name:           *const c_char,
	host_name:           *const c_char,
	server_version:      *const c_char,
	server_name:         *const c_char,
	sample_spec:         PaSampleSpec,
	default_sink_name:   *const c_char,
	default_source_name: *const c_char,
}

type PaInfoCallback =
	unsafe extern "C" fn(*mut c_void, *const PaDeviceInfoHead, c_int, *mut c_void);
type PaServerInfoCallback = unsafe extern "C" fn(*mut c_void, *const PaServerInfoHead, *mut c_void);

struct PulseIntrospect {
	mainloop_new:         unsafe extern "C" fn() -> *mut c_void,
	mainloop_get_api:     unsafe extern "C" fn(*mut c_void) -> *mut c_void,
	mainloop_iterate:     unsafe extern "C" fn(*mut c_void, c_int, *mut c_int) -> c_int,
	mainloop_free:        unsafe extern "C" fn(*mut c_void),
	context_new:          unsafe extern "C" fn(*mut c_void, *const c_char) -> *mut c_void,
	context_connect: unsafe extern "C" fn(*mut c_void, *const c_char, c_int, *const c_void) -> c_int,
	context_get_state:    unsafe extern "C" fn(*mut c_void) -> c_int,
	context_disconnect:   unsafe extern "C" fn(*mut c_void),
	context_unref:        unsafe extern "C" fn(*mut c_void),
	get_server_info:
		unsafe extern "C" fn(*mut c_void, PaServerInfoCallback, *mut c_void) -> *mut c_void,
	get_sink_info_list:
		unsafe extern "C" fn(*mut c_void, PaInfoCallback, *mut c_void) -> *mut c_void,
	get_source_info_list:
		unsafe extern "C" fn(*mut c_void, PaInfoCallback, *mut c_void) -> *mut c_void,
	operation_get_state:  unsafe extern "C" fn(*mut c_void) -> c_int,
	operation_unref:      unsafe extern "C" fn(*mut c_void),
}

static PULSE_INTROSPECT: LazyLock<Result<PulseIntrospect, String>> =
	LazyLock::new(PulseIntrospect::load);

/// Resolve `name` from `library` as the function pointer type `F`.
///
/// # Safety
/// `F` must be the exact C signature of the named symbol.
unsafe fn function<F: Copy>(library: *mut c_void, name: &CStr) -> Result<F, String> {
	let address = symbol(library, name)?;
	// SAFETY: the caller guarantees `F` matches the symbol; function and data
	// pointers share a representation on every Linux target.
	Ok(unsafe { std::mem::transmute_copy::<*mut c_void, F>(&address) })
}

impl PulseIntrospect {
	fn load() -> Result<Self, String> {
		let library = open_library(c"libpulse.so.0", libc::RTLD_NOW | libc::RTLD_GLOBAL)?;
		// SAFETY: every type below is the documented libpulse C signature.
		unsafe {
			Ok(Self {
				mainloop_new:         function(library, c"pa_mainloop_new")?,
				mainloop_get_api:     function(library, c"pa_mainloop_get_api")?,
				mainloop_iterate:     function(library, c"pa_mainloop_iterate")?,
				mainloop_free:        function(library, c"pa_mainloop_free")?,
				context_new:          function(library, c"pa_context_new")?,
				context_connect:      function(library, c"pa_context_connect")?,
				context_get_state:    function(library, c"pa_context_get_state")?,
				context_disconnect:   function(library, c"pa_context_disconnect")?,
				context_unref:        function(library, c"pa_context_unref")?,
				get_server_info:      function(library, c"pa_context_get_server_info")?,
				get_sink_info_list:   function(library, c"pa_context_get_sink_info_list")?,
				get_source_info_list: function(library, c"pa_context_get_source_info_list")?,
				operation_get_state:  function(library, c"pa_operation_get_state")?,
				operation_unref:      function(library, c"pa_operation_unref")?,
			})
		}
	}
}

/// A connected introspection context on a private main loop.
struct PulseSession {
	api:      &'static PulseIntrospect,
	mainloop: *mut c_void,
	context:  *mut c_void,
	deadline: Instant,
}

impl PulseSession {
	fn connect(api: &'static PulseIntrospect) -> Result<Self, String> {
		// SAFETY: plain constructor.
		let mainloop = unsafe { (api.mainloop_new)() };
		if mainloop.is_null() {
			return Err("pa_mainloop_new failed".to_owned());
		}
		// SAFETY: `mainloop` is live; the name is NUL-terminated.
		let context = unsafe { (api.context_new)((api.mainloop_get_api)(mainloop), c"omp".as_ptr()) };
		let session = Self { api, mainloop, context, deadline: Instant::now() + PULSE_TIMEOUT };
		if context.is_null() {
			return Err("pa_context_new failed".to_owned());
		}
		// SAFETY: `context` is live; a null server uses the default lookup
		// (including `PULSE_SERVER`), and no spawn API is passed.
		let status = unsafe {
			(api.context_connect)(context, ptr::null(), PA_CONTEXT_NOAUTOSPAWN, ptr::null())
		};
		if status < 0 {
			return Err("no PulseAudio server is reachable".to_owned());
		}
		loop {
			// SAFETY: `context` is live.
			match unsafe { (api.context_get_state)(context) } {
				PA_CONTEXT_READY => return Ok(session),
				PA_CONTEXT_FAILED | PA_CONTEXT_TERMINATED => {
					return Err("the PulseAudio connection failed".to_owned());
				},
				_ => session.iterate("connecting to PulseAudio")?,
			}
		}
	}

	/// Run one non-blocking main-loop pass, failing past the deadline.
	fn iterate(&self, what: &str) -> Result<(), String> {
		if Instant::now() >= self.deadline {
			return Err(format!("timed out {what}"));
		}
		// SAFETY: `mainloop` is live and owned by this thread.
		if unsafe { (self.api.mainloop_iterate)(self.mainloop, 0, ptr::null_mut()) } < 0 {
			return Err(format!("the PulseAudio main loop failed {what}"));
		}
		thread::sleep(PULSE_POLL);
		Ok(())
	}

	/// Drive `operation` to completion, then release it.
	fn finish(&self, operation: *mut c_void, what: &str) -> Result<(), String> {
		if operation.is_null() {
			return Err(format!("PulseAudio refused {what}"));
		}
		let result = loop {
			// SAFETY: `operation` is live until unref below.
			if unsafe { (self.api.operation_get_state)(operation) } != PA_OPERATION_RUNNING {
				break Ok(());
			}
			if let Err(error) = self.iterate(what) {
				break Err(error);
			}
		};
		// SAFETY: releases the reference the request returned.
		unsafe { (self.api.operation_unref)(operation) };
		result
	}

	fn default_name(&self, kind: DeviceKind) -> Result<Option<String>, String> {
		unsafe extern "C" fn on_server_info(
			_context: *mut c_void,
			info: *const PaServerInfoHead,
			user_data: *mut c_void,
		) {
			// SAFETY: `user_data` is the `[Option<String>; 2]` below; `info` is
			// valid for this callback when non-null.
			unsafe {
				let names = &mut *user_data.cast::<[Option<String>; 2]>();
				if let Some(info) = info.as_ref() {
					let read = |name: *const c_char| (!name.is_null()).then(|| cstring_lossy(name, ""));
					*names = [read(info.default_source_name), read(info.default_sink_name)];
				}
			}
		}
		let mut names: [Option<String>; 2] = [None, None];
		// SAFETY: `names` outlives the operation, which `finish` completes.
		let operation = unsafe {
			(self.api.get_server_info)(self.context, on_server_info, ptr::from_mut(&mut names).cast())
		};
		self.finish(operation, "the server info request")?;
		let [source, sink] = names;
		Ok(match kind {
			DeviceKind::Input => source,
			DeviceKind::Output => sink,
		})
	}

	/// `(name, description)` of every sink or source.
	fn devices(&self, kind: DeviceKind) -> Result<Vec<(String, String)>, String> {
		unsafe extern "C" fn on_device(
			_context: *mut c_void,
			info: *const PaDeviceInfoHead,
			_eol: c_int,
			user_data: *mut c_void,
		) {
			// SAFETY: `user_data` is the `Vec` below; `info` is valid for this
			// callback when non-null (null marks the end of the list).
			unsafe {
				let devices = &mut *user_data.cast::<Vec<(String, String)>>();
				if let Some(info) = info.as_ref()
					&& !info.name.is_null()
				{
					let name = cstring_lossy(info.name, "");
					let description = cstring_lossy(info.description, &name);
					devices.push((name, description));
				}
			}
		}
		let mut devices = Vec::new();
		let request = match kind {
			DeviceKind::Input => self.api.get_source_info_list,
			DeviceKind::Output => self.api.get_sink_info_list,
		};
		// SAFETY: `devices` outlives the operation, which `finish` completes.
		let operation =
			unsafe { request(self.context, on_device, ptr::from_mut(&mut devices).cast()) };
		self.finish(operation, "the device list request")?;
		Ok(devices)
	}
}

impl Drop for PulseSession {
	fn drop(&mut self) {
		// SAFETY: this session owns one reference to each live object, released
		// once in dependency order.
		unsafe {
			if !self.context.is_null() {
				(self.api.context_disconnect)(self.context);
				(self.api.context_unref)(self.context);
			}
			(self.api.mainloop_free)(self.mainloop);
		}
	}
}

fn pulse_devices(kind: DeviceKind) -> Result<Vec<AudioDevice>, String> {
	let api = PULSE_INTROSPECT.as_ref().map_err(Clone::clone)?;
	let session = PulseSession::connect(api)?;
	let default = session.default_name(kind)?;
	Ok(session
		.devices(kind)?
		.into_iter()
		// A sink's monitor source is the speaker loopback, not a microphone.
		.filter(|(name, _)| kind == DeviceKind::Output || !name.ends_with(".monitor"))
		.map(|(name, description)| AudioDevice {
			is_default: default.as_deref() == Some(name.as_str()),
			id:         format!("{PULSE_ID_PREFIX}{name}"),
			name:       description,
		})
		.collect())
}

struct AlsaHints {
	hints:      unsafe extern "C" fn(c_int, *const c_char, *mut *mut *mut c_void) -> c_int,
	get_hint:   unsafe extern "C" fn(*const c_void, *const c_char) -> *mut c_char,
	free_hints: unsafe extern "C" fn(*mut *mut c_void) -> c_int,
}

static ALSA_HINTS: LazyLock<Result<AlsaHints, String>> = LazyLock::new(|| {
	let library = open_library(c"libasound.so.2", libc::RTLD_NOW | libc::RTLD_GLOBAL)?;
	// SAFETY: every type below is the documented alsa-lib C signature.
	unsafe {
		Ok(AlsaHints {
			hints:      function(library, c"snd_device_name_hint")?,
			get_hint:   function(library, c"snd_device_name_get_hint")?,
			free_hints: function(library, c"snd_device_name_free_hint")?,
		})
	}
});

/// ALSA PCMs usable in `kind`'s direction, `default` marked.
fn alsa_devices(kind: DeviceKind) -> Result<Vec<AudioDevice>, String> {
	let api = ALSA_HINTS.as_ref().map_err(Clone::clone)?;
	let mut hints = ptr::null_mut();
	// SAFETY: card -1 lists every card; `hints` receives a NULL-terminated
	// array freed below.
	let status = unsafe { (api.hints)(-1, c"pcm".as_ptr(), &raw mut hints) };
	if status < 0 || hints.is_null() {
		return Err(format!("snd_device_name_hint failed ({status})"));
	}
	let take = |hint: *const c_void, field: &CStr| -> Option<String> {
		// SAFETY: `hint` is a live entry; the returned string is malloc'd and
		// freed after copying.
		unsafe {
			let value = (api.get_hint)(hint, field.as_ptr());
			if value.is_null() {
				return None;
			}
			let text = cstring_lossy(value, "");
			libc::free(value.cast());
			Some(text)
		}
	};
	let wanted = match kind {
		DeviceKind::Input => "Input",
		DeviceKind::Output => "Output",
	};
	let mut devices = Vec::new();
	let mut cursor = hints;
	// SAFETY: the array is NULL-terminated and stays live until freed.
	while let Some(hint) = unsafe { cursor.as_ref() }
		.copied()
		.filter(|hint| !hint.is_null())
	{
		// SAFETY: still inside the NULL-terminated array.
		cursor = unsafe { cursor.add(1) };
		let Some(name) = take(hint, c"NAME") else {
			continue;
		};
		// A missing IOID means the PCM works both ways.
		if name == "null" || take(hint, c"IOID").is_some_and(|direction| direction != wanted) {
			continue;
		}
		let description =
			take(hint, c"DESC").map_or_else(|| name.clone(), |text| text.replace('\n', " — "));
		devices.push(AudioDevice {
			is_default: name == "default",
			id:         format!("{ALSA_ID_PREFIX}{name}"),
			name:       description,
		});
	}
	// SAFETY: frees the array `hints` returned, once.
	unsafe { (api.free_hints)(hints) };
	Ok(devices)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn ids_select_their_backend() {
		assert_eq!(Selection::parse(None), Ok(Selection::Default));
		assert_eq!(
			Selection::parse(Some("pulse:alsa_output.pci-0000_00_1f.3.analog-stereo")),
			Ok(Selection::Pulse(c"alsa_output.pci-0000_00_1f.3.analog-stereo".to_owned()))
		);
		assert_eq!(
			Selection::parse(Some("alsa:hw:CARD=PCH,DEV=0")),
			Ok(Selection::Alsa(c"hw:CARD=PCH,DEV=0".to_owned()))
		);
		for unknown in ["default", "pulse:", "jack:system", "alsa"] {
			let error = Selection::parse(Some(unknown)).expect_err("not a backend id");
			assert!(error.contains(&format!("\"{unknown}\"")), "{error}");
		}
	}
}
