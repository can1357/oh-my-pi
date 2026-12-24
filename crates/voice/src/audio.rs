//! Cross-platform microphone capture and streaming speaker playback.
//!
//! The per-platform backends in [`crate::device`] own device access, format
//! conversion, channel mixing, and resampling. The engine exposes one stable
//! mono `f32` contract: the N-API classes in omp-natives adapt it to
//! TypeScript, and [`crate::live`] shares [`PlaybackStream`] for remote-audio
//! rendering.
//!
//! # Public API
//! - [`CaptureStream::start`] opens a microphone (by [`crate::device`] id or
//!   the system default, see [`CaptureOptions`]) and delivers mono `f32` PCM at
//!   the requested rate to a realtime callback.
//! - [`PlaybackStream::start`] / [`PlaybackStream::start_with`] open a speaker
//!   and accept PCM through [`PlaybackWriter`]; [`PlaybackOptions`] picks the
//!   device, the jitter reserve, and taps of the rendered output (dumps, the
//!   echo canceller's reference).
//! - [`open_capture`] starts a [`CaptureStream`] on the process-wide opener
//!   thread, for callers that must not block on the OS.

use std::{
	sync::{
		Arc, LazyLock,
		atomic::{AtomicBool, AtomicU32, AtomicU64, AtomicUsize, Ordering},
		mpsc,
	},
	time::{Duration, Instant},
};

use flume::TryRecvError;
use tokio::sync::{Notify, oneshot};

use crate::{
	VoiceResult,
	device::{CaptureDevice, DeviceConfig, PlaybackDevice, playback_drain_periods},
	dump::SampleTap,
};

// PulseAudio TCP playback stutters with a 20 ms target buffer; 50 ms absorbs
// transport jitter while preserving interactive latency.
#[cfg(target_os = "linux")]
const PLAYBACK_PERIOD_MS: u32 = 50;
#[cfg(not(target_os = "linux"))]
const PLAYBACK_PERIOD_MS: u32 = 20;
#[cfg(target_os = "linux")]
const CAPTURE_PERIOD_MS: u32 = 50;
#[cfg(not(target_os = "linux"))]
const CAPTURE_PERIOD_MS: u32 = 20;
// Backends queue up to `device::playback_drain_periods` periods (three for
// AudioQueue buffers/WASAPI padding; PulseAudio scales this with the widened
// remote/`PULSE_LATENCY_MSEC` backlog — see that function). Draining needs
// that many silence periods COMMITTED to the OS behind the tail: once the
// last is accepted into the backend's FIFO, everything ahead of it has
// played. The callback that marks drained races teardown — on Linux the
// delivery gate may cancel that callback's own write after `wait_for_drain`
// wakes — so count one extra empty callback: the racy, possibly-uncommitted
// write is always the last one, which is margin rather than accounted flush.
const PLAYBACK_DRAIN_MARGIN_CALLBACKS: usize = 1;
// Output ramps to silence over this long when the queue runs dry and back
// up when audio resumes, so a producer stall is a soft dropout instead of a
// waveform step (a click). Short enough to stay inaudible as a fade.
const PLAYBACK_FADE_MS: usize = 5;
/// A speaker that asks for no audio for this long has stopped, as during a
/// phone call on iOS. Far above the callback jitter of a running one.
pub(crate) const SPEAKER_STALL: Duration = Duration::from_secs(1);

/// Shared render-time state for one playback device: gain, queue depth,
/// drain, stop.
///
/// Held as an `Arc` by both the stream and its N-API wrapper so
/// [`PlaybackState::wait_for_drain`] can outlive the stream lock.
pub struct PlaybackState {
	gain_bits:  AtomicU32,
	/// Samples written but not yet taken by the renderer. Writers add before
	/// sending, so this never undercounts what the channel holds.
	queued:     AtomicUsize,
	/// Highest `queued` value any write reached.
	max_queued: AtomicUsize,
	/// Times the renderer ran dry mid-audio while the producer stayed
	/// connected.
	underruns:  AtomicU64,
	/// Silence inserted by a depth-targeted renderer to grow its queue.
	stretched:  AtomicU64,
	/// Queued silence a depth-targeted renderer skipped to cut latency.
	trimmed:    AtomicU64,
	created:    Instant,
	/// When a depth-targeted renderer last ran, in ms since `created`.
	rendered:   AtomicU64,
	drained:    AtomicBool,
	stopped:    AtomicBool,
	notify:     Notify,
}

impl PlaybackState {
	fn new() -> Self {
		Self {
			gain_bits:  AtomicU32::new(1.0f32.to_bits()),
			queued:     AtomicUsize::new(0),
			max_queued: AtomicUsize::new(0),
			underruns:  AtomicU64::new(0),
			stretched:  AtomicU64::new(0),
			trimmed:    AtomicU64::new(0),
			created:    Instant::now(),
			rendered:   AtomicU64::new(0),
			drained:    AtomicBool::new(false),
			stopped:    AtomicBool::new(false),
			notify:     Notify::new(),
		}
	}

	/// Times the renderer ran out of queued audio mid-waveform while the
	/// producer was still connected. A producer that pauses between bursts
	/// (TTS) also counts every burst end; a continuous one (live RTP) does
	/// not.
	pub fn underruns(&self) -> u64 {
		self.underruns.load(Ordering::Relaxed)
	}

	/// Samples of silence inserted to grow the queue toward its depth target.
	pub fn stretched_samples(&self) -> u64 {
		self.stretched.load(Ordering::Relaxed)
	}

	/// Queued silent samples skipped to shrink the queue toward its target.
	pub fn trimmed_samples(&self) -> u64 {
		self.trimmed.load(Ordering::Relaxed)
	}

	/// Peak number of samples queued ahead of the renderer.
	pub fn max_queued_samples(&self) -> usize {
		self.max_queued.load(Ordering::Relaxed)
	}

	fn gain(&self) -> f32 {
		f32::from_bits(self.gain_bits.load(Ordering::Acquire))
	}

	fn set_gain(&self, gain: f32) {
		self.gain_bits.store(gain.to_bits(), Ordering::Release);
	}

	/// Whether the speaker has stalled as of `now`, given when it `rendered`.
	const fn is_stall(now: u64, rendered: u64) -> bool {
		now.saturating_sub(rendered) >= SPEAKER_STALL.as_millis() as u64
	}

	fn now(&self) -> u64 {
		self.created.elapsed().as_millis() as u64
	}

	/// Note that the renderer runs; returns whether that ends a stall.
	fn mark_rendered(&self) -> bool {
		let now = self.now();
		Self::is_stall(now, self.rendered.swap(now, Ordering::Relaxed))
	}

	fn stalled(&self) -> bool {
		Self::is_stall(self.now(), self.rendered.load(Ordering::Relaxed))
	}

	/// Drop the oldest chunks of `queue` until at most `keep` samples are left.
	fn drop_oldest(&self, queue: &flume::Receiver<Vec<f32>>, keep: usize) {
		while self.queued.load(Ordering::Acquire) > keep
			&& let Ok(oldest) = queue.try_recv()
		{
			self.queued.fetch_sub(oldest.len(), Ordering::AcqRel);
		}
	}

	fn mark_drained(&self) {
		if !self.drained.swap(true, Ordering::AcqRel) {
			self.notify.notify_waiters();
		}
	}

