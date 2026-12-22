//! Native WebRTC media transport for Codex live conversations.
//!
//! The host (omp's TypeScript, or Tern) owns signaling and the sideband
//! protocol; this module owns the realtime WebRTC peer, the microphone and
//! its voice processing ([`AudioProcessing`]), Opus media, and speaker
//! playback. The N-API class in omp-natives is a thin adapter over
//! [`LivePeerCore`].
//!
//! The `webrtc` peer runs its own driver task and reports connection and
//! remote-track events through [`PeerEvents`]; the data channel and the remote
//! track are drained by tasks spawned here.

use std::{
	hash::{BuildHasher, RandomState},
	path::{Path, PathBuf},
	sync::{
		Arc, OnceLock, Weak,
		atomic::{AtomicBool, AtomicU64, Ordering},
	},
	time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bytes::Bytes;
use opus::{Channels, Decoder};
use parking_lot::Mutex;
use rtc::{
	media::Sample,
	peer_connection::configuration::media_engine::MIME_TYPE_OPUS,
	rtp_transceiver::{
		PayloadType, SSRC,
		rtp_sender::{
			RTCRtpCodec, RTCRtpCodecParameters, RTCRtpCodingParameters, RTCRtpEncodingParameters,
			RtpCodecKind,
		},
	},
};
use tokio::{
	sync::{oneshot, watch},
	task::JoinHandle,
};
use webrtc::{
	data_channel::{DataChannel, DataChannelEvent},
	media_stream::{
		MediaStreamTrack,
		track_local::{TrackLocal, static_sample::TrackLocalStaticSample},
		track_remote::{TrackRemote, TrackRemoteEvent},
	},
	peer_connection::{
		MediaEngine, PeerConnection, PeerConnectionBuilder, PeerConnectionEventHandler,
		RTCPeerConnectionState, RTCSessionDescription, Registry, register_default_interceptors,
	},
	rtp_transceiver::RtpSender,
};

use crate::{
	VoiceResult,
	audio::{
		CaptureOptions, CaptureStream, DepthTarget, JitterReserve, PlaybackOptions, PlaybackState,
		PlaybackStream, PlaybackWriter, open_capture,
	},
	dump::{SampleSource, SampleTap, WavDump, sample_channel},
	input_mute::{InputMuteRegistration, MuteSwitch},
	processing::PROCESSING_SAMPLE_RATE,
};

mod microphone;
mod socket;

use microphone::{MicDumps, MicPipeline, MicSink, MicStats, MicThread, MicWorker};

pub use self::socket::{PacketCallback, SocketAudioCallbacks, SocketAudioCore, SocketAudioOptions};
pub use crate::processing::AudioProcessing;

const DATA_CHANNEL_LABEL: &str = "oai-events";
/// Duration of one encoded microphone packet.
const MIC_PACKET_DURATION: Duration = Duration::from_millis(20);
const MAX_ENCODED_OPUS_BYTES: usize = 1_275;
const OUTPUT_SAMPLE_RATE: u32 = 48_000;
const MAX_DECODED_OPUS_SAMPLES: usize = 5_760;
const OUTPUT_FRAME_SAMPLES: usize = 960;
/// Playback depth target, and (re)buffer level, before arrival history
/// says otherwise.
pub(crate) const OUTPUT_DEPTH_INITIAL_MS: u64 = 100;
/// Bounds of the arrival-derived depth target.
const OUTPUT_DEPTH_MIN: Duration = Duration::from_millis(80);
const OUTPUT_DEPTH_MAX: Duration = Duration::from_millis(300);
/// Slack over the worst recent arrival gap.
const OUTPUT_DEPTH_MARGIN: Duration = Duration::from_millis(30);
/// Target growth per speaker underrun.
const OUTPUT_UNDERRUN_BUMP: Duration = Duration::from_millis(40);
/// Seconds of arrival history behind the target, as one-second buckets.
const ARRIVAL_PEAK_WINDOW_SECS: usize = 30;
/// Default `wait_for_open` timeout, exposed so the N-API adapter can apply it
/// when TypeScript passes no override.
pub const DEFAULT_OPEN_TIMEOUT_MS: u32 = 20_000;
const DISCONNECT_GRACE: Duration = Duration::from_secs(2);
const CLOSE_TASK_TIMEOUT: Duration = Duration::from_secs(1);
const OPUS_PAYLOAD_TYPE: PayloadType = 111;
const OPUS_CHANNELS: u16 = 2;
/// Wildcards expand to one UDP socket per usable local IPv4 and IPv6
/// interface, so the offer carries a host candidate for each.
const UDP_BIND_ADDRS: [&str; 2] = ["0.0.0.0:0", "[::]:0"];
const TRACK_STREAM_ID: &str = "omp-live";
const TRACK_ID: &str = "audio";

#[derive(Clone, Debug)]
enum PeerSignal {
	Connecting,
	Open,
	Failed(String),
	Closed,
}

enum InputCommand {
	/// The peer connected: resolve the negotiated payload type and start
	/// sending encoded frames.
	Connected,
	Close,
}

/// Host callbacks for peer lifecycle and media events.
///
/// Every callback is invoked from tokio worker or media threads and must not
/// block (the N-API adapter forwards through non-blocking threadsafe
/// functions).
pub struct LiveCallbacks {
	/// One `oai-events` data-channel text payload.
	pub event:        Box<dyn Fn(String) + Send + Sync>,
	/// Microphone (after processing) and speaker RMS in `[0, 1]`, one report
	/// per 50 ms level window.
	pub levels:       Box<dyn Fn(f64, f64) + Send + Sync>,
	/// Terminal transport failure; reported at most once per peer.
	pub failure:      Box<dyn Fn(String) + Send + Sync>,
	/// Microphone mute changed by a hardware control (such as an `AirPods` stem
	/// press); reports the new state.
	pub mute_changed: Box<dyn Fn(bool) + Send + Sync>,
}

/// Snapshot of one call's audio pipeline from [`LivePeerCore::stats`].
/// Counters start at zero, grow during the call, and keep their final values
/// after close.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct LiveAudioStats {
	/// RTP packets received on the remote audio track, dropped ones included.
	pub rtp_packets: u64,
	/// Payload bytes across every received RTP packet.
	pub payload_bytes: u64,
	/// Padding-only packets (empty payload) skipped without decoding.
	pub empty_payloads: u64,
	/// Late or duplicate packets dropped because playback already passed
	/// their sequence number.
	pub late_packets: u64,
	/// Frames missing from RTP sequence gaps.
	pub lost_frames: u64,
	/// Frames synthesized by Opus packet-loss concealment.
	pub plc_frames: u64,
	/// Lost frames recovered from the next packet's in-band FEC.
	pub fec_frames: u64,
	/// 48 kHz samples decoded from received payloads.
	pub decoded_samples: u64,
	/// 48 kHz samples synthesized by PLC or recovered by FEC.
	pub concealed_samples: u64,
	/// Decoded payload bits per second of decoded audio; zero before the
	/// first decoded packet.
	pub average_bitrate_bps: f64,
	/// Current RFC 3550 §6.4.1 interarrival jitter estimate, in ms.
	pub jitter_ms: f64,
	/// Highest interarrival jitter estimate seen during the call, in ms.
	pub max_jitter_ms: f64,
	/// Largest wall-clock gap between consecutive RTP arrivals, in ms.
	pub max_arrival_gap_ms: f64,
	/// Consecutive-arrival gaps longer than 40 ms.
	pub arrival_gaps_over_40ms: u64,
	/// Consecutive-arrival gaps longer than 60 ms.
	pub arrival_gaps_over_60ms: u64,
	/// Consecutive-arrival gaps longer than 100 ms.
	pub arrival_gaps_over_100ms: u64,
	/// TOC histograms over decoded packets.
	pub opus: OpusTocStats,
	/// Times the speaker ran dry mid-audio while the stream stayed open. The
	/// server streams continuously, so each is a starvation gap.
	pub playback_underruns: u64,
	/// Peak 48 kHz samples queued ahead of the speaker.
	pub playback_max_queued_samples: u64,
	/// Playback depth target (and rebuffer level), in ms: current during the
	/// call, final after close.
	pub playback_target_ms: f64,
	/// Silence inserted inside speech pauses to deepen the queue, in ms.
	pub silence_stretched_ms: f64,
	/// Queued pause audio skipped to cut latency, in ms.
	pub silence_dropped_ms: f64,
	/// 20 ms microphone packets sent to the peer.
	pub mic_frames_sent: u64,
	/// Sent packets silenced by mute.
	pub mic_muted_frames: u64,
	/// RMS of the captured microphone over the call, before processing.
	pub mic_input_rms: f64,
	/// RMS of the microphone over the call, after processing (before mute).
	pub mic_processed_rms: f64,
	/// AEC3's latest echo return loss enhancement, in dB; `None` while echo
	/// cancellation is off or has no estimate yet.
	pub echo_return_loss_enhancement_db: Option<f64>,
	/// Capture discontinuities (gaps, overflows, device changes) that reset
	/// the voice processing.
	pub mic_discontinuities: u64,
	/// Speaker reference samples the echo canceller missed because its
	/// thread fell behind.
	pub echo_reference_dropped_samples: u64,
	/// The processing stages this call runs.
	pub processing: AudioProcessing,
	/// Samples missing from the audio dump because its writer fell behind or
	/// failed; zero when dumping is off.
	pub dump_dropped_samples: u64,
}

