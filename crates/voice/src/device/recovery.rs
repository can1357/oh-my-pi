//! When the iOS backend restarts or closes its devices. Plain state without
//! OS calls, so that its tests run on every platform.

/// What iOS told the app about its audio.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Event {
	/// Another app or a phone call took the audio: every device stopped.
	InterruptionBegan,
	/// iOS stopped every device when it suspended the app. It can only say so
	/// once the app runs again, before or after the app becomes active.
	AppWasSuspended,
	/// The interruption is over. iOS does not promise to send this.
	InterruptionEnded,
	/// The app came to the front.
	AppBecameActive,
	/// The app is leaving the front, as it does before it is suspended.
	AppResignedActive,
	/// The media services restarted: the open devices never work again.
	MediaServicesReset,
}

/// How an attempt to restart every device went.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Restart {
	Running,
	/// Something of higher priority, such as a phone call, still has the audio.
	Busy,
	Failed,
}

/// `AVAudioSessionErrorCodeCannotInterruptOthers`.
const CANNOT_INTERRUPT_OTHERS: isize = u32::from_be_bytes(*b"!int") as isize;
/// `AVAudioSessionErrorCodeInsufficientPriority`: a phone call has the audio.
const INSUFFICIENT_PRIORITY: isize = u32::from_be_bytes(*b"!pri") as isize;
/// `AVAudioSessionErrorCodeSiriIsRecording`.
const SIRI_IS_RECORDING: isize = u32::from_be_bytes(*b"siri") as isize;

impl Restart {
	/// What it means that the session refused to activate, or a unit to start,
	/// with error `code`.
	pub(super) const fn refused(code: isize) -> Self {
		match code {
			CANNOT_INTERRUPT_OTHERS | INSUFFICIENT_PRIORITY | SIRI_IS_RECORDING => Self::Busy,
			_ => Self::Failed,
		}
	}

	/// Start every one of `units` or none: if `start` returns an error, an
	/// `OSStatus` other than 0, `stop` the units started before it. A call must
	/// not go on in one direction only.
	pub(super) fn start_all<U>(units: &[U], start: impl Fn(&U) -> i32, stop: impl Fn(&U)) -> Self {
		for (index, unit) in units.iter().enumerate() {
			let code = start(unit);
			if code != 0 {
				units[..index].iter().for_each(stop);
				return Self::refused(code as isize);
			}
		}
		Self::Running
	}
}

#[derive(Debug, Default)]
pub(super) struct Recovery {
	interrupted: bool,
	/// The app is at the front. Unknown, thus false, until the first event:
	/// an app that gets suspended has left the front before.
	active:      bool,
}

impl Recovery {
	/// Follow `event`, calling `restart` only if the devices are interrupted.
	/// Returns whether to keep them; the caller closes them all otherwise.
	#[must_use]
	pub(super) fn handle(&mut self, event: Event, restart: impl FnOnce() -> Restart) -> bool {
		match event {
			Event::InterruptionBegan => {
				self.interrupted = true;
				return true;
			},
			Event::AppWasSuspended => {
				self.interrupted = true;
				// Not at the front yet, the app will still become active. If it
				// already did, no other event has to follow.
				if !self.active {
					return true;
				}
			},
			Event::AppResignedActive => {
				self.active = false;
				return true;
			},
			Event::MediaServicesReset => return false,
			Event::AppBecameActive => self.active = true,
			Event::InterruptionEnded => {},
		}
		if !self.interrupted {
			return true;
		}
		match restart() {
			Restart::Running => {
				self.interrupted = false;
				true
			},
			// Opening the app during a phone call must not end a live call:
			// stay interrupted and try again on the next event.
			Restart::Busy => event != Event::InterruptionEnded,
			Restart::Failed => false,
		}
	}
}

#[cfg(test)]
mod tests {
	use std::{cell::Cell, ptr};

	use super::{Event::*, *};

	/// Handle `events` in turn, each restart going as `restart` says. Returns
	/// the number of restarts and whether the devices are still open.
	fn follow(events: &[Event], restart: Restart) -> (usize, bool) {
		let mut recovery = Recovery::default();
		let mut restarts = 0;
		let kept = events.iter().all(|&event| {
			recovery.handle(event, || {
				restarts += 1;
				restart
			})
		});
		(restarts, kept)
	}

