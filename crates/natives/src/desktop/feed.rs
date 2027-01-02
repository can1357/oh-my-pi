//! A session-bound RGBA stream, not an encoder. The existing native worker
//! serializes acquisition with observation invalidation and OS access. A
//! producer can have one acquisition outstanding and one unread frame. Never
//! keep the worker occupied waiting for a consumer or use a global screen as
//! a substitute for an isolated window.

use std::{
	sync::{
		Arc, Weak,
		atomic::{AtomicBool, AtomicUsize, Ordering},
	},
	time::{Duration, Instant},
};

use image::RgbaImage;
use napi::{Result, bindgen_prelude::Uint8Array};
use napi_derive::napi;
use parking_lot::{Condvar, Mutex};

use super::{
	CaptureCaps, CoreResult, DesktopError, DesktopSession, DisplaySelector, FrameGeometry,
	OperationToken, Request, Response, SessionCore, Target, Worker, apply_capture_caps,
	observation::Acquisition, presenter,
};
use crate::task;

#[cfg(target_os = "linux")]
mod login;

#[cfg(target_os = "linux")]
pub(crate) fn validate_local_login() -> CoreResult<()> {
	static LOGIN: std::sync::LazyLock<login::Login> =
		std::sync::LazyLock::new(login::Login::default);
	LOGIN.require_unlocked()
}

const MAX_EDGE: u32 = 2048;
const MAX_FPS: u32 = 15;
const MAX_FEEDS: usize = 4;
pub(super) const MAX_SOURCE_PIXELS: u64 = 8192 * 4320;
const IDLE_LIMIT: Duration = Duration::from_secs(30);
static LIVE: AtomicUsize = AtomicUsize::new(0);

struct Slot;
impl Slot {
	fn get() -> CoreResult<Self> {
		LIVE
			.try_update(Ordering::AcqRel, Ordering::Acquire, |n| (n < MAX_FEEDS).then_some(n + 1))
			.map(|_| Self)
			.map_err(|_| DesktopError::input_busy("too many open desktop frame feeds"))
	}
}
impl Drop for Slot {
	fn drop(&mut self) {
		LIVE.fetch_sub(1, Ordering::AcqRel);
	}
}

#[napi(object)]
#[derive(Default)]
pub struct DesktopFeedOptions {
	pub max_width:  Option<u32>,
	pub max_height: Option<u32>,
	pub fps:        Option<u32>,
}

impl DesktopFeedOptions {
	fn limits(&self) -> CoreResult<(CaptureCaps, Duration)> {
		let (w, h, fps) =
			(self.max_width.unwrap_or(1280), self.max_height.unwrap_or(720), self.fps.unwrap_or(5));
		if !(1..=MAX_EDGE).contains(&w)
			|| !(1..=MAX_EDGE).contains(&h)
			|| !(1..=MAX_FPS).contains(&fps)
		{
			return Err(DesktopError::invalid_target(
				"frame feed dimensions must be 1..2048 and fps must be 1..15",
			));
		}
		Ok((
			CaptureCaps { max_width: Some(w), max_height: Some(h) },
			Duration::from_secs_f64(1. / f64::from(fps)),
		))
	}
}

fn exact_target(target: &Target) -> CoreResult<()> {
	if matches!(target, Target::Window(id) if !id.is_empty())
		|| matches!(target.display_selector(), Some(DisplaySelector::Id(_)))
	{
		Ok(())
	} else {
		Err(DesktopError::invalid_target(
			"a raw feed requires an exact window or named display; active, all and desktop are not \
			 stable targets",
		))
	}
}

#[derive(Clone)]
pub(super) struct FeedBasis {
	observation_id: Arc<str>,
	closed:         Arc<AtomicBool>,
}

impl FeedBasis {
	fn check(&self, token: &OperationToken) -> CoreResult<()> {
		token.check()?;
		if self.closed.load(Ordering::Acquire) {
			return Err(DesktopError::closed());
		}
		if token.deadline().is_some_and(|end| Instant::now() >= end) {
			return Err(DesktopError::timeout("frame feed grant expired"));
		}
		Ok(())
	}
}

pub(super) struct FeedFrame {
	image:    RgbaImage,
	acquired: Acquisition,
}

