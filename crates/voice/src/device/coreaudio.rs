//! macOS audio backend using `AudioToolbox` Audio Queues, with `CoreAudio`
//! device enumeration. Devices are identified by their `CoreAudio` UID.

use std::{
	ffi::c_void,
	ptr, slice,
	sync::{
		Arc,
		atomic::{AtomicBool, AtomicUsize, Ordering},
	},
};

use super::{AudioDevice, CaptureSink, DeviceConfig, DeviceKind, PlaybackFill};
use crate::VoiceResult;

const BUFFER_COUNT: usize = 3;
const LINEAR_PCM: u32 = 0x6c70_636d;
const FORMAT_FLAGS: u32 = 0x9;

type AudioQueueRef = *mut AudioQueueOpaque;
type AudioTimeStamp = c_void;
type AudioStreamPacketDescription = c_void;

#[repr(C)]
struct AudioQueueOpaque {
	_private: [u8; 0],
}

struct QueueHandle(AudioQueueRef);

// SAFETY: AudioQueue control functions explicitly support calls from arbitrary
// threads.
unsafe impl Send for QueueHandle {}

impl QueueHandle {
	fn stop_and_dispose(self) -> VoiceResult<()> {
		// SAFETY: This handle owns a live queue; an immediate stop waits for
		// queue activity.
		let stop_status = unsafe { AudioQueueStop(self.0, 1) };
		// SAFETY: The synchronous stop completed, and this handle exclusively
		// owns the queue.
		let dispose_status = unsafe { AudioQueueDispose(self.0, 1) };
		if stop_status != 0 {
			return Err(format!("CoreAudio queue stop failed (OSStatus {stop_status})"));
		}
		if dispose_status != 0 {
			return Err(format!("CoreAudio queue dispose failed (OSStatus {dispose_status})"));
		}
		Ok(())
	}
}

#[repr(C)]
#[allow(non_snake_case, reason = "fields must match the CoreAudio C ABI")]
struct AudioStreamBasicDescription {
	mSampleRate:       f64,
	mFormatID:         u32,
	mFormatFlags:      u32,
	mBytesPerPacket:   u32,
	mFramesPerPacket:  u32,
	mBytesPerFrame:    u32,
	mChannelsPerFrame: u32,
	mBitsPerChannel:   u32,
	mReserved:         u32,
}

#[repr(C)]
#[allow(non_snake_case, reason = "fields must match the AudioQueue C ABI")]
struct AudioQueueBuffer {
	mAudioDataBytesCapacity:    u32,
	mAudioData:                 *mut c_void,
	mAudioDataByteSize:         u32,
	mUserData:                  *mut c_void,
	mPacketDescriptionCapacity: u32,
	mPacketDescriptions:        *mut c_void,
	mPacketDescriptionCount:    u32,
}

#[link(name = "AudioToolbox", kind = "framework")]
unsafe extern "C" {
	fn AudioQueueNewOutput(
		format: *const AudioStreamBasicDescription,
		callback: unsafe extern "C" fn(*mut c_void, AudioQueueRef, *mut AudioQueueBuffer),
		user_data: *mut c_void,
		callback_run_loop: *const c_void,
		callback_run_loop_mode: *const c_void,
		flags: u32,
		queue: *mut AudioQueueRef,
	) -> i32;
	fn AudioQueueNewInput(
		format: *const AudioStreamBasicDescription,
		callback: unsafe extern "C" fn(
			*mut c_void,
			AudioQueueRef,
			*mut AudioQueueBuffer,
			*const AudioTimeStamp,
			u32,
			*const AudioStreamPacketDescription,
		),
		user_data: *mut c_void,
		callback_run_loop: *const c_void,
		callback_run_loop_mode: *const c_void,
		flags: u32,
		queue: *mut AudioQueueRef,
	) -> i32;
	fn AudioQueueAllocateBuffer(
		queue: AudioQueueRef,
		buffer_byte_size: u32,
		buffer: *mut *mut AudioQueueBuffer,
	) -> i32;
	fn AudioQueueEnqueueBuffer(
		queue: AudioQueueRef,
		buffer: *mut AudioQueueBuffer,
		packet_description_count: u32,
		packet_descriptions: *const AudioStreamPacketDescription,
	) -> i32;
	fn AudioQueueSetProperty(
		queue: AudioQueueRef,
		property: u32,
		data: *const c_void,
		data_size: u32,
	) -> i32;
	fn AudioQueueStart(queue: AudioQueueRef, start_time: *const AudioTimeStamp) -> i32;
	fn AudioQueueStop(queue: AudioQueueRef, immediate: u8) -> i32;
	fn AudioQueueDispose(queue: AudioQueueRef, immediate: u8) -> i32;
}