/// Optional behavior for a [`LivePeerCore`].
#[derive(Clone, Debug, Default)]
pub struct LiveOptions {
	/// Directory for per-call diagnostic WAV dumps; `None` disables them.
	/// Each call writes, all 16-bit mono 48 kHz:
	/// - `<unix-ms>-decoded.wav`: the remote decoder's output;
	/// - `<unix-ms>-rendered.wav`: what the speaker received, inserted silence
	///   and fades included;
	/// - `<unix-ms>-mic-raw.wav`: the microphone before processing;
	/// - `<unix-ms>-mic-processed.wav`: the microphone after processing.
	pub audio_dump_dir: Option<PathBuf>,
	/// Microphone device id from [`crate::device::list_inputs`]; `None`
	/// captures from the system default.
	pub input_device:   Option<String>,
	/// Speaker device id from [`crate::device::list_outputs`]; `None` plays
	/// to the system default.
	pub output_device:  Option<String>,
	/// Microphone processing stages; all on by default.
	pub processing:     AudioProcessing,
}

/// Per-packet Opus TOC histograms (RFC 6716 §3.1) of the remote stream.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OpusTocStats {
	/// Packets per coding mode, indexed `[SILK, hybrid, CELT]`.
	pub modes:           [u64; 3],
	/// Packets per audio bandwidth, indexed `[NB, MB, WB, SWB, FB]`.
	pub bandwidths:      [u64; 5],
	/// Packets per frame duration, indexed `[2.5, 5, 10, 20, 40, 60]` ms.
	pub frame_durations: [u64; 6],
	/// Packets with the stereo flag set.
	pub stereo_packets:  u64,
}

impl OpusTocStats {
	fn observe(&mut self, toc: u8) {
		let config = toc >> 3;
		let (mode, bandwidth, duration) = match config {
			// SILK: NB, MB, WB at 10/20/40/60 ms.
			0..=11 => (0, config / 4, 2 + config % 4),
			// Hybrid: SWB, FB at 10/20 ms.
			12..=15 => (1, 3 + (config - 12) / 2, 2 + config % 2),
			// CELT: NB, WB, SWB, FB at 2.5/5/10/20 ms.
			_ => {
				let band = (config - 16) / 4;
				(2, if band == 0 { 0 } else { band + 1 }, config % 4)
			},
		};
		self.modes[mode] += 1;
		self.bandwidths[usize::from(bandwidth)] += 1;
		self.frame_durations[usize::from(duration)] += 1;
		if toc & 0b100 != 0 {
			self.stereo_packets += 1;
		}
	}
}

/// Remote-track counters, owned by the decoder and published per packet.
#[derive(Clone, Copy, Default)]
struct ReceiveStats {
	packets:           u64,
	payload_bytes:     u64,
	decoded_bytes:     u64,
	empty_payloads:    u64,
	late_packets:      u64,
	lost_frames:       u64,
	plc_frames:        u64,
	fec_frames:        u64,
	decoded_samples:   u64,
	concealed_samples: u64,
	opus:              OpusTocStats,
	/// RFC 3550 jitter estimate in RTP timestamp units.
	jitter:            f64,
	max_jitter:        f64,
	last_arrival:      Option<(Instant, u32)>,
	max_arrival_gap:   Duration,
	arrival_gaps:      [u64; ARRIVAL_GAP_THRESHOLDS.len()],
}

/// Thresholds for [`ReceiveStats::arrival_gaps`].
const ARRIVAL_GAP_THRESHOLDS: [Duration; 3] =
	[Duration::from_millis(40), Duration::from_millis(60), Duration::from_millis(100)];

impl ReceiveStats {
	/// Fold one packet's arrival into the RFC 3550 §6.4.1 jitter estimate
	/// and the arrival-gap counters.
	/// Returns the gap since the previous arrival.
	fn observe_arrival(&mut self, timestamp: u32, arrival: Instant) -> Option<Duration> {
		let previous = self.last_arrival;
		if let Some((previous_arrival, previous_timestamp)) = previous {
			let gap = arrival.saturating_duration_since(previous_arrival);
			self.max_arrival_gap = self.max_arrival_gap.max(gap);
			for (count, threshold) in self.arrival_gaps.iter_mut().zip(ARRIVAL_GAP_THRESHOLDS) {
				if gap > threshold {
					*count += 1;
				}
			}
			let arrival_delta = gap.as_secs_f64() * f64::from(OUTPUT_SAMPLE_RATE);
			let timestamp_delta = f64::from(timestamp.wrapping_sub(previous_timestamp) as i32);
			let transit_change = (arrival_delta - timestamp_delta).abs();
			self.jitter += (transit_change - self.jitter) / 16.0;
			self.max_jitter = self.max_jitter.max(self.jitter);
		}
		self.last_arrival = Some((arrival, timestamp));
		previous.map(|(previous_arrival, _)| arrival.saturating_duration_since(previous_arrival))
	}
}