impl Worker {
	pub(super) fn validate_feed(
		&mut self,
		target: &Target,
		basis: &FeedBasis,
		token: &OperationToken,
	) -> CoreResult<(FrameGeometry, Option<super::DesktopWindow>)> {
		basis.check(token)?;
		exact_target(target)?;
		self.deny_viewer_target(target)?;
		let supported = if matches!(target, Target::Window(_)) {
			self.backend()?.window_capture_isolated()
		} else {
			self.backend()?.display_feed_supported()
		};
		if !supported {
			return Err(DesktopError::unsupported(
				"backend cannot provide continuous isolated pixels for this exact target",
			));
		}
		let (frame, owner) = self.require_pixel_observation(target, &basis.observation_id)?;
		if !frame.fits_raw_source(MAX_SOURCE_PIXELS) {
			return Err(DesktopError::unsupported("native feed source exceeds 8192×4320 pixels"));
		}
		if let Some(DisplaySelector::Id(id)) = target.display_selector()
			&& !matches!(&frame.capture_selector(), Some(DisplaySelector::Id(one)) if one == &id)
		{
			return Err(DesktopError::invalid_coordinate_frame(
				"raw feed source is not exactly the requested display",
			));
		}
		basis.check(token)?;
		Ok((frame, owner))
	}

	pub(super) fn feed_read(
		&mut self,
		target: &Target,
		basis: &FeedBasis,
		caps: &CaptureCaps,
		token: &OperationToken,
	) -> CoreResult<FeedFrame> {
		let (frame, owner) = self.validate_feed(target, basis, token)?;
		let excludes_overlay = self.backend()?.display_capture_excludes_overlay();
		let _capture = presenter::raw_capture_guard(target, excludes_overlay)?;
		basis.check(token)?;
		let (image, mut fresh, acquired) =
			self
				.backend()?
				.capture_scoped(target, caps, Some(&frame), owner.as_ref(), &|| basis.check(token))?;
		basis.check(token)?;
		if !frame.same_scope(&fresh)
			|| fresh.dimensions() != image.dimensions()
			|| u64::from(image.width()) * u64::from(image.height()) > MAX_SOURCE_PIXELS
		{
			return Err(DesktopError::invalid_coordinate_frame(
				"raw acquisition changed target or geometry",
			));
		}
		// Owner, geometry, viewer permission and protect/lock checks bracket
		// acquisition. Any refusal drops pixels without handing them to JS.
		self.validate_feed(target, basis, token)?;
		let image = apply_capture_caps(image, &mut fresh, caps)?;
		basis.check(token)?;
		Ok(FeedFrame { image, acquired })
	}
}

#[napi(object)]
pub struct DesktopRawFrame {
	pub data:           Uint8Array,
	pub width:          u32,
	pub height:         u32,
	pub stride:         u32,
	pub pixel_format:   String,
	pub target:         String,
	pub observation_id: String,
	pub acquired_ms:    f64,
	pub timestamp_kind: String,
	pub sequence:       u32,
	pub dropped:        u32,
}

struct Pending {
	frame:       Option<FeedFrame>,
	sequence:    u32,
	dropped:     u32,
	ended:       Option<DesktopError>,
	last_read:   Instant,
	last_sample: Option<Acquisition>,
}
impl Pending {
	fn new() -> Self {
		Self {
			frame:       None,
			sequence:    0,
			dropped:     0,
			ended:       None,
			last_read:   Instant::now(),
			last_sample: None,
		}
	}

	fn put(&mut self, frame: FeedFrame) -> CoreResult<()> {
		if let Some(e) = &self.ended {
			return Err(e.clone());
		}
		// A damage-driven producer can return its held buffer on a still
		// screen. Do not invent a sample, timestamp or dropped-frame count.
		if self.last_sample == Some(frame.acquired) {
			return Ok(());
		}
		self.last_sample = Some(frame.acquired);
		self.sequence = self
			.sequence
			.checked_add(1)
			.ok_or_else(DesktopError::closed)?;
		if self.frame.replace(frame).is_some() {
			self.dropped += 1;
		}
		Ok(())
	}

	fn stop(&mut self, error: DesktopError) {
		self.frame = None;
		self.ended.get_or_insert(error);
	}
}

struct Shared {
	core:    Weak<SessionCore>,
	target:  Target,
	token:   OperationToken,
	basis:   FeedBasis,
	pending: Mutex<Pending>,
	ready:   Condvar,
	reading: AtomicBool,
}

impl Shared {
	fn stop(&self, e: DesktopError) {
		let mut p = self.pending.lock();
		self.basis.closed.store(true, Ordering::Release);
		p.stop(e);
		self.ready.notify_all();
	}

	fn call(&self, make: impl FnOnce(super::Reply) -> Request) -> CoreResult<Response> {
		let core = self.core.upgrade().ok_or_else(DesktopError::closed)?;
		core.call_with_wait(self.token.clone(), make, |rx, until| {
			loop {
				if let Err(e) = self.basis.check(&self.token) {
					return Ok(Err(e));
				}
				let wake = (Instant::now() + Duration::from_millis(50)).min(until);
				match rx.recv_deadline(wake) {
					Err(flume::RecvTimeoutError::Timeout) if wake < until => {},
					result => return result,
				}
			}
		})
	}