unsafe extern "C" {
	fn pthread_self() -> usize;
}

type CFStringRef = *const c_void;
type AudioObjectId = u32;

#[repr(C)]
#[allow(non_snake_case, reason = "fields must match the CoreAudio C ABI")]
struct AudioObjectPropertyAddress {
	mSelector: u32,
	mScope:    u32,
	mElement:  u32,
}

#[link(name = "CoreAudio", kind = "framework")]
unsafe extern "C" {
	fn AudioObjectGetPropertyDataSize(
		object: AudioObjectId,
		address: *const AudioObjectPropertyAddress,
		qualifier_size: u32,
		qualifier: *const c_void,
		data_size: *mut u32,
	) -> i32;
	fn AudioObjectGetPropertyData(
		object: AudioObjectId,
		address: *const AudioObjectPropertyAddress,
		qualifier_size: u32,
		qualifier: *const c_void,
		data_size: *mut u32,
		data: *mut c_void,
	) -> i32;
}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
	fn CFStringCreateWithBytes(
		allocator: *const c_void,
		bytes: *const u8,
		length: isize,
		encoding: u32,
		external_representation: u8,
	) -> CFStringRef;
	fn CFStringGetLength(string: CFStringRef) -> isize;
	fn CFStringGetMaximumSizeForEncoding(length: isize, encoding: u32) -> isize;
	fn CFStringGetCString(string: CFStringRef, buffer: *mut u8, size: isize, encoding: u32) -> u8;
	fn CFRelease(object: *const c_void);
}

const fn four_cc(code: [u8; 4]) -> u32 {
	u32::from_be_bytes(code)
}

const SYSTEM_OBJECT: AudioObjectId = 1;
const PROPERTY_DEVICES: u32 = four_cc(*b"dev#");
const PROPERTY_DEFAULT_INPUT: u32 = four_cc(*b"dIn ");
const PROPERTY_DEFAULT_OUTPUT: u32 = four_cc(*b"dOut");
const PROPERTY_DEVICE_UID: u32 = four_cc(*b"uid ");
const PROPERTY_NAME: u32 = four_cc(*b"lnam");
const PROPERTY_STREAMS: u32 = four_cc(*b"stm#");
const SCOPE_GLOBAL: u32 = four_cc(*b"glob");
const SCOPE_INPUT: u32 = four_cc(*b"inpt");
const SCOPE_OUTPUT: u32 = four_cc(*b"outp");
const ELEMENT_MAIN: u32 = 0;
const QUEUE_PROPERTY_CURRENT_DEVICE: u32 = four_cc(*b"aqcd");
const CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

/// An owned `CFString`, released on drop.
struct CfString(CFStringRef);

impl CfString {
	fn new(value: &str) -> VoiceResult<Self> {
		let length =
			isize::try_from(value.len()).map_err(|_| "CoreAudio device id is too long".to_owned())?;
		// SAFETY: `value` is valid UTF-8 of `length` bytes for the call.
		let string = unsafe {
			CFStringCreateWithBytes(ptr::null(), value.as_ptr(), length, CF_STRING_ENCODING_UTF8, 0)
		};
		if string.is_null() {
			Err(format!("CoreAudio could not encode device id \"{value}\""))
		} else {
			Ok(Self(string))
		}
	}

