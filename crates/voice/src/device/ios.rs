//! iOS audio through `AudioToolbox`'s `RemoteIO`. Each device owns one
//! direction, so the microphone and speaker can start and stop independently.
//! `LivePeerCore` feeds the speaker reference to sonora's AEC3 and controls
//! noise suppression and gain there. `VoiceProcessingIO` would do that twice.

mod session;

use std::{
	cell::Cell,
	ffi::c_void,
	ptr, slice,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
};

use objc2_core_audio_types::{
	AudioBuffer, AudioBufferList, AudioStreamBasicDescription, AudioTimeStamp,
	kAudioFormatFlagIsFloat, kAudioFormatFlagIsPacked, kAudioFormatLinearPCM,
};

use super::{AudioDevice, CaptureSink, DeviceConfig, DeviceKind, PlaybackFill};
use crate::VoiceResult;

/// A port (e.g. a headset) may come and go. The device we open is always
/// the system route. Listing it must not activate the session or ask for a mic.
#[allow(clippy::unnecessary_wraps, reason = "matches the fallible device enumeration API")]
pub fn list_devices(kind: DeviceKind) -> VoiceResult<Vec<AudioDevice>> {
	let (id, name) = match kind {
		DeviceKind::Input => ("ios:input", "System microphone"),
		DeviceKind::Output => ("ios:output", "System speaker"),
	};
	Ok(vec![AudioDevice {
		id:         id.to_owned(),
		name:       name.to_owned(),
		is_default: true,
	}])
}

type AudioUnit = *mut c_void;

#[repr(C)]
struct ComponentDescription {
	kind:       u32,
	subtype:    u32,
	maker:      u32,
	flags:      u32,
	flags_mask: u32,
}

#[repr(C)]
struct RenderCallback {
	function: unsafe extern "C" fn(
		*mut c_void,
		*mut u32,
		*const AudioTimeStamp,
		u32,
		u32,
		*mut AudioBufferList,
	) -> i32,
	context:  *mut c_void,
}

#[link(name = "AudioToolbox", kind = "framework")]
unsafe extern "C" {
	fn AudioComponentFindNext(
		previous: *mut c_void,
		desc: *const ComponentDescription,
	) -> *mut c_void;
	fn AudioComponentInstanceNew(component: *mut c_void, unit: *mut AudioUnit) -> i32;
	fn AudioComponentInstanceDispose(unit: AudioUnit) -> i32;
	fn AudioUnitSetProperty(
		unit: AudioUnit,
		property: u32,
		scope: u32,
		element: u32,
		data: *const c_void,
		size: u32,
	) -> i32;
	fn AudioUnitInitialize(unit: AudioUnit) -> i32;
	fn AudioUnitUninitialize(unit: AudioUnit) -> i32;
	fn AudioOutputUnitStart(unit: AudioUnit) -> i32;
	fn AudioOutputUnitStop(unit: AudioUnit) -> i32;
	fn AudioUnitRender(
		unit: AudioUnit,
		flags: *mut u32,
		time: *const AudioTimeStamp,
		bus: u32,
		frames: u32,
		data: *mut AudioBufferList,
	) -> i32;
}

const STREAM_FORMAT: u32 = 8;
const MAX_FRAMES_PER_SLICE: u32 = 14;
const SET_RENDER_CALLBACK: u32 = 23;
const ENABLE_IO: u32 = 2003;
const SET_INPUT_CALLBACK: u32 = 2005;
const GLOBAL: u32 = 0;
const INPUT: u32 = 1;
const OUTPUT: u32 = 2;
const SPEAKER: u32 = 0;
const MIC: u32 = 1;
const SAMPLE_BYTES: u32 = size_of::<f32>() as u32;

fn status(operation: &str, code: i32) -> VoiceResult<()> {
	if code == 0 {
		Ok(())
	} else {
		Err(format!("RemoteIO {operation} failed (OSStatus {code})"))
	}
}

enum Callback {
	Playback(PlaybackFill),
	Capture(CaptureSink),
}

struct Context {
	unit:     AudioUnit,
	callback: Callback,
	stopped:  Arc<AtomicBool>,
}

