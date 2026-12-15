//! N-API bindings for the Codex live WebRTC peer.
//!
//! The TypeScript host owns authenticated signaling and the sideband protocol;
//! the realtime peer, Opus media, and speaker playback live in
//! `omp_voice::live`. This class adapts its callbacks to non-blocking
//! threadsafe functions and its PCM input to `Float32Array`.

use std::{path::PathBuf, sync::Arc};

use napi::{
	bindgen_prelude::{Float32Array, Result},
	threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode, UnknownReturnValue},
};
use napi_derive::napi;
use omp_voice::live::{
	DEFAULT_OPEN_TIMEOUT_MS, LiveCallbacks, LiveOptions, LivePeerCore, OpusTocStats,
};

type StringCallback = ThreadsafeFunction<String, UnknownReturnValue>;
type LevelCallback = ThreadsafeFunction<f64, UnknownReturnValue>;

/// Optional `LiveWebRtcPeer` behavior.
#[napi(object)]
pub struct LiveWebRtcPeerOptions {
	/// Directory for per-call diagnostic WAV dumps, created if missing; unset
	/// disables dumping. Each call writes `<unix-ms>-decoded.wav` (exactly
	/// what the Opus decoder emitted) and `<unix-ms>-rendered.wav` (exactly
	/// what the speaker received, inserted silence and fades included), both
	/// 16-bit mono 48 kHz, finalized on close.
	pub audio_dump_dir:   Option<String>,
	/// Speaker id from `listAudioDevices().outputs`; unset plays to the
	/// system default. An unknown id fails `createOffer` with an error naming
	/// it.
	pub output_device_id: Option<String>,
}

/// Remote Opus packets per coding mode (RFC 6716 §3.1 TOC config).
#[napi(object)]
pub struct LiveOpusModeHistogram {
	/// SILK-only packets (configs 0–11, speech-optimized, up to wideband).
	pub silk:   f64,
	/// Hybrid SILK+CELT packets (configs 12–15).
	pub hybrid: f64,
	/// CELT-only packets (configs 16–31).
	pub celt:   f64,
}

/// Remote Opus packets per coded audio bandwidth.
#[napi(object)]
pub struct LiveOpusBandwidthHistogram {
	/// Narrowband, 4 kHz audio bandwidth (8 kHz sampling).
	pub narrowband:     f64,
	/// Medium-band, 6 kHz (12 kHz sampling).
	pub mediumband:     f64,
	/// Wideband, 8 kHz (16 kHz sampling).
	pub wideband:       f64,
	/// Super-wideband, 12 kHz (24 kHz sampling).
	pub super_wideband: f64,
	/// Fullband, 20 kHz (48 kHz sampling).
	pub fullband:       f64,
}

/// Remote Opus packets per TOC frame duration.
#[napi(object)]
pub struct LiveOpusFrameDurationHistogram {
	/// 2.5 ms frames.
	#[napi(js_name = "ms2_5")]
	pub ms2_5: f64,
	/// 5 ms frames.
	pub ms5:   f64,
	/// 10 ms frames.
	pub ms10:  f64,
	/// 20 ms frames.
	pub ms20:  f64,
	/// 40 ms frames.
	pub ms40:  f64,
	/// 60 ms frames.
	pub ms60:  f64,
}

