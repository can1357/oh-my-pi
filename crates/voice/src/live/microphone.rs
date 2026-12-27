//! The live call's microphone: device capture at 48 kHz → voice processing
//! (AEC3 against the speaker's actual output, noise suppression, AGC2) →
//! Opus, 48 kHz mono VOIP, 20 ms frames with in-band FEC.
//!
//! The device callback only hands samples to a [`SampleTap`]; a dedicated
//! thread ([`MicWorker`]) owns the processor and the encoder, interleaving
//! the speaker reference with capture so the echo canceller always sees the
//! far end first.

use std::{
	sync::{
		Arc,
		atomic::{AtomicBool, AtomicU64, Ordering},
	},
	thread::JoinHandle,
	time::{Duration, Instant},
};

use opus::{Application, Channels, Encoder};

use super::{CLOSE_TASK_TIMEOUT, MAX_ENCODED_OPUS_BYTES};
use crate::{
	VoiceResult,
	dump::{SampleSource, SampleTap, SampleWait},
	processing::{AudioProcessing, PROCESSING_SAMPLE_RATE, VoiceProcessor},
};

/// One Opus frame: 20 ms at the processing rate.
const MIC_FRAME_SAMPLES: usize = PROCESSING_SAMPLE_RATE as usize / 50;
/// Expected loss the encoder protects against with in-band FEC.
const EXPECTED_PACKET_LOSS_PERCENT: i32 = 10;
/// Samples per level report: 50 ms.
const LEVEL_SAMPLES: usize = PROCESSING_SAMPLE_RATE as usize / 20;
/// A capture pause this long means the device stalled or changed.
const CAPTURE_GAP: Duration = Duration::from_millis(250);
/// How often an idle worker re-checks its stop flag.
const WORKER_POLL: Duration = Duration::from_millis(50);

/// Microphone counters, owned by the pipeline and published per chunk.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub(super) struct MicStats {
	pub(super) input_square_sum: f64,
	pub(super) processed_square_sum: f64,
	pub(super) samples: u64,
	pub(super) muted_frames: u64,
	pub(super) discontinuities: u64,
	pub(super) echo_return_loss_enhancement_db: Option<f64>,
}

impl MicStats {
	fn rms(square_sum: f64, samples: u64) -> f64 {
		if samples == 0 {
			0.0
		} else {
			(square_sum / samples as f64).sqrt()
		}
	}

	pub(super) fn input_rms(&self) -> f64 {
		Self::rms(self.input_square_sum, self.samples)
	}

	pub(super) fn processed_rms(&self) -> f64 {
		Self::rms(self.processed_square_sum, self.samples)
	}
}

/// Optional dumps of the microphone before and after processing.
#[derive(Default)]
pub(super) struct MicDumps {
	pub(super) raw:       Option<SampleTap>,
	pub(super) processed: Option<SampleTap>,
}

/// Processing and encoding state, single-threaded and device-free.
pub(super) struct MicPipeline {
	processor: VoiceProcessor,
	encoder:   Encoder,
	muted:     Arc<AtomicBool>,
	dumps:     MicDumps,
	/// Processed audio not yet a whole Opus frame.
	frame:     Vec<f32>,
	processed: Vec<f32>,
	encoded:   Box<[u8]>,
	levels:    LevelWindow,
	stats:     MicStats,
}

#[derive(Default)]
struct LevelWindow {
	input_square_sum:  f64,
	input_samples:     usize,
	output_square_sum: f64,
	output_samples:    usize,
}

fn square_sum(samples: &[f32]) -> f64 {
	samples
		.iter()
		.map(|sample| f64::from(*sample).powi(2))
		.sum()
}

impl MicPipeline {
	pub(super) fn new(
		processing: AudioProcessing,
		muted: Arc<AtomicBool>,
		dumps: MicDumps,
	) -> VoiceResult<Self> {
		let fail =
			|error: opus::Error| format!("Failed to initialize the live Opus encoder: {error}");
		let mut encoder =
			Encoder::new(PROCESSING_SAMPLE_RATE, Channels::Mono, Application::Voip).map_err(fail)?;
		encoder.set_inband_fec(true).map_err(fail)?;
		encoder
			.set_packet_loss_perc(EXPECTED_PACKET_LOSS_PERCENT)
			.map_err(fail)?;
		Ok(Self {
			processor: VoiceProcessor::new(processing),
			encoder,
			muted,
			dumps,
			frame: Vec::with_capacity(MIC_FRAME_SAMPLES),
			processed: Vec::new(),
			encoded: vec![0; MAX_ENCODED_OPUS_BYTES].into_boxed_slice(),
			levels: LevelWindow::default(),
			stats: MicStats::default(),
		})
	}