thread_local! {
	// Never synchronously tear down either unit from the audio thread.
	static IN_CALLBACK: Cell<bool> = const { Cell::new(false) };
}

unsafe extern "C" fn render(
	context: *mut c_void,
	flags: *mut u32,
	time: *const AudioTimeStamp,
	_bus: u32,
	frames: u32,
	data: *mut AudioBufferList,
) -> i32 {
	if frames == 0 {
		return 0;
	}
	let context = context.cast::<Context>();
	// SAFETY: The context lives through disposal. Stop shares only the
	// atomic, never the callback, which RemoteIO serializes for this unit.
	let (stopped, callback) =
		unsafe { ((*context).stopped.load(Ordering::Acquire), &mut (*context).callback) };
	match callback {
		Callback::Playback(fill) => {
			// SAFETY: The speaker render callback receives one writable buffer
			// of `frames` mono f32 samples in the configured client format.
			let samples = unsafe {
				slice::from_raw_parts_mut((*data).mBuffers[0].mData.cast::<f32>(), frames as usize)
			};
			if stopped {
				samples.fill(0.0);
			} else {
				IN_CALLBACK.set(true);
				fill(samples);
				IN_CALLBACK.set(false);
			}
		},
		Callback::Capture(sink) if !stopped => {
			// The input notification carries no data. A null mData asks the
			// unit for its own buffer, including on longer lock-screen slices.
			let mut input = AudioBufferList {
				mNumberBuffers: 1,
				mBuffers:       [AudioBuffer {
					mNumberChannels: 1,
					mDataByteSize:   frames * SAMPLE_BYTES,
					mData:           ptr::null_mut(),
				}],
			};
			// SAFETY: Pull the enabled mic bus for this exact I/O cycle.
			let code =
				unsafe { AudioUnitRender((*context).unit, flags, time, MIC, frames, &raw mut input) };
			if code != 0 {
				return code;
			}
			let buffer = &input.mBuffers[0];
			let count = buffer.mDataByteSize / SAMPLE_BYTES;
			if count != 0 {
				// SAFETY: A successful render provides the mono PCM bytes for the
				// duration of this I/O cycle. The sink cannot retain the slice.
				let samples =
					unsafe { slice::from_raw_parts(buffer.mData.cast::<f32>(), count as usize) };
				IN_CALLBACK.set(true);
				sink(samples);
				IN_CALLBACK.set(false);
			}
		},
		Callback::Capture(_) => {},
	}
	0
}

/// Owns the unit and the callback storage until synchronous disposal.
struct Stream {
	unit:    AudioUnit,
	context: *mut Context,
}

// SAFETY: The callback is Send. Unit control is serialized by the session
// and may move between non-audio threads. Only RemoteIO uses the live context.
unsafe impl Send for Stream {}

impl Stream {
	/// A failure hands the context back: its callback can own another device,
	/// so the caller must drop it outside the session lock.
	fn open(
		config: DeviceConfig,
		callback: Callback,
	) -> Result<Self, (String, Option<Box<Context>>)> {
		let capture = matches!(callback, Callback::Capture(_));
		let mut context =
			Box::new(Context { unit: ptr::null_mut(), callback, stopped: Arc::default() });
		let desc = ComponentDescription {
			kind:       u32::from_be_bytes(*b"auou"),
			subtype:    u32::from_be_bytes(*b"rioc"),
			maker:      u32::from_be_bytes(*b"appl"),
			flags:      0,
			flags_mask: 0,
		};
		// SAFETY: Null starts enumeration, with a valid component description.
		let component = unsafe { AudioComponentFindNext(ptr::null_mut(), &raw const desc) };
		if component.is_null() {
			return Err(("iOS RemoteIO is unavailable".to_owned(), Some(context)));
		}
		// SAFETY: `component` is Apple's RemoteIO and `unit` is writable.
		let created = unsafe { AudioComponentInstanceNew(component, &raw mut context.unit) };
		if let Err(error) = status("creation", created) {
			return Err((error, Some(context)));
		}
		let unit = context.unit;
		let stream = Self { unit, context: Box::into_raw(context) };
		if let Err(error) = stream.configure(config, capture) {
			return Err((error, stream.dispose().1));
		}
		// SAFETY: The initialized unit has its callback and live boxed context.
		if let Err(error) = status("start", unsafe { AudioOutputUnitStart(unit) }) {
			// SAFETY: The unit initialized but failed to start.
			unsafe { AudioUnitUninitialize(unit) };
			return Err((error, stream.dispose().1));
		}
		Ok(stream)
	}

