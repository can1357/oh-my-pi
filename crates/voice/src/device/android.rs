//! Android audio through blocking `AAudio` streams, each driven by its own
//! worker thread. Android picks the route (speaker, earpiece, headset), so
//! the only device is the system default. `AAudio` ends a stream when its
//! route changes; the worker then opens a new one.

use std::{
	ffi::{CStr, c_char, c_void},
	ptr,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	thread::{self, JoinHandle},
	time::{Duration, Instant},
};

use super::{
	AudioDevice, CaptureSink, DeviceConfig, DeviceKind, PlaybackFill, playback_drain_periods,
	recover::{Progress, Retry, keep_open},
};
use crate::VoiceResult;

const DIRECTION_OUTPUT: i32 = 0;
const DIRECTION_INPUT: i32 = 1;
const FORMAT_PCM_FLOAT: i32 = 2;
const USAGE_VOICE_COMMUNICATION: i32 = 2;
const CONTENT_TYPE_SPEECH: i32 = 1;
const INPUT_PRESET_VOICE_COMMUNICATION: i32 = 7;
/// Bounds how long a read or write keeps the worker from seeing `stop`.
const IO_TIMEOUT_NS: i64 = 50_000_000;
/// How long playback may stand still before its queue is topped up.
const TOP_UP_AFTER: Duration = Duration::from_millis(100);
/// Rides out a Bluetooth headset connecting, with 2.5 s of waits in total.
const RETRY: Retry =
	Retry { limit: 5, backoff: Duration::from_millis(250), settled: Duration::from_secs(10) };

type AAudioStreamBuilder = *mut c_void;
type AAudioStream = *mut c_void;

#[link(name = "aaudio")]
unsafe extern "C" {
	fn AAudio_convertResultToText(result: i32) -> *const c_char;
	fn AAudio_createStreamBuilder(builder: *mut AAudioStreamBuilder) -> i32;
	fn AAudioStreamBuilder_setDirection(builder: AAudioStreamBuilder, direction: i32);
	fn AAudioStreamBuilder_setSampleRate(builder: AAudioStreamBuilder, rate: i32);
	fn AAudioStreamBuilder_setChannelCount(builder: AAudioStreamBuilder, channels: i32);
	fn AAudioStreamBuilder_setFormat(builder: AAudioStreamBuilder, format: i32);
	fn AAudioStreamBuilder_setUsage(builder: AAudioStreamBuilder, usage: i32);
	fn AAudioStreamBuilder_setContentType(builder: AAudioStreamBuilder, content_type: i32);
	fn AAudioStreamBuilder_setInputPreset(builder: AAudioStreamBuilder, preset: i32);
	fn AAudioStreamBuilder_openStream(
		builder: AAudioStreamBuilder,
		stream: *mut AAudioStream,
	) -> i32;
	fn AAudioStreamBuilder_delete(builder: AAudioStreamBuilder) -> i32;
	fn AAudioStream_setBufferSizeInFrames(stream: AAudioStream, frames: i32) -> i32;
	fn AAudioStream_requestStart(stream: AAudioStream) -> i32;
	fn AAudioStream_getState(stream: AAudioStream) -> i32;
	fn AAudioStream_getFramesWritten(stream: AAudioStream) -> i64;
	fn AAudioStream_getFramesRead(stream: AAudioStream) -> i64;
	fn AAudioStream_read(
		stream: AAudioStream,
		buffer: *mut c_void,
		frames: i32,
		timeout_ns: i64,
	) -> i32;
	fn AAudioStream_write(
		stream: AAudioStream,
		buffer: *const c_void,
		frames: i32,
		timeout_ns: i64,
	) -> i32;
	fn AAudioStream_requestStop(stream: AAudioStream) -> i32;
	fn AAudioStream_close(stream: AAudioStream) -> i32;
}

/// The frame count in a non-negative `AAudio` result.
fn status(operation: &str, result: i32) -> VoiceResult<i32> {
	if result >= 0 {
		return Ok(result);
	}
	// SAFETY: AAudio returns a static, NUL-terminated string for any result.
	let text = unsafe { CStr::from_ptr(AAudio_convertResultToText(result)) };
	Err(format!("AAudio {operation} failed: {}", text.to_string_lossy()))
}

#[allow(clippy::unnecessary_wraps, reason = "matches the fallible device enumeration API")]
pub fn list_devices(kind: DeviceKind) -> VoiceResult<Vec<AudioDevice>> {
	let name = match kind {
		DeviceKind::Input => "System microphone",
		DeviceKind::Output => "System speaker",
	};
	Ok(vec![AudioDevice {
		id:         "android:default".to_owned(),
		name:       name.to_owned(),
		is_default: true,
	}])
}

