//! Bounded system-output recording.
//!
//! The endpoint is the default render mix, never a microphone or a selected
//! window. Output is interleaved 48 kHz, stereo, little-endian signed 16-bit
//! PCM in a RIFF/WAVE container.

use std::{
	path::Path,
	sync::{
		Arc,
		atomic::{AtomicBool, Ordering},
	},
	time::{Duration, Instant},
};

use parking_lot::Mutex;

use crate::VoiceResult;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;

const RATE: u32 = 48_000;
const FRAME: usize = 4;
const HEADER: usize = 44;
pub const MAX_DURATION_MS: u32 = 300_000;
pub const MAX_WAV_BYTES: u32 = 44 + MAX_DURATION_MS * 192;
#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
const POLL: Duration = Duration::from_millis(5);
/// Packet-time jitter tolerated before a gap counts as silence (1 ms).
#[cfg(any(target_os = "windows", test))]
const GAP_FRAMES: usize = RATE as usize / 1000;

#[cfg(target_os = "linux")]
pub use linux::status as backend_status;

/// Describes the installed backend without opening a device or prompting for
/// access. Permissions and endpoint availability are checked anew on every
/// recording.
#[cfg(not(target_os = "linux"))]
pub const fn backend_status() -> &'static str {
	#[cfg(target_os = "windows")]
	return "WASAPI loopback (requires an available default render endpoint; not probed)";
	#[cfg(target_os = "macos")]
	return "ScreenCaptureKit audio (requires macOS 13+, a display, and Screen Recording \
	        permission; not probed)";
	#[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
	"Unsupported: no system-output backend on this platform"
}

#[derive(Default)]
pub struct Recorder {
	active: Arc<Mutex<Option<Arc<AtomicBool>>>>,
}

impl Recorder {
	/// Reserve at submission, not on a background worker: concurrent starts
	/// cannot queue and silently begin later on the same approval.
	pub fn reserve(
		&self,
		scope: &str,
		approved: bool,
		duration_ms: u32,
		max_bytes: u32,
	) -> VoiceResult<Recording> {
		if scope != "system-output" {
			return Err(
				"system output is not window- or display-scoped; request system-output explicitly"
					.into(),
			);
		}
		if !approved {
			return Err(
				"system output requires separate interactive user approval for this recording".into(),
			);
		}
		if !(1..=MAX_DURATION_MS).contains(&duration_ms) || !(48..=MAX_WAV_BYTES).contains(&max_bytes)
		{
			return Err(format!(
				"recording requires 1..={MAX_DURATION_MS} ms and 48..={MAX_WAV_BYTES} WAV bytes"
			));
		}
		let mut slot = self.active.lock();
		if slot.is_some() {
			return Err("system-output recording already active".into());
		}
		let stop = Arc::new(AtomicBool::new(false));
		*slot = Some(stop.clone());
		Ok(Recording {
			active: self.active.clone(),
			stop,
			duration: Duration::from_millis(duration_ms.into()),
			limit: (max_bytes as usize - HEADER).min(duration_ms as usize * 192) / FRAME * FRAME,
		})
	}

	/// Finish with the PCM already captured. Cancellation instead discards it.
	pub fn stop(&self) -> bool {
		self
			.active
			.lock()
			.as_ref()
			.is_some_and(|stop| !stop.swap(true, Ordering::AcqRel))
	}
}

pub struct Recording {
	active:   Arc<Mutex<Option<Arc<AtomicBool>>>>,
	stop:     Arc<AtomicBool>,
	duration: Duration,
	limit:    usize,
}

impl Drop for Recording {
	fn drop(&mut self) {
		self.active.lock().take();
	}
}

impl Recording {
	/// `helper` is an owner-only embedded `ScreenCaptureKit` executable on
	/// macOS. The recording never touches the filesystem; only WAV bytes are
	/// returned.
	pub fn record(
		self,
		helper: Option<&Path>,
		cancelled: impl Fn() -> bool,
	) -> VoiceResult<Vec<u8>> {
		self.run(cancelled, |capture| {
			#[cfg(target_os = "macos")]
			return macos::capture(helper.ok_or("missing ScreenCaptureKit audio helper")?, capture);
			#[cfg(not(target_os = "macos"))]
			let _ = helper;
			#[cfg(target_os = "linux")]
			return linux::capture(capture);
			#[cfg(target_os = "windows")]
			return windows::capture(capture);
			#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
			{
				let _ = capture;
				Err(backend_status().into())
			}
		})
	}