	fn mark_stopped(&self) {
		self.stopped.store(true, Ordering::Release);
		self.notify.notify_waiters();
	}

	/// Resolve once every queued sample reached the speaker (or the stream
	/// stopped). Used by the N-API `AudioPlayback.end()` graceful-close path.
	pub async fn wait_for_drain(&self) {
		loop {
			let notified = self.notify.notified();
			if self.drained.load(Ordering::Acquire) || self.stopped.load(Ordering::Acquire) {
				return;
			}
			notified.await;
		}
	}
}

/// Producer endpoint for one native playback device. Cloned into the WebRTC
/// remote-audio decoder so it can feed the same speaker stream.
#[derive(Clone)]
pub struct PlaybackWriter {
	tx:    flume::Sender<Vec<f32>>,
	/// The renderer's end of the queue, to drop audio from.
	queue: flume::Receiver<Vec<f32>>,
	state: Arc<PlaybackState>,
	/// Set for a continuous live stream: the depth to keep while the speaker
	/// is stalled, so that it resumes with current audio.
	live:  Option<DepthTarget>,
}

impl PlaybackWriter {
	/// Queue mono floating-point samples without blocking the caller.
	pub fn write(&self, samples: &[f32]) -> VoiceResult<()> {
		if samples.is_empty() {
			return Ok(());
		}
		if self.state.stopped.load(Ordering::Acquire) || self.state.drained.load(Ordering::Acquire) {
			return Err("Native audio playback is closed".to_owned());
		}
		if let Some(target) = &self.live
			&& self.state.stalled()
		{
			self.state.drop_oldest(&self.queue, target.get());
		}
		let queued = self.state.queued.fetch_add(samples.len(), Ordering::AcqRel) + samples.len();
		self.state.max_queued.fetch_max(queued, Ordering::Relaxed);
		// Cannot fail while `queue` is alive; a renderer that is gone marked
		// the state stopped.
		let _ = self.tx.send(samples.to_vec());
		Ok(())
	}

	/// Samples written and not yet taken by the renderer.
	pub fn queued_samples(&self) -> usize {
		self.state.queued.load(Ordering::Acquire)
	}

	/// Drop everything the renderer has not taken yet and return how many
	/// samples that was. The speaker finishes the chunk it is playing, then
	/// fades out; taps see exactly that.
	pub fn clear(&self) -> usize {
		let dropped = self.queue.drain().map(|chunk| chunk.len()).sum();
		self.state.queued.fetch_sub(dropped, Ordering::AcqRel);
		dropped
	}
}

/// Mean-square level below which a short window counts as silence:
/// -50 dBFS RMS. Live speech pauses sit at -60 to -90 dBFS with peaks
/// near -55; speech nuclei sit above -35 and word edges span -50 to -35.
const SILENCE_MEAN_SQUARE: f32 = 1e-5;
/// Window, in ms, over which silence is judged on both sides of the cursor.
const SILENCE_WINDOW_MS: usize = 10;
/// Queue depth above the target tolerated before silence is trimmed.
const TRIM_MARGIN_MS: usize = 80;
/// Quiet audio played before a pause counts as a sentence or turn boundary
/// that may be stretched or trimmed; shorter inter-word gaps are left alone.
const PAUSE_MIN_MS: usize = 120;
/// Pause length that may be stretched when the queue is below half its
/// target and an underrun is imminent.
const STARVING_PAUSE_MIN_MS: usize = 60;
/// Silence one pause may gain unless the queue is starving.
const PAUSE_STRETCH_CAP_MS: usize = 40;

/// Queue depth, in samples, a [`JitterReserve::Target`] renderer steers
/// toward. Shared so the producer can retune it while audio plays.
#[derive(Clone, Debug, Default)]
pub struct DepthTarget(Arc<AtomicUsize>);

impl DepthTarget {
	/// A target of `samples`.
	pub fn new(samples: usize) -> Self {
		Self(Arc::new(AtomicUsize::new(samples)))
	}

	/// Current target in samples.
	pub fn get(&self) -> usize {
		self.0.load(Ordering::Relaxed)
	}

	/// Retarget to `samples`.
	pub fn set(&self, samples: usize) {
		self.0.store(samples, Ordering::Relaxed);
	}
}

/// Audio held back before playback starts and after each underrun, so a
/// network-paced producer survives arrival jitter as one short rebuffer
/// instead of a hole in every late period.
#[derive(Clone, Debug)]
pub enum JitterReserve {
	/// A constant reserve; zero plays samples as soon as they are queued.
	Fixed { ms: u32 },
	/// For a producer that streams continuously, silence included: the
	/// target is both the (re)buffer level and the depth the renderer keeps
	/// during playback by stretching or trimming silence, never speech. While
	/// the speaker is stopped, older audio is dropped to keep that depth.
	Target(DepthTarget),
}

/// Construction options for [`PlaybackStream::start_with`].
pub struct PlaybackOptions {
	/// Jitter reserve policy.
	pub reserve: JitterReserve,
	/// Receives exactly the samples handed to the device, inserted silence
	/// and fades included.
	pub taps:    Vec<SampleTap>,
	/// Output device id from [`crate::device::list_outputs`]; `None` plays
	/// to the system default.
	pub device:  Option<String>,
}

/// Options for [`CaptureStream::start`].
#[derive(Clone, Debug, Default)]
pub struct CaptureOptions {
	/// Input device id from [`crate::device::list_inputs`]; `None` captures
	/// from the system default.
	pub device: Option<String>,
}

/// Renderer-side reserve, in samples.
#[derive(Clone, Debug)]
enum Reserve {
	Fixed(usize),
	Target { target: DepthTarget, pauses: PausePolicy },
}

/// Pause rules for a depth-targeted renderer, in samples.
#[derive(Clone, Copy, Debug)]
struct PausePolicy {
	/// Silence-judgement window.
	window:         usize,
	trim_margin:    usize,
	min_quiet:      usize,
	starving_quiet: usize,
	stretch_cap:    usize,
}

impl Reserve {
	fn new(reserve: JitterReserve, sample_rate: u32) -> Self {
		let samples = |ms: usize| sample_rate as usize * ms / 1000;
		match reserve {
			JitterReserve::Fixed { ms } => Self::Fixed(samples(ms as usize)),
			JitterReserve::Target(target) => Self::Target {
				target,
				pauses: PausePolicy {
					window:         samples(SILENCE_WINDOW_MS),
					trim_margin:    samples(TRIM_MARGIN_MS),
					min_quiet:      samples(PAUSE_MIN_MS),
					starving_quiet: samples(STARVING_PAUSE_MIN_MS),
					stretch_cap:    samples(PAUSE_STRETCH_CAP_MS),
				},
			},
		}
	}
}

/// Whether `samples` is non-empty and below the silence level.
fn is_quiet(samples: &[f32]) -> bool {
	!samples.is_empty()
		&& samples.iter().map(|sample| sample * sample).sum::<f32>() / (samples.len() as f32)
			< SILENCE_MEAN_SQUARE
}

/// Running mono playback stream shared by N-API playback and native WebRTC.
pub struct PlaybackStream {
	device:     Option<PlaybackDevice>,
	writer:     Option<PlaybackWriter>,
	state:      Arc<PlaybackState>,
	latency_ms: u32,
}