/// Per-call audio diagnostics for a [`LiveWebRtcPeer`].
///
/// Every counter starts at zero and keeps its final value after close.
/// "Remote" means audio from the peer to the speaker; "mic" means audio sent
/// to the peer.
#[napi(object)]
pub struct LiveAudioStats {
	/// Remote RTP packets received, dropped ones included.
	pub rtp_packets:                 f64,
	/// Remote payload bytes across every received packet.
	pub payload_bytes:               f64,
	/// Remote padding-only packets (empty payload) skipped without decoding.
	pub empty_payloads:              f64,
	/// Remote packets dropped as late or duplicate.
	pub late_packets:                f64,
	/// Remote frames missing from RTP sequence gaps (packet loss).
	pub lost_frames:                 f64,
	/// Remote frames synthesized by Opus packet-loss concealment.
	pub plc_frames:                  f64,
	/// Remote lost frames recovered from the next packet's in-band FEC.
	pub fec_frames:                  f64,
	/// 48 kHz samples decoded from received remote payloads.
	pub decoded_samples:             f64,
	/// 48 kHz samples synthesized by PLC or recovered by FEC.
	pub concealed_samples:           f64,
	/// Remote Opus bitrate in bits/s: decoded payload bytes over decoded
	/// duration. Zero before the first decoded packet.
	pub average_bitrate_bps:         f64,
	/// Current RFC 3550 §6.4.1 interarrival jitter estimate, in ms.
	pub jitter_ms:                   f64,
	/// Highest interarrival jitter estimate during the call, in ms.
	pub max_jitter_ms:               f64,
	/// Largest wall-clock gap between consecutive remote RTP arrivals, in ms.
	pub max_arrival_gap_ms:          f64,
	/// Consecutive remote RTP arrivals more than 40 ms apart.
	pub arrival_gaps_over_40_ms:     f64,
	/// Consecutive remote RTP arrivals more than 60 ms apart.
	pub arrival_gaps_over_60_ms:     f64,
	/// Consecutive remote RTP arrivals more than 100 ms apart.
	pub arrival_gaps_over_100_ms:    f64,
	/// Decoded remote packets per Opus coding mode.
	pub opus_modes:                  LiveOpusModeHistogram,
	/// Decoded remote packets per Opus audio bandwidth.
	pub opus_bandwidths:             LiveOpusBandwidthHistogram,
	/// Decoded remote packets per Opus frame duration.
	pub opus_frame_durations:        LiveOpusFrameDurationHistogram,
	/// Decoded remote packets with the Opus stereo flag set.
	pub opus_stereo_packets:         f64,
	/// Times the speaker ran out of queued audio mid-waveform while the
	/// stream stayed open. The server streams RTP continuously, silence
	/// included, so each is a starvation gap: a 5 ms fade, then silence until
	/// the jitter reserve refills.
	pub playback_underruns:          f64,
	/// Peak 48 kHz samples queued ahead of the speaker.
	pub playback_max_queued_samples: f64,
	/// Playback depth target in ms, also the rebuffer level after an
	/// underrun: the worst remote arrival gap of the last 30 s plus 30 ms,
	/// clamped to 80–300 ms (100 ms at start), +40 ms per underrun until it
	/// ages out. Current during the call, final after close.
	pub playback_target_ms:          f64,
	/// Silence inserted inside speech pauses to grow the queue to the
	/// target, in ms. Speech is never stretched.
	pub silence_stretched_ms:        f64,
	/// Queued pause audio skipped once the queue exceeded the target by
	/// 80 ms, in ms. Speech is never dropped.
	pub silence_dropped_ms:          f64,
	/// 20 ms microphone frames sent to the peer.
	pub mic_frames_sent:             f64,
	/// Sent unmuted frames that were pure silence because no captured audio
	/// was pending.
	pub mic_silent_frames:           f64,
	/// Sent unmuted frames padded with silence because less than 20 ms of
	/// captured audio was pending.
	pub mic_partial_frames:          f64,
	/// Sent frames silenced by mute.
	pub mic_muted_frames:            f64,
	/// Samples missing from the audio dump (writer behind or failed); zero
	/// when dumping is off.
	pub dump_dropped_samples:        f64,
}

impl LiveAudioStats {
	fn from_core(stats: &omp_voice::live::LiveAudioStats) -> Self {
		let OpusTocStats { modes, bandwidths, frame_durations, stereo_packets } = stats.opus;
		let count = |value: u64| value as f64;
		Self {
			rtp_packets:                 count(stats.rtp_packets),
			payload_bytes:               count(stats.payload_bytes),
			empty_payloads:              count(stats.empty_payloads),
			late_packets:                count(stats.late_packets),
			lost_frames:                 count(stats.lost_frames),
			plc_frames:                  count(stats.plc_frames),
			fec_frames:                  count(stats.fec_frames),
			decoded_samples:             count(stats.decoded_samples),
			concealed_samples:           count(stats.concealed_samples),
			average_bitrate_bps:         stats.average_bitrate_bps,
			jitter_ms:                   stats.jitter_ms,
			max_jitter_ms:               stats.max_jitter_ms,
			max_arrival_gap_ms:          stats.max_arrival_gap_ms,
			arrival_gaps_over_40_ms:     count(stats.arrival_gaps_over_40ms),
			arrival_gaps_over_60_ms:     count(stats.arrival_gaps_over_60ms),
			arrival_gaps_over_100_ms:    count(stats.arrival_gaps_over_100ms),
			opus_modes:                  LiveOpusModeHistogram {
				silk:   count(modes[0]),
				hybrid: count(modes[1]),
				celt:   count(modes[2]),
			},
			opus_bandwidths:             LiveOpusBandwidthHistogram {
				narrowband:     count(bandwidths[0]),
				mediumband:     count(bandwidths[1]),
				wideband:       count(bandwidths[2]),
				super_wideband: count(bandwidths[3]),
				fullband:       count(bandwidths[4]),
			},
			opus_frame_durations:        LiveOpusFrameDurationHistogram {
				ms2_5: count(frame_durations[0]),
				ms5:   count(frame_durations[1]),
				ms10:  count(frame_durations[2]),
				ms20:  count(frame_durations[3]),
				ms40:  count(frame_durations[4]),
				ms60:  count(frame_durations[5]),
			},
			opus_stereo_packets:         count(stereo_packets),
			playback_underruns:          count(stats.playback_underruns),
			playback_max_queued_samples: count(stats.playback_max_queued_samples),
			playback_target_ms:          stats.playback_target_ms,
			silence_stretched_ms:        stats.silence_stretched_ms,
			silence_dropped_ms:          stats.silence_dropped_ms,
			mic_frames_sent:             count(stats.mic_frames_sent),
			mic_silent_frames:           count(stats.mic_silent_frames),
			mic_partial_frames:          count(stats.mic_partial_frames),
			mic_muted_frames:            count(stats.mic_muted_frames),
			dump_dropped_samples:        count(stats.dump_dropped_samples),
		}
	}
}

