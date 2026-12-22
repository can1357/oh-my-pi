//! The device side of a live call whose Opus packets travel over the host's
//! own socket instead of a WebRTC peer.
//!
//! [`SocketAudioCore`] runs the same microphone thread as
//! [`LivePeerCore`](super::LivePeerCore) and hands every encoded packet to
//! the host. The other way, a server may send a whole answer faster than real
//! time, so received packets are decoded at once into the speaker's queue,
//! and an interruption drops that queue. The echo canceller's reference is
//! tapped behind the queue, so it never holds dropped audio.

use std::sync::{
	Arc, Weak,
	atomic::{AtomicBool, AtomicU64, Ordering},
};

use opus::{Channels, Decoder};
use parking_lot::Mutex;
use tokio::sync::watch;

use super::{
	AudioProcessing, MAX_DECODED_OPUS_SAMPLES, OUTPUT_FRAME_SAMPLES, OUTPUT_SAMPLE_RATE,
	microphone::{MicDumps, MicPipeline, MicSink, MicStats, MicThread, MicWorker},
};
use crate::{
	VoiceResult,
	audio::{
		CaptureOptions, CaptureStream, JitterReserve, PlaybackOptions, PlaybackStream,
		PlaybackWriter, open_capture,
	},
	dump::sample_channel,
	input_mute::{InputMuteRegistration, MuteSwitch},
	processing::PROCESSING_SAMPLE_RATE,
};

/// Audio held back when an answer starts, bridging network jitter until the
/// faster-than-real-time backlog builds up.
const SPEAKER_RESERVE_MS: u32 = 60;

/// Receives one encoded microphone packet.
pub type PacketCallback = dyn Fn(&[u8]) + Send + Sync;

/// Host callbacks of a [`SocketAudioCore`], invoked from media threads: they
/// must not block.
pub struct SocketAudioCallbacks {
	/// One 20 ms Opus packet (48 kHz mono) of the processed microphone.
	pub packet:       Box<PacketCallback>,
	/// Microphone (after processing) and speaker RMS in `[0, 1]`, one report
	/// per 50 ms level window.
	pub levels:       Box<dyn Fn(f64, f64) + Send + Sync>,
	/// Terminal audio failure; reported at most once.
	pub failure:      Box<dyn Fn(String) + Send + Sync>,
	/// Microphone mute changed by a hardware control (such as an `AirPods` stem
	/// press); reports the new state.
	pub mute_changed: Box<dyn Fn(bool) + Send + Sync>,
}

/// Optional behavior for a [`SocketAudioCore`].
#[derive(Clone, Debug, Default)]
pub struct SocketAudioOptions {
	/// Microphone device id from [`crate::device::list_inputs`]; `None`
	/// captures from the system default.
	pub input_device:  Option<String>,
	/// Speaker device id from [`crate::device::list_outputs`]; `None` plays
	/// to the system default.
	pub output_device: Option<String>,
	/// Microphone processing stages; all on by default.
	pub processing:    AudioProcessing,
}

/// Microphone and speaker of a live call whose host carries the Opus packets.
pub struct SocketAudioCore {
	callbacks:        SocketAudioCallbacks,
	options:          SocketAudioOptions,
	/// Locked for the whole of `open` and `close`, so a close that interrupts
	/// an open returns only once that open released its devices.
	devices:          tokio::sync::Mutex<Option<SocketDevices>>,
	/// Present while the speaker runs.
	speaker:          Mutex<Option<SpeakerQueue>>,
	closing:          watch::Sender<bool>,
	mute:             MuteSwitch,
	failure_reported: AtomicBool,
}

struct SocketDevices {
	microphone:  CaptureStream,
	_input_mute: InputMuteRegistration,
	playback:    PlaybackStream,
	mic_thread:  MicThread,
}

impl SocketAudioCore {
	/// Create idle call audio with its host callbacks registered.
	pub fn new(callbacks: SocketAudioCallbacks, options: SocketAudioOptions) -> Self {
		Self {
			callbacks,
			options,
			devices: tokio::sync::Mutex::new(None),
			speaker: Mutex::new(None),
			closing: watch::Sender::new(false),
			mute: MuteSwitch::new(),
			failure_reported: AtomicBool::new(false),
		}
	}