	fn to_string_lossy(&self) -> String {
		// SAFETY: `self.0` is a live CFString.
		let length = unsafe { CFStringGetLength(self.0) };
		// SAFETY: pure size computation.
		let capacity =
			unsafe { CFStringGetMaximumSizeForEncoding(length, CF_STRING_ENCODING_UTF8) } + 1;
		let Ok(size) = usize::try_from(capacity) else {
			return String::new();
		};
		let mut buffer = vec![0u8; size];
		// SAFETY: `buffer` holds `capacity` writable bytes.
		let copied = unsafe {
			CFStringGetCString(self.0, buffer.as_mut_ptr(), capacity, CF_STRING_ENCODING_UTF8)
		};
		if copied == 0 {
			return String::new();
		}
		let end = buffer
			.iter()
			.position(|&byte| byte == 0)
			.unwrap_or(buffer.len());
		buffer.truncate(end);
		String::from_utf8_lossy(&buffer).into_owned()
	}
}

impl Drop for CfString {
	fn drop(&mut self) {
		// SAFETY: this wrapper owns one reference to the live CFString.
		unsafe { CFRelease(self.0) };
	}
}

const fn address(selector: u32, scope: u32) -> AudioObjectPropertyAddress {
	AudioObjectPropertyAddress { mSelector: selector, mScope: scope, mElement: ELEMENT_MAIN }
}

fn property_size(object: AudioObjectId, address: &AudioObjectPropertyAddress) -> Result<u32, i32> {
	let mut size = 0;
	// SAFETY: `address` and `size` are valid for the call.
	let status =
		unsafe { AudioObjectGetPropertyDataSize(object, address, 0, ptr::null(), &raw mut size) };
	if status == 0 { Ok(size) } else { Err(status) }
}

/// Read a fixed-size property into `value`.
fn property_value<T>(
	object: AudioObjectId,
	address: &AudioObjectPropertyAddress,
	value: &mut T,
) -> Result<(), i32> {
	let mut size = size_of::<T>() as u32;
	// SAFETY: `value` provides `size` writable bytes of the property's type.
	let status = unsafe {
		AudioObjectGetPropertyData(
			object,
			address,
			0,
			ptr::null(),
			&raw mut size,
			ptr::from_mut(value).cast(),
		)
	};
	if status == 0 { Ok(()) } else { Err(status) }
}

/// Read a `CFString` property the caller owns.
fn property_string(object: AudioObjectId, selector: u32) -> Option<String> {
	let mut string: CFStringRef = ptr::null();
	property_value(object, &address(selector, SCOPE_GLOBAL), &mut string).ok()?;
	if string.is_null() {
		return None;
	}
	Some(CfString(string).to_string_lossy())
}

/// Devices with at least one stream in `kind`'s direction, by UID.
pub fn list_devices(kind: DeviceKind) -> VoiceResult<Vec<AudioDevice>> {
	let failed = |what: &str, status: i32| format!("CoreAudio {what} failed (OSStatus {status})");
	let devices_address = address(PROPERTY_DEVICES, SCOPE_GLOBAL);
	let size = property_size(SYSTEM_OBJECT, &devices_address)
		.map_err(|status| failed("device list size", status))?;
	let mut ids = vec![0 as AudioObjectId; size as usize / size_of::<AudioObjectId>()];
	let mut size = (ids.len() * size_of::<AudioObjectId>()) as u32;
	// SAFETY: `ids` provides `size` writable bytes of device ids.
	let status = unsafe {
		AudioObjectGetPropertyData(
			SYSTEM_OBJECT,
			&devices_address,
			0,
			ptr::null(),
			&raw mut size,
			ids.as_mut_ptr().cast(),
		)
	};
	if status != 0 {
		return Err(failed("device list", status));
	}
	ids.truncate(size as usize / size_of::<AudioObjectId>());

	let (default_selector, scope) = match kind {
		DeviceKind::Input => (PROPERTY_DEFAULT_INPUT, SCOPE_INPUT),
		DeviceKind::Output => (PROPERTY_DEFAULT_OUTPUT, SCOPE_OUTPUT),
	};
	let mut default_id: AudioObjectId = 0;
	// A missing default (no device of this kind) leaves none marked.
	let _ = property_value(SYSTEM_OBJECT, &address(default_selector, SCOPE_GLOBAL), &mut default_id);
	let streams = address(PROPERTY_STREAMS, scope);
	Ok(ids
		.into_iter()
		.filter(|&id| property_size(id, &streams).is_ok_and(|size| size > 0))
		.filter_map(|id| {
			let uid = property_string(id, PROPERTY_DEVICE_UID)?;
			let name = property_string(id, PROPERTY_NAME).unwrap_or_else(|| uid.clone());
			Some(AudioDevice { id: uid, name, is_default: id == default_id })
		})
		.collect())
}