/// WebRTC peer that accepts 16 kHz mono PCM and renders remote Opus audio.
#[napi]
pub struct LiveWebRtcPeer {
	inner: Arc<LivePeerCore>,
}

#[napi]
impl LiveWebRtcPeer {
	/// Create an idle peer and register its event, output-level, and failure
	/// callbacks, plus optional diagnostics.
	#[napi(constructor)]
	pub fn new(
		#[napi(ts_arg_type = "(error: Error | null, payload: string) => void")]
		on_event: StringCallback,
		#[napi(ts_arg_type = "(error: Error | null, level: number) => void")] on_level: LevelCallback,
		#[napi(ts_arg_type = "(error: Error | null, message: string) => void")]
		on_failure: StringCallback,
		options: Option<LiveWebRtcPeerOptions>,
	) -> Self {
		let (audio_dump_dir, output_device) = options.map_or((None, None), |options| {
			(options.audio_dump_dir.map(PathBuf::from), options.output_device_id)
		});
		let options = LiveOptions { audio_dump_dir, output_device };
		Self {
			inner: Arc::new(LivePeerCore::new(
				LiveCallbacks {
					event:   Box::new(move |payload| {
						on_event.call(Ok(payload), ThreadsafeFunctionCallMode::NonBlocking);
					}),
					level:   Box::new(move |level| {
						on_level.call(Ok(level), ThreadsafeFunctionCallMode::NonBlocking);
					}),
					failure: Box::new(move |message| {
						on_failure.call(Ok(message), ThreadsafeFunctionCallMode::NonBlocking);
					}),
				},
				options,
			)),
		}
	}

	/// Start the native media peer and return its SDP offer.
	#[napi]
	pub async fn create_offer(&self) -> Result<String> {
		self
			.inner
			.create_offer()
			.await
			.map_err(napi::Error::from_reason)
	}

	/// Apply the remote SDP answer returned by Codex signaling.
	#[napi]
	pub async fn accept_answer(&self, sdp: String) -> Result<()> {
		self
			.inner
			.accept_answer(sdp)
			.await
			.map_err(napi::Error::from_reason)
	}

	/// Wait until the `oai-events` data channel is open.
	#[napi]
	pub async fn wait_for_open(&self, timeout_ms: Option<u32>) -> Result<()> {
		self
			.inner
			.wait_for_open(timeout_ms.unwrap_or(DEFAULT_OPEN_TIMEOUT_MS))
			.await
			.map_err(napi::Error::from_reason)
	}

	/// Queue 16 kHz mono floating-point PCM for Opus transmission.
	#[napi]
	pub fn push_audio(&self, samples: Float32Array) -> Result<()> {
		self
			.inner
			.push_audio(&samples)
			.map_err(napi::Error::from_reason)
	}

	/// Enable or disable microphone transmission, discarding partial muted
	/// frames.
	#[napi]
	pub fn set_muted(&self, muted: bool) -> Result<()> {
		self
			.inner
			.set_muted(muted)
			.map_err(napi::Error::from_reason)
	}

	/// Audio diagnostics for this call. Safe before start, during the call,
	/// and after close, where counters hold their final values.
	#[napi]
	pub fn stats(&self) -> LiveAudioStats {
		LiveAudioStats::from_core(&self.inner.stats())
	}

	/// Close media, the data channel, the peer connection, and speaker playback.
	#[napi]
	pub async fn close(&self) {
		self.inner.close().await;
	}
}

impl Drop for LiveWebRtcPeer {
	fn drop(&mut self) {
		if self.inner.is_closing() {
			return;
		}
		let inner = Arc::clone(&self.inner);
		if let Ok(runtime) = tokio::runtime::Handle::try_current() {
			runtime.spawn(async move {
				inner.close().await;
			});
		}
	}
}
