//! Microphone voice processing: WebRTC's AEC3 echo cancellation, noise
//! suppression, and AGC2 adaptive digital gain, through the pure-Rust
//! `sonora` port.
//!
//! [`VoiceProcessor`] works on 48 kHz mono audio in arbitrary chunk sizes,
//! regrouping it into the 10 ms frames the engine requires. The echo
//! canceller needs the far-end reference — exactly what the speaker played —
//! through [`VoiceProcessor::analyze_render`], and a capture-to-render delay
//! hint with every capture chunk.

use sonora::{
	Config, StreamConfig,
	config::{
		AdaptiveDigital, EchoCanceller, GainController2, HighPassFilter, NoiseSuppression,
		NoiseSuppressionLevel,
	},
};

/// Sample rate the processor runs at.
pub const PROCESSING_SAMPLE_RATE: u32 = 48_000;
/// One processing frame: 10 ms at [`PROCESSING_SAMPLE_RATE`].
pub const PROCESSING_FRAME_SAMPLES: usize = PROCESSING_SAMPLE_RATE as usize / 100;

/// Which processing stages run on the live microphone. All on by default;
/// all off passes audio through untouched.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AudioProcessing {
	/// Cancel the speaker's echo (AEC3).
	pub echo_cancellation: bool,
	/// Suppress stationary background noise.
	pub noise_suppression: bool,
	/// Adapt the digital gain toward a speech target (AGC2).
	pub auto_gain:         bool,
}

impl Default for AudioProcessing {
	fn default() -> Self {
		Self { echo_cancellation: true, noise_suppression: true, auto_gain: true }
	}
}

impl AudioProcessing {
	/// Every stage off.
	pub const NONE: Self =
		Self { echo_cancellation: false, noise_suppression: false, auto_gain: false };

	const fn is_passthrough(self) -> bool {
		!self.echo_cancellation && !self.noise_suppression && !self.auto_gain
	}

	fn engine_config(self) -> Config {
		Config {
			high_pass_filter: Some(HighPassFilter::default()),
			echo_canceller: self.echo_cancellation.then(EchoCanceller::default),
			noise_suppression: self.noise_suppression.then(|| NoiseSuppression {
				level: NoiseSuppressionLevel::High,
				..NoiseSuppression::default()
			}),
			gain_controller2: self.auto_gain.then(|| GainController2 {
				adaptive_digital: Some(AdaptiveDigital::default()),
				..GainController2::default()
			}),
			..Config::default()
		}
	}
}

/// Streaming capture processor for one call.
pub(crate) struct VoiceProcessor {
	flags:   AudioProcessing,
	/// `None` when every stage is off.
	engine:  Option<sonora::AudioProcessing>,
	capture: Vec<f32>,
	render:  Vec<f32>,
	output:  Vec<f32>,
}

impl VoiceProcessor {
	pub(crate) fn new(flags: AudioProcessing) -> Self {
		Self {
			flags,
			engine: Self::engine(flags),
			capture: Vec::with_capacity(PROCESSING_FRAME_SAMPLES),
			render: Vec::with_capacity(PROCESSING_FRAME_SAMPLES),
			output: vec![0.0; PROCESSING_FRAME_SAMPLES],
		}
	}

	fn engine(flags: AudioProcessing) -> Option<sonora::AudioProcessing> {
		if flags.is_passthrough() {
			return None;
		}
		let stream = StreamConfig::new(PROCESSING_SAMPLE_RATE, 1);
		Some(
			sonora::AudioProcessing::builder()
				.config(flags.engine_config())
				.capture_config(stream)
				.render_config(stream)
				.build(),
		)
	}

	/// Drop all adaptive state and partial frames, as after a capture gap or
	/// a device change: the echo path and noise floor are no longer valid.
	pub(crate) fn reset(&mut self) {
		self.engine = Self::engine(self.flags);
		self.capture.clear();
		self.render.clear();
	}

	/// Feed far-end audio exactly as the speaker played it.
	pub(crate) fn analyze_render(&mut self, samples: &[f32]) {
		let Some(engine) = self
			.engine
			.as_mut()
			.filter(|_| self.flags.echo_cancellation)
		else {
			return;
		};
		for_frames(&mut self.render, samples, |frame| {
			// Frames are always 10 ms mono at the configured rate, the only
			// format the engine rejects nothing of.
			let _ = engine.process_render_f32(&[frame], &mut [&mut self.output[..]]);
		});
	}

	/// Process near-end audio and hand each finished 10 ms frame to `emit`.
	/// `delay_ms` estimates how far the echo in this audio lags the render
	/// reference already analyzed.
	pub(crate) fn process_capture(
		&mut self,
		samples: &[f32],
		delay_ms: i32,
		mut emit: impl FnMut(&[f32]),
	) {
		let Some(engine) = self.engine.as_mut() else {
			for_frames(&mut self.capture, samples, emit);
			return;
		};
		let echo_cancellation = self.flags.echo_cancellation;
		let output = &mut self.output;
		for_frames(&mut self.capture, samples, |frame| {
			if echo_cancellation {
				// Out-of-range hints are clamped; processing proceeds.
				let _ = engine.set_stream_delay_ms(delay_ms);
			}
			if engine
				.process_capture_f32(&[frame], &mut [&mut output[..]])
				.is_ok()
			{
				emit(output);
			} else {
				emit(frame);
			}
		});
	}

	/// The echo canceller's current echo return loss enhancement, in dB.
	pub(crate) fn echo_return_loss_enhancement_db(&self) -> Option<f64> {
		self
			.engine
			.as_ref()
			.and_then(|engine| engine.statistics().echo_return_loss_enhancement)
	}
}

