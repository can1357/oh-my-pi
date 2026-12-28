use std::{
	sync::mpsc,
	thread,
	time::{Duration, Instant},
};

use super::{CoreResult, DesktopError, Frame};

/// Target-loss checks between frames.
const PERIOD: Duration = Duration::from_millis(80);

/// Own the window and destroy it on its creating thread before releasing the
/// capture interlock. Frames are applied on that thread; the interval checks
/// target loss without needing input.
pub(super) struct UiThread {
	frames:    Option<mpsc::SyncSender<Frame>>,
	thread:    Option<thread::JoinHandle<()>>,
	done:      mpsc::Receiver<()>,
	interrupt: Option<Box<dyn FnOnce() + Send>>,
}
impl UiThread {
	pub(super) fn start<T: 'static>(
		init: impl FnOnce() -> CoreResult<T> + Send + 'static,
		mut current: impl FnMut(&mut T) -> bool + Send + 'static,
		mut apply: impl FnMut(&mut T, Frame) -> bool + Send + 'static,
		interrupt: Option<Box<dyn FnOnce() + Send>>,
	) -> CoreResult<Self> {
		let (finished, done) = mpsc::channel::<()>();
		// One frame in flight: the presenter keeps later damage pending.
		let (frames, rx) = mpsc::sync_channel::<Frame>(1);
		let (ready, ack) = mpsc::sync_channel(1);
		let thread = thread::Builder::new()
			.name("annotation-window".into())
			.spawn(move || {
				// Sender drops after the window and all connection resources.
				let _finished = finished;
				let mut ui = match init() {
					Ok(ui) => ui,
					Err(e) => {
						let _ = ready.send(Err(e));
						return;
					},
				};
				if ready.send(Ok(())).is_err() {
					return;
				}
				let mut checked = Instant::now();
				loop {
					match rx.recv_timeout(PERIOD.saturating_sub(checked.elapsed())) {
						Ok(frame) => {
							if !apply(&mut ui, frame) {
								return;
							}
						},
						Err(mpsc::RecvTimeoutError::Timeout) => {},
						Err(mpsc::RecvTimeoutError::Disconnected) => return,
					}
					if checked.elapsed() >= PERIOD {
						if !current(&mut ui) {
							return;
						}
						checked = Instant::now();
					}
				}
			})
			.map_err(|e| DesktopError::internal(format!("cannot start annotation window: {e}")))?;
		let handle = Self { frames: Some(frames), thread: Some(thread), done, interrupt };
		ack.recv_timeout(Duration::from_secs(5))
			.map_err(|_| DesktopError::timeout("native presentation did not confirm placement"))??;
		Ok(handle)
	}

	pub(super) fn active(&self) -> bool {
		self.thread.as_ref().is_some_and(|t| !t.is_finished())
	}

	/// Hand a frame to the window thread without waiting; returned when one
	/// is still being applied or the window is gone.
	pub(super) fn push(&self, frame: Frame) -> Result<(), Frame> {
		let Some(frames) = &self.frames else {
			return Err(frame);
		};
		frames.try_send(frame).map_err(|e| match e {
			mpsc::TrySendError::Full(f) | mpsc::TrySendError::Disconnected(f) => f,
		})
	}
}
impl Drop for UiThread {
	fn drop(&mut self) {
		self.frames = None;
		if let Some(interrupt) = self.interrupt.take()
			&& self.done.recv_timeout(Duration::from_millis(200))
				== Err(mpsc::RecvTimeoutError::Timeout)
		{
			// Cut a stalled X server roundtrip. If even the initial local
			// handshake has not completed, no window exists yet; connection
			// setup checks cancellation before creating any server resource.
			interrupt();
			if self.done.recv_timeout(Duration::from_millis(200))
				== Err(mpsc::RecvTimeoutError::Timeout)
			{
				return;
			}
		}
		if let Some(t) = self.thread.take() {
			let _ = t.join();
		}
	}
}

/// Premultiplied RGBA to the premultiplied BGRA that `ULW_ALPHA` and 32-bit
/// X11 visuals take, in place.
pub(super) fn bgra(pixels: &mut [u8]) {
	for pixel in pixels.as_chunks_mut::<4>().0 {
		pixel.swap(0, 2);
	}
}