	fn acquire(&self, caps: &CaptureCaps) -> CoreResult<FeedFrame> {
		self.basis.check(&self.token)?;
		match self.call(|reply| Request::FeedRead {
			target: self.target.clone(),
			basis: self.basis.clone(),
			caps: caps.clone(),
			reply,
		})? {
			Response::RawFrame(frame) => Ok(frame),
			_ => Err(DesktopError::internal("unexpected feed acquisition response")),
		}
	}

	fn produce(&self, caps: &CaptureCaps, interval: Duration) -> CoreResult<()> {
		loop {
			let next = Instant::now() + interval;
			let mut p = self.pending.lock();
			loop {
				self.basis.check(&self.token)?;
				if !self.reading.load(Ordering::Acquire) && p.last_read.elapsed() >= IDLE_LIMIT {
					return Err(DesktopError::timeout("unread frame feed expired"));
				}
				if self.ready.wait_until(&mut p, next).timed_out() {
					break;
				}
			}
			drop(p);
			let frame = self.acquire(caps)?;
			let mut p = self.pending.lock();
			self.basis.check(&self.token)?;
			p.put(frame)?;
			self.ready.notify_one();
		}
	}

	fn next(&self) -> CoreResult<DesktopRawFrame> {
		let result = self.take_checked();
		if let Err(error) = &result {
			self.stop(error.clone());
		}
		result
	}

	fn take_checked(&self) -> CoreResult<DesktopRawFrame> {
		let (frame, sequence, dropped) = {
			let mut p = self.pending.lock();
			loop {
				if let Some(error) = &p.ended {
					return Err(error.clone());
				}
				self.basis.check(&self.token)?;
				if let Some(frame) = p.frame.take() {
					p.last_read = Instant::now();
					break (frame, p.sequence, std::mem::take(&mut p.dropped));
				}
				// Recheck session cancellation even if acquisition is still in a
				// blocking platform call. Local close notifies immediately.
				self.ready.wait_for(&mut p, Duration::from_millis(100));
			}
		};
		match self.call(|reply| Request::FeedValidate {
			target: self.target.clone(),
			basis: self.basis.clone(),
			reply,
		})? {
			Response::Unit => {},
			_ => return Err(DesktopError::internal("unexpected raw feed validation response")),
		}
		let p = self.pending.lock();
		if let Some(error) = &p.ended {
			return Err(error.clone());
		}
		self.basis.check(&self.token)?;
		let (width, height) = frame.image.dimensions();
		Ok(DesktopRawFrame {
			width,
			height,
			stride: width * 4,
			pixel_format: "rgba8".into(),
			target: self.target.key().into(),
			observation_id: self.basis.observation_id.to_string(),
			acquired_ms: frame.acquired.millis(),
			timestamp_kind: frame.acquired.kind().into(),
			data: frame.image.into_raw().into(),
			sequence,
			dropped,
		})
	}
}

#[napi]
pub struct DesktopFrameFeed {
	shared: Arc<Shared>,
}
impl Drop for DesktopFrameFeed {
	fn drop(&mut self) {
		self.close();
	}
}

#[napi]
impl DesktopFrameFeed {
	#[napi]
	pub fn next(&self) -> Result<task::Promise<DesktopRawFrame>> {
		struct Read(Arc<Shared>);
		impl Drop for Read {
			fn drop(&mut self) {
				self.0.reading.store(false, Ordering::Release);
			}
		}
		if self.shared.reading.swap(true, Ordering::AcqRel) {
			return Err(DesktopError::input_busy("a frame feed read is already outstanding").into());
		}
		let read = Read(self.shared.clone());
		Ok(task::blocking("desktop.frameFeed.next", (), move |_| {
			let result = read.0.next();
			drop(read);
			result.map_err(Into::into)
		}))
	}

	#[napi]
	pub fn close(&self) {
		self.shared.stop(DesktopError::closed());
	}
}