struct Context<C> {
	callback:        C,
	stopped:         Arc<AtomicBool>,
	callback_thread: Arc<AtomicUsize>,
}

fn stream_format(sample_rate: u32) -> AudioStreamBasicDescription {
	AudioStreamBasicDescription {
		mSampleRate:       f64::from(sample_rate),
		mFormatID:         LINEAR_PCM,
		mFormatFlags:      FORMAT_FLAGS,
		mBytesPerPacket:   size_of::<f32>() as u32,
		mFramesPerPacket:  1,
		mBytesPerFrame:    size_of::<f32>() as u32,
		mChannelsPerFrame: 1,
		mBitsPerChannel:   32,
		mReserved:         0,
	}
}

fn buffer_size(config: DeviceConfig) -> VoiceResult<u32> {
	config
		.period_samples()
		.checked_mul(size_of::<f32>())
		.and_then(|bytes| u32::try_from(bytes).ok())
		.ok_or_else(|| "CoreAudio period buffer is too large".to_owned())
}

fn dispose_failed_start(queue: AudioQueueRef, operation: &str, status: i32) -> String {
	if !queue.is_null() {
		// SAFETY: `queue` was returned by AudioQueueNewInput/Output and has not
		// been disposed.
		unsafe { AudioQueueDispose(queue, 1) };
	}
	format!("CoreAudio {operation} failed (OSStatus {status})")
}

/// Shared queue-callback body: marks the callback thread, runs `deliver` on
/// the buffer unless stopped, and re-enqueues it while still running.
///
/// # Safety
/// `user_data` must be the live `Context<C>` the queue was created with, and
/// `queue`/`buffer` the pointers `AudioQueue` passed to the callback.
unsafe fn on_buffer<C>(
	user_data: *mut c_void,
	queue: AudioQueueRef,
	buffer: *mut AudioQueueBuffer,
	deliver: impl FnOnce(&mut C, &mut AudioQueueBuffer),
) {
	if user_data.is_null() || queue.is_null() || buffer.is_null() {
		return;
	}
	let context = user_data.cast::<Context<C>>();
	// SAFETY: AudioQueue passes the live context pointer supplied when the queue
	// was created.
	unsafe {
		(*context)
			.callback_thread
			.store(pthread_self(), Ordering::Release);
	};
	// SAFETY: The callback only projects the independently allocated atomic flag
	// from `context`.
	if unsafe { (*context).stopped.load(Ordering::Acquire) } {
		// SAFETY: The context remains live until synchronous queue disposal
		// completes.
		unsafe { (*context).callback_thread.store(0, Ordering::Release) };
		return;
	}
	// SAFETY: AudioQueue passes one of its allocated buffers exclusively to this
	// callback.
	let buffer = unsafe { &mut *buffer };
	// SAFETY: AudioQueue serializes callbacks, so only this callback borrows the
	// `callback` field.
	deliver(unsafe { &mut (*context).callback }, buffer);
	// SAFETY: The callback only projects the independently allocated atomic flag
	// from `context`.
	if !unsafe { (*context).stopped.load(Ordering::Acquire) } {
		// SAFETY: The queue and buffer belong to this callback and remain live
		// while it returns.
		let _ = unsafe { AudioQueueEnqueueBuffer(queue, buffer, 0, ptr::null()) };
	}
	// SAFETY: The context remains live until synchronous queue disposal
	// completes.
	unsafe { (*context).callback_thread.store(0, Ordering::Release) };
}