/// Regroup `samples` into whole 10 ms frames through `pending`, calling
/// `frame` for each.
fn for_frames(pending: &mut Vec<f32>, mut samples: &[f32], mut frame: impl FnMut(&[f32])) {
	if !pending.is_empty() {
		let take = (PROCESSING_FRAME_SAMPLES - pending.len()).min(samples.len());
		pending.extend_from_slice(&samples[..take]);
		samples = &samples[take..];
		if pending.len() < PROCESSING_FRAME_SAMPLES {
			return;
		}
		frame(pending);
		pending.clear();
	}
	let (frames, remainder) = samples.as_chunks::<PROCESSING_FRAME_SAMPLES>();
	for whole in frames {
		frame(whole);
	}
	pending.extend_from_slice(remainder);
}

#[cfg(test)]
mod tests {
	use super::*;

	const FRAME: usize = PROCESSING_FRAME_SAMPLES;
	const RATE: usize = PROCESSING_SAMPLE_RATE as usize;

	/// Deterministic white noise in `[-1, 1)`.
	struct Noise(u64);

	impl Noise {
		fn next(&mut self) -> f32 {
			self.0 = self
				.0
				.wrapping_mul(6_364_136_223_846_793_005)
				.wrapping_add(1_442_695_040_888_963_407);
			((self.0 >> 40) as f32 / (1u64 << 23) as f32) - 1.0
		}
	}

	/// Speech-like test signal: low-passed noise under a syllabic (4 Hz)
	/// envelope with pauses, at `amplitude`.
	fn speech(seconds: usize, amplitude: f32, seed: u64) -> Vec<f32> {
		let mut noise = Noise(seed);
		let mut low = 0.0f32;
		(0..seconds * RATE)
			.map(|index| {
				low = 0.25f32.mul_add(noise.next() - low, low);
				let phase = index as f32 / RATE as f32 * 4.0 * std::f32::consts::TAU / 2.0;
				let envelope = phase.sin().max(0.0);
				low * envelope * amplitude * 4.0
			})
			.collect()
	}

	fn energy(samples: &[f32]) -> f64 {
		samples
			.iter()
			.map(|sample| f64::from(*sample).powi(2))
			.sum()
	}

	fn db(ratio: f64) -> f64 {
		10.0 * ratio.log10()
	}

	/// Run `capture` through `processor` in odd-sized chunks, `render`
	/// analyzed frame-by-frame ahead of it; returns the processed output.
	fn run(
		processor: &mut VoiceProcessor,
		render: &[f32],
		capture: &[f32],
		delay_ms: i32,
	) -> Vec<f32> {
		let mut output = Vec::with_capacity(capture.len());
		for (index, near) in capture.chunks(FRAME).enumerate() {
			if let Some(far) = render.get(index * FRAME..(index + 1) * FRAME) {
				processor.analyze_render(far);
			}
			processor.process_capture(near, delay_ms, |frame| output.extend_from_slice(frame));
		}
		output
	}

	#[test]
	fn all_off_passes_audio_through_untouched() {
		let mut processor = VoiceProcessor::new(AudioProcessing::NONE);
		let input = speech(1, 0.3, 1);
		let mut output = Vec::new();
		// Uneven chunks exercise the 10 ms regrouping.
		for chunk in input.chunks(333) {
			processor.process_capture(chunk, 0, |frame| output.extend_from_slice(frame));
		}
		assert_eq!(output.len(), input.len() / FRAME * FRAME);
		assert_eq!(output, input[..output.len()]);
	}

	#[test]
	fn echo_cancellation_removes_a_delayed_speaker_echo() {
		const DELAY_MS: usize = 40;
		let render = speech(10, 0.3, 2);
		let mut near = Noise(3);
		let delay = DELAY_MS * RATE / 1000;
		let capture: Vec<f32> = (0..render.len())
			.map(|index| {
				let echo = index
					.checked_sub(delay)
					.map_or(0.0, |past| render[past] * 0.4);
				near.next().mul_add(0.0005, echo)
			})
			.collect();
		let mut processor = VoiceProcessor::new(AudioProcessing {
			echo_cancellation: true,
			noise_suppression: false,
			auto_gain:         false,
		});
		let output = run(&mut processor, &render, &capture, DELAY_MS as i32);
		// After convergence: the last 4 s.
		let tail = 4 * RATE;
		let erle =
			db(energy(&capture[capture.len() - tail..]) / energy(&output[output.len() - tail..]));
		assert!(erle >= 15.0, "echo reduced by only {erle:.1} dB");
	}

	#[test]
	fn noise_suppression_lowers_stationary_noise() {
		let mut noise = Noise(4);
		let input: Vec<f32> = (0..5 * RATE).map(|_| noise.next() * 0.01).collect();
		let mut processor = VoiceProcessor::new(AudioProcessing {
			echo_cancellation: false,
			noise_suppression: true,
			auto_gain:         false,
		});
		let output = run(&mut processor, &[], &input, 0);
		let tail = 2 * RATE;
		let reduction =
			db(energy(&input[input.len() - tail..]) / energy(&output[output.len() - tail..]));
		assert!(reduction >= 6.0, "noise lowered by only {reduction:.1} dB");
	}

	#[test]
	fn auto_gain_raises_a_quiet_signal() {
		// -45 dBFS-ish speech.
		let input = speech(5, 0.006, 5);
		let mut processor = VoiceProcessor::new(AudioProcessing {
			echo_cancellation: false,
			noise_suppression: false,
			auto_gain:         true,
		});
		let output = run(&mut processor, &[], &input, 0);
		let tail = 2 * RATE;
		let gain = db(energy(&output[output.len() - tail..]) / energy(&input[input.len() - tail..]));
		assert!(gain >= 6.0, "quiet signal raised by only {gain:.1} dB");
	}
}