/// Owns the playback depth target: the worst arrival gap of the last
/// [`ARRIVAL_PEAK_WINDOW_SECS`] plus a margin, clamped, and bumped by every
/// speaker underrun (the bump ages out of the window like a gap would).
struct DepthTargetTracker {
	target:    DepthTarget,
	start:     Instant,
	/// Peak gap per second, indexed by second modulo the window.
	peaks:     [Duration; ARRIVAL_PEAK_WINDOW_SECS],
	second:    u64,
	underruns: u64,
}

impl DepthTargetTracker {
	/// Seed the window so the target starts at [`OUTPUT_DEPTH_INITIAL_MS`].
	fn new(target: DepthTarget, start: Instant) -> Self {
		let mut peaks = [Duration::ZERO; ARRIVAL_PEAK_WINDOW_SECS];
		peaks[0] = Duration::from_millis(OUTPUT_DEPTH_INITIAL_MS).saturating_sub(OUTPUT_DEPTH_MARGIN);
		let tracker = Self { target, start, peaks, second: 0, underruns: 0 };
		tracker.publish();
		tracker
	}

	fn observe(&mut self, at: Instant, gap: Option<Duration>, underruns: u64) {
		let second = at.saturating_duration_since(self.start).as_secs();
		if second.saturating_sub(self.second) >= ARRIVAL_PEAK_WINDOW_SECS as u64 {
			self.peaks = [Duration::ZERO; ARRIVAL_PEAK_WINDOW_SECS];
		} else {
			for expired in self.second + 1..=second {
				self.peaks[(expired % ARRIVAL_PEAK_WINDOW_SECS as u64) as usize] = Duration::ZERO;
			}
		}
		self.second = self.second.max(second);
		let mut peak = gap.unwrap_or_default();
		if underruns > self.underruns {
			let bump = OUTPUT_UNDERRUN_BUMP * (underruns - self.underruns) as u32;
			self.underruns = underruns;
			peak = peak.max(self.target_duration().saturating_sub(OUTPUT_DEPTH_MARGIN) + bump);
		}
		let bucket = &mut self.peaks[(self.second % ARRIVAL_PEAK_WINDOW_SECS as u64) as usize];
		*bucket = (*bucket).max(peak);
		self.publish();
	}

	fn target_duration(&self) -> Duration {
		Duration::from_secs_f64(self.target.get() as f64 / f64::from(OUTPUT_SAMPLE_RATE))
	}

	fn publish(&self) {
		let peak = self.peaks.iter().max().copied().unwrap_or_default();
		let target = (peak + OUTPUT_DEPTH_MARGIN).clamp(OUTPUT_DEPTH_MIN, OUTPUT_DEPTH_MAX);
		self
			.target
			.set((target.as_secs_f64() * f64::from(OUTPUT_SAMPLE_RATE)).round() as usize);
	}
}

/// Stats shared between the peer and its media tasks.
#[derive(Default)]
struct LiveStatsShared {
	receive:           Mutex<ReceiveStats>,
	mic_frames_sent:   AtomicU64,
	/// Published by the microphone thread.
	mic:               Mutex<MicStats>,
	/// Speaker state, retained past close for its underrun counters.
	playback:          OnceLock<Arc<PlaybackState>>,
	dump_dropped:      Arc<AtomicU64>,
	reference_dropped: Arc<AtomicU64>,
	/// Playback depth target, set by the decoder task.
	target:            DepthTarget,
}

struct LiveResources {
	peer:              Arc<dyn PeerConnection>,
	input_tx:          flume::Sender<InputCommand>,
	input_task:        JoinHandle<()>,
	data_channel_task: JoinHandle<()>,
	playback:          PlaybackStream,
	microphone:        CaptureStream,
	_input_mute:       InputMuteRegistration,
	mic_thread:        MicThread,
	dumps:             Vec<WavDump>,
}

/// Where decoded remote audio goes: the speaker, plus the optional dump.
struct OutputSink {
	playback: PlaybackWriter,
	dump:     Option<SampleTap>,
}

/// The WAV dumps of one call.
struct CallDumps {
	decoded:    SampleTap,
	rendered:   SampleTap,
	microphone: MicDumps,
	writers:    Vec<WavDump>,
}

impl CallDumps {
	fn create(dir: &Path, dropped: &Arc<AtomicU64>) -> VoiceResult<Self> {
		let fail = |error: std::io::Error| {
			format!("Failed to create the live audio dump in {}: {error}", dir.display())
		};
		std::fs::create_dir_all(dir).map_err(fail)?;
		let stamp = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.map_or(0, |elapsed| elapsed.as_millis());
		let mut writers = Vec::with_capacity(4);
		let mut create = |suffix: &str| {
			let (tap, writer) = WavDump::create(
				&dir.join(format!("{stamp}-{suffix}.wav")),
				OUTPUT_SAMPLE_RATE,
				Arc::clone(dropped),
			)
			.map_err(fail)?;
			writers.push(writer);
			Ok::<_, String>(tap)
		};
		let decoded = create("decoded")?;
		let rendered = create("rendered")?;
		let microphone = MicDumps {
			raw:       Some(create("mic-raw")?),
			processed: Some(create("mic-processed")?),
		};
		Ok(Self { decoded, rendered, microphone, writers })
	}
}

/// WebRTC live-conversation peer: microphone in, remote Opus to the speaker.
///
/// The peer owns the call's microphone, processed by [`AudioProcessing`]
/// against the speaker's echo. Owned as an `Arc` by the N-API
/// `LiveWebRtcPeer` wrapper and by hosts such as Tern.
pub struct LivePeerCore {
	callbacks:        LiveCallbacks,
	resources:        Mutex<Option<LiveResources>>,
	signal_tx:        watch::Sender<PeerSignal>,
	started:          AtomicBool,
	closing:          AtomicBool,
	mute:             MuteSwitch,
	failure_reported: AtomicBool,
	stats:            Arc<LiveStatsShared>,
	options:          LiveOptions,
}

impl LivePeerCore {
	/// Create an idle peer with its host callbacks registered.
	pub fn new(callbacks: LiveCallbacks, options: LiveOptions) -> Self {
		let (signal_tx, _) = watch::channel(PeerSignal::Connecting);
		Self {
			callbacks,
			resources: Mutex::new(None),
			signal_tx,
			started: AtomicBool::new(false),
			closing: AtomicBool::new(false),
			mute: MuteSwitch::new(),
			failure_reported: AtomicBool::new(false),
			stats: Arc::new(LiveStatsShared {
				target: DepthTarget::new(
					OUTPUT_SAMPLE_RATE as usize * OUTPUT_DEPTH_INITIAL_MS as usize / 1000,
				),
				..LiveStatsShared::default()
			}),
			options,
		}
	}