	/// Open the microphone, then the speaker. Waits for the microphone, which
	/// the OS may hold behind a permission prompt; [`close`](Self::close)
	/// cancels that wait.
	///
	/// # Errors
	/// The audio is already open or closed, or a device or the codec cannot
	/// be set up.
	pub async fn open(self: &Arc<Self>) -> VoiceResult<()> {
		let mut devices = self.devices.lock().await;
		if self.is_closing() {
			return Err("Native live audio is closed".to_owned());
		}
		if devices.is_some() {
			return Err("Native live audio is already open".to_owned());
		}

		// The speaker must wait for the microphone: starting one while macOS
		// holds a capture start behind its permission prompt blocks this
		// thread (see `LivePeerCore::create_offer`).
		let capture_dropped = Arc::new(AtomicU64::new(0));
		let opening = open_capture(
			PROCESSING_SAMPLE_RATE,
			CaptureOptions { device: self.options.input_device.clone() },
			{
				let core = Arc::downgrade(self);
				let dropped = Arc::clone(&capture_dropped);
				move || {
					core.upgrade().filter(|core| !core.is_closing())?;
					let (tap, source) = sample_channel(dropped);
					Some((move |samples: &[f32]| tap.push(samples), source))
				}
			},
		);
		let mut closing = self.closing.subscribe();
		let (microphone, capture) = tokio::select! {
			biased;
			_ = closing.wait_for(|closing| *closing) => {
				return Err("Native live audio was closed while opening the microphone".to_owned());
			},
			opened = opening => {
				opened.map_err(|_| "The live microphone opener stopped".to_owned())??
			},
		};

		let input_mute = crate::input_mute::register({
			let core = Arc::downgrade(self);
			move |muted| {
				core
					.upgrade()
					.is_some_and(|core| core.handle_input_mute_gesture(muted))
			}
		});
		self.mute.sync_system();
		let (reference_tap, reference) = sample_channel(Arc::default());
		let playback = PlaybackStream::start_with(OUTPUT_SAMPLE_RATE, PlaybackOptions {
			reserve: JitterReserve::Fixed { ms: SPEAKER_RESERVE_MS },
			taps:    vec![reference_tap],
			device:  self.options.output_device.clone(),
		})?;
		let speaker = SpeakerQueue::new(playback.writer()?)?;
		let worker = MicWorker {
			pipeline: MicPipeline::new(
				self.options.processing,
				self.mute.shared(),
				MicDumps::default(),
			)?,
			capture,
			capture_dropped,
			reference,
			delay_ms: (playback.device_latency_ms() + microphone.device_latency_ms()) as i32,
			sink: Arc::downgrade(self),
		};
		if self.is_closing() {
			return Err("Native live audio was closed while opening the speaker".to_owned());
		}
		let mic_thread = worker.spawn()?;
		*self.speaker.lock() = Some(speaker);

		let state = playback.state();
		let core = Arc::downgrade(self);
		tokio::spawn(async move {
			// The queue never drains while its writer is held, so this ends
			// when the stream stops: by `close`, or because its device is gone.
			state.wait_for_drain().await;
			if let Some(core) = core.upgrade() {
				core.report_failure("The live speaker stopped".to_owned());
			}
		});
		*devices = Some(SocketDevices { microphone, _input_mute: input_mute, playback, mic_thread });
		Ok(())
	}

	/// Decode one mono Opus packet of any duration and queue it for the
	/// speaker. A packet that does not decode is skipped, and so is every
	/// packet while the speaker is not open.
	pub fn play(&self, packet: &[u8]) {
		let played = self
			.speaker
			.lock()
			.as_mut()
			.map_or(Ok(()), |speaker| speaker.play(packet));
		if let Err(error) = played {
			self.report_failure(format!("Live speaker playback failed: {error}"));
		}
	}

