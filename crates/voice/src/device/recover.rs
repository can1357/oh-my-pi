//! Loss detection, reopening and the playback queue bound for the Android
//! backend, free of `AAudio` calls so its tests run on every host.

use std::{
	sync::atomic::{AtomicBool, Ordering},
	thread,
	time::{Duration, Instant},
};

use super::DeviceConfig;
use crate::VoiceResult;

/// `AAUDIO_STREAM_STATE_DISCONNECTED`; such a stream never recovers.
const STATE_DISCONNECTED: i32 = 13;
/// How long a stream may move no frames. `AAudio` can freeze a stream across
/// a route change without reporting it disconnected. Leaves a Bluetooth
/// headset time to start.
const STALL_TIMEOUT: Duration = Duration::from_secs(2);
/// How often a backing-off worker checks for `stop`.
const POLL: Duration = Duration::from_millis(20);

/// The device side of a new stream's frame counter.
pub struct Progress {
	frames: i64,
	since:  Instant,
}

impl Progress {
	pub const fn new(now: Instant) -> Self {
		Self { frames: 0, since: now }
	}

	/// Fail once the stream is disconnected or its counter stands still.
	pub fn check(&mut self, state: i32, frames: i64, now: Instant) -> VoiceResult<()> {
		if state == STATE_DISCONNECTED {
			return Err("audio route lost".to_owned());
		}
		if frames != self.frames {
			*self = Self { frames, since: now };
		} else if self.still(now) >= STALL_TIMEOUT {
			return Err(format!("no audio moved for {} s", STALL_TIMEOUT.as_secs()));
		}
		Ok(())
	}

	/// How long the counter has stood still.
	pub fn still(&self, now: Instant) -> Duration {
		now.duration_since(self.since)
	}
}

#[derive(Clone, Copy)]
pub struct Retry {
	/// Losses in a row to recover from.
	pub limit:   u32,
	/// Added to the wait before each further reopen; the first is immediate.
	pub backoff: Duration,
	/// A stream that ran this long starts the count over.
	pub settled: Duration,
}

/// Run `stream`, replacing it when it is lost, until `stop` (`Ok`) or until
/// `retry` is exhausted (the last error). `run` consumes each stream, so a
/// lost one is released before `open` asks for the next.
pub fn keep_open<S>(
	stream: S,
	retry: Retry,
	stop: &AtomicBool,
	mut open: impl FnMut() -> VoiceResult<S>,
	mut run: impl FnMut(S) -> VoiceResult<()>,
) -> VoiceResult<()> {
	let mut opened = Ok(stream);
	let mut losses = 0;
	loop {
		let since = Instant::now();
		let Err(error) = opened.and_then(&mut run) else {
			return Ok(());
		};
		if since.elapsed() >= retry.settled {
			losses = 0;
		}
		if losses == retry.limit {
			return Err(error);
		}
		let resume = Instant::now() + retry.backoff * losses;
		while !stop.load(Ordering::Acquire) && Instant::now() < resume {
			thread::sleep(POLL.min(resume.saturating_duration_since(Instant::now())));
		}
		if stop.load(Ordering::Acquire) {
			return Ok(());
		}
		losses += 1;
		opened = open();
	}
}

/// How long to wait before one more period fits the queue the engine's drain
/// accounting assumes (`None`: it fits now). Never more than a period, so the
/// worker keeps checking on the stream. `periods` is the most that queue may
/// hold, as `playback_drain_periods` reports it.
pub fn queue_wait(queued: i64, periods: u32, config: DeviceConfig) -> Option<Duration> {
	let period = config.period_samples() as i64;
	let excess = queued - period * i64::from(periods - 1);
	(excess > 0).then(|| {
		Duration::from_secs_f64(excess.min(period) as f64 / f64::from(config.sample_rate))
			.max(Duration::from_millis(1))
	})
}

#[cfg(test)]
mod tests {
	use std::{rc::Rc, sync::mpsc};

	use super::*;

	const RETRY: Retry =
		Retry { limit: 3, backoff: Duration::ZERO, settled: Duration::from_secs(3600) };
	const STARTED: i32 = 4;