	/// Audio diagnostics for this call. Valid before start, during the call,
	/// and after close (counters then hold their final values).
	pub fn stats(&self) -> LiveAudioStats {
		let receive = *self.stats.receive.lock();
		let playback = self.stats.playback.get();
		let playback_stat = |read: fn(&PlaybackState) -> u64| playback.map_or(0, |state| read(state));
		let playback_underruns = playback_stat(PlaybackState::underruns);
		let playback_max_queued_samples = playback_stat(|state| state.max_queued_samples() as u64);
		let stretched_samples = playback_stat(PlaybackState::stretched_samples);
		let trimmed_samples = playback_stat(PlaybackState::trimmed_samples);
		let mic = *self.stats.mic.lock();
		let timestamp_units_per_ms = f64::from(OUTPUT_SAMPLE_RATE) / 1000.0;
		let average_bitrate_bps = if receive.decoded_samples == 0 {
			0.0
		} else {
			receive.decoded_bytes as f64 * 8.0 * f64::from(OUTPUT_SAMPLE_RATE)
				/ receive.decoded_samples as f64
		};
		LiveAudioStats {
			rtp_packets: receive.packets,
			payload_bytes: receive.payload_bytes,
			empty_payloads: receive.empty_payloads,
			late_packets: receive.late_packets,
			lost_frames: receive.lost_frames,
			plc_frames: receive.plc_frames,
			fec_frames: receive.fec_frames,
			decoded_samples: receive.decoded_samples,
			concealed_samples: receive.concealed_samples,
			average_bitrate_bps,
			jitter_ms: receive.jitter / timestamp_units_per_ms,
			max_jitter_ms: receive.max_jitter / timestamp_units_per_ms,
			max_arrival_gap_ms: receive.max_arrival_gap.as_secs_f64() * 1000.0,
			arrival_gaps_over_40ms: receive.arrival_gaps[0],
			arrival_gaps_over_60ms: receive.arrival_gaps[1],
			arrival_gaps_over_100ms: receive.arrival_gaps[2],
			playback_target_ms: self.stats.target.get() as f64 / timestamp_units_per_ms,
			silence_stretched_ms: stretched_samples as f64 / timestamp_units_per_ms,
			silence_dropped_ms: trimmed_samples as f64 / timestamp_units_per_ms,
			opus: receive.opus,
			playback_underruns,
			playback_max_queued_samples,
			mic_frames_sent: self.stats.mic_frames_sent.load(Ordering::Relaxed),
			mic_muted_frames: mic.muted_frames,
			mic_input_rms: mic.input_rms(),
			mic_processed_rms: mic.processed_rms(),
			echo_return_loss_enhancement_db: mic.echo_return_loss_enhancement_db,
			mic_discontinuities: mic.discontinuities,
			echo_reference_dropped_samples: self.stats.reference_dropped.load(Ordering::Relaxed),
			processing: self.options.processing,
			dump_dropped_samples: self.stats.dump_dropped.load(Ordering::Relaxed),
		}
	}

	/// Open the speaker and the microphone, start the native media peer, and
	/// return its SDP offer. Waits for the microphone, which the OS may hold
	/// behind a permission prompt; [`close`](Self::close) cancels that wait.
	///
	/// Fails when called twice, after close, or when a device, the codec,
	/// the peer, the track, or the data channel cannot be set up.
	pub async fn create_offer(self: &Arc<Self>) -> VoiceResult<String> {
		if self.started.swap(true, Ordering::AcqRel) {
			return Err("Native live WebRTC peer has already started".to_owned());
		}
		if self.closing.load(Ordering::Acquire) {
			return Err("Native live WebRTC peer is closed".to_owned());
		}

		// Open and await the microphone before starting speaker playback or
		// the peer. On macOS, AudioToolbox serializes every AudioQueue call
		// through one `AudioQueueXPC_Bridge` dispatch queue: while CoreAudio
		// holds input `AudioQueueStart` behind an unanswered microphone
		// permission prompt, starting (or stopping on cancel) a playback
		// AudioQueue synchronously blocks the tokio worker thread and prevents
		// `close()` from cancelling startup. Playback must exist before the
		// peer is built (`PeerEvents` holds its writer), so the open cannot
		// overlap peer setup either.
		let capture_dropped = Arc::new(AtomicU64::new(0));
		let opening = open_capture(
			PROCESSING_SAMPLE_RATE,
			CaptureOptions { device: self.options.input_device.clone() },
			{
				let core = Arc::downgrade(self);
				let dropped = Arc::clone(&capture_dropped);
				move || {
					Self::microphone_tap(&core, dropped)
						.map(|(tap, source)| (move |samples: &[f32]| tap.push(samples), source))
				}
			},
		);
		let (microphone, capture_source) = self.await_microphone(opening).await?;
		let input_mute = crate::input_mute::register({
			let core = Arc::downgrade(self);
			move |muted| {
				core
					.upgrade()
					.is_some_and(|core| core.handle_input_mute_gesture(muted))
			}
		});
		self.mute.sync_system();

		let dumps = self
			.options
			.audio_dump_dir
			.as_deref()
			.map(|dir| CallDumps::create(dir, &self.stats.dump_dropped))
			.transpose()?;
		let (decoded_dump, mut speaker_taps, mic_dumps, dump_writers) = match dumps {
			Some(dumps) => {
				(Some(dumps.decoded), vec![dumps.rendered], dumps.microphone, dumps.writers)
			},
			None => (None, Vec::new(), MicDumps::default(), Vec::new()),
		};
		let (reference_tap, reference_source) =
			sample_channel(Arc::clone(&self.stats.reference_dropped));
		speaker_taps.push(reference_tap);
		let playback = PlaybackStream::start_with(OUTPUT_SAMPLE_RATE, PlaybackOptions {
			reserve: JitterReserve::Target(self.stats.target.clone()),
			taps:    speaker_taps,
			device:  self.options.output_device.clone(),
		})?;
		let pipeline = MicPipeline::new(self.options.processing, self.mute.shared(), mic_dumps)?;
		let playback_tx = playback.writer()?;
		let _ = self.stats.playback.set(playback.state());
		let mut media_engine = MediaEngine::default();
		let codec = opus_codec();
		media_engine
			.register_codec(
				RTCRtpCodecParameters { rtp_codec: codec.clone(), payload_type: OPUS_PAYLOAD_TYPE },
				RtpCodecKind::Audio,
			)
			.map_err(|error| format!("Failed to register the live Opus codec: {error}"))?;
		let registry = register_default_interceptors(Registry::new(), &mut media_engine)
			.map_err(|error| format!("Failed to configure live WebRTC interceptors: {error}"))?;
		let (input_tx, input_rx) = flume::unbounded();
		let events = PeerEvents {
			core:     Arc::downgrade(self),
			input_tx: input_tx.clone(),
			output:   Mutex::new(Some(OutputSink { playback: playback_tx, dump: decoded_dump })),
			state:    Arc::new(Mutex::new(RTCPeerConnectionState::New)),
			stats:    Arc::clone(&self.stats),
		};
		let build = PeerConnectionBuilder::new()
			.with_media_engine(media_engine)
			.with_interceptor_registry(registry)
			.with_handler(Arc::new(events))
			.with_udp_addrs(UDP_BIND_ADDRS.to_vec())
			.build();
		let peer: Arc<dyn PeerConnection> = Arc::new(
			Box::pin(build)
				.await
				.map_err(|error| format!("Failed to create the live WebRTC peer: {error}"))?,
		);

		let ssrc = RandomState::new().hash_one(Instant::now()) as SSRC;
		let track = match TrackLocalStaticSample::new(
			Instant::now(),
			MediaStreamTrack::new(
				TRACK_STREAM_ID.to_owned(),
				TRACK_ID.to_owned(),
				TRACK_ID.to_owned(),
				RtpCodecKind::Audio,
				vec![RTCRtpEncodingParameters {
					rtp_coding_parameters: RTCRtpCodingParameters {
						ssrc: Some(ssrc),
						..Default::default()
					},
					active: true,
					codec,
					..Default::default()
				}],
			),
		) {
			Ok(track) => Arc::new(track),
			Err(error) => {
				let _ = peer.close().await;
				return Err(format!("Failed to create the live audio track: {error}"));
			},
		};
		let sender = match peer
			.add_track(Arc::clone(&track) as Arc<dyn TrackLocal>)
			.await
		{
			Ok(sender) => sender,
			Err(error) => {
				let _ = peer.close().await;
				return Err(format!("Failed to add the live audio track: {error}"));
			},
		};

		let data_channel = match peer.create_data_channel(DATA_CHANNEL_LABEL, None).await {
			Ok(channel) => channel,
			Err(error) => {
				let _ = peer.close().await;
				return Err(format!("Failed to create the live data channel: {error}"));
			},
		};

		let offer = match peer.create_offer(None).await {
			Ok(offer) => offer,
			Err(error) => {
				let _ = peer.close().await;
				return Err(format!("Failed to create the live SDP offer: {error}"));
			},
		};
		let sdp = offer.sdp.clone();
		if let Err(error) = peer.set_local_description(offer).await {
			let _ = peer.close().await;
			return Err(format!("Failed to install the live SDP offer: {error}"));
		}
		let (packet_tx, packet_rx) = flume::unbounded();
		let worker = MicWorker {
			pipeline,
			capture: capture_source,
			capture_dropped,
			reference: reference_source,
			delay_ms: (playback.device_latency_ms() + microphone.device_latency_ms()) as i32,
			sink: PeerMicSink {
				packets: packet_tx,
				core:    Arc::downgrade(self),
				stats:   Arc::clone(&self.stats),
			},
		};
		let mut resources_slot = self.resources.lock();
		if self.closing.load(Ordering::Acquire) {
			drop(resources_slot);
			let _ = peer.close().await;
			return Err("Native live WebRTC peer was closed while starting".to_owned());
		}
		let mic_thread = match worker.spawn() {
			Ok(thread) => thread,
			Err(error) => {
				drop(resources_slot);
				let _ = peer.close().await;
				return Err(error);
			},
		};

		let input_task = tokio::spawn(run_input_audio(
			track,
			ssrc,
			sender,
			input_rx,
			packet_rx,
			Arc::downgrade(self),
			Arc::clone(&self.stats),
		));
		let data_channel_task = tokio::spawn(run_data_channel(data_channel, Arc::downgrade(self)));
		let resources = LiveResources {
			peer,
			input_tx,
			input_task,
			data_channel_task,
			playback,
			microphone,
			_input_mute: input_mute,
			mic_thread,
			dumps: dump_writers,
		};
		*resources_slot = Some(resources);
		Ok(sdp)
	}