	pub(super) const fn stats(&self) -> MicStats {
		self.stats
	}

	/// Far-end audio exactly as the speaker played it.
	pub(super) fn render(&mut self, samples: &[f32]) {
		self.processor.analyze_render(samples);
		self.levels.output_square_sum += square_sum(samples);
		self.levels.output_samples += samples.len();
	}

	/// The capture stream broke (gap, overflow, device change): restart
	/// adaptation and drop the partial frame.
	pub(super) fn reset(&mut self) {
		self.processor.reset();
		self.frame.clear();
		self.stats.discontinuities += 1;
	}

	/// Process captured audio; every finished 20 ms Opus packet goes to
	/// `send`, and every 50 ms the processed-microphone and speaker RMS go
	/// to `levels`.
	///
	/// # Errors
	/// The Opus encoder fails.
	pub(super) fn capture(
		&mut self,
		samples: &[f32],
		delay_ms: i32,
		mut send: impl FnMut(&[u8]),
		mut levels: impl FnMut(f64, f64),
	) -> VoiceResult<()> {
		if let Some(dump) = &self.dumps.raw {
			dump.push(samples);
		}
		self.stats.input_square_sum += square_sum(samples);
		self.stats.samples += samples.len() as u64;
		let processed = &mut self.processed;
		processed.clear();
		self
			.processor
			.process_capture(samples, delay_ms, |frame| processed.extend_from_slice(frame));
		// Frames processed this call: the input total and processed total stay
		// in step to within one 10 ms frame.
		self.stats.processed_square_sum += square_sum(&self.processed);
		if let Some(dump) = &self.dumps.processed {
			dump.push(&self.processed);
		}
		self.levels.input_square_sum += square_sum(&self.processed);
		self.levels.input_samples += self.processed.len();
		if self.levels.input_samples >= LEVEL_SAMPLES {
			let rms = |sum: f64, count: usize| {
				if count == 0 {
					0.0
				} else {
					(sum / count as f64).sqrt()
				}
			};
			levels(
				rms(self.levels.input_square_sum, self.levels.input_samples),
				rms(self.levels.output_square_sum, self.levels.output_samples),
			);
			self.levels = LevelWindow::default();
		}
		let mut offset = 0;
		while offset < self.processed.len() {
			let take = (MIC_FRAME_SAMPLES - self.frame.len()).min(self.processed.len() - offset);
			self
				.frame
				.extend_from_slice(&self.processed[offset..offset + take]);
			offset += take;
			if self.frame.len() == MIC_FRAME_SAMPLES {
				if self.muted.load(Ordering::Acquire) {
					self.frame.fill(0.0);
					self.stats.muted_frames += 1;
				}
				let length = self
					.encoder
					.encode_float(&self.frame, &mut self.encoded)
					.map_err(|error| format!("Failed to encode live microphone audio: {error}"))?;
				send(&self.encoded[..length]);
				self.frame.clear();
			}
		}
		self.stats.echo_return_loss_enhancement_db = self.processor.echo_return_loss_enhancement_db();
		Ok(())
	}
}

/// Where a [`MicWorker`] delivers; called on its thread, must not block.
pub(super) trait MicSink: Send + 'static {
	/// One encoded 20 ms packet.
	fn packet(&self, packet: &[u8]);
	/// Processed-microphone and speaker RMS over the last level window.
	fn levels(&self, input: f64, output: f64);
	/// Counters after each captured chunk.
	fn stats(&self, stats: MicStats);
	/// The pipeline broke; the thread ends.
	fn failed(&self, error: String);
	/// The capture device is gone, stopped by the call or lost; the thread
	/// ends.
	fn ended(&self);
}