impl PlaybackStream {
	/// Open and start the default speaker at the requested logical sample rate.
	///
	/// `jitter_buffer_ms` of audio is held back before playback starts and
	/// again after every underrun, so a network-paced producer survives
	/// arrival jitter as one short rebuffer instead of a hole in every late
	/// period. Partial bursts play after one reserve's worth of device
	/// callbacks even while the producer remains connected. Zero plays
	/// samples as soon as they are queued. Either way, output fades out when
	/// the queue runs dry and fades back in when audio resumes.
	pub fn start(sample_rate: u32, jitter_buffer_ms: u32) -> VoiceResult<Self> {
		Self::start_with(sample_rate, PlaybackOptions {
			reserve: JitterReserve::Fixed { ms: jitter_buffer_ms },
			taps:    Vec::new(),
			device:  None,
		})
	}

	/// [`PlaybackStream::start`] with an explicit reserve policy and an
	/// optional tap of the rendered output.
	pub fn start_with(sample_rate: u32, options: PlaybackOptions) -> VoiceResult<Self> {
		let sample_rate = audio_sample_rate(sample_rate)?;
		let config = DeviceConfig { sample_rate, period_ms: PLAYBACK_PERIOD_MS };
		let (writer, mut renderer) = playback_queue(config, options.reserve, options.taps);
		let state = Arc::clone(&writer.state);
		let device = PlaybackDevice::start(
			config,
			options.device.as_deref(),
			Box::new(move |output| renderer.fill(output)),
		)
		.map_err(|error| match &options.device {
			Some(id) => format!("Failed to open the speaker \"{id}\": {error}"),
			None => format!("Failed to open the default speaker: {error}"),
		})?;

		Ok(Self {
			device: Some(device),
			writer: Some(writer),
			latency_ms: playback_drain_periods(config) * PLAYBACK_PERIOD_MS,
			state,
		})
	}

	/// Audio the OS holds between a renderer callback and the speaker, in
	/// ms: how long after a tap sees samples they are heard.
	pub const fn device_latency_ms(&self) -> u32 {
		self.latency_ms
	}

	/// Clone the producer endpoint used by the remote-audio decoder.
	pub fn writer(&self) -> VoiceResult<PlaybackWriter> {
		self
			.writer
			.clone()
			.ok_or_else(|| "Native audio playback is closed".to_owned())
	}

	/// Shared render-time state, cloned out so callers can await drain after
	/// releasing the stream lock.
	pub fn state(&self) -> Arc<PlaybackState> {
		Arc::clone(&self.state)
	}

	/// Close the producer side so the render callback can detect drain.
	pub fn finish_input(&mut self) {
		self.writer.take();
	}

	/// Scale audio at render time so gain changes affect already queued
	/// samples. Rejects non-finite gains; negative gains clamp to silence.
	pub fn set_gain(&self, gain: f32) -> VoiceResult<()> {
		if !gain.is_finite() {
			return Err("Audio playback gain must be finite".to_owned());
		}
		self.state.set_gain(gain.max(0.0));
		Ok(())
	}

	/// Stop playback immediately and release the default speaker.
	pub fn stop(&mut self) -> VoiceResult<()> {
		self.writer.take();
		self.state.mark_stopped();
		let Some(mut device) = self.device.take() else {
			return Ok(());
		};
		device.stop()
	}
}

impl Drop for PlaybackStream {
	fn drop(&mut self) {
		let _ = self.stop();
	}
}

/// Bounds the logical rate to what OS converters accept before device open.
fn audio_sample_rate(sample_rate: u32) -> VoiceResult<u32> {
	if !(8_000..=384_000).contains(&sample_rate) {
		return Err(format!("Unsupported audio sample rate {sample_rate}"));
	}
	Ok(sample_rate)
}

/// Both ends of a playback queue, not yet attached to a device.
pub(crate) fn playback_queue(
	config: DeviceConfig,
	reserve: JitterReserve,
	taps: Vec<SampleTap>,
) -> (PlaybackWriter, Renderer) {
	let state = Arc::new(PlaybackState::new());
	let (tx, rx) = flume::unbounded();
	let live = match &reserve {
		JitterReserve::Fixed { .. } => None,
		JitterReserve::Target(target) => Some(target.clone()),
	};
	let writer = PlaybackWriter { tx, queue: rx.clone(), state: Arc::clone(&state), live };
	let renderer = Renderer::new(
		rx,
		state,
		(playback_drain_periods(config) as usize) + PLAYBACK_DRAIN_MARGIN_CALLBACKS,
		Reserve::new(reserve, config.sample_rate),
		config.sample_rate as usize * PLAYBACK_FADE_MS / 1000,
		taps,
	);
	(writer, renderer)
}

/// Render-thread side of a [`PlaybackStream`]: moves queued chunks into
/// device buffers, holds back the jitter reserve, ramps the edges of every
/// gap, and detects drain.
///
/// Travels inside the device fill callback; dropping it (worker exit on
/// device loss, stop) marks the stream stopped so `wait_for_drain` waiters
/// wake instead of outliving the render path.
pub(crate) struct Renderer {
	rx:                  flume::Receiver<Vec<f32>>,
	state:               Arc<PlaybackState>,
	current:             Vec<f32>,
	cursor:              usize,
	empty_callbacks:     usize,
	drain_callbacks:     usize,
	/// Samples that must be queued before output (re)starts, and for a
	/// target the depth kept during playback; zero disables.
	reserve:             Reserve,
	buffering:           bool,
	/// Played samples since the last loud window (target mode only).
	quiet_run:           usize,
	/// Silence inserted into the current pause.
	pause_stretched:     usize,
	buffering_callbacks: usize,
	/// Ramp length in samples for both gap edges; zero disables ramping.
	fade:                usize,
	/// Queued audio reached the previous output sample.
	sounding:            bool,
	/// Last sample handed to the device, where a fade-out starts from.
	last:                f32,
	/// Samples of fade-in already applied since audio resumed.
	fade_in:             usize,
	/// Level the running fade-out decays from, and samples it has left.
	tail_level:          f32,
	tail_left:           usize,
	/// Each receives exactly what the device is handed.
	taps:                Vec<SampleTap>,
}

impl Renderer {
	fn new(
		rx: flume::Receiver<Vec<f32>>,
		state: Arc<PlaybackState>,
		drain_callbacks: usize,
		reserve: Reserve,
		fade: usize,
		taps: Vec<SampleTap>,
	) -> Self {
		let buffering = match &reserve {
			Reserve::Fixed(samples) => *samples > 0,
			Reserve::Target { target, .. } => target.get() > 0,
		};
		Self {
			rx,
			state,
			current: Vec::new(),
			cursor: 0,
			empty_callbacks: 0,
			drain_callbacks,
			reserve,
			buffering,
			quiet_run: 0,
			pause_stretched: 0,
			buffering_callbacks: 0,
			fade,
			sounding: false,
			last: 0.0,
			fade_in: 0,
			tail_level: 0.0,
			tail_left: 0,
			taps,
		}
	}

	fn reserve_samples(&self) -> usize {
		match &self.reserve {
			Reserve::Fixed(samples) => *samples,
			Reserve::Target { target, .. } => target.get(),
		}
	}