	/// The capture tap for a queued microphone open, or `None` once the peer
	/// is closing. Runs on the opener thread: `close()` sets `closing` before
	/// the waiting `create_offer` drops its receiver, so checking it here keeps
	/// an open that reaches the opener in that window from starting capture.
	fn microphone_tap(
		core: &Weak<Self>,
		dropped: Arc<AtomicU64>,
	) -> Option<(SampleTap, SampleSource)> {
		core
			.upgrade()
			.filter(|core| !core.closing.load(Ordering::Acquire))
			.map(|_| sample_channel(dropped))
	}

	/// Wait for the microphone to open, giving up when the peer closes.
	async fn await_microphone(
		&self,
		opening: oneshot::Receiver<VoiceResult<(CaptureStream, SampleSource)>>,
	) -> VoiceResult<(CaptureStream, SampleSource)> {
		let mut signal_rx = self.signal_tx.subscribe();
		let closed = async {
			while !matches!(*signal_rx.borrow_and_update(), PeerSignal::Closed) {
				if signal_rx.changed().await.is_err() {
					break;
				}
			}
		};
		tokio::select! {
			biased;
			() = closed => Err("Native live WebRTC peer was closed while opening the microphone".to_owned()),
			opened = opening => {
				opened.map_err(|_| "The live microphone opener stopped".to_owned())?
			},
		}
	}

	/// Apply the remote SDP answer returned by Codex signaling.
	pub async fn accept_answer(&self, sdp: String) -> VoiceResult<()> {
		let peer = self
			.resources
			.lock()
			.as_ref()
			.map(|resources| Arc::clone(&resources.peer))
			.ok_or_else(|| "Native live WebRTC peer has not started".to_owned())?;
		let answer = RTCSessionDescription::answer(sdp)
			.map_err(|error| format!("Codex returned an invalid live SDP answer: {error}"))?;
		peer
			.set_remote_description(answer)
			.await
			.map_err(|error| format!("Failed to install the live SDP answer: {error}"))
	}

	/// Wait until the `oai-events` data channel is open, failing on peer
	/// failure, close, or timeout.
	pub async fn wait_for_open(&self, timeout_ms: u32) -> VoiceResult<()> {
		let mut signal_rx = self.signal_tx.subscribe();
		let wait = async {
			loop {
				let signal = signal_rx.borrow().clone();
				match signal {
					PeerSignal::Open => return Ok(()),
					PeerSignal::Failed(message) => return Err(message),
					PeerSignal::Closed => {
						return Err("Native live WebRTC peer closed before opening".to_owned());
					},
					PeerSignal::Connecting => {},
				}
				signal_rx
					.changed()
					.await
					.map_err(|_| "Native live WebRTC peer stopped before opening".to_owned())?;
			}
		};
		tokio::time::timeout(Duration::from_millis(u64::from(timeout_ms)), wait)
			.await
			.map_err(|_| "Timed out waiting for the live data channel to open".to_owned())?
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

	/// Whether close has begun; lets the adapter's `Drop` skip spawning a
	/// redundant close task.
	pub fn is_closing(&self) -> bool {
		self.closing.load(Ordering::Acquire)
	}

	fn report_event(&self, payload: String) {
		(self.callbacks.event)(payload);
	}

	fn report_levels(&self, input: f64, output: f64) {
		(self.callbacks.levels)(input.clamp(0.0, 1.0), output.clamp(0.0, 1.0));
	}

	fn mark_open(&self) {
		if !self.closing.load(Ordering::Acquire) {
			self.signal_tx.send_replace(PeerSignal::Open);
		}
	}

	fn report_failure(&self, message: String) {
		if self.closing.load(Ordering::Acquire) || self.failure_reported.swap(true, Ordering::AcqRel)
		{
			return;
		}
		self
			.signal_tx
			.send_replace(PeerSignal::Failed(message.clone()));
		(self.callbacks.failure)(message);
	}

	/// Close media, the data channel, the peer connection, and speaker
	/// playback. Concurrent calls wait for the first closer to finish.
	pub async fn close(&self) {
		if self.closing.swap(true, Ordering::AcqRel) {
			let mut signal_rx = self.signal_tx.subscribe();
			while !matches!(*signal_rx.borrow(), PeerSignal::Closed) {
				if signal_rx.changed().await.is_err() {
					break;
				}
			}
			return;
		}

		let resources = self.resources.lock().take();
		if let Some(mut resources) = resources {
			let _ = resources.input_tx.send(InputCommand::Close);
			let _ = resources.peer.close().await;
			let _ = resources.microphone.stop();
			let _ = resources.playback.stop();
			resources.mic_thread.stop().await;
			let dumps = std::mem::take(&mut resources.dumps);
			if !dumps.is_empty() {
				let finish =
					tokio::task::spawn_blocking(move || dumps.into_iter().for_each(WavDump::finish));
				let _ = tokio::time::timeout(CLOSE_TASK_TIMEOUT, finish).await;
			}
			let _ = tokio::time::timeout(CLOSE_TASK_TIMEOUT, resources.input_task).await;
			resources.data_channel_task.abort();
			let _ = resources.data_channel_task.await;
		}
		self.signal_tx.send_replace(PeerSignal::Closed);
	}
}

/// Queues the peer's microphone packets for [`run_input_audio`] and reports
/// the rest to its [`LivePeerCore`].
struct PeerMicSink {
	packets: flume::Sender<Bytes>,
	core:    Weak<LivePeerCore>,
	stats:   Arc<LiveStatsShared>,
}

impl MicSink for PeerMicSink {
	fn packet(&self, packet: &[u8]) {
		let _ = self.packets.send(Bytes::copy_from_slice(packet));
	}