	#[test]
	fn a_route_that_never_returns_ends_the_stream() {
		let stop = AtomicBool::new(false);
		let device = Rc::new(());
		let (mut opens, mut runs) = (0, 0);
		let result = keep_open(
			Rc::clone(&device),
			RETRY,
			&stop,
			|| {
				assert_eq!(Rc::strong_count(&device), 1, "the lost stream still holds the device");
				opens += 1;
				Ok(Rc::clone(&device))
			},
			|_stream| {
				runs += 1;
				Err(format!("loss {runs}"))
			},
		);
		assert_eq!((result, opens), (Err("loss 4".to_owned()), 3));

		let mut opens = 0;
		let result = keep_open(
			(),
			RETRY,
			&stop,
			|| {
				opens += 1;
				Err(format!("busy {opens}"))
			},
			|()| Err("lost".to_owned()),
		);
		assert_eq!(result, Err("busy 3".to_owned()), "failed reopens count too");
	}

	#[test]
	fn a_settled_stream_starts_the_count_over() {
		let mut runs = 0;
		let result = keep_open(
			(),
			Retry { settled: Duration::ZERO, ..RETRY },
			&AtomicBool::new(false),
			|| Ok(()),
			|()| {
				runs += 1;
				if runs > 2 * RETRY.limit {
					Ok(())
				} else {
					Err("lost".to_owned())
				}
			},
		);
		assert_eq!(result, Ok(()));
	}

	#[test]
	fn stop_interrupts_the_backoff() {
		let stop = AtomicBool::new(false);
		let (lost, losses) = mpsc::channel();
		thread::scope(|scope| {
			let worker = scope.spawn(|| {
				keep_open(
					(),
					Retry { backoff: Duration::from_secs(60), ..RETRY },
					&stop,
					|| Ok(()),
					|()| {
						lost.send(()).unwrap();
						Err("lost".to_owned())
					},
				)
			});
			// The first reopen is immediate, the second waits a minute.
			let reopened = (0..2).try_for_each(|_| losses.recv_timeout(Duration::from_secs(5)));
			thread::sleep(POLL);
			let stopping = Instant::now();
			// Before any assertion: the scope joins the worker even when one
			// fails.
			stop.store(true, Ordering::Release);
			let ended = worker.join().unwrap();
			assert_eq!(reopened, Ok(()), "the first loss reopens at once");
			assert_eq!(ended, Ok(()));
			assert!(stopping.elapsed() < Duration::from_secs(10), "stop waited out the backoff");
		});
		assert!(losses.try_recv().is_err(), "reopened after stop");
	}

	#[test]
	fn a_frozen_or_disconnected_stream_fails() {
		let start = Instant::now();
		let mut progress = Progress::new(start);
		// Moving audio at any pace is healthy.
		let mut now = start;
		for frames in 1..=4 {
			now += STALL_TIMEOUT / 2;
			assert_eq!(progress.check(STARTED, frames, now), Ok(()));
		}
		assert_eq!(progress.check(STARTED, 4, now + STALL_TIMEOUT / 2), Ok(()));
		assert!(progress.check(STARTED, 4, now + STALL_TIMEOUT).is_err());
		assert!(progress.check(STATE_DISCONNECTED, 5, now).is_err());
	}

	/// The emulator rounds the requested 1440-frame buffer up to 2180 frames,
	/// more than the engine's drain accounting allows for.
	#[test]
	fn playback_queue_stays_within_the_drain_bound() {
		const CONFIG: DeviceConfig = DeviceConfig { sample_rate: 48_000, period_ms: 10 };
		// `AAudio`'s bound. Asking the host for its own would let a Linux
		// machine's `PulseAudio` settings change the result.
		const PERIODS: u32 = 3;
		assert_eq!(queue_wait(960, PERIODS, CONFIG), None, "a third period fits");
		assert_eq!(queue_wait(1200, PERIODS, CONFIG), Some(Duration::from_millis(5)));
		assert_eq!(queue_wait(2180, PERIODS, CONFIG), Some(Duration::from_millis(10)));
		assert_eq!(queue_wait(961, PERIODS, CONFIG), Some(Duration::from_millis(1)), "never spins");
	}
}