	/// Samples queued ahead of the device: channel plus the current chunk.
	fn depth(&self) -> usize {
		self.state.queued.load(Ordering::Acquire) + self.current.len() - self.cursor
	}

	/// Move the next queued chunk into `current` once it is used up. Leaves
	/// an empty or closed queue for `play` to classify.
	fn load_current(&mut self) -> bool {
		if self.cursor < self.current.len() {
			return true;
		}
		let Ok(next) = self.rx.try_recv() else {
			return false;
		};
		self.state.queued.fetch_sub(next.len(), Ordering::AcqRel);
		self.current = next;
		self.cursor = 0;
		self.empty_callbacks = 0;
		true
	}

	fn upcoming_quiet(&self, window: usize) -> bool {
		let end = (self.cursor + window).min(self.current.len());
		is_quiet(&self.current[self.cursor..end])
	}

	/// Steer the queue toward its target inside pauses and return how many
	/// samples of silence to insert at the front of this `period`-sample
	/// callback. Only a pause already quiet for `min_quiet` (a sentence or
	/// turn boundary) is stretched, by at most `stretch_cap` in total, or
	/// trimmed down to the target once the queue exceeds it by
	/// `trim_margin`. A queue below half its target may stretch any pause of
	/// `starving_quiet` without the cap. The audio about to play must be
	/// quiet too, so speech is never stretched or cut.
	fn steer_depth(&mut self, target: usize, pauses: PausePolicy, period: usize) -> usize {
		if self.quiet_run < pauses.starving_quiet
			|| !self.load_current()
			|| !self.upcoming_quiet(pauses.window)
		{
			return 0;
		}
		let mut depth = self.depth();
		if depth < target / 2 {
			return period.min(target - depth);
		}
		if self.quiet_run < pauses.min_quiet {
			return 0;
		}
		if depth < target {
			return period
				.min(target - depth)
				.min(pauses.stretch_cap.saturating_sub(self.pause_stretched));
		}
		if depth > target + pauses.trim_margin {
			while depth > target && self.load_current() && self.upcoming_quiet(pauses.window) {
				let skip = (self.current.len() - self.cursor)
					.min(pauses.window)
					.min(depth - target);
				self.cursor += skip;
				depth -= skip;
				self.state.trimmed.fetch_add(skip as u64, Ordering::Relaxed);
			}
		}
		0
	}

	/// Fill one device buffer, fading to silence when the queue runs dry.
	pub(crate) fn fill(&mut self, output: &mut [f32]) {
		output.fill(0.0);
		if output.is_empty() || self.state.stopped.load(Ordering::Acquire) {
			return;
		}
		if let Reserve::Target { target, .. } = &self.reserve
			&& self.state.mark_rendered()
		{
			// Resume near the live position: drop the rest of the chunk the
			// speaker stopped in and what queued up since, then fade in.
			self.state.drop_oldest(&self.rx, target.get());
			self.current.clear();
			self.cursor = 0;
			self.sounding = false;
		}
		let written = self.play(output);
		if written < output.len() {
			if self.sounding {
				// Audio stopped mid-waveform: decay from the last emitted sample
				// instead of stepping to zero.
				self.sounding = false;
				self.tail_level = if written > 0 {
					output[written - 1]
				} else {
					self.last
				};
				self.tail_left = self.fade;
			}
			for sample in &mut output[written..] {
				if self.tail_left == 0 {
					break;
				}
				self.tail_left -= 1;
				*sample = self.tail_level * self.tail_left as f32 / self.fade as f32;
			}
		}
		self.last = output[output.len() - 1];
		for tap in &self.taps {
			tap.push(output);
		}
	}

	/// Copy queued audio into the front of `output`; returns how many
	/// samples it wrote before the reserve held output back or the queue ran
	/// dry.
	fn play(&mut self, output: &mut [f32]) -> usize {
		if self.buffering {
			let queued = self.state.queued.load(Ordering::Acquire);
			if queued == 0 {
				// Silence before a burst must not consume its rebuffer window.
				self.buffering_callbacks = 0;
			} else {
				self.buffering_callbacks += 1;
			}
			// A connected live writer stays open between turns. Once a burst
			// has waited one reserve of callback periods, play even its short
			// tail instead of holding it for the next turn.
			let reserve = self.reserve_samples();
			if queued < reserve
				&& !self.rx.is_disconnected()
				&& (queued == 0 || self.buffering_callbacks < reserve.div_ceil(output.len()))
			{
				return 0;
			}
			self.buffering = false;
			self.buffering_callbacks = 0;
		}
		let mut output_offset = 0;
		if let Reserve::Target { target, pauses } = &self.reserve {
			let (target, pauses) = (target.get(), *pauses);
			let stretch = self.steer_depth(target, pauses, output.len());
			if stretch > 0 {
				self.pause_stretched += stretch;
				self
					.state
					.stretched
					.fetch_add(stretch as u64, Ordering::Relaxed);
				if stretch == output.len() {
					return 0;
				}
				// Inserted silence leads this callback: fade the previous
				// waveform out across it; the resumed audio fades back in.
				if self.sounding {
					self.sounding = false;
					self.tail_level = self.last;
					self.tail_left = self.fade;
				}
				for sample in &mut output[..stretch] {
					if self.tail_left == 0 {
						break;
					}
					self.tail_left -= 1;
					*sample = self.tail_level * self.tail_left as f32 / self.fade as f32;
				}
				output_offset = stretch;
			}
		}
		let copied_from = output_offset;
		let gain = self.state.gain();
		while output_offset < output.len() {
			if self.cursor == self.current.len() {
				match self.rx.try_recv() {
					Ok(next) => {
						self.state.queued.fetch_sub(next.len(), Ordering::AcqRel);
						self.current = next;
						self.cursor = 0;
						self.empty_callbacks = 0;
						continue;
					},
					Err(TryRecvError::Empty) => {
						// Underrun: rebuild the reserve before resuming.
						if self.sounding {
							self.state.underruns.fetch_add(1, Ordering::Relaxed);
						}
						self.empty_callbacks = 0;
						self.buffering = self.reserve_samples() > 0;
						self.buffering_callbacks = 0;
						break;
					},
					Err(TryRecvError::Disconnected) => {
						self.empty_callbacks += 1;
						if self.empty_callbacks >= self.drain_callbacks {
							self.state.mark_drained();
						}
						break;
					},
				}
			}

			let count = (self.current.len() - self.cursor).min(output.len() - output_offset);
			let source = &self.current[self.cursor..self.cursor + count];
			let destination = &mut output[output_offset..output_offset + count];
			if gain == 1.0 {
				destination.copy_from_slice(source);
			} else {
				for (destination, source) in destination.iter_mut().zip(source) {
					*destination = *source * gain;
				}
			}
			if !self.sounding {
				self.sounding = true;
				self.fade_in = 0;
			}
			self.ramp(destination);
			self.cursor += count;
			output_offset += count;
		}
		if let Reserve::Target { pauses, .. } = &self.reserve {
			let window = pauses.window;
			for played in output[copied_from..output_offset].chunks(window) {
				if is_quiet(played) {
					self.quiet_run += played.len();
				} else {
					self.quiet_run = 0;
					self.pause_stretched = 0;
				}
			}
		}
		output_offset
	}