	fn levels(&self, input: f64, output: f64) {
		if let Some(core) = self.core.upgrade() {
			core.report_levels(input, output);
		}
	}

	fn stats(&self, stats: MicStats) {
		*self.stats.mic.lock() = stats;
	}

	fn failed(&self, error: String) {
		if let Some(core) = self.core.upgrade() {
			core.report_failure(error);
		}
	}

	/// The peer stays up without a microphone, still playing the remote side.
	fn ended(&self) {}
}

fn opus_codec() -> RTCRtpCodec {
	RTCRtpCodec {
		mime_type:     MIME_TYPE_OPUS.to_owned(),
		clock_rate:    OUTPUT_SAMPLE_RATE,
		channels:      OPUS_CHANNELS,
		sdp_fmtp_line: "minptime=10;useinbandfec=1".to_owned(),
		rtcp_feedback: Vec::new(),
	}
}

/// Peer-connection events. Handlers run on the webrtc driver task, so they
/// must neither block nor await the peer; longer work is spawned.
struct PeerEvents {
	core:     Weak<LivePeerCore>,
	input_tx: flume::Sender<InputCommand>,
	/// Taken by the first remote audio track.
	output:   Mutex<Option<OutputSink>>,
	/// Latest connection state, re-checked after the disconnect grace period.
	state:    Arc<Mutex<RTCPeerConnectionState>>,
	stats:    Arc<LiveStatsShared>,
}

#[async_trait::async_trait]
impl PeerConnectionEventHandler for PeerEvents {
	async fn on_connection_state_change(&self, state: RTCPeerConnectionState) {
		*self.state.lock() = state;
		let Some(core) = self.core.upgrade() else {
			return;
		};
		match state {
			RTCPeerConnectionState::Connected => {
				let _ = self.input_tx.send(InputCommand::Connected);
			},
			RTCPeerConnectionState::Failed => {
				core.report_failure("Live WebRTC peer connection failed".to_owned());
			},
			RTCPeerConnectionState::Closed if !core.closing.load(Ordering::Acquire) => {
				core.report_failure("Live WebRTC peer connection closed unexpectedly".to_owned());
			},
			RTCPeerConnectionState::Disconnected => {
				let state = Arc::clone(&self.state);
				let core = self.core.clone();
				tokio::spawn(async move {
					tokio::time::sleep(DISCONNECT_GRACE).await;
					if *state.lock() == RTCPeerConnectionState::Disconnected
						&& let Some(core) = core.upgrade()
					{
						core.report_failure("Live WebRTC peer connection disconnected".to_owned());
					}
				});
			},
			_ => {},
		}
	}

	async fn on_track(&self, track: Arc<dyn TrackRemote>) {
		if track.kind().await != RtpCodecKind::Audio {
			return;
		}
		let Some(output) = self.output.lock().take() else {
			if let Some(core) = self.core.upgrade() {
				core.report_failure("Codex live returned more than one remote audio track".to_owned());
			}
			return;
		};
		tokio::spawn(receive_output_audio(track, output, self.core.clone(), Arc::clone(&self.stats)));
	}
}

async fn run_data_channel(data_channel: Arc<dyn DataChannel>, core: Weak<LivePeerCore>) {
	while let Some(event) = data_channel.poll().await {
		let Some(core) = core.upgrade() else {
			return;
		};
		match event {
			DataChannelEvent::OnOpen => core.mark_open(),
			DataChannelEvent::OnMessage(message) => {
				if message.is_string
					&& let Ok(payload) = String::from_utf8(message.data.into())
				{
					core.report_event(payload);
				}
			},
			DataChannelEvent::OnError => {
				core.report_failure("Live data channel failed".to_owned());
			},
			DataChannelEvent::OnClose => break,
			_ => {},
		}
	}
	if let Some(core) = core.upgrade() {
		core.report_failure("Live data channel closed unexpectedly".to_owned());
	}
}

/// Forward encoded microphone packets to the peer once it connects; packets
/// before that are dropped.
async fn run_input_audio(
	track: Arc<TrackLocalStaticSample>,
	ssrc: SSRC,
	sender: Arc<dyn RtpSender>,
	commands: flume::Receiver<InputCommand>,
	packets: flume::Receiver<Bytes>,
	core: Weak<LivePeerCore>,
	stats: Arc<LiveStatsShared>,
) {
	let mut payload_type = None;
	loop {
		tokio::select! {
			biased;
			command = commands.recv_async() => match command {
				Ok(InputCommand::Connected) => {
					if payload_type.is_some() {
						continue;
					}
					match negotiated_payload_type(sender.as_ref()).await {
						Ok(negotiated) => payload_type = Some(negotiated),
						Err(error) => {
							if let Some(core) = core.upgrade() {
								core.report_failure(error);
							}
							return;
						},
					}
				},
				Ok(InputCommand::Close) | Err(_) => return,
			},
			packet = packets.recv_async() => {
				let Ok(packet) = packet else {
					return;
				};
				let Some(payload_type) = payload_type else {
					continue;
				};
				let sample = Sample {
					data: packet,
					duration: MIC_PACKET_DURATION,
					..Sample::new(Instant::now())
				};
				if let Err(error) = track.write_sample(ssrc, payload_type, &sample, &[]).await {
					if let Some(core) = core.upgrade() {
						core.report_failure(format!("Failed to send live microphone audio: {error}"));
					}
					return;
				}
				stats.mic_frames_sent.fetch_add(1, Ordering::Relaxed);
			},
		}
	}
}

/// The payload type the answer assigned to Opus on the microphone sender.
async fn negotiated_payload_type(sender: &dyn RtpSender) -> VoiceResult<PayloadType> {
	sender
		.get_parameters()
		.await
		.map_err(|error| format!("Failed to read the negotiated live audio codec: {error}"))?
		.rtp_parameters
		.codecs
		.iter()
		.find(|codec| {
			codec
				.rtp_codec
				.mime_type
				.eq_ignore_ascii_case(MIME_TYPE_OPUS)
		})
		.map(|codec| codec.payload_type)
		.ok_or_else(|| "Codex live did not negotiate Opus for microphone audio".to_owned())
}

async fn receive_output_audio(
	track: Arc<dyn TrackRemote>,
	output: OutputSink,
	core: Weak<LivePeerCore>,
	stats: Arc<LiveStatsShared>,
) {
	let ssrc = track.ssrcs().await.first().copied();
	let codec = match ssrc {
		Some(ssrc) => track.codec(ssrc).await,
		None => None,
	};
	let mime_type = codec.map_or_else(String::new, |codec| codec.mime_type);
	if !mime_type.eq_ignore_ascii_case(MIME_TYPE_OPUS) {
		if let Some(core) = core.upgrade() {
			core.report_failure(format!("Codex live negotiated unsupported audio codec {mime_type}"));
		}
		return;
	}
	let mut decoder = match OutputDecoder::new() {
		Ok(decoder) => decoder,
		Err(error) => {
			if let Some(core) = core.upgrade() {
				core.report_failure(format!("Failed to initialize the live Opus decoder: {error}"));
			}
			return;
		},
	};
	let mut depth = DepthTargetTracker::new(stats.target.clone(), Instant::now());

	loop {
		let packet = match track.poll().await {
			Some(TrackRemoteEvent::OnRtpPacket(packet)) => packet,
			Some(TrackRemoteEvent::OnError) => {
				if let Some(core) = core.upgrade() {
					core.report_failure("Live remote audio track failed".to_owned());
				}
				return;
			},
			Some(TrackRemoteEvent::OnEnded) | None => {
				if let Some(core) = core.upgrade() {
					core.report_failure("Live remote audio track ended".to_owned());
				}
				return;
			},
			Some(_) => continue,
		};
		let arrival = Instant::now();
		let gap = decoder
			.stats
			.observe_arrival(packet.header.timestamp, arrival);
		let underruns = stats.playback.get().map_or(0, |state| state.underruns());
		depth.observe(arrival, gap, underruns);
		let decoded = decoder.push(packet.header.sequence_number, &packet.payload, |samples| {
			if let Some(dump) = &output.dump {
				dump.push(samples);
			}
			write_output(&output.playback, samples, &core)
		});
		*stats.receive.lock() = decoder.stats;
		match decoded {
			Ok(true) => {},
			Ok(false) => return,
			Err(error) => {
				if let Some(core) = core.upgrade() {
					core.report_failure(error);
				}
				return;
			},
		}
	}
}

/// Opus decode state for the remote track: conceals sequence gaps, drops
/// late or duplicate packets, skips padding-only packets, and emits PCM in
/// playback order.
struct OutputDecoder {
	decoder:           Decoder,
	decoded:           Box<[f32]>,
	expected_sequence: Option<u16>,
	stats:             ReceiveStats,
}

impl OutputDecoder {
	fn new() -> Result<Self, opus::Error> {
		Ok(Self {
			decoder:           Decoder::new(OUTPUT_SAMPLE_RATE, Channels::Mono)?,
			decoded:           vec![0.0; MAX_DECODED_OPUS_SAMPLES].into_boxed_slice(),
			expected_sequence: None,
			stats:             ReceiveStats::default(),
		})
	}