	fn run(
		self,
		cancelled: impl Fn() -> bool,
		backend: impl FnOnce(&mut Capture<'_>) -> VoiceResult<()>,
	) -> VoiceResult<Vec<u8>> {
		let mut capture = Capture {
			stop: &self.stop,
			cancelled: &cancelled,
			by: Instant::now() + self.duration,
			limit: HEADER + self.limit,
			wav: vec![0; HEADER],
			#[cfg(any(target_os = "windows", test))]
			origin: None,
			#[cfg(any(target_os = "windows", test))]
			anchor: None,
		};
		if capture.active()? {
			backend(&mut capture)?;
		}
		if cancelled() {
			return Err("system-output recording cancelled; audio discarded".into());
		}
		let length = (capture.wav.len() - HEADER) / FRAME * FRAME;
		if length == 0 {
			return Err("no system-output audio frames received before recording stopped".into());
		}
		capture.wav.truncate(HEADER + length);
		let header = &mut capture.wav[..HEADER];
		header[..4].copy_from_slice(b"RIFF");
		header[4..8].copy_from_slice(&(36 + length as u32).to_le_bytes());
		header[8..16].copy_from_slice(b"WAVEfmt ");
		header[16..20].copy_from_slice(&16u32.to_le_bytes());
		header[20..22].copy_from_slice(&1u16.to_le_bytes());
		header[22..24].copy_from_slice(&2u16.to_le_bytes());
		header[24..28].copy_from_slice(&RATE.to_le_bytes());
		header[28..32].copy_from_slice(&(RATE * FRAME as u32).to_le_bytes());
		header[32..34].copy_from_slice(&(FRAME as u16).to_le_bytes());
		header[34..36].copy_from_slice(&16u16.to_le_bytes());
		header[36..40].copy_from_slice(b"data");
		header[40..44].copy_from_slice(&(length as u32).to_le_bytes());
		Ok(capture.wav)
	}
}

struct Capture<'a> {
	stop:      &'a AtomicBool,
	cancelled: &'a dyn Fn() -> bool,
	by:        Instant,
	limit:     usize,
	wav:       Vec<u8>,
	/// When the backend's stream started; silence is measured from here.
	#[cfg(any(target_os = "windows", test))]
	origin:    Option<Instant>,
	/// First packet's source time (seconds) and its frame position.
	#[cfg(any(target_os = "windows", test))]
	anchor:    Option<(f64, usize)>,
}

impl Capture<'_> {
	fn active(&self) -> VoiceResult<bool> {
		if (self.cancelled)() {
			return Err("system-output recording cancelled; audio discarded".into());
		}
		Ok(!self.stop.load(Ordering::Acquire)
			&& self.wav.len() < self.limit
			&& Instant::now() < self.by)
	}

	/// Keep even Vec's geometric growth within the approved WAV budget.
	#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows", test))]
	fn reserve_packet(&mut self, bytes: usize) -> usize {
		let n = bytes.min(self.limit - self.wav.len());
		let end = self.wav.len() + n;
		if end > self.wav.capacity() {
			let capacity = end.max(self.wav.capacity() * 2).min(self.limit);
			self.wav.reserve_exact(capacity - self.wav.len());
		}
		n
	}

	#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows", test))]
	fn push(&mut self, bytes: &[u8]) {
		let n = self.reserve_packet(bytes.len());
		self.wav.extend_from_slice(&bytes[..n]);
	}

	#[cfg(any(target_os = "linux", target_os = "windows", test))]
	fn silence(&mut self, bytes: usize) {
		let n = self.reserve_packet(bytes);
		self.wav.resize(self.wav.len() + n, 0);
	}

	/// Starts the wall clock that silent stretches are measured against.
	/// Backends that deliver no packets while the mix is silent (WASAPI
	/// loopback) call this when their stream starts.
	#[cfg(any(target_os = "windows", test))]
	fn start_clock(&mut self, now: Instant) {
		self.origin.get_or_insert(now);
	}

	/// Inserts the silence before a packet of `frames` that began at `source`
	/// seconds on the backend's clock and arrived at `now`, so the export
	/// keeps real time instead of splicing sounds together. Only differences
	/// of `source` are used; the first packet is placed by its arrival.
	#[cfg(any(target_os = "windows", test))]
	fn place(&mut self, source: f64, frames: usize, now: Instant) {
		let origin = *self.origin.get_or_insert(now);
		let (start, at) = *self.anchor.get_or_insert_with(|| {
			(source, frames_at(now.saturating_duration_since(origin)).saturating_sub(frames))
		});
		if source >= start {
			self.fill_to(at + ((source - start) * f64::from(RATE)).round() as usize);
		}
	}

	/// Trailing silence through `now` (stop or deadline), never past the
	/// approved duration.
	#[cfg(any(target_os = "windows", test))]
	fn pad_until(&mut self, now: Instant) {
		if let Some(origin) = self.origin {
			self.fill_to(frames_at(now.min(self.by).saturating_duration_since(origin)));
		}
	}

	#[cfg(any(target_os = "windows", test))]
	fn fill_to(&mut self, frame: usize) {
		let written = (self.wav.len() - HEADER) / FRAME;
		if frame > written + GAP_FRAMES {
			self.silence((frame - written) * FRAME);
		}
	}

	#[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
	fn pause(&self) {
		std::thread::sleep(POLL.min(self.by.saturating_duration_since(Instant::now())));
	}
}