	fn configure(&self, config: DeviceConfig, capture: bool) -> VoiceResult<()> {
		let format = AudioStreamBasicDescription {
			mSampleRate:       f64::from(config.sample_rate),
			mFormatID:         kAudioFormatLinearPCM,
			mFormatFlags:      kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
			mBytesPerPacket:   SAMPLE_BYTES,
			mFramesPerPacket:  1,
			mBytesPerFrame:    SAMPLE_BYTES,
			mChannelsPerFrame: 1,
			mBitsPerChannel:   32,
			mReserved:         0,
		};
		let callback = RenderCallback { function: render, context: self.context.cast() };
		// iOS can enlarge I/O slices when the display sleeps. Higher logical
		// rates must also fit a full period after sample rate conversion.
		let max_frames = (config.period_samples() as u32).max(4096);
		self.set(MAX_FRAMES_PER_SLICE, GLOBAL, 0, &max_frames)?;
		if capture {
			self.set(ENABLE_IO, INPUT, MIC, &1u32)?;
			self.set(ENABLE_IO, OUTPUT, SPEAKER, &0u32)?;
			self.set(STREAM_FORMAT, OUTPUT, MIC, &format)?;
			self.set(SET_INPUT_CALLBACK, GLOBAL, 0, &callback)?;
		} else {
			// RemoteIO defaults to output only. We feed the input of bus 0.
			self.set(STREAM_FORMAT, INPUT, SPEAKER, &format)?;
			self.set(SET_RENDER_CALLBACK, INPUT, SPEAKER, &callback)?;
		}
		// SAFETY: The unit has both its stream format and callback in place.
		status("initialization", unsafe { AudioUnitInitialize(self.unit) })
	}

	fn set<T>(&self, property: u32, scope: u32, bus: u32, value: &T) -> VoiceResult<()> {
		// SAFETY: `configure` passes the documented property types. RemoteIO
		// copies their bytes and the callback context outlives the unit.
		let code = unsafe {
			AudioUnitSetProperty(
				self.unit,
				property,
				scope,
				bus,
				ptr::from_ref(value).cast(),
				size_of::<T>() as u32,
			)
		};
		if code == 0 {
			Ok(())
		} else {
			Err(format!("RemoteIO property {property} on bus {bus} failed (OSStatus {code})"))
		}
	}

	const fn stopped(&self) -> &Arc<AtomicBool> {
		// SAFETY: This stream owns the context until disposal. Only the
		// atomic field is shared with the render callback.
		unsafe { &(*self.context).stopped }
	}

	fn stop(self) -> (VoiceResult<()>, Option<Box<Context>>) {
		// SAFETY: This stream owns the running unit. Shut it down off the
		// callback thread, keeping the context live through disposal.
		let (stop, uninit) =
			unsafe { (AudioOutputUnitStop(self.unit), AudioUnitUninitialize(self.unit)) };
		let (disposed, context) = self.dispose();
		let result = status("stop", stop)
			.and_then(|()| status("uninitialization", uninit))
			.and_then(|()| status("disposal", disposed));
		(result, context)
	}

	fn dispose(self) -> (i32, Option<Box<Context>>) {
		// SAFETY: The unit is no longer used after synchronous disposal.
		let code = unsafe { AudioComponentInstanceDispose(self.unit) };
		if code != 0 {
			// A unit that failed to dispose may retain its callback pointer.
			self.stopped().store(true, Ordering::Release);
			return (code, None);
		}
		// SAFETY: The unit can no longer call us. Reclaim the sole box
		// transferred to this stream in `open`.
		(code, Some(unsafe { Box::from_raw(self.context) }))
	}
}

/// The stop flag of a stream the session owns. It also identifies the stream:
/// the session can dispose it first, and a unit handle could then be reused.
pub struct Device(Option<Arc<AtomicBool>>);