	/// Decode one RTP payload after concealing frames lost since the
	/// previous packet (PLC, then the payload's in-band FEC for the frame
	/// just before it). Returns `Ok(false)` once `emit` asks to stop.
	///
	/// # Errors
	/// The payload itself fails to decode.
	fn push(
		&mut self,
		sequence: u16,
		payload: &[u8],
		mut emit: impl FnMut(&[f32]) -> bool,
	) -> VoiceResult<bool> {
		self.stats.packets += 1;
		self.stats.payload_bytes += payload.len() as u64;
		let gap = self
			.expected_sequence
			.map_or(0, |expected| sequence.wrapping_sub(expected));
		if gap >= u16::MAX / 2 {
			self.stats.late_packets += 1;
			return Ok(true);
		}
		self.expected_sequence = Some(sequence.wrapping_add(1));
		let Some(&toc) = payload.first() else {
			// Padding-only packet: it consumes its sequence number but carries
			// no audio. libopus would treat an empty payload as a loss and
			// synthesize a whole decode buffer of concealment.
			self.stats.empty_payloads += 1;
			return Ok(gap == 0 || self.conceal(gap, None, &mut emit));
		};
		if gap > 0 && !self.conceal(gap, Some(payload), &mut emit) {
			return Ok(false);
		}
		let samples = self
			.decoder
			.decode_float(payload, &mut self.decoded, false)
			.map_err(|error| format!("Failed to decode live speaker audio: {error}"))?;
		self.stats.opus.observe(toc);
		self.stats.decoded_bytes += payload.len() as u64;
		self.stats.decoded_samples += samples as u64;
		Ok(emit(&self.decoded[..samples]))
	}

	/// Conceal `gap` lost frames (at most five): PLC for each, except that
	/// the last is recovered from `next`'s in-band FEC when a payload
	/// follows. Returns `false` once `emit` asks to stop.
	fn conceal(
		&mut self,
		gap: u16,
		next: Option<&[u8]>,
		emit: &mut impl FnMut(&[f32]) -> bool,
	) -> bool {
		self.stats.lost_frames += u64::from(gap);
		// libopus synthesizes exactly the requested size for PLC and FEC, so
		// it must match the lost audio: assume the next packet's duration.
		let frame = next
			.and_then(|payload| self.decoder.get_nb_samples(payload).ok())
			.filter(|&samples| samples > 0 && samples <= MAX_DECODED_OPUS_SAMPLES)
			.unwrap_or(OUTPUT_FRAME_SAMPLES);
		let concealed = gap.min(5);
		let plc_frames = if next.is_some() {
			concealed - 1
		} else {
			concealed
		};
		for _ in 0..plc_frames {
			if let Ok(samples) = self
				.decoder
				.decode_float(&[], &mut self.decoded[..frame], false)
			{
				self.stats.plc_frames += 1;
				self.stats.concealed_samples += samples as u64;
				if !emit(&self.decoded[..samples]) {
					return false;
				}
			}
		}
		if let Some(payload) = next
			&& let Ok(samples) = self
				.decoder
				.decode_float(payload, &mut self.decoded[..frame], true)
		{
			self.stats.fec_frames += 1;
			self.stats.concealed_samples += samples as u64;
			if !emit(&self.decoded[..samples]) {
				return false;
			}
		}
		true
	}
}

fn write_output(playback_tx: &PlaybackWriter, samples: &[f32], core: &Weak<LivePeerCore>) -> bool {
	match playback_tx.write(samples) {
		Ok(()) => true,
		Err(error) => {
			if let Some(core) = core.upgrade()
				&& !core.closing.load(Ordering::Acquire)
			{
				core.report_failure(format!("Live speaker playback failed: {error}"));
			}
			false
		},
	}
}

#[cfg(test)]
mod tests {
	use opus::{Application, Encoder};

	use super::*;

