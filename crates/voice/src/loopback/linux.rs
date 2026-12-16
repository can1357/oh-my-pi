//! A `PulseAudio` recording stream, pinned to a verified sink monitor. Start
//! corked: even a server policy that substitutes a microphone must not make
//! that substitution audible. Nonblocking mainloop iterations allow a silent
//! or disconnected server to be stopped without waiting for a read callback.

use std::{
	env,
	ffi::{CStr, CString, c_char, c_int, c_void},
	os::unix::{ffi::OsStrExt, fs::FileTypeExt},
	path::PathBuf,
	ptr, slice,
	sync::LazyLock,
};

use super::{Capture, RATE, VoiceResult};

type P = *mut c_void;
#[repr(C)]
struct Spec {
	format:   c_int,
	rate:     u32,
	channels: u8,
}
#[repr(C)]
struct Attr {
	maxlength: u32,
	tlength:   u32,
	prebuf:    u32,
	minreq:    u32,
	fragsize:  u32,
}
#[repr(C)]
struct ChannelMap {
	channels: u8,
	map:      [c_int; 32],
}
#[repr(C)]
struct Volume {
	channels: u8,
	values:   [u32; 32],
}
// Stable prefix of pa_source_info (pulse/introspect.h). Do not access later
// fields.
#[repr(C)]
struct SourceInfo {
	name:            *const c_char,
	index:           u32,
	description:     *const c_char,
	spec:            Spec,
	channel_map:     ChannelMap,
	owner_module:    u32,
	volume:          Volume,
	mute:            c_int,
	monitor_of_sink: u32,
}
type SourceCb = unsafe extern "C" fn(P, *const SourceInfo, c_int, P);
type SuccessCb = unsafe extern "C" fn(P, c_int, P);

struct Library(P);
impl Drop for Library {
	fn drop(&mut self) {
		// SAFETY: only constructed for a successful dlopen.
		unsafe {
			libc::dlclose(self.0);
		}
	}
}

