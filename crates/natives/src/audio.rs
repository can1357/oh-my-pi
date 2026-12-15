//! N-API bindings for microphone capture and speaker playback.
//!
//! The engine — device discovery, format conversion, mixing, drain semantics —
//! lives in `omp_voice::audio`; these classes adapt its mono `f32` contract to
//! TypeScript callbacks and `Float32Array` buffers.

use std::sync::Arc;

use napi::{
	Env,
	bindgen_prelude::{Float32Array, PromiseRaw, Result, Unknown},
	threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode, UnknownReturnValue},
};
use napi_derive::napi;
use omp_voice::audio::{CaptureStream, PlaybackState, PlaybackStream};
use parking_lot::Mutex;

use crate::task::{self, AbortReason, CancelToken};

type CaptureCallback = ThreadsafeFunction<Float32Array, UnknownReturnValue>;

/// How a microphone start settled for the caller still waiting on it.
enum CaptureStart {
	Opened(CaptureStream),
	Aborted(AbortReason),
}

/// Default-microphone capture converted to mono `f32` at the requested sample
/// rate.
#[napi]
pub struct AudioCapture {
	stream: Mutex<Option<CaptureStream>>,
}

#[napi]
impl AudioCapture {
	/// Open the default microphone and deliver low-latency mono PCM chunks.
	///
	/// The device opens on its own thread: the OS audio service can hold a
	/// capture start indefinitely (macOS does while a microphone permission
	/// prompt is unanswered), and the JS thread must stay free meanwhile.
	/// Aborting `signal` rejects at once; a start that completes afterwards
	/// releases the microphone on that thread.
	#[napi(ts_return_type = "Promise<AudioCapture>")]
	pub fn start<'env>(
		env: &'env Env,
		sample_rate: u32,
		#[napi(ts_arg_type = "(error: Error | null, samples: Float32Array) => void")]
		on_audio: CaptureCallback,
		signal: Option<Unknown<'env>>,
	) -> Result<PromiseRaw<'env, Self>> {
		let cancel = CancelToken::new(None, signal);
		env.spawn_future_with_callback(open_capture(sample_rate, on_audio, cancel), |env, started| {
			match started {
				CaptureStart::Opened(stream) => Ok(Self { stream: Mutex::new(Some(stream)) }),
				CaptureStart::Aborted(reason) => Err(task::abort_error(*env, reason)),
			}
		})
	}

	/// Stop capture immediately and release the microphone.
	#[napi]
	pub fn stop(&self) -> Result<()> {
		let stream = self.stream.lock().take();
		let Some(mut stream) = stream else {
			return Ok(());
		};
		stream.stop().map_err(napi::Error::from_reason)
	}
}

/// Start capture on a dedicated thread, not Tokio's bounded blocking pool: a
/// start the OS never answers keeps its thread for good.
async fn open_capture(
	sample_rate: u32,
	on_audio: CaptureCallback,
	cancel: CancelToken,
) -> Result<CaptureStart> {
	let (done_tx, done_rx) = tokio::sync::oneshot::channel();
	std::thread::Builder::new()
		.name("pi-audio-capture-start".into())
		.stack_size(256 * 1024)
		.spawn(move || {
			let started = CaptureStream::start(sample_rate, move |samples| {
				on_audio.call(
					Ok(Float32Array::new(samples.to_vec())),
					ThreadsafeFunctionCallMode::NonBlocking,
				);
			});
			// The caller stopped waiting: release the microphone it no longer
			// wants.
			if let Err(Ok(mut stream)) = done_tx.send(started) {
				let _ = stream.stop();
			}
		})
		.map_err(|error| {
			napi::Error::from_reason(format!("Failed to start microphone capture: {error}"))
		})?;
	tokio::select! {
		started = done_rx => {
			let stream = started
				.map_err(|_| napi::Error::from_reason("Microphone capture start ended without a result"))?
				.map_err(napi::Error::from_reason)?;
			Ok(CaptureStart::Opened(stream))
		},
		reason = cancel.wait() => Ok(CaptureStart::Aborted(reason)),
	}
}

/// Gapless mono `f32` playback through the default speaker.
#[napi]
pub struct AudioPlayback {
	stream: Mutex<Option<PlaybackStream>>,
	state:  Arc<PlaybackState>,
}

#[napi]
impl AudioPlayback {
	/// Open the default speaker at the requested logical sample rate.
	#[napi(constructor)]
	pub fn new(sample_rate: u32) -> Result<Self> {
		// Local producers queue whole chunks ahead of playback; no jitter
		// reserve.
		let stream = PlaybackStream::start(sample_rate, 0).map_err(napi::Error::from_reason)?;
		let state = stream.state();
		Ok(Self { stream: Mutex::new(Some(stream)), state })
	}

	/// Queue mono floating-point PCM in playback order.
	#[napi]
	pub fn write(&self, samples: Float32Array) -> Result<()> {
		let stream = self.stream.lock();
		let stream = stream
			.as_ref()
			.ok_or_else(|| napi::Error::from_reason("Native audio playback is closed"))?;
		stream
			.writer()
			.and_then(|writer| writer.write(&samples))
			.map_err(napi::Error::from_reason)
	}

	/// Scale audio at render time so gain changes affect already queued samples.
	#[napi]
	pub fn set_gain(&self, gain: f64) -> Result<()> {
		let stream = self.stream.lock();
		let stream = stream
			.as_ref()
			.ok_or_else(|| napi::Error::from_reason("Native audio playback is closed"))?;
		stream
			.set_gain(gain as f32)
			.map_err(napi::Error::from_reason)
	}

	/// Close input, wait until queued samples reach the speaker, then release
	/// it.
	#[napi]
	pub async fn end(&self) -> Result<()> {
		{
			let mut stream = self.stream.lock();
			let Some(stream) = stream.as_mut() else {
				return Ok(());
			};
			stream.finish_input();
		}
		self.state.wait_for_drain().await;
		let stream = self.stream.lock().take();
		if let Some(mut stream) = stream {
			stream.stop().map_err(napi::Error::from_reason)?;
		}
		Ok(())
	}

	/// Stop immediately and discard all queued samples.
	#[napi]
	pub fn stop(&self) -> Result<()> {
		let stream = self.stream.lock().take();
		if let Some(mut stream) = stream {
			stream.stop().map_err(napi::Error::from_reason)?;
		}
		Ok(())
	}
}