	#[test]
	fn becoming_active_replaces_a_missing_interruption_end() {
		assert_eq!(follow(&[InterruptionBegan, AppBecameActive], Restart::Running), (1, true));
	}

	#[test]
	fn an_interruption_restarts_the_devices_once_whichever_events_end_it() {
		for ends in [[InterruptionEnded, AppBecameActive], [AppBecameActive, InterruptionEnded]] {
			let events = [InterruptionBegan, ends[0], ends[1]];
			assert_eq!(follow(&events, Restart::Running), (1, true), "{events:?}");
		}
		let twice = [InterruptionBegan, AppBecameActive, InterruptionBegan, InterruptionEnded];
		assert_eq!(follow(&twice, Restart::Running), (2, true));
	}

	#[test]
	fn a_suspended_app_restarts_the_devices_once_at_the_front() {
		for returns in [[AppBecameActive, AppWasSuspended], [AppWasSuspended, AppBecameActive]] {
			// The app was at the front before too, so that is no sign of a return.
			let events = [AppBecameActive, AppResignedActive, returns[0], returns[1]];
			assert_eq!(follow(&events, Restart::Running), (1, true), "{events:?}");
			assert_eq!(follow(&events, Restart::Failed), (1, false), "{events:?}");
		}
		let still_behind = [AppBecameActive, AppResignedActive, AppWasSuspended];
		assert_eq!(follow(&still_behind, Restart::Failed), (0, true));
	}

	#[test]
	fn only_audio_of_higher_priority_is_worth_waiting_for() {
		// The values in Apple's AudioSessionTypes.h: '!int', '!pri' and 'siri'.
		for code in [560_557_684, 561_017_449, 1_936_290_409] {
			assert_eq!(Restart::refused(code), Restart::Busy, "{code}");
		}
		// '!pla': the app may not play at all.
		assert_eq!(Restart::refused(561_015_905), Restart::Failed);
	}

	/// The session can activate just before the phone call takes the audio.
	#[test]
	fn a_phone_call_that_refuses_only_the_speaker_keeps_the_call_open() {
		let running = [Cell::new(false), Cell::new(false)];
		let [microphone, speaker] = &running;
		// '!int' and '!pri', as `AudioOutputUnitStart` returns them.
		for busy in [560_557_684, 561_017_449] {
			let restart = |speaker_status: i32| {
				let start = |unit: &Cell<bool>| {
					let status = if ptr::eq(unit, speaker) {
						speaker_status
					} else {
						0
					};
					unit.set(status == 0);
					status
				};
				Restart::start_all(&running, start, |unit| unit.set(false))
			};
			let mut recovery = Recovery::default();
			assert!(recovery.handle(InterruptionBegan, || unreachable!("nothing to restart yet")));
			assert!(recovery.handle(AppBecameActive, || restart(busy)), "{busy} closed the devices");
			assert!(!microphone.get(), "the microphone does not run without the speaker");
			assert!(recovery.handle(InterruptionEnded, || restart(0)));
			assert!(microphone.get() && speaker.get(), "both run after the phone call");
		}
	}

	#[test]
	fn becoming_active_leaves_running_devices_alone() {
		assert_eq!(follow(&[AppBecameActive], Restart::Failed), (0, true));
	}

	#[test]
	fn opening_the_app_during_a_phone_call_waits_for_the_call_to_end() {
		let mut recovery = Recovery::default();
		assert!(recovery.handle(InterruptionBegan, || unreachable!("nothing to restart yet")));
		assert!(recovery.handle(AppBecameActive, || Restart::Busy));
		let mut restarted = false;
		assert!(recovery.handle(InterruptionEnded, || {
			restarted = true;
			Restart::Running
		}));
		assert!(restarted);
	}

	#[test]
	fn devices_that_cannot_restart_are_closed() {
		for end in [InterruptionEnded, AppBecameActive] {
			assert_eq!(follow(&[InterruptionBegan, end], Restart::Failed), (1, false), "{end:?}");
		}
		assert_eq!(follow(&[InterruptionBegan, InterruptionEnded], Restart::Busy), (1, false));
	}

	#[test]
	fn a_media_services_reset_closes_the_devices() {
		assert_eq!(follow(&[MediaServicesReset], Restart::Running), (0, false));
		assert_eq!(follow(&[InterruptionBegan, MediaServicesReset], Restart::Running), (0, false));
	}
}