	/// Drop all queued audio the speaker has not played, start the next
	/// packet with a fresh decoder, and return how many ms were dropped.
	pub fn clear(&self) -> f64 {
		self
			.speaker
			.lock()
			.as_mut()
			.map_or(0.0, SpeakerQueue::clear)
	}

	/// Audio queued and not yet played, in ms.
	pub fn queued_ms(&self) -> f64 {
		self
			.speaker
			.lock()
			.as_ref()
			.map_or(0.0, SpeakerQueue::queued_ms)
	}

	/// Send silence instead of the microphone while `muted`; capture and
	/// echo cancellation keep running so unmuting needs no re-adaptation.
	/// Keeps the OS application input-mute state in sync with OMP's state.
	pub fn set_muted(&self, muted: bool) {
		self.mute.set(muted);
	}

	fn handle_input_mute_gesture(&self, muted: bool) -> bool {
		self
			.mute
			.apply_gesture(muted, |muted| (self.callbacks.mute_changed)(muted));
		true
	}

	/// Stop the microphone and the speaker and release both devices. An
	/// `open` in progress fails first; concurrent calls wait for the first
	/// closer to finish.
	pub async fn close(&self) {
		self.closing.send_replace(true);
		let mut devices = self.devices.lock().await;
		self.speaker.lock().take();
		if let Some(mut open) = devices.take() {
			let _ = open.microphone.stop();
			let _ = open.playback.stop();
			open.mic_thread.stop().await;
		}
	}

	fn is_closing(&self) -> bool {
		*self.closing.borrow()
	}

	fn report_failure(&self, message: String) {
		if !self.is_closing() && !self.failure_reported.swap(true, Ordering::AcqRel) {
			(self.callbacks.failure)(message);
		}
	}
}

impl MicSink for Weak<SocketAudioCore> {
	fn packet(&self, packet: &[u8]) {
		if let Some(core) = self.upgrade() {
			(core.callbacks.packet)(packet);
		}
	}

	fn levels(&self, input: f64, output: f64) {
		if let Some(core) = self.upgrade() {
			(core.callbacks.levels)(input.clamp(0.0, 1.0), output.clamp(0.0, 1.0));
		}
	}

	fn stats(&self, _stats: MicStats) {}

	fn failed(&self, error: String) {
		if let Some(core) = self.upgrade() {
			core.report_failure(error);
		}
	}

	fn ended(&self) {
		self.failed("The live microphone stopped".to_owned());
	}
}

/// Decoder in front of the speaker's queue.
struct SpeakerQueue {
	decoder:  Decoder,
	decoded:  Box<[f32]>,
	playback: PlaybackWriter,
}

impl SpeakerQueue {
	fn new(playback: PlaybackWriter) -> VoiceResult<Self> {
		Ok(Self {
			decoder: Decoder::new(OUTPUT_SAMPLE_RATE, Channels::Mono)
				.map_err(|error| format!("Failed to initialize the live Opus decoder: {error}"))?,
			decoded: vec![0.0; MAX_DECODED_OPUS_SAMPLES].into_boxed_slice(),
			playback,
		})
	}

	/// # Errors
	/// The speaker has stopped.
	fn play(&mut self, packet: &[u8]) -> VoiceResult<()> {
		// libopus takes an empty payload for a lost packet and conceals it with
		// a whole decode buffer of audio.
		if packet.is_empty() {
			return Ok(());
		}
		let Ok(samples) = self.decoder.decode_float(packet, &mut self.decoded, false) else {
			return Ok(());
		};
		// The renderer finishes the chunk it holds after a clear, so a 120 ms
		// packet must not be one chunk.
		for chunk in self.decoded[..samples].chunks(OUTPUT_FRAME_SAMPLES) {
			self.playback.write(chunk)?;
		}
		Ok(())
	}

	fn clear(&mut self) -> f64 {
		let dropped = self.playback.clear();
		// Resetting a live decoder cannot fail.
		let _ = self.decoder.reset_state();
		samples_to_ms(dropped)
	}

	fn queued_ms(&self) -> f64 {
		samples_to_ms(self.playback.queued_samples())
	}
}