	/// Fade freshly resumed audio in and mix any still-running fade-out over
	/// it, so a short gap neither steps up nor drops the old tail abruptly.
	fn ramp(&mut self, audio: &mut [f32]) {
		for sample in audio {
			if self.fade_in >= self.fade && self.tail_left == 0 {
				return;
			}
			if self.fade_in < self.fade {
				self.fade_in += 1;
				*sample *= self.fade_in as f32 / self.fade as f32;
			}
			if self.tail_left > 0 {
				self.tail_left -= 1;
				*sample += self.tail_level * self.tail_left as f32 / self.fade as f32;
			}
		}
	}
}

impl Drop for Renderer {
	fn drop(&mut self) {
		self.state.mark_stopped();
	}
}

/// Running default-microphone capture delivering low-latency mono `f32`
/// chunks to its callback. Wraps the platform device so N-API callers never
/// see backend types.
pub struct CaptureStream {
	device:     Option<CaptureDevice>,
	latency_ms: u32,
}

impl CaptureStream {
	/// Open the microphone `options` selects at the requested sample rate.
	/// `on_audio` runs on the realtime audio thread — it must not block.
	///
	/// # Errors
	/// The rate is out of range, the device id is unknown, or the OS refuses
	/// to open the device.
	pub fn start<C>(sample_rate: u32, options: CaptureOptions, mut on_audio: C) -> VoiceResult<Self>
	where
		C: FnMut(&[f32]) + Send + 'static,
	{
		let sample_rate = audio_sample_rate(sample_rate)?;
		let config = DeviceConfig { sample_rate, period_ms: CAPTURE_PERIOD_MS };
		let device = CaptureDevice::start(
			config,
			options.device.as_deref(),
			Box::new(move |samples| {
				if !samples.is_empty() {
					on_audio(samples);
				}
			}),
		)
		.map_err(|error| match &options.device {
			Some(id) => format!("Failed to open the microphone \"{id}\": {error}"),
			None => format!("Failed to open the default microphone: {error}"),
		})?;
		Ok(Self { device: Some(device), latency_ms: CAPTURE_PERIOD_MS })
	}

	/// Audio the OS buffers between the microphone and `on_audio`, in ms.
	pub const fn device_latency_ms(&self) -> u32 {
		self.latency_ms
	}

	/// Stop capture immediately and release the microphone.
	pub fn stop(&mut self) -> VoiceResult<()> {
		let Some(mut device) = self.device.take() else {
			return Ok(());
		};
		device.stop()
	}
}

impl Drop for CaptureStream {
	fn drop(&mut self) {
		let _ = self.stop();
	}
}

type OpenJob = Box<dyn FnOnce() + Send>;

/// Result of [`open_capture`]: the stream plus the value `prepare` built.
pub type CaptureOpened<T> = VoiceResult<(CaptureStream, T)>;

/// One thread opens every microphone in the process, in turn. The OS can hold
/// a capture start indefinitely (macOS does while a microphone permission
/// prompt is unanswered); such an open holds this thread alone, later opens
/// queue behind it, and queued opens whose caller gave up are skipped.
///
/// macOS also serializes every `AudioQueue` call in the process through one
/// dispatch queue, which a held start keeps busy. Cancelling a held open does
/// not release it: the start returns only once the prompt is answered, and
/// until then any other audio start or stop in the process blocks.
static CAPTURE_OPENER: LazyLock<VoiceResult<mpsc::Sender<OpenJob>>> = LazyLock::new(|| {
	let (jobs, queue) = mpsc::channel::<OpenJob>();
	std::thread::Builder::new()
		.name("omp-audio-open".to_owned())
		.stack_size(256 * 1024)
		.spawn(move || queue.into_iter().for_each(|job| job()))
		.map(|_| jobs)
		.map_err(|error| format!("Failed to start the microphone opener: {error}"))
});

/// Open a microphone on the shared opener thread; see [`CAPTURE_OPENER`].
///
/// `prepare` runs there just before the device starts, and only while the
/// receiver is alive: it builds the realtime callback for
/// [`CaptureStream::start`] plus a value delivered with the stream, so opens
/// cancelled while queued allocate nothing. Returning `None` skips the open.
///
/// Drop the receiver to cancel; a stream that opens after that is stopped at
/// once.
pub fn open_capture<C, T>(
	sample_rate: u32,
	options: CaptureOptions,
	prepare: impl FnOnce() -> Option<(C, T)> + Send + 'static,
) -> oneshot::Receiver<CaptureOpened<T>>
where
	C: FnMut(&[f32]) + Send + 'static,
	T: Send + 'static,
{
	let (done, opened) = oneshot::channel();
	let job: OpenJob = Box::new(move || {
		run_capture_open(done, prepare, |on_audio| {
			CaptureStream::start(sample_rate, options, on_audio)
		});
	});
	let queued = match &*CAPTURE_OPENER {
		Ok(jobs) => jobs
			.send(job)
			.map_err(|_| "The microphone opener stopped".to_owned()),
		Err(error) => Err(error.clone()),
	};
	if let Err(error) = queued {
		let (failed_tx, failed_rx) = oneshot::channel();
		let _ = failed_tx.send(Err(error));
		return failed_rx;
	}
	opened
}

fn run_capture_open<C, T>(
	done: oneshot::Sender<CaptureOpened<T>>,
	prepare: impl FnOnce() -> Option<(C, T)>,
	start: impl FnOnce(C) -> VoiceResult<CaptureStream>,
) {
	if done.is_closed() {
		return;
	}
	let Some((on_audio, value)) = prepare() else {
		return;
	};
	let opened = start(on_audio).map(|stream| (stream, value));
	if let Err(Ok((mut stream, _))) = done.send(opened) {
		let _ = stream.stop();
	}
}

#[cfg(test)]
mod tests {
	use std::{
		env,
		mem::forget,
		sync::atomic::AtomicUsize,
		thread::sleep,
		time::{Duration, Instant},
	};

	use super::*;

	/// A queued open whose caller already gave up must neither build its
	/// callback state nor touch the audio backend.
	#[test]
	fn capture_open_skips_cancelled_request() {
		let (done, opened) = oneshot::channel::<CaptureOpened<()>>();
		drop(opened);
		let mut prepared = false;
		let mut started = false;
		run_capture_open(
			done,
			|| {
				prepared = true;
				Some((|_: &[f32]| {}, ()))
			},
			|_| {
				started = true;
				Err("unexpected open".to_owned())
			},
		);
		assert!(!prepared && !started, "cancelled open must be skipped");
	}

	// Base three-period assumption (`PULSE_BACKLOG_PERIODS` on Linux; fixed
	// for other backends) plus the one callback of teardown-race margin
	// (`PLAYBACK_DRAIN_MARGIN_CALLBACKS`) — what every backend uses for a
	// period-sized local target.
	const LOCAL_DRAIN_CALLBACKS: usize = 3 + PLAYBACK_DRAIN_MARGIN_CALLBACKS;

	/// Renderer plus its writer; `fade` zero keeps sample values exact for
	/// tests that assert queue and reserve mechanics.
	fn renderer(drain_callbacks: usize, reserve: usize, fade: usize) -> (PlaybackWriter, Renderer) {
		let state = Arc::new(PlaybackState::new());
		let (tx, rx) = flume::unbounded();
		let writer = PlaybackWriter { tx, queue: rx.clone(), state: Arc::clone(&state), live: None };
		(writer, Renderer::new(rx, state, drain_callbacks, Reserve::Fixed(reserve), fade, Vec::new()))
	}