#[cfg(any(target_os = "windows", test))]
fn frames_at(elapsed: Duration) -> usize {
	(elapsed.as_secs_f64() * f64::from(RATE)).round() as usize
}

#[cfg(test)]
mod tests {
	use std::cell::Cell;

	use super::*;

	#[test]
	fn loopback_export_is_bounded_stereo_pcm_even_across_partial_reads() {
		let slot = Recorder::default();
		let wav = slot
			.reserve("system-output", true, 1000, 53)
			.unwrap()
			.run(
				|| false,
				|c| {
					c.push(&[1, 2, 3]);
					c.push(&[4, 5, 6, 7, 8, 9, 10]);
					assert!(!c.active()?);
					Ok(())
				},
			)
			.unwrap();
		assert_eq!(&wav[..12], b"RIFF\x2c\0\0\0WAVE");
		assert_eq!(&wav[20..28], &[1, 0, 2, 0, 0x80, 0xbb, 0, 0]);
		assert_eq!(&wav[32..], b"\x04\0\x10\0data\x08\0\0\0\x01\x02\x03\x04\x05\x06\x07\x08");
	}

	#[test]
	fn loopback_duration_limits_samples_even_if_backend_delivers_them_in_one_burst() {
		let slot = Recorder::default();
		let recording = slot
			.reserve("system-output", true, 100, MAX_WAV_BYTES)
			.unwrap();
		let wav = recording
			.run(
				|| false,
				|c| {
					c.push(&vec![9; 20_000]);
					Ok(())
				},
			)
			.unwrap();
		assert_eq!(wav.len(), HEADER + 4_800 * FRAME);
	}

	#[test]
	fn loopback_silent_stretches_keep_real_time_between_sparse_packets() {
		let frames = |wav: &[u8]| (wav.len() - HEADER) / FRAME;
		let sound = [7u8; 480 * FRAME];
		let wav = Recorder::default()
			.reserve("system-output", true, 2000, MAX_WAV_BYTES)
			.unwrap()
			.run(
				|| false,
				|c| {
					let t0 = Instant::now();
					c.start_clock(t0);
					// 10 ms of sound arriving 110 ms into the stream: 100 ms
					// lead-in.
					c.place(50.0, 480, t0 + Duration::from_millis(110));
					c.push(&sound);
					// Next packet 0.5 ms late on the source clock: jitter, not
					// silence.
					c.place(50.0105, 480, t0 + Duration::from_millis(121));
					c.push(&sound);
					// Nothing played for 480 ms, then another packet.
					c.place(50.5, 480, t0 + Duration::from_millis(600));
					c.push(&sound);
					c.pad_until(t0 + Duration::from_millis(900));
					Ok(())
				},
			)
			.unwrap();
		assert_eq!(frames(&wav), 43_200);
		let sample = |frame: usize| wav[HEADER + frame * FRAME];
		assert_eq!((sample(4_799), sample(4_800), sample(5_759), sample(5_760)), (0, 7, 7, 0));
		assert_eq!((sample(28_799), sample(28_800), sample(29_279), sample(29_280)), (0, 7, 7, 0));
	}

	#[test]
	fn loopback_cancelled_submission_never_reaches_the_backend() {
		let slot = Recorder::default();
		let recording = slot.reserve("system-output", true, 1000, 4096).unwrap();
		let error = recording
			.run(|| true, |_| panic!("backend opened on cancelled authority"))
			.unwrap_err();
		assert!(error.contains("discarded"));
	}
	#[test]
	fn loopback_never_opens_without_exact_scope_and_authority_or_queues_second_start() {
		let slot = Recorder::default();
		for (scope, consent, ms, bytes) in [
			("window:2", true, 1000, 1024),
			("system-output", false, 1000, 1024),
			("system-output", true, MAX_DURATION_MS + 1, 1024),
			("system-output", true, 1000, MAX_WAV_BYTES + 1),
			("system-output", true, 1000, 47),
		] {
			assert!(slot.reserve(scope, consent, ms, bytes).is_err());
		}
		let recording = slot.reserve("system-output", true, 1000, 1024).unwrap();
		assert!(slot.reserve("system-output", true, 1000, 1024).is_err());
		let cancelled = Cell::new(false);
		let err = recording
			.run(
				|| cancelled.get(),
				|c| {
					c.push(&[1; 8]);
					cancelled.set(true);
					Ok(())
				},
			)
			.unwrap_err();
		assert!(err.contains("discarded"));
		let next = slot.reserve("system-output", true, 1000, 1024).unwrap();
		let wav = next
			.run(
				|| false,
				|c| {
					c.push(&[2; 4]);
					assert!(slot.stop());
					assert!(!c.active()?);
					Ok(())
				},
			)
			.unwrap();
		assert_eq!(&wav[44..], &[2; 4]);
		assert!(!slot.stop());
	}
}