	/// Regression guard for #17114: each lost 20 ms frame must be concealed
	/// with 20 ms of audio, not the whole 120 ms decode buffer.
	#[test]
	fn lost_packets_are_concealed_with_their_own_duration() {
		let speech: Vec<f32> = (0..OUTPUT_FRAME_SAMPLES)
			.map(|sample| (sample as f32 * 0.05).sin() * 0.3)
			.collect();
		// FEC alone recovers one loss; a longer gap adds PLC frames before it.
		for lost in [&[5u16][..], &[3, 4, 5]] {
			let mut encoder = Encoder::new(OUTPUT_SAMPLE_RATE, Channels::Mono, Application::Voip)
				.expect("Opus encoder initializes");
			encoder.set_inband_fec(true).expect("FEC enables");
			encoder.set_packet_loss_perc(10).expect("loss hint applies");
			let mut decoder = OutputDecoder::new().expect("Opus decoder initializes");
			let mut played = 0;
			for sequence in 0..10u16 {
				let mut packet = [0; MAX_ENCODED_OPUS_BYTES];
				let length = encoder
					.encode_float(&speech, &mut packet)
					.expect("frame encodes");
				if lost.contains(&sequence) {
					continue;
				}
				let decoded = decoder.push(sequence, &packet[..length], |samples| {
					played += samples.len();
					true
				});
				assert_eq!(decoded, Ok(true));
			}
			assert_eq!(played, 10 * OUTPUT_FRAME_SAMPLES, "lost {lost:?}");
		}
	}

	/// A padding-only RTP packet must neither reach libopus (an empty payload
	/// decodes as 120 ms of concealment) nor leave a sequence gap behind.
	#[test]
	fn empty_payload_packets_add_no_audio() {
		let speech: Vec<f32> = (0..OUTPUT_FRAME_SAMPLES)
			.map(|sample| (sample as f32 * 0.05).sin() * 0.3)
			.collect();
		let mut encoder = Encoder::new(OUTPUT_SAMPLE_RATE, Channels::Mono, Application::Voip)
			.expect("Opus encoder initializes");
		let mut decoder = OutputDecoder::new().expect("Opus decoder initializes");
		let mut played = 0;
		for (sequence, empty) in [(0u16, false), (1, true), (2, false)] {
			let mut packet = [0; MAX_ENCODED_OPUS_BYTES];
			let length = if empty {
				0
			} else {
				encoder
					.encode_float(&speech, &mut packet)
					.expect("frame encodes")
			};
			let decoded = decoder.push(sequence, &packet[..length], |samples| {
				played += samples.len();
				true
			});
			assert_eq!(decoded, Ok(true));
		}
		assert_eq!(played, 2 * OUTPUT_FRAME_SAMPLES);
		assert_eq!(decoder.stats.empty_payloads, 1);
		assert_eq!(decoder.stats.lost_frames, 0);
	}

	/// A queued live open that reaches the opener after `close()` must not
	/// build a capture tap, even while `create_offer` still holds its receiver.
	#[tokio::test]
	async fn closed_peer_builds_no_microphone_tap() {
		let peer = idle_peer();
		let core = Arc::downgrade(&peer);
		assert!(LivePeerCore::microphone_tap(&core, Arc::default()).is_some());
		peer.close().await;
		assert!(LivePeerCore::microphone_tap(&core, Arc::default()).is_none());
		drop(peer);
		assert!(LivePeerCore::microphone_tap(&core, Arc::default()).is_none());
	}

	/// While the OS holds a microphone open (here: the shared opener is busy),
	/// `close()` must cancel `create_offer()` before speaker playback starts;
	/// on macOS starting playback then would block on the held `AudioQueue`.
	#[tokio::test]
	async fn close_cancels_create_offer_before_playback() {
		use std::{
			future::Future,
			pin::pin,
			sync::mpsc,
			task::{Context, Waker},
		};

		// Hold the opener thread until `release` drops (also on panic).
		let (release, held) = mpsc::channel::<()>();
		let (entered_tx, entered) = mpsc::channel();
		let _blocker = open_capture(PROCESSING_SAMPLE_RATE, CaptureOptions::default(), move || {
			let _ = entered_tx.send(());
			let _ = held.recv();
			None::<(fn(&[f32]), ())>
		});
		entered
			.recv_timeout(Duration::from_secs(5))
			.expect("the opener runs the blocking job");

		let peer = idle_peer();
		let mut offer = pin!(peer.create_offer());
		let mut cx = Context::from_waker(Waker::noop());
		assert!(
			offer.as_mut().poll(&mut cx).is_pending(),
			"create_offer waits for the held microphone open"
		);
		peer.close().await;
		let result = tokio::time::timeout(Duration::from_secs(1), offer)
			.await
			.expect("create_offer returns promptly on close");
		drop(release);
		assert_eq!(
			result.err().as_deref(),
			Some("Native live WebRTC peer was closed while opening the microphone")
		);
		assert!(peer.stats.playback.get().is_none(), "playback must not start before the microphone");
	}

	#[test]
	fn hardware_mute_gestures_sync_state_and_dedupe() {
		let changes = Arc::new(Mutex::new(Vec::new()));
		let seen = Arc::clone(&changes);
		let peer = Arc::new(LivePeerCore::new(
			LiveCallbacks {
				event:        Box::new(|_| {}),
				levels:       Box::new(|_, _| {}),
				failure:      Box::new(|_| {}),
				mute_changed: Box::new(move |muted| seen.lock().push(muted)),
			},
			LiveOptions::default(),
		));

		assert!(peer.handle_input_mute_gesture(true));
		assert!(peer.handle_input_mute_gesture(true));
		assert!(peer.mute.shared().load(Ordering::Acquire));
		assert_eq!(*changes.lock(), vec![true], "duplicate gesture is one change");

		assert!(peer.handle_input_mute_gesture(false));
		assert!(peer.handle_input_mute_gesture(false));
		assert!(!peer.mute.shared().load(Ordering::Acquire));
		assert_eq!(*changes.lock(), vec![true, false]);

		peer.set_muted(true);
		assert!(peer.mute.shared().load(Ordering::Acquire));
		assert!(peer.handle_input_mute_gesture(true));
		assert_eq!(*changes.lock(), vec![true, false], "OMP-owned mute emits no event");
	}

	fn idle_peer() -> Arc<LivePeerCore> {
		Arc::new(LivePeerCore::new(
			LiveCallbacks {
				event:        Box::new(|_| {}),
				levels:       Box::new(|_, _| {}),
				failure:      Box::new(|_| {}),
				mute_changed: Box::new(|_| {}),
			},
			LiveOptions::default(),
		))
	}

	/// `close()` must cancel a microphone open held by the OS without waiting
	/// for the opener to reply, and cancellation must win even when both are
	/// already ready.
	#[tokio::test]
	async fn close_cancels_pending_microphone_open() {
		use std::{
			future::Future,
			pin::pin,
			task::{Context, Waker},
		};

		let peer = idle_peer();
		let (_tx, rx) = oneshot::channel();
		let mut wait = pin!(peer.await_microphone(rx));
		let mut cx = Context::from_waker(Waker::noop());
		assert!(
			wait.as_mut().poll(&mut cx).is_pending(),
			"await_microphone must stay pending until the opener replies or close() runs"
		);
		peer.close().await;
		let result = tokio::time::timeout(Duration::from_secs(1), wait)
			.await
			.expect("await_microphone returns promptly on close");
		assert_eq!(
			result.err().as_deref(),
			Some("Native live WebRTC peer was closed while opening the microphone")
		);

		let closed_peer = idle_peer();
		closed_peer.close().await;
		let (tx, rx) = oneshot::channel();
		let _ = tx.send(Err("should lose to close".to_owned()));
		let result = closed_peer.await_microphone(rx).await;
		assert_eq!(
			result.err().as_deref(),
			Some("Native live WebRTC peer was closed while opening the microphone")
		);
	}
}