	/// Live stream at 48 kHz with 20 ms device periods and 20 ms frames.
	const TARGET_FRAME: usize = 960;
	/// -66 dBFS: an inter-word pause floor.
	const PAUSE: f32 = 0.0005;
	/// -10 dBFS: speech.
	const SPEECH: f32 = 0.3;

	fn target_renderer(target_ms: usize) -> (PlaybackWriter, Renderer, DepthTarget) {
		let state = Arc::new(PlaybackState::new());
		let (tx, rx) = flume::unbounded();
		let target = DepthTarget::new(48 * target_ms);
		let writer = PlaybackWriter {
			tx,
			queue: rx.clone(),
			state: Arc::clone(&state),
			live: Some(target.clone()),
		};
		let reserve = Reserve::new(JitterReserve::Target(target.clone()), 48_000);
		(writer, Renderer::new(rx, state, LOCAL_DRAIN_CALLBACKS, reserve, 0, Vec::new()), target)
	}

	/// Steady live stream: one frame of `level` arrives per device period.
	/// Returns how many output samples carried speech.
	fn stream(
		writer: &PlaybackWriter,
		renderer: &mut Renderer,
		level: f32,
		periods: usize,
	) -> usize {
		let mut output = [0.0; TARGET_FRAME];
		let mut played = 0;
		for _ in 0..periods {
			writer
				.write(&[level; TARGET_FRAME])
				.expect("writer is connected");
			renderer.fill(&mut output);
			played += output.iter().filter(|sample| **sample == SPEECH).count();
		}
		played
	}

	/// Plays `pattern` as a steady live stream (one frame per period),
	/// returning how many output samples carried speech.
	fn stream_pattern(writer: &PlaybackWriter, renderer: &mut Renderer, pattern: &[f32]) -> usize {
		pattern
			.iter()
			.map(|level| stream(writer, renderer, *level, 1))
			.sum()
	}

	/// `pause_frames` of pause between one-frame words, `words` times.
	fn speech_with_pauses(pause_frames: usize, words: usize) -> Vec<f32> {
		let mut pattern = Vec::new();
		for _ in 0..words {
			pattern.push(SPEECH);
			pattern.extend(std::iter::repeat_n(PAUSE, pause_frames));
		}
		pattern
	}

	#[test]
	fn inter_word_gaps_are_not_stretched() {
		let (writer, mut renderer, target) = target_renderer(100);
		stream(&writer, &mut renderer, SPEECH, 20);
		let before = renderer.depth();
		// Short of target but not starving: 80 ms gaps between words.
		target.set(48 * 180);
		stream_pattern(&writer, &mut renderer, &speech_with_pauses(4, 20));
		assert_eq!(renderer.state.stretched_samples(), 0);
		assert_eq!(renderer.depth(), before);
	}

	#[test]
	fn long_pauses_are_stretched_up_to_the_per_pause_cap() {
		let (writer, mut renderer, target) = target_renderer(100);
		stream(&writer, &mut renderer, SPEECH, 20);
		let before = renderer.depth();
		target.set(48 * 180);
		// Two 400 ms sentence pauses: each gains exactly 40 ms, although the
		// queue stays short of its target.
		stream_pattern(&writer, &mut renderer, &speech_with_pauses(20, 1));
		assert_eq!(renderer.state.stretched_samples(), 48 * 40);
		stream_pattern(&writer, &mut renderer, &speech_with_pauses(20, 1));
		assert_eq!(renderer.state.stretched_samples(), 48 * 80);
		assert_eq!(renderer.depth(), before + 48 * 80);
		assert_eq!(renderer.state.trimmed_samples(), 0);
		assert_eq!(renderer.state.underruns(), 0);
	}

	#[test]
	fn starving_queue_stretches_shorter_pauses_past_the_cap() {
		let (writer, mut renderer, target) = target_renderer(100);
		stream(&writer, &mut renderer, SPEECH, 20);
		let before = renderer.depth();
		// Depth (100 ms) is under half of a 300 ms target.
		target.set(48 * 300);
		stream_pattern(&writer, &mut renderer, &speech_with_pauses(4, 1));
		// Keep speaking until the 80 ms pause has played out.
		stream(&writer, &mut renderer, SPEECH, 10);
		let stretched = renderer.state.stretched_samples() as usize;
		assert!(stretched > 48 * 40, "starving pause gained {stretched} samples");
		assert_eq!(renderer.depth(), before + stretched);
		assert!(renderer.depth() + TARGET_FRAME >= 48 * 150, "queue left starvation");
	}

	#[test]
	fn speech_is_never_stretched() {
		let (writer, mut renderer, target) = target_renderer(100);
		stream(&writer, &mut renderer, SPEECH, 20);
		let before = renderer.depth();
		target.set(48 * 200);
		let periods = 50;
		let played = stream(&writer, &mut renderer, SPEECH, periods);
		assert_eq!(played, periods * TARGET_FRAME, "every period plays speech");
		assert_eq!(renderer.depth(), before, "speech depth is left alone");
		assert_eq!(renderer.state.stretched_samples(), 0);
	}

	#[test]
	fn excess_depth_is_trimmed_only_in_silence() {
		let (writer, mut renderer, _target) = target_renderer(100);
		// 400 ms of speech arrives in a burst, far above target + margin.
		for _ in 0..20 {
			writer
				.write(&[SPEECH; TARGET_FRAME])
				.expect("writer is connected");
		}
		let mut played = stream(&writer, &mut renderer, SPEECH, 10);
		assert_eq!(renderer.state.trimmed_samples(), 0, "speech is never trimmed");
		assert_eq!(renderer.depth(), 20 * TARGET_FRAME);
		// 80 ms inter-word gaps are not trimmed either.
		played += stream_pattern(&writer, &mut renderer, &speech_with_pauses(4, 10));
		assert_eq!(renderer.state.trimmed_samples(), 0, "inter-word gaps are never trimmed");
		assert_eq!(renderer.depth(), 20 * TARGET_FRAME);
		// Once the backlog plays out into a pause, the excess pause is cut.
		played += stream(&writer, &mut renderer, PAUSE, 40);
		assert_eq!(played, 40 * TARGET_FRAME, "all speech played");
		assert!(renderer.state.trimmed_samples() > 0);
		assert!(renderer.depth() <= 48 * 100 + TARGET_FRAME, "depth {} trimmed", renderer.depth());
		assert_eq!(renderer.state.stretched_samples(), 0);
	}