/// How long to wait before one more period fits the queue the engine's drain
/// accounting assumes (`None`: it fits now). Never more than a period, so the
/// worker keeps checking on the stream.
fn queue_wait(queued: i64, config: DeviceConfig) -> Option<Duration> {
	let period = config.period_samples() as i64;
	let excess = queued - period * i64::from(playback_drain_periods(config) - 1);
	(excess > 0).then(|| {
		Duration::from_secs_f64(excess.min(period) as f64 / f64::from(config.sample_rate))
			.max(Duration::from_millis(1))
	})
}

enum Callback {
	Playback(PlaybackFill),
	Capture(CaptureSink),
}

struct Stream {
	raw:  AAudioStream,
	kind: DeviceKind,
}

// SAFETY: One thread at a time owns and uses the stream.
unsafe impl Send for Stream {}

impl Stream {
	fn open(config: DeviceConfig, kind: DeviceKind) -> VoiceResult<Self> {
		let mut builder = ptr::null_mut();
		// SAFETY: `builder` is writable.
		status("builder creation", unsafe { AAudio_createStreamBuilder(&raw mut builder) })?;
		let mut raw = ptr::null_mut();
		// SAFETY: The builder is live until its deletion and `raw` is writable.
		let opened = unsafe {
			AAudioStreamBuilder_setSampleRate(builder, config.sample_rate as i32);
			AAudioStreamBuilder_setChannelCount(builder, 1);
			AAudioStreamBuilder_setFormat(builder, FORMAT_PCM_FLOAT);
			match kind {
				DeviceKind::Input => {
					AAudioStreamBuilder_setDirection(builder, DIRECTION_INPUT);
					AAudioStreamBuilder_setInputPreset(builder, INPUT_PRESET_VOICE_COMMUNICATION);
				},
				DeviceKind::Output => {
					AAudioStreamBuilder_setDirection(builder, DIRECTION_OUTPUT);
					AAudioStreamBuilder_setUsage(builder, USAGE_VOICE_COMMUNICATION);
					AAudioStreamBuilder_setContentType(builder, CONTENT_TYPE_SPEECH);
				},
			}
			let opened = AAudioStreamBuilder_openStream(builder, &raw mut raw);
			AAudioStreamBuilder_delete(builder);
			opened
		};
		status("open", opened)?;
		let stream = Self { raw, kind };
		if kind == DeviceKind::Output {
			// AAudio may round this up to whole bursts; `queue_wait` keeps the
			// queue within the requested size.
			let frames = config.period_samples() as u32 * playback_drain_periods(config);
			// SAFETY: The stream is open.
			let set = unsafe { AAudioStream_setBufferSizeInFrames(raw, frames as i32) };
			status("buffer size", set)?;
		}
		// SAFETY: The stream is open.
		status("start", unsafe { AAudioStream_requestStart(raw) })?;
		Ok(stream)
	}

	/// Move audio until `stop` (`Ok`) or until the stream is lost.
	fn run(
		&self,
		config: DeviceConfig,
		stop: &AtomicBool,
		callback: &mut Callback,
		buffer: &mut [f32],
	) -> VoiceResult<()> {
		let mut progress = Progress::new(Instant::now());
		// Start of the samples in `buffer` still to be played.
		let mut unplayed = buffer.len();
		while !stop.load(Ordering::Acquire) {
			// SAFETY: The stream is open.
			let (state, written, read) = unsafe {
				(
					AAudioStream_getState(self.raw),
					AAudioStream_getFramesWritten(self.raw),
					AAudioStream_getFramesRead(self.raw),
				)
			};
			let moved = match self.kind {
				DeviceKind::Input => written,
				DeviceKind::Output => read,
			};
			let now = Instant::now();
			progress.check(state, moved, now)?;
			match callback {
				Callback::Playback(fill) => {
					if unplayed == buffer.len() {
						match queue_wait(written - read, config) {
							None => fill(buffer),
							// Android starts playing, also after its audio server
							// restarted, once its buffer is full. That can take
							// more than the bound: top it up with silence.
							Some(_) if progress.still(now) >= TOP_UP_AFTER => buffer.fill(0.0),
							Some(wait) => {
								thread::sleep(wait);
								continue;
							},
						}
						unplayed = 0;
					}
					let samples = &buffer[unplayed..];
					// SAFETY: `samples` holds this many mono f32 frames.
					let result = unsafe {
						AAudioStream_write(
							self.raw,
							samples.as_ptr().cast(),
							samples.len() as i32,
							IO_TIMEOUT_NS,
						)
					};
					unplayed += status("write", result)? as usize;
				},
				Callback::Capture(sink) => {
					// SAFETY: `buffer` has room for this many mono f32 frames.
					let result = unsafe {
						AAudioStream_read(
							self.raw,
							buffer.as_mut_ptr().cast(),
							buffer.len() as i32,
							IO_TIMEOUT_NS,
						)
					};
					let samples = &buffer[..status("read", result)? as usize];
					if !samples.is_empty() {
						sink(samples);
					}
				},
			}
		}
		Ok(())
	}
}