fn samples_to_ms(samples: usize) -> f64 {
	samples as f64 * 1000.0 / f64::from(OUTPUT_SAMPLE_RATE)
}

#[cfg(test)]
mod tests {
	use opus::{Application, Encoder};

	use super::*;
	use crate::{
		audio::{Renderer, playback_queue},
		device::DeviceConfig,
	};

	/// Samples of one 10 ms packet, the size the server sends.
	const PACKET_SAMPLES: usize = 480;

	/// Call audio whose speaker is `Renderer`, pulled by the test instead of a
	/// device.
	fn audio_with_speaker() -> (SocketAudioCore, Renderer) {
		let (writer, renderer) = playback_queue(
			DeviceConfig { sample_rate: OUTPUT_SAMPLE_RATE, period_ms: 20 },
			JitterReserve::Fixed { ms: 0 },
			Vec::new(),
		);
		let audio = idle_audio();
		*audio.speaker.lock() = Some(SpeakerQueue::new(writer).expect("decoder initializes"));
		(audio, renderer)
	}

	#[test]
	fn hardware_mute_gestures_sync_state_and_dedupe() {
		let changes = Arc::new(Mutex::new(Vec::new()));
		let seen = Arc::clone(&changes);
		let audio = SocketAudioCore::new(
			SocketAudioCallbacks {
				packet:       Box::new(|_| {}),
				levels:       Box::new(|_, _| {}),
				failure:      Box::new(|error| panic!("unexpected failure: {error}")),
				mute_changed: Box::new(move |muted| seen.lock().push(muted)),
			},
			SocketAudioOptions::default(),
		);

		assert!(audio.handle_input_mute_gesture(true));
		assert!(audio.handle_input_mute_gesture(true));
		assert!(audio.mute.shared().load(Ordering::Acquire));
		assert_eq!(*changes.lock(), vec![true], "duplicate gesture is one change");

		assert!(audio.handle_input_mute_gesture(false));
		assert!(audio.handle_input_mute_gesture(false));
		assert!(!audio.mute.shared().load(Ordering::Acquire));
		assert_eq!(*changes.lock(), vec![true, false]);

		audio.set_muted(true);
		assert!(audio.mute.shared().load(Ordering::Acquire));
		assert!(audio.handle_input_mute_gesture(true));
		assert_eq!(*changes.lock(), vec![true, false], "OMP-owned mute emits no event");
	}
	fn idle_audio() -> SocketAudioCore {
		SocketAudioCore::new(
			SocketAudioCallbacks {
				packet:       Box::new(|_| {}),
				levels:       Box::new(|_, _| {}),
				failure:      Box::new(|error| panic!("unexpected failure: {error}")),
				mute_changed: Box::new(|_| {}),
			},
			SocketAudioOptions::default(),
		)
	}

	/// `count` packets of a rising tone, so no two stretches sound alike.
	fn answer(count: usize) -> Vec<Vec<u8>> {
		let mut encoder = Encoder::new(OUTPUT_SAMPLE_RATE, Channels::Mono, Application::Audio)
			.expect("encoder initializes");
		let mut phase = 0.0f32;
		(0..count)
			.map(|packet| {
				let step = (packet as f32).mul_add(0.004, 0.02);
				let samples: Vec<f32> = (0..PACKET_SAMPLES)
					.map(|_| {
						phase += step;
						phase.sin() * 0.4
					})
					.collect();
				encoder
					.encode_vec_float(&samples, 1_275)
					.expect("packet encodes")
			})
			.collect()
	}

	/// What a decoder without history makes of `packets`.
	fn decode(packets: &[Vec<u8>]) -> Vec<f32> {
		let mut decoder =
			Decoder::new(OUTPUT_SAMPLE_RATE, Channels::Mono).expect("decoder initializes");
		let mut packet_samples = vec![0.0; MAX_DECODED_OPUS_SAMPLES];
		let mut decoded = Vec::new();
		for packet in packets {
			let samples = decoder
				.decode_float(packet, &mut packet_samples, false)
				.expect("packet decodes");
			decoded.extend_from_slice(&packet_samples[..samples]);
		}
		decoded
	}