	/// iOS stops the speaker during a phone call while the peer keeps sending.
	#[test]
	fn live_audio_sent_while_the_speaker_was_stopped_is_dropped() {
		const CURRENT: f32 = 0.6;
		let (writer, mut renderer, target) = target_renderer(100);
		stream(&writer, &mut renderer, SPEECH, 20);
		// The speaker stops in the middle of a chunk.
		renderer.fill(&mut [0.0; TARGET_FRAME / 2]);
		sleep(SPEAKER_STALL);
		// 20 s of speech, then the 200 ms before the speaker resumes.
		for level in [[SPEECH; 1000].as_slice(), &[CURRENT; 10]].concat() {
			writer
				.write(&[level; TARGET_FRAME])
				.expect("writer is connected");
			assert!(writer.queued_samples() <= target.get() + TARGET_FRAME, "the queue is bounded");
		}
		let mut output = [0.0; TARGET_FRAME];
		for _ in 0..5 {
			renderer.fill(&mut output);
			assert_eq!(output, [CURRENT; TARGET_FRAME], "only current speech plays");
		}
		// Running again, the speaker plays a burst in full.
		for _ in 0..50 {
			writer
				.write(&[SPEECH; TARGET_FRAME])
				.expect("writer is connected");
		}
		assert!(writer.queued_samples() >= 50 * TARGET_FRAME);
	}

	/// The peer can go quiet before the writer notices that the speaker stopped.
	#[test]
	fn live_audio_queued_just_before_a_stall_shows_is_dropped_on_resume() {
		let (writer, mut renderer, target) = target_renderer(100);
		stream(&writer, &mut renderer, SPEECH, 20);
		for _ in 0..40 {
			writer
				.write(&[SPEECH; TARGET_FRAME])
				.expect("writer is connected");
		}
		sleep(SPEAKER_STALL);
		renderer.fill(&mut [0.0; TARGET_FRAME]);
		assert!(renderer.depth() <= target.get(), "{} samples of old speech wait", renderer.depth());
	}

	#[test]
	fn playback_preserves_chunk_order_and_applies_render_gain() {
		let (writer, mut renderer) = renderer(LOCAL_DRAIN_CALLBACKS, 0, 0);
		renderer.state.set_gain(0.5);
		writer.write(&[1.0, -1.0]).expect("stream is open");
		writer.write(&[0.5, -0.5]).expect("stream is open");
		drop(writer);
		let mut output = [9.0; 5];

		renderer.fill(&mut output);

		assert_eq!(output, [0.5, -0.5, 0.25, -0.25, 0.0]);
		assert!(!renderer.state.drained.load(Ordering::Acquire));
		let mut silence = [1.0; 2];
		while renderer.empty_callbacks < LOCAL_DRAIN_CALLBACKS {
			silence.fill(1.0);
			renderer.fill(&mut silence);
			assert_eq!(silence, [0.0, 0.0]);
			assert_eq!(
				renderer.state.drained.load(Ordering::Acquire),
				renderer.empty_callbacks >= LOCAL_DRAIN_CALLBACKS
			);
		}
	}

	/// Regression guard: a widened playback backlog (remote `PULSE_SERVER` or
	/// `PULSE_LATENCY_MSEC`) must not be declared drained after only the
	/// local three-period margin — queued audio would still be flushing to
	/// the speaker and `AudioPlayback.end()` would clip it. Draining must
	/// wait out the full widened `drain_callbacks` count.
	#[test]
	fn widened_backlog_is_not_drained_within_local_margin() {
		let widened_drain_callbacks = LOCAL_DRAIN_CALLBACKS * 4;
		let (writer, mut renderer) = renderer(widened_drain_callbacks, 0, 0);
		drop(writer);
		let mut output = [0.0; 2];

		for _ in 0..LOCAL_DRAIN_CALLBACKS {
			renderer.fill(&mut output);
		}
		assert!(
			!renderer.state.drained.load(Ordering::Acquire),
			"drained after only the local margin despite a widened backlog"
		);

		while renderer.empty_callbacks < widened_drain_callbacks {
			renderer.fill(&mut output);
		}
		assert!(renderer.state.drained.load(Ordering::Acquire));
	}

	#[test]
	fn jitter_reserve_holds_output_at_start_and_after_underrun() {
		let (writer, mut renderer) = renderer(LOCAL_DRAIN_CALLBACKS, 4, 0);
		let mut output = [9.0; 2];

		writer.write(&[1.0; 3]).expect("stream is open");
		renderer.fill(&mut output);
		assert_eq!(output, [0.0, 0.0], "started below the reserve");
		writer.write(&[2.0]).expect("stream is open");
		renderer.fill(&mut output);
		assert_eq!(output, [1.0, 1.0]);
		renderer.fill(&mut output);
		assert_eq!(output, [1.0, 2.0]);

		renderer.fill(&mut output);
		assert_eq!(output, [0.0, 0.0]);
		writer.write(&[3.0; 3]).expect("stream is open");
		renderer.fill(&mut output);
		assert_eq!(output, [0.0, 0.0], "resumed below the reserve after an underrun");
		writer.write(&[4.0]).expect("stream is open");
		renderer.fill(&mut output);
		assert_eq!(output, [3.0, 3.0]);
	}

	#[test]
	fn closed_writer_plays_tail_shorter_than_reserve() {
		let (writer, mut renderer) = renderer(LOCAL_DRAIN_CALLBACKS, 4, 0);
		writer.write(&[1.0]).expect("stream is open");
		drop(writer);
		let mut output = [9.0; 2];

		renderer.fill(&mut output);

		assert_eq!(output, [1.0, 0.0]);
	}

	/// Live keeps its writer connected across turns. A short final frame
	/// must reach the speaker without waiting for the next assistant turn.
	#[test]
	fn connected_live_writer_releases_short_turns() {
		let (writer, mut renderer) = renderer(LOCAL_DRAIN_CALLBACKS, 6, 0);
		let mut output = [9.0; 2];

		for _ in 0..5 {
			renderer.fill(&mut output);
		}
		writer.write(&[1.0; 2]).expect("live writer is connected");
		for _ in 0..2 {
			renderer.fill(&mut output);
			assert_eq!(output, [0.0; 2], "short turn waits for jitter reserve");
		}
		renderer.fill(&mut output);
		assert_eq!(output, [1.0; 2], "short turn plays without closing the writer");

		renderer.fill(&mut output);
		writer
			.write(&[2.0; 2])
			.expect("next turn uses the same writer");
		for _ in 0..2 {
			renderer.fill(&mut output);
			assert_eq!(output, [0.0; 2], "next turn waits for its own reserve");
		}
		renderer.fill(&mut output);
		assert_eq!(output, [2.0; 2], "next turn does not inherit stale audio");
	}