#[napi]
impl DesktopSession {
	#[napi]
	pub fn open_frame_feed(
		&self,
		target: String,
		observation_id: String,
		options: Option<DesktopFeedOptions>,
	) -> Result<task::Promise<DesktopFrameFeed>> {
		let target = Target::parse(&target);
		exact_target(&target)?;
		let (caps, interval) = options.unwrap_or_default().limits()?;
		let slot = Slot::get()?;
		let shared = Arc::new(Shared {
			core: Arc::downgrade(&self.core),
			target,
			token: self.core.cancellation.token(),
			basis: FeedBasis { observation_id: observation_id.into(), closed: Arc::default() },
			pending: Mutex::new(Pending::new()),
			ready: Condvar::new(),
			reading: AtomicBool::new(false),
		});
		Ok(task::blocking("desktop.openFrameFeed", (), move |_| {
			// Open must validate and actually acquire an isolated frame or fail
			// without returning a live-looking handle.
			let first = shared.acquire(&caps)?;
			shared.basis.check(&shared.token)?;
			shared.pending.lock().put(first)?;
			let run = shared.clone();
			std::thread::Builder::new()
				.name("omp-desktop-frame-feed".into())
				.spawn(move || {
					let _slot = slot;
					if let Err(error) = run.produce(&caps, interval) {
						run.stop(error);
					}
				})
				.map_err(|e| DesktopError::internal(format!("cannot start raw frame feed: {e}")))?;
			Ok(DesktopFrameFeed { shared })
		}))
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn frame(byte: u8) -> FeedFrame {
		static BASE: std::sync::LazyLock<Instant> = std::sync::LazyLock::new(Instant::now);
		FeedFrame {
			image:    RgbaImage::from_raw(1, 1, vec![byte; 4]).unwrap(),
			acquired: Acquisition::at(*BASE + Duration::from_millis(byte.into())),
		}
	}

	#[test]
	fn blocked_feed_validation_never_releases_a_sample_after_revoke_close_or_loss() {
		use super::super::{ErrorCode, QueuedRequest};
		for code in [ErrorCode::Cancelled, ErrorCode::Closed, ErrorCode::WindowNotFound] {
			let core = SessionCore::new(DisplaySelector::Active, Arc::default(), None);
			let (tx, rx) = flume::unbounded::<QueuedRequest>();
			core.lifecycle.lock().tx = Some(tx);
			let shared = Arc::new(Shared {
				core:    Arc::downgrade(&core),
				target:  Target::Window("w".into()),
				token:   core.cancellation.token(),
				basis:   FeedBasis { observation_id: "obs-1".into(), closed: Arc::default() },
				pending: Mutex::new(Pending::new()),
				ready:   Condvar::new(),
				reading: AtomicBool::new(false),
			});
			shared.pending.lock().put(frame(1)).unwrap();
			let reader = shared.clone();
			let wait = std::thread::spawn(move || reader.next().err().map(|e| e.code));
			// Consume only a request to the synthetic worker. Its stalled
			// reply must not make local close wait for the OS timeout.
			let request = rx.recv_timeout(Duration::from_secs(2)).unwrap().request;
			assert!(matches!(&request, Request::FeedValidate { .. }));
			match code {
				ErrorCode::Cancelled => core.cancellation.cancel(),
				ErrorCode::Closed => shared.stop(DesktopError::closed()),
				_ => {
					request.reply(Err(DesktopError::window_not_found("target vanished")));
				},
			}
			assert_eq!(wait.join().unwrap(), Some(code));
			assert!(shared.pending.lock().frame.is_none());
			assert_eq!(shared.next().err().unwrap().code, code);
		}
	}

	#[test]
	fn raw_feed_coalesces_without_delivering_bytes_after_loss_or_close() {
		let mut p = Pending::new();
		for b in 1..=3 {
			p.put(frame(b)).unwrap();
		}
		assert_eq!(p.frame.as_ref().unwrap().image.as_raw(), &[3; 4]);
		assert_eq!((p.sequence, p.dropped), (3, 2));
		p.put(frame(3)).unwrap(); // the held, unchanged source buffer
		assert_eq!((p.sequence, p.dropped), (3, 2));
		p.stop(DesktopError::window_not_found("gone"));
		assert!(p.frame.is_none());
		assert_eq!(p.put(frame(4)).unwrap_err().code, super::super::ErrorCode::WindowNotFound);
		p.stop(DesktopError::closed());
		assert!(p.frame.is_none());
	}

	#[test]
	fn raw_feed_caps_and_exact_target() {
		for t in ["desktop", "display:active", "display:all", ""] {
			assert!(exact_target(&Target::parse(t)).is_err());
		}
		assert!(exact_target(&Target::parse("display:7")).is_ok());
		let options = DesktopFeedOptions { fps: Some(16), ..Default::default() };
		assert!(options.limits().is_err());
		let options = DesktopFeedOptions { max_height: Some(2049), ..Default::default() };
		assert!(options.limits().is_err());
		let options =
			DesktopFeedOptions { max_width: Some(2), max_height: Some(2), ..Default::default() };
		let image = RgbaImage::new(8, 4);
		let capped =
			super::super::frame::apply_image_caps(image, &options.limits().unwrap().0).unwrap();
		assert_eq!(capped.dimensions(), (2, 1));
	}

	#[test]
	fn raw_feed_close_or_generation_revocation_rejects_an_in_flight_sample() {
		let source = super::super::CancellationSource::default();
		let token = source.token();
		let basis = FeedBasis { observation_id: "obs-1".into(), closed: Arc::default() };
		basis.check(&token).unwrap();
		source.cancel();
		assert!(basis.check(&token).is_err());
		basis.closed.store(true, Ordering::Release);
		assert!(basis.check(&source.token()).is_err());
	}
}