impl Device {
	pub fn start_playback(
		config: DeviceConfig,
		_device: Option<&str>,
		fill: PlaybackFill,
	) -> VoiceResult<Self> {
		session::start(config, Callback::Playback(fill)).map(|stopped| Self(Some(stopped)))
	}

	pub fn start_capture(
		config: DeviceConfig,
		_device: Option<&str>,
		sink: CaptureSink,
	) -> VoiceResult<Self> {
		session::start(config, Callback::Capture(sink)).map(|stopped| Self(Some(stopped)))
	}

	pub fn stop(&mut self) -> VoiceResult<()> {
		let Some(stopped) = self.0.take() else {
			return Ok(());
		};
		stopped.store(true, Ordering::Release);
		if IN_CALLBACK.get() {
			drop(std::thread::spawn(move || session::stop(&stopped)));
			Ok(())
		} else {
			session::stop(&stopped)
		}
	}
}

impl Drop for Device {
	fn drop(&mut self) {
		let _ = self.stop();
	}
}

#[cfg(test)]
mod tests {
	use std::{sync::mpsc, time::Duration};

	use parking_lot::Mutex;

	use super::*;

	/// Held by tests that open devices: they share the process's session.
	pub(super) static EXCLUSIVE: Mutex<()> = Mutex::new(());

	/// Stopping the owned speaker takes the session lock, so a failed open
	/// must not still hold it when it drops the callback.
	#[test]
	fn failed_open_stops_the_device_its_callback_owns() {
		let _exclusive = EXCLUSIVE.lock();
		let (tx, rx) = mpsc::channel();
		std::thread::spawn(move || {
			let speaker = Arc::new(());
			let held = Arc::clone(&speaker);
			let owned = Device::start_playback(
				DeviceConfig { sample_rate: 48_000, period_ms: 20 },
				None,
				Box::new(move |samples| {
					let _ = &held;
					samples.fill(0.0);
				}),
			)
			.expect("the speaker opens");
			// An absurd rate, so that RemoteIO refuses to open the unit.
			let opened = Device::start_playback(
				DeviceConfig { sample_rate: u32::MAX, period_ms: 0 },
				None,
				Box::new(move |samples| {
					let _ = &owned;
					samples.fill(0.0);
				}),
			);
			let _ = tx.send((opened.err(), Arc::strong_count(&speaker)));
		});
		let (error, owners) = rx
			.recv_timeout(Duration::from_secs(10))
			.expect("a failed open returns");
		let error = error.expect("the rate is rejected");
		assert!(error.starts_with("RemoteIO"), "{error}");
		assert_eq!(owners, 1, "the owned speaker released its callback");
	}

	/// A route can request less than one logical period. Never write past
	/// that slice or send the previous buffer's audio after stop.
	#[test]
	fn speaker_respects_slice_length_and_silences_a_late_callback() {
		let mut context = Context {
			unit:     ptr::null_mut(),
			callback: Callback::Playback(Box::new(|samples| samples.fill(0.25))),
			stopped:  Arc::default(),
		};
		let mut samples = [1.0f32; 4];
		let mut data = AudioBufferList {
			mNumberBuffers: 1,
			mBuffers:       [AudioBuffer {
				mNumberChannels: 1,
				mDataByteSize:   4 * SAMPLE_BYTES,
				mData:           samples.as_mut_ptr().cast(),
			}],
		};
		let mut pull = |context: &mut Context, frames| {
			// SAFETY: The context, mono buffer and list live through these
			// serial calls. Playback never uses the mic's flags, time or unit.
			unsafe {
				render(
					ptr::from_mut(context).cast(),
					ptr::null_mut(),
					ptr::null(),
					SPEAKER,
					frames,
					&raw mut data,
				)
			}
		};
		assert_eq!(pull(&mut context, 2), 0);
		assert_eq!(samples, [0.25, 0.25, 1.0, 1.0]);
		context.stopped.store(true, Ordering::Release);
		assert_eq!(pull(&mut context, 3), 0);
		assert_eq!(samples, [0.0, 0.0, 0.0, 1.0]);
	}
}