	/// Regression guard for #17114: live speech arrives as 20 ms Opus frames
	/// paced by the network. Without a reserve, every packet landing after
	/// its 20 ms device callback zero-filled a period mid-word (crackle).
	#[test]
	fn live_jitter_reserve_absorbs_network_jitter_without_dropouts() {
		const SAMPLE_RATE: usize = 48_000;
		const FRAME: usize = SAMPLE_RATE / 50;
		const PERIOD_US: u64 = 20_000;
		let reserve = SAMPLE_RATE * crate::live::OUTPUT_DEPTH_INITIAL_MS as usize / 1000;
		let mut seed: u64 = 17_114;
		let mut random = move |modulo: u64| {
			seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
			(seed >> 33) % modulo
		};

		// Sweep the packet-vs-callback phase across one device period.
		for phase in (0..PERIOD_US).step_by(1_000) {
			// 5 s utterance: one frame per 20 ms, 0-4 ms delay variation plus
			// 5% spikes of 10-30 ms; packets stay in order.
			let mut latest = 0;
			let arrivals: Vec<u64> = (0..250)
				.map(|frame| {
					let spike = if random(100) < 5 {
						10_000 + random(20_000)
					} else {
						0
					};
					latest = (phase + frame * PERIOD_US + random(4_000) + spike).max(latest);
					latest
				})
				.collect();
			let (writer, mut renderer) = renderer(LOCAL_DRAIN_CALLBACKS, reserve, 0);
			let total = arrivals.len() * FRAME;
			// Last packet arrives by ~5.04 s; one extra second of callbacks is
			// ample for the reserve and any rebuffer, and keeps a renderer that
			// strands the tail failing instead of spinning forever.
			let deadline = arrivals[arrivals.len() - 1] / PERIOD_US + 50;
			let mut delivered = 0;
			let mut played = 0;
			let mut output = [0.0; FRAME];
			for callback in 0..=deadline {
				let now = callback * PERIOD_US;
				while delivered < arrivals.len() && arrivals[delivered] <= now {
					writer.write(&[0.5; FRAME]).expect("stream is open");
					delivered += 1;
				}
				renderer.fill(&mut output);
				let audible = output.iter().filter(|sample| **sample != 0.0).count();
				if played > 0 && played < total {
					assert_eq!(audible, FRAME, "dropout mid-utterance at phase {phase} µs, {now} µs");
				}
				played += audible;
				if played == total {
					break;
				}
			}
			assert_eq!(
				played, total,
				"utterance not fully played by callback {deadline} at phase {phase} µs"
			);
		}
	}

	/// Regression guard for #17295: a network stall mid-word must fade to
	/// silence and back instead of stepping the waveform (heard as a click).
	#[test]
	fn underrun_ramps_waveform_instead_of_stepping() {
		const SAMPLE_RATE: usize = 48_000;
		const FRAME: usize = SAMPLE_RATE / 50;
		const AMPLITUDE: f32 = 0.5;
		const HZ: f32 = 440.0;
		// Largest step the tone itself takes between adjacent samples.
		let natural = AMPLITUDE * std::f32::consts::TAU * HZ / SAMPLE_RATE as f32;
		let live_reserve = SAMPLE_RATE * crate::live::OUTPUT_DEPTH_INITIAL_MS as usize / 1000;
		let fade = SAMPLE_RATE * PLAYBACK_FADE_MS / 1000;
		// Live on macOS/Windows (stall lands on a callback boundary), live on
		// Linux (stall lands mid-callback), and reserve-free local playback
		// (resumes on the very next callback).
		for (reserve, period) in [(live_reserve, FRAME), (live_reserve, 2_400), (0, FRAME)] {
			let (writer, mut renderer) = renderer(LOCAL_DRAIN_CALLBACKS, reserve, fade);
			let mut sent = 0;
			let mut played = Vec::new();
			let mut output = vec![0.0; period];
			for callback in 0..20 {
				// One 20 ms frame stays ahead of the device; frames 6-10 stall
				// for 100 ms, so speech stops and resumes mid-cycle.
				while sent <= (callback + 1) * period / FRAME {
					if !(6..11).contains(&sent) {
						let samples: Vec<f32> = (sent * FRAME..(sent + 1) * FRAME)
							.map(|sample| {
								let phase = std::f32::consts::TAU * HZ * sample as f32 / SAMPLE_RATE as f32;
								AMPLITUDE * phase.sin()
							})
							.collect();
						writer.write(&samples).expect("stream is open");
					}
					sent += 1;
				}
				renderer.fill(&mut output);
				played.extend_from_slice(&output);
			}

			let first = played
				.iter()
				.position(|sample| *sample != 0.0)
				.expect("speech plays");
			let last = played
				.iter()
				.rposition(|sample| *sample != 0.0)
				.expect("speech plays");
			let silent = played[first..last]
				.iter()
				.filter(|sample| **sample == 0.0)
				.count();
			assert!(silent >= FRAME, "stall never underran (reserve {reserve}, period {period})");
			let step = played
				.windows(2)
				.map(|pair| (pair[1] - pair[0]).abs())
				.fold(0.0, f32::max);
			assert!(
				step <= natural * 1.5,
				"waveform stepped by {step}, tone steps at most {natural} (reserve {reserve}, period \
				 {period})"
			);
		}
	}

	#[test]
	fn opt_in_default_playback_initializes_and_stops() {
		if env::var_os("OMP_NATIVE_AUDIO_PLAYBACK_TEST").is_none() {
			return;
		}

		let mut stream = PlaybackStream::start(16_000, 0).expect("default playback device starts");
		stream.stop().expect("default playback device stops");
	}

	#[test]
	fn opt_in_default_capture_receives_frames() {
		if env::var_os("OMP_NATIVE_AUDIO_CAPTURE_TEST").is_none() {
			return;
		}

		let callbacks = Arc::new(AtomicUsize::new(0));
		let callback_count = Arc::clone(&callbacks);
		let mut stream = CaptureStream::start(16_000, CaptureOptions::default(), move |_samples| {
			callback_count.fetch_add(1, Ordering::Relaxed);
		})
		.expect("default capture device starts");

		let deadline = Instant::now() + Duration::from_secs(5);
		while callbacks.load(Ordering::Relaxed) == 0 && Instant::now() < deadline {
			sleep(Duration::from_millis(20));
		}
		if callbacks.load(Ordering::Relaxed) == 0 {
			forget(stream);
			panic!("capture device started but delivered no frames within five seconds");
		}
		stream.stop().expect("capture device stops");
	}

	/// Lists this host's devices, then opens the default input by its id
	/// for 200 ms.
	#[test]
	fn opt_in_listed_default_input_opens_by_id() {
		if env::var_os("OMP_NATIVE_AUDIO_CAPTURE_TEST").is_none() {
			return;
		}

		let inputs = crate::device::list_inputs().expect("inputs list");
		let outputs = crate::device::list_outputs().expect("outputs list");
		eprintln!("inputs: {inputs:#?}\noutputs: {outputs:#?}");
		let default = inputs
			.iter()
			.find(|device| device.is_default)
			.expect("a default input is marked");
		let callbacks = Arc::new(AtomicUsize::new(0));
		let callback_count = Arc::clone(&callbacks);
		let options = CaptureOptions { device: Some(default.id.clone()) };
		let mut stream = CaptureStream::start(16_000, options, move |_samples| {
			callback_count.fetch_add(1, Ordering::Relaxed);
		})
		.expect("default input opens by id");
		sleep(Duration::from_millis(200));
		stream.stop().expect("capture device stops");
		assert!(callbacks.load(Ordering::Relaxed) > 0, "no audio from {}", default.name);
	}

	#[test]
	fn unknown_device_ids_fail_naming_the_id() {
		const ID: &str = "omp-test-no-such-device";
		let capture =
			CaptureStream::start(16_000, CaptureOptions { device: Some(ID.to_owned()) }, |_| {});
		let playback = PlaybackStream::start_with(16_000, PlaybackOptions {
			reserve: JitterReserve::Fixed { ms: 0 },
			taps:    Vec::new(),
			device:  Some(ID.to_owned()),
		});
		for error in [capture.err(), playback.err()] {
			let error = error.expect("an unknown device id fails to open");
			assert!(error.contains(&format!("\"{ID}\"")), "{error}");
		}
	}
}