macro_rules! pulse_api {
	($($name:ident($($arg:ty),*) -> $ret:ty;)+) => {
		struct Api { $($name: unsafe extern "C" fn($($arg),*) -> $ret,)+ }
		impl Api {
			fn load() -> VoiceResult<Self> {
				// SAFETY: NUL-terminated soname; no globals exported to the process.
				let raw = unsafe { libc::dlopen(c"libpulse.so.0".as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
				if raw.is_null() { return Err("libpulse.so.0 is unavailable".into()); }
				let lib = Library(raw);
				let api = Self { $($name: {
					// SAFETY: the symbol name and C prototype are from the public libpulse ABI.
					let symbol = unsafe { libc::dlsym(lib.0, concat!(stringify!($name), "\0").as_ptr().cast()) };
					if symbol.is_null() { return Err(concat!("libpulse lacks ", stringify!($name)).into()); }
					// SAFETY: this library is retained for the lifetime of the global function table.
					unsafe { std::mem::transmute::<P, unsafe extern "C" fn($($arg),*) -> $ret>(symbol) }
				},)+ };
				std::mem::forget(lib);
				Ok(api)
			}
		}
	};
}

pulse_api! {
	pa_mainloop_new() -> P;
	pa_mainloop_free(P) -> ();
	pa_mainloop_get_api(P) -> P;
	pa_mainloop_iterate(P, c_int, *mut c_int) -> c_int;
	pa_context_new(P, *const c_char) -> P;
	pa_context_connect(P, *const c_char, u32, P) -> c_int;
	pa_context_get_state(P) -> c_int;
	pa_context_disconnect(P) -> ();
	pa_context_unref(P) -> ();
	pa_context_errno(P) -> c_int;
	pa_strerror(c_int) -> *const c_char;
	pa_context_get_source_info_by_index(P, u32, SourceCb, P) -> P;
	pa_operation_cancel(P) -> ();
	pa_operation_unref(P) -> ();
	pa_operation_get_state(P) -> c_int;
	pa_stream_new(P, *const c_char, *const Spec, P) -> P;
	pa_stream_connect_record(P, *const c_char, *const Attr, u32) -> c_int;
	pa_stream_get_state(P) -> c_int;
	pa_stream_get_device_index(P) -> u32;
	pa_stream_cork(P, c_int, Option<SuccessCb>, P) -> P;
	pa_stream_readable_size(P) -> usize;
	pa_stream_peek(P, *mut *const c_void, *mut usize) -> c_int;
	pa_stream_drop(P) -> c_int;
	pa_stream_disconnect(P) -> c_int;
	pa_stream_unref(P) -> ();
}

static API: LazyLock<VoiceResult<Api>> = LazyLock::new(Api::load);

fn server() -> VoiceResult<CString> {
	let socket = if let Some(server) = env::var_os("PULSE_SERVER") {
		let text = server
			.to_str()
			.ok_or("invalid local PulseAudio server address")?;
		PathBuf::from(text.strip_prefix("unix:").unwrap_or(text))
	} else {
		let base = env::var_os("XDG_RUNTIME_DIR").map_or_else(
			|| {
				// SAFETY: geteuid takes no arguments or pointers.
				let uid = unsafe { libc::geteuid() };
				PathBuf::from(format!("/run/user/{uid}"))
			},
			PathBuf::from,
		);
		base.join("pulse/native")
	};
	if !socket.is_absolute()
		|| socket
			.as_os_str()
			.as_bytes()
			.iter()
			.any(u8::is_ascii_whitespace)
		|| !socket.metadata().is_ok_and(|m| m.file_type().is_socket())
	{
		return Err("system output requires a local PulseAudio or pipewire-pulse UNIX socket".into());
	}
	let mut address = b"unix:".to_vec();
	address.extend_from_slice(socket.as_os_str().as_bytes());
	CString::new(address).map_err(|_| "invalid PulseAudio socket path".into())
}

/// Describes the installed backend without opening a device or prompting for
/// access. Permissions and endpoint availability are checked anew on every
/// recording.
pub fn status() -> &'static str {
	if API.is_err() {
		"Unsupported: libpulse is unavailable"
	} else if server().is_err() {
		"Unsupported: local PulseAudio monitor server is unavailable"
	} else {
		"PulseAudio monitor (requires a working default sink monitor; not probed)"
	}
}

struct Session<'a> {
	api:    &'a Api,
	ml:     P,
	ctx:    P,
	stream: P,
}
impl Drop for Session<'_> {
	fn drop(&mut self) {
		// SAFETY: the non-null objects each have one owned reference; dispose
		// in reverse dependency order, always on the creating thread.
		unsafe {
			if !self.stream.is_null() {
				(self.api.pa_stream_disconnect)(self.stream);
				(self.api.pa_stream_unref)(self.stream);
			}
			if !self.ctx.is_null() {
				(self.api.pa_context_disconnect)(self.ctx);
				(self.api.pa_context_unref)(self.ctx);
			}
			if !self.ml.is_null() {
				(self.api.pa_mainloop_free)(self.ml);
			}
		}
	}
}
impl Session<'_> {
	fn error(&self) -> String {
		// SAFETY: only called after creating the context; pa_strerror returns a
		// static string.
		let info = unsafe { (self.api.pa_strerror)((self.api.pa_context_errno)(self.ctx)) };
		if info.is_null() {
			return "PulseAudio monitor capture failed".into();
		}
		// SAFETY: non-null libpulse error string is NUL-terminated.
		let info = unsafe { CStr::from_ptr(info) };
		format!("PulseAudio monitor capture failed: {}", info.to_string_lossy())
	}

	fn pump(&self, c: &Capture<'_>) -> VoiceResult<()> {
		// SAFETY: mainloop is live; block=0; optional return code is unused.
		let n = unsafe { (self.api.pa_mainloop_iterate)(self.ml, 0, ptr::null_mut()) };
		if n < 0 {
			return Err(self.error());
		}
		if n == 0 {
			c.pause();
		}
		Ok(())
	}
}

unsafe extern "C" fn source_info(_: P, info: *const SourceInfo, eol: c_int, userdata: P) {
	if eol == 0 && !info.is_null() {
		// SAFETY: mainloop is single-threaded; caller supplied this live bool.
		unsafe {
			*userdata.cast::<bool>() = (*info).monitor_of_sink != u32::MAX;
		}
	}
}
struct Operation<'a>(&'a Api, P);
impl Drop for Operation<'_> {
	fn drop(&mut self) {
		// SAFETY: cancel prevents future callback dispatch after userdata
		// expires.
		unsafe {
			(self.0.pa_operation_cancel)(self.1);
			(self.0.pa_operation_unref)(self.1);
		}
	}
}