/// The microphone thread: drains the speaker reference and the capture
/// stream into a [`MicPipeline`] and hands its output to a [`MicSink`].
pub(super) struct MicWorker<S> {
	pub(super) pipeline:        MicPipeline,
	pub(super) capture:         SampleSource,
	/// Overflow counter of the capture tap; growth means lost audio.
	pub(super) capture_dropped: Arc<AtomicU64>,
	pub(super) reference:       SampleSource,
	/// Echo path delay hint: speaker plus microphone device buffering.
	pub(super) delay_ms:        i32,
	pub(super) sink:            S,
}

/// A running [`MicWorker`].
pub(super) struct MicThread {
	stop:   Arc<AtomicBool>,
	thread: JoinHandle<()>,
}

impl MicThread {
	/// Ask the thread to stop and wait for it, at most
	/// [`CLOSE_TASK_TIMEOUT`].
	pub(super) async fn stop(self) {
		self.stop.store(true, Ordering::Release);
		let joined = tokio::task::spawn_blocking(move || {
			let _ = self.thread.join();
		});
		let _ = tokio::time::timeout(CLOSE_TASK_TIMEOUT, joined).await;
	}
}

impl<S: MicSink> MicWorker<S> {
	pub(super) fn spawn(self) -> VoiceResult<MicThread> {
		let stop = Arc::new(AtomicBool::new(false));
		let stopped = Arc::clone(&stop);
		std::thread::Builder::new()
			.name("omp-live-mic".to_owned())
			.spawn(move || self.run(&stopped))
			.map(|thread| MicThread { stop, thread })
			.map_err(|error| format!("Failed to start the live microphone thread: {error}"))
	}

	fn run(mut self, stop: &AtomicBool) {
		let mut last_capture: Option<Instant> = None;
		let mut seen_dropped = self.capture_dropped.load(Ordering::Relaxed);
		while !stop.load(Ordering::Acquire) {
			let pipeline = &mut self.pipeline;
			self.reference.drain(|samples| pipeline.render(samples));
			let mut failure = None;
			let received = self.capture.recv_timeout(WORKER_POLL, |samples| {
				let now = Instant::now();
				let dropped = self.capture_dropped.load(Ordering::Relaxed);
				if dropped != seen_dropped
					|| last_capture.is_some_and(|last| now.duration_since(last) > CAPTURE_GAP)
				{
					seen_dropped = dropped;
					pipeline.reset();
				}
				last_capture = Some(now);
				let sink = &self.sink;
				if let Err(error) = pipeline.capture(
					samples,
					self.delay_ms,
					|packet| sink.packet(packet),
					|input, output| sink.levels(input, output),
				) {
					failure = Some(error);
				}
			});
			self.sink.stats(self.pipeline.stats());
			if let Some(error) = failure {
				self.sink.failed(error);
				return;
			}
			if received == Err(SampleWait::Closed) {
				self.sink.ended();
				return;
			}
		}
	}
}

#[cfg(test)]
mod tests {
	use opus::Decoder;

	use super::*;

	#[test]
	fn muted_microphone_sends_silence() {
		let muted = Arc::new(AtomicBool::new(true));
		let mut pipeline =
			MicPipeline::new(AudioProcessing::default(), Arc::clone(&muted), MicDumps::default())
				.expect("pipeline builds");
		let speech: Vec<f32> = (0..PROCESSING_SAMPLE_RATE as usize)
			.map(|index| (index as f32 * 0.07).sin() * 0.5)
			.collect();
		let mut packets = Vec::new();
		for chunk in speech.chunks(480) {
			pipeline
				.capture(chunk, 0, |packet| packets.push(packet.to_vec()), |_, _| {})
				.expect("frames encode");
		}
		assert_eq!(packets.len(), 50, "one packet per 20 ms");
		assert_eq!(pipeline.stats().muted_frames, 50);
		let mut decoder =
			Decoder::new(PROCESSING_SAMPLE_RATE, Channels::Mono).expect("decoder builds");
		let mut decoded = [0.0f32; MIC_FRAME_SAMPLES];
		for packet in &packets {
			let samples = decoder
				.decode_float(packet, &mut decoded, false)
				.expect("packet decodes");
			assert!(decoded[..samples].iter().all(|sample| sample.abs() < 1e-4));
		}
		assert!(pipeline.stats().input_rms() > 0.3, "the microphone itself was loud");
	}
}