impl Drop for Stream {
	fn drop(&mut self) {
		// SAFETY: The stream is open, and nothing uses it after this.
		unsafe {
			AAudioStream_requestStop(self.raw);
			AAudioStream_close(self.raw);
		}
	}
}

pub struct Device {
	stop:   Arc<AtomicBool>,
	worker: Option<JoinHandle<VoiceResult<()>>>,
}

impl Device {
	pub fn start_playback(
		config: DeviceConfig,
		_device: Option<&str>,
		fill: PlaybackFill,
	) -> VoiceResult<Self> {
		Self::start(config, DeviceKind::Output, Callback::Playback(fill))
	}

	pub fn start_capture(
		config: DeviceConfig,
		_device: Option<&str>,
		sink: CaptureSink,
	) -> VoiceResult<Self> {
		Self::start(config, DeviceKind::Input, Callback::Capture(sink))
	}

	fn start(config: DeviceConfig, kind: DeviceKind, mut callback: Callback) -> VoiceResult<Self> {
		let stream = Stream::open(config, kind)?;
		let stop = Arc::new(AtomicBool::new(false));
		let stopped = Arc::clone(&stop);
		// The worker owns the callback: giving up drops it, which tells the
		// engine that the device ended.
		let worker = thread::Builder::new()
			.name(format!("omp-{}", kind.label()))
			.spawn(move || {
				let mut buffer = vec![0.0; config.period_samples()];
				keep_open(
					stream,
					RETRY,
					&stopped,
					|| Stream::open(config, kind),
					|stream| stream.run(config, &stopped, &mut callback, &mut buffer),
				)
				.map_err(|error| format!("Android audio {} ended: {error}", kind.label()))
			})
			.map_err(|error| format!("could not start audio {} worker: {error}", kind.label()))?;
		Ok(Self { stop, worker: Some(worker) })
	}

	pub fn stop(&mut self) -> VoiceResult<()> {
		self.stop.store(true, Ordering::Release);
		let current = thread::current().id();
		// A callback stopping its own device cannot wait for itself.
		match self
			.worker
			.take_if(|worker| worker.thread().id() != current)
		{
			Some(worker) => worker
				.join()
				.map_err(|_| "Android audio worker panicked".to_owned())?,
			None => Ok(()),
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
	use std::{env, sync::mpsc};

	use super::*;

	const CONFIG: DeviceConfig = DeviceConfig { sample_rate: 48_000, period_ms: 10 };

	/// The emulator rounds the requested 1440-frame buffer up to 2180 frames,
	/// more than the engine's drain accounting allows for.
	#[test]
	fn playback_queue_stays_within_the_drain_bound() {
		assert_eq!(queue_wait(960, CONFIG), None, "a third period fits");
		assert_eq!(queue_wait(1200, CONFIG), Some(Duration::from_millis(5)));
		assert_eq!(queue_wait(2180, CONFIG), Some(Duration::from_millis(10)));
		assert_eq!(queue_wait(961, CONFIG), Some(Duration::from_millis(1)), "never spins");
	}

	/// More periods than the queue holds, so the system must be playing them.
	#[test]
	fn opt_in_speaker_keeps_playing_until_stopped() {
		if env::var_os("OMP_NATIVE_AUDIO_PLAYBACK_TEST").is_none() {
			return;
		}

		let (filled, fills) = mpsc::channel();
		let mut device = Device::start_playback(
			CONFIG,
			None,
			Box::new(move |samples| {
				samples.fill(0.0);
				let _ = filled.send(());
			}),
		)
		.expect("the speaker opens");
		for _ in 0..50 {
			fills
				.recv_timeout(Duration::from_secs(5))
				.expect("the speaker asks for more audio");
		}
		assert_eq!(device.stop(), Ok(()));
		while fills.try_recv().is_ok() {}
		assert_eq!(fills.try_recv(), Err(mpsc::TryRecvError::Disconnected), "callback released");
	}
}