	fn render(renderer: &mut Renderer, samples: usize) -> Vec<f32> {
		let mut output = vec![0.0; samples];
		for period in output.chunks_mut(OUTPUT_FRAME_SAMPLES) {
			renderer.fill(period);
		}
		output
	}

	/// The renderer fades every answer in over its first 5 ms.
	const FADE_SAMPLES: usize = 240;

	#[test]
	fn backlog_plays_in_order() {
		let (audio, mut renderer) = audio_with_speaker();
		let packets = answer(50);
		for packet in &packets {
			audio.play(packet);
		}
		assert_eq!(audio.queued_ms(), 500.0);
		let expected = decode(&packets);
		let played = render(&mut renderer, expected.len());
		assert_eq!(played[FADE_SAMPLES..], expected[FADE_SAMPLES..]);
		assert_eq!(audio.queued_ms(), 0.0);
	}

	/// An interruption silences the speaker within the chunk it is playing,
	/// and the next answer decodes as if nothing came before it.
	#[test]
	fn clear_drops_the_backlog_and_starts_afresh() {
		let (audio, mut renderer) = audio_with_speaker();
		let packets = answer(50);
		for packet in &packets {
			audio.play(packet);
		}
		render(&mut renderer, 10 * PACKET_SAMPLES);
		assert_eq!(audio.clear(), 400.0);
		assert_eq!(audio.queued_ms(), 0.0);
		assert_eq!(audio.clear(), 0.0);
		let after = render(&mut renderer, 2 * OUTPUT_FRAME_SAMPLES);
		assert!(
			after[OUTPUT_FRAME_SAMPLES..]
				.iter()
				.all(|sample| *sample == 0.0)
		);

		let next = &packets[20..30];
		for packet in next {
			audio.play(packet);
		}
		let expected = decode(next);
		let played = render(&mut renderer, expected.len());
		assert_eq!(played[FADE_SAMPLES..], expected[FADE_SAMPLES..]);
	}

	#[test]
	fn undecodable_packets_are_skipped() {
		let (audio, mut renderer) = audio_with_speaker();
		let packets = answer(4);
		audio.play(&packets[0]);
		audio.play(&[]);
		// Code 3 (counted frames) with a frame count of zero.
		audio.play(&[0x03, 0x00]);
		for packet in &packets[1..] {
			audio.play(packet);
		}
		let expected = decode(&packets);
		assert_eq!(audio.queued_ms(), 40.0);
		let played = render(&mut renderer, expected.len());
		assert_eq!(played[FADE_SAMPLES..], expected[FADE_SAMPLES..]);
	}

	#[tokio::test]
	async fn close_before_open_refuses_the_open() {
		let audio = Arc::new(idle_audio());
		audio.close().await;
		audio.close().await;
		assert_eq!(audio.open().await, Err("Native live audio is closed".to_owned()));
		audio.play(&answer(1)[0]);
		assert_eq!(audio.queued_ms(), 0.0);
		assert_eq!(audio.clear(), 0.0);
	}

	/// `close()` must cancel an open the OS holds behind a permission prompt
	/// (here: the shared opener is busy).
	#[tokio::test]
	async fn close_cancels_a_held_open() {
		use std::{sync::mpsc, time::Duration};

		// Hold the opener thread until `release` drops (also on panic).
		let (release, held) = mpsc::channel::<()>();
		let _blocker = open_capture(PROCESSING_SAMPLE_RATE, CaptureOptions::default(), move || {
			let _ = held.recv();
			None::<(fn(&[f32]), ())>
		});
		let audio = Arc::new(idle_audio());
		let (opened, ()) = tokio::time::timeout(Duration::from_secs(1), async {
			tokio::join!(audio.open(), audio.close())
		})
		.await
		.expect("close cancels the open promptly");
		drop(release);
		assert_eq!(
			opened,
			Err("Native live audio was closed while opening the microphone".to_owned())
		);
	}
}