/// Fill `buffer` to capacity and mark it full for the queue.
fn fill_buffer(fill: &mut PlaybackFill, buffer: &mut AudioQueueBuffer) {
	let sample_count = buffer.mAudioDataBytesCapacity as usize / size_of::<f32>();
	// SAFETY: AudioQueue allocated `mAudioData` with the reported capacity for
	// linear PCM data.
	let samples =
		unsafe { slice::from_raw_parts_mut(buffer.mAudioData.cast::<f32>(), sample_count) };
	fill(samples);
	buffer.mAudioDataByteSize = buffer.mAudioDataBytesCapacity;
}

unsafe extern "C" fn playback_callback(
	user_data: *mut c_void,
	queue: AudioQueueRef,
	buffer: *mut AudioQueueBuffer,
) {
	// SAFETY: The queue was created with a `Context<PlaybackFill>`.
	unsafe { on_buffer::<PlaybackFill>(user_data, queue, buffer, fill_buffer) };
}

unsafe extern "C" fn capture_callback(
	user_data: *mut c_void,
	queue: AudioQueueRef,
	buffer: *mut AudioQueueBuffer,
	_start_time: *const AudioTimeStamp,
	_packet_count: u32,
	_packet_descriptions: *const AudioStreamPacketDescription,
) {
	// SAFETY: The queue was created with a `Context<CaptureSink>`.
	unsafe {
		on_buffer::<CaptureSink>(user_data, queue, buffer, |sink, buffer| {
			let byte_size = buffer.mAudioDataByteSize as usize;
			if byte_size != 0 && byte_size.is_multiple_of(size_of::<f32>()) {
				// SAFETY: AudioQueue filled `mAudioDataByteSize` bytes within this
				// allocated buffer.
				let samples =
					slice::from_raw_parts(buffer.mAudioData.cast::<f32>(), byte_size / size_of::<f32>());
				sink(samples);
			}
		});
	};
}

/// Running `CoreAudio` default-device queue for either direction.
pub struct Device {
	queue:           Option<QueueHandle>,
	/// The type-erased `Context<C>` the queue callbacks point into.
	context:         Option<Box<dyn Send>>,
	stopped:         Arc<AtomicBool>,
	callback_thread: Arc<AtomicUsize>,
	direction:       &'static str,
}

// SAFETY: AudioQueue control functions may be called from any thread, and the
// callback is `Send`.
unsafe impl Send for Device {}

impl Device {
	/// Open and start a speaker queue on `device` (a UID; `None`: default).
	pub fn start_playback(
		config: DeviceConfig,
		device: Option<&str>,
		fill: PlaybackFill,
	) -> VoiceResult<Self> {
		Self::start(
			config,
			device,
			fill,
			"playback",
			|format, user_data, queue| {
				// SAFETY: All pointers are valid for the call; the boxed context
				// outlives the queue.
				unsafe {
					AudioQueueNewOutput(
						format,
						playback_callback,
						user_data,
						ptr::null(),
						ptr::null(),
						0,
						queue,
					)
				}
			},
			// Output queues start only with primed buffers.
			fill_buffer,
		)
	}

	/// Open and start a microphone queue on `device` (a UID; `None`:
	/// default).
	pub fn start_capture(
		config: DeviceConfig,
		device: Option<&str>,
		sink: CaptureSink,
	) -> VoiceResult<Self> {
		Self::start(
			config,
			device,
			sink,
			"capture",
			|format, user_data, queue| {
				// SAFETY: All pointers are valid for the call; the boxed context
				// outlives the queue.
				unsafe {
					AudioQueueNewInput(
						format,
						capture_callback,
						user_data,
						ptr::null(),
						ptr::null(),
						0,
						queue,
					)
				}
			},
			|_, _| {},
		)
	}