pub(super) fn capture(c: &mut Capture<'_>) -> VoiceResult<()> {
	let api = API.as_ref().map_err(Clone::clone)?;
	let server = server()?;
	// SAFETY: live objects are owned by Session; all operations and callbacks
	// run synchronously on this mainloop. No callback retains a sample pointer.
	unsafe {
		let mut s = Session {
			api,
			ml: (api.pa_mainloop_new)(),
			ctx: ptr::null_mut(),
			stream: ptr::null_mut(),
		};
		if s.ml.is_null() {
			return Err("cannot create PulseAudio mainloop".into());
		}
		s.ctx = (api.pa_context_new)((api.pa_mainloop_get_api)(s.ml), c"Pi system output".as_ptr());
		if s.ctx.is_null() {
			return Err("cannot create PulseAudio context".into());
		}
		if (api.pa_context_connect)(s.ctx, server.as_ptr(), 1 /* NOAUTOSPAWN */, ptr::null_mut()) < 0
		{
			return Err(s.error());
		}
		while c.active()? {
			match (api.pa_context_get_state)(s.ctx) {
				4 => break,
				0..=3 => s.pump(c)?,
				_ => return Err(s.error()),
			}
		}
		if !c.active()? {
			return Ok(());
		}
		let spec = Spec { format: 3 /* PA_SAMPLE_S16LE */, rate: RATE, channels: 2 };
		s.stream =
			(api.pa_stream_new)(s.ctx, c"System output monitor".as_ptr(), &spec, ptr::null_mut());
		if s.stream.is_null() {
			return Err(s.error());
		}
		let attr = Attr {
			maxlength: 19_200,
			tlength:   u32::MAX,
			prebuf:    u32::MAX,
			minreq:    u32::MAX,
			fragsize:  1920,
		};
		// PA_STREAM_START_CORKED | PA_STREAM_DONT_MOVE. Never follow a port,
		// session policy or default-device move onto another recording source.
		if (api.pa_stream_connect_record)(s.stream, c"@DEFAULT_MONITOR@".as_ptr(), &attr, 0x0201) < 0
		{
			return Err(s.error());
		}
		while c.active()? {
			match (api.pa_stream_get_state)(s.stream) {
				2 => break,
				0..=1 => s.pump(c)?,
				_ => return Err(s.error()),
			}
		}
		if !c.active()? {
			return Ok(());
		}
		let mut monitor = false;
		let idx = (api.pa_stream_get_device_index)(s.stream);
		let query = (api.pa_context_get_source_info_by_index)(
			s.ctx,
			idx,
			source_info,
			(&raw mut monitor).cast(),
		);
		if query.is_null() {
			return Err(s.error());
		}
		{
			let _query = Operation(api, query);
			while (api.pa_operation_get_state)(query) == 0 {
				if !c.active()? {
					return Ok(());
				}
				s.pump(c)?;
			}
		}
		if !monitor {
			return Err("refusing PulseAudio source that is not a sink monitor".into());
		}
		if !c.active()? {
			return Ok(());
		}
		let uncork = (api.pa_stream_cork)(s.stream, 0, None, ptr::null_mut());
		if uncork.is_null() {
			return Err(s.error());
		}
		(api.pa_operation_unref)(uncork);
		while c.active()? {
			s.pump(c)?;
			if (api.pa_stream_get_state)(s.stream) != 2
				|| (api.pa_stream_get_device_index)(s.stream) != idx
			{
				return Err("PulseAudio monitor disconnected or moved; audio discarded".into());
			}
			let readable = (api.pa_stream_readable_size)(s.stream);
			if readable == usize::MAX {
				return Err(s.error());
			}
			if readable == 0 {
				continue;
			}
			let mut data = ptr::null();
			let mut bytes = 0;
			if (api.pa_stream_peek)(s.stream, &mut data, &mut bytes) < 0 {
				return Err(s.error());
			}
			if bytes == 0 {
				continue;
			}
			if data.is_null() {
				c.silence(bytes);
			} else {
				c.push(slice::from_raw_parts(data.cast(), bytes));
			}
			if (api.pa_stream_drop)(s.stream) < 0 {
				return Err(s.error());
			}
		}
	}
	Ok(())
}
