//! When the iOS backend restarts or closes its devices. Plain state without
//! OS calls, so that its tests run on every platform.

/// What iOS told the app about its audio.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Event {
	/// Another app or a phone call took the audio: every device stopped.
	InterruptionBegan,
	/// The interruption is over. iOS does not promise to send this.
	InterruptionEnded,
	/// The app came to the front.
	AppBecameActive,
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

#[derive(Debug, Default)]
pub(super) struct Recovery {
	interrupted: bool,
}

impl Recovery {
	/// Follow `event`, calling `restart` only if the devices are interrupted.
	/// Returns whether to keep them; the caller closes them all otherwise.
	#[must_use]
	pub(super) fn handle(&mut self, event: Event, restart: impl FnOnce() -> Restart) -> bool {
		match event {
			Event::InterruptionBegan => {
				self.interrupted = true;
				true
			},
			Event::MediaServicesReset => false,
			Event::InterruptionEnded | Event::AppBecameActive if !self.interrupted => true,
			Event::InterruptionEnded | Event::AppBecameActive => match restart() {
				Restart::Running => {
					self.interrupted = false;
					true
				},
				// Opening the app during a phone call must not end a live call:
				// stay interrupted and try again on the next event.
				Restart::Busy => event == Event::AppBecameActive,
				Restart::Failed => false,
			},
		}
	}
}

#[cfg(test)]
mod tests {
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