	fn start<C: Send + 'static>(
		config: DeviceConfig,
		device: Option<&str>,
		callback: C,
		direction: &'static str,
		new_queue: impl FnOnce(*const AudioStreamBasicDescription, *mut c_void, *mut AudioQueueRef) -> i32,
		mut prime: impl FnMut(&mut C, &mut AudioQueueBuffer),
	) -> VoiceResult<Self> {
		let byte_size = buffer_size(config)?;
		let format = stream_format(config.sample_rate);
		let stopped = Arc::new(AtomicBool::new(false));
		let callback_thread = Arc::new(AtomicUsize::new(0));
		let mut context = Box::new(Context {
			callback,
			stopped: Arc::clone(&stopped),
			callback_thread: Arc::clone(&callback_thread),
		});
		let user_data = ptr::from_mut(&mut *context).cast::<c_void>();
		let mut queue = ptr::null_mut();
		let status = new_queue(&format, user_data, &mut queue);
		if status != 0 {
			return Err(dispose_failed_start(queue, "queue creation", status));
		}
		if let Some(uid) = device {
			let uid_string = match CfString::new(uid) {
				Ok(uid_string) => uid_string,
				Err(error) => {
					// SAFETY: `queue` is live and not yet shared with callbacks.
					unsafe { AudioQueueDispose(queue, 1) };
					return Err(error);
				},
			};
			// SAFETY: `queue` is live; the property takes a `CFStringRef` that
			// the queue retains.
			let status = unsafe {
				AudioQueueSetProperty(
					queue,
					QUEUE_PROPERTY_CURRENT_DEVICE,
					ptr::from_ref(&uid_string.0).cast(),
					size_of::<CFStringRef>() as u32,
				)
			};
			if status != 0 {
				let error = dispose_failed_start(queue, "device selection", status);
				return Err(format!("{error} for device \"{uid}\""));
			}
		}

		for _ in 0..BUFFER_COUNT {
			let mut buffer = ptr::null_mut();
			// SAFETY: `queue` is live and `buffer` points to writable storage for
			// the result.
			let status = unsafe { AudioQueueAllocateBuffer(queue, byte_size, &mut buffer) };
			if status != 0 {
				return Err(dispose_failed_start(queue, "buffer allocation", status));
			}
			// SAFETY: AudioQueue returned a valid buffer with at least `byte_size`
			// bytes, not yet shared with any callback.
			prime(&mut context.callback, unsafe { &mut *buffer });
			// SAFETY: `queue` and `buffer` are live, and PCM requires no packet
			// descriptions.
			let status = unsafe { AudioQueueEnqueueBuffer(queue, buffer, 0, ptr::null()) };
			if status != 0 {
				return Err(dispose_failed_start(queue, "buffer enqueue", status));
			}
		}

		// SAFETY: `queue` is live and null requests immediate start.
		let status = unsafe { AudioQueueStart(queue, ptr::null()) };
		if status != 0 {
			return Err(dispose_failed_start(queue, "queue start", status));
		}
		Ok(Self {
			queue: Some(QueueHandle(queue)),
			context: Some(context),
			stopped,
			callback_thread,
			direction,
		})
	}

	/// Stop the stream and dispose the queue, handing off teardown from its
	/// callback thread.
	pub fn stop(&mut self) -> VoiceResult<()> {
		self.stopped.store(true, Ordering::Release);
		let Some(queue) = self.queue.take() else {
			return Ok(());
		};
		let Some(context) = self.context.take() else {
			self.queue = Some(queue);
			return Err(format!("CoreAudio {} queue lost its callback context", self.direction));
		};
		// SAFETY: `pthread_self` returns the stable identifier for the calling
		// thread.
		let current_thread = unsafe { pthread_self() };
		if current_thread != 0 && self.callback_thread.load(Ordering::Acquire) == current_thread {
			let stopped = Arc::clone(&self.stopped);
			drop(std::thread::spawn(move || {
				stopped.store(true, Ordering::Release);
				let _ = queue.stop_and_dispose();
				drop(context);
			}));
			return Ok(());
		}
		let result = queue.stop_and_dispose();
		drop(context);
		result
	}
}

impl Drop for Device {
	fn drop(&mut self) {
		let _ = self.stop();
	}
}
