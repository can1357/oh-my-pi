//! `AVAudioSession` is process-wide. Serialize opening and closing units,
//! not their audio callbacks or the microphone permission prompt.

use std::{
	ptr::NonNull,
	sync::{Arc, atomic::AtomicBool},
};

use block2::RcBlock;
use objc2::{
	MainThreadMarker, class, msg_send,
	rc::{Retained, autoreleasepool},
	runtime::{AnyObject, Bool, NSObjectProtocol, ProtocolObject},
};
use objc2_foundation::{NSError, NSNotification, NSNotificationCenter, NSNumber, NSString};
use parking_lot::Mutex;

use super::{
	super::recovery::{Event, Recovery, Restart},
	AudioOutputUnitStart, AudioOutputUnitStop, Callback, DeviceConfig, Stream, VoiceResult,
};

#[link(name = "AVFAudio", kind = "framework")]
unsafe extern "C" {
	static AVAudioSessionCategoryPlayAndRecord: &'static NSString;
	static AVAudioSessionModeVoiceChat: &'static NSString;
	static AVAudioSessionInterruptionNotification: &'static NSString;
	static AVAudioSessionInterruptionTypeKey: &'static NSString;
	static AVAudioSessionInterruptionReasonKey: &'static NSString;
	static AVAudioSessionMediaServicesWereResetNotification: &'static NSString;
}

#[link(name = "UIKit", kind = "framework")]
unsafe extern "C" {
	static UIApplicationDidBecomeActiveNotification: &'static NSString;
	static UIApplicationWillResignActiveNotification: &'static NSString;
}

const ALLOW_BLUETOOTH_HFP: usize = 0x4;
const DEFAULT_TO_SPEAKER: usize = 0x8;
const NOTIFY_OTHERS_ON_DEACTIVATION: usize = 1;
const INTERRUPTION_ENDED: usize = 0;
const INTERRUPTION_BEGAN: usize = 1;
/// `AVAudioSessionInterruptionReasonAppWasSuspended`, sent before iOS 16.
const APP_WAS_SUSPENDED: usize = 1;
const PERMISSION_GRANTED: usize = u32::from_be_bytes(*b"grnt") as usize;
const PERMISSION_UNDETERMINED: usize = u32::from_be_bytes(*b"undt") as usize;

fn shared() -> Retained<AnyObject> {
	// SAFETY: AVFAudio's sharedInstance returns the process's AVAudioSession.
	unsafe { msg_send![class!(AVAudioSession), sharedInstance] }
}

fn microphone(session: &AnyObject) -> VoiceResult<()> {
	// SAFETY: The iOS 16-compatible recordPermission is an NSUInteger enum.
	let permission: usize = unsafe { msg_send![session, recordPermission] };
	let granted = match permission {
		PERMISSION_GRANTED => true,
		PERMISSION_UNDETERMINED => {
			// LivePeerCore opens the mic on a worker. Never block the UI
			// thread that presents the first-use prompt.
			let (tx, rx) = flume::bounded(1);
			let reply = RcBlock::new(move |allowed: Bool| {
				let _ = tx.send(allowed.as_bool());
			});
			// SAFETY: The session copies this void (^)(BOOL) completion for
			// asynchronous delivery. Its sole capture is a thread-safe sender.
			let _: () = unsafe { msg_send![session, requestRecordPermission: &*reply] };
			if MainThreadMarker::new().is_some() {
				return Err("Allow microphone access, then start recording again".to_owned());
			}
			drop(reply);
			rx.recv()
				.map_err(|_| "Microphone permission request ended".to_owned())?
		},
		_ => false,
	};
	if !granted {
		return Err("Allow microphone access for this app in iOS Settings".to_owned());
	}
	Ok(())
}

type SessionResult = Result<(), Retained<NSError>>;

fn category(
	session: &AnyObject,
	category: &NSString,
	mode: &NSString,
	options: usize,
) -> SessionResult {
	// SAFETY: Both strings are AVAudioSession constants. Options is an
	// NSUInteger mask, and the BOOL result is paired with an NSError out.
	unsafe { msg_send![session, setCategory: category, mode: mode, options: options, error: _] }
}

fn duration(session: &AnyObject, seconds: f64) {
	// SAFETY: NSTimeInterval is a double. This is a hint, not an invariant:
	// the current route may require a different I/O slice size.
	let _: SessionResult =
		unsafe { msg_send![session, setPreferredIOBufferDuration: seconds, error: _] };
}

fn activate(session: &AnyObject) -> SessionResult {
	// SAFETY: setActive:error: takes a BOOL and returns BOOL with NSError out.
	unsafe { msg_send![session, setActive: true, error: _] }
}

struct Previous {
	category: Retained<NSString>,
	mode:     Retained<NSString>,
	options:  usize,
	duration: f64,
}

impl Previous {
	fn restore(&self, session: &AnyObject) {
		let _ = category(session, &self.category, &self.mode, self.options);
		duration(session, self.duration);
	}
}

type Observer = Retained<ProtocolObject<dyn NSObjectProtocol>>;

/// The app's shared `AVAudioSession` while any device is open. This crate sets
/// it up for a call, then deactivates it and restores the category, mode,
/// options and buffer duration it found. Whether the session was active before
/// is not restored: see the notes for host apps in [`crate::device`].
struct Active {
	previous:  Previous,
	observers: [Observer; 4],
	recovery:  Recovery,
	streams:   Vec<Stream>,
}

#[allow(
	clippy::non_send_fields_in_send_ty,
	reason = "AVAudioSession strings are immutable and the observer tokens are opaque to the \
	          backend"
)]
// SAFETY: The streams are Send, and the session lock serializes their control
// through disposal. The saved immutable strings and notification registrations
// can be released on any thread; the tokens are only used to remove observers.
unsafe impl Send for Active {}

static ACTIVE: Mutex<Option<Active>> = Mutex::new(None);

impl Active {
	fn begin(session: &AnyObject, config: DeviceConfig) -> VoiceResult<Self> {
		// SAFETY: The session getters return two immutable NSString constants,
		// an NSUInteger mask and the preferred duration in seconds (double).
		let previous = unsafe {
			Previous {
				category: msg_send![session, category],
				mode:     msg_send![session, mode],
				options:  msg_send![session, categoryOptions],
				duration: msg_send![session, preferredIOBufferDuration],
			}
		};
		// Voice chat restricts routes to duplex audio. Without VoiceProcessingIO
		// it does not load system echo cancellation or automatic gain control.
		// SAFETY: Both are immutable framework constants.
		let (play_record, voice_chat) =
			unsafe { (AVAudioSessionCategoryPlayAndRecord, AVAudioSessionModeVoiceChat) };
		category(session, play_record, voice_chat, DEFAULT_TO_SPEAKER | ALLOW_BLUETOOTH_HFP)
			.map_err(|e| format!("iOS audio category: {}", e.localizedDescription()))?;
		duration(session, f64::from(config.period_ms) / 1000.0);
		if let Err(error) = activate(session) {
			previous.restore(session);
			return Err(format!("iOS audio activation: {}", error.localizedDescription()));
		}
		// SAFETY: The four names are immutable framework constants.
		let observers = unsafe {
			[
				observe(AVAudioSessionInterruptionNotification, Some(session), interruption),
				observe(AVAudioSessionMediaServicesWereResetNotification, None, |_| {
					Some(Event::MediaServicesReset)
				}),
				observe(UIApplicationDidBecomeActiveNotification, None, |_| {
					Some(Event::AppBecameActive)
				}),
				observe(UIApplicationWillResignActiveNotification, None, |_| {
					Some(Event::AppResignedActive)
				}),
			]
		};
		Ok(Self { previous, observers, recovery: Recovery::default(), streams: Vec::new() })
	}
}

impl Drop for Active {
	fn drop(&mut self) {
		let session = shared();
		let center = NSNotificationCenter::defaultCenter();
		for observer in &self.observers {
			// SAFETY: The token came from this center.
			unsafe { center.removeObserver((**observer).as_ref()) };
		}
		// SAFETY: Deactivate after all our units have stopped, notifying apps
		// that can resume playback.
		let _: SessionResult = unsafe {
			msg_send![&*session, setActive: false, withOptions: NOTIFY_OTHERS_ON_DEACTIVATION, error: _]
		};
		self.previous.restore(&session);
	}
}

/// Pass the event that `read` finds in each notification called `name` on.
fn observe(
	name: &NSString,
	object: Option<&AnyObject>,
	read: fn(&NSNotification) -> Option<Event>,
) -> Observer {
	let block = RcBlock::new(move |note: NonNull<NSNotification>| {
		// SAFETY: The center provides a live notification for the block.
		if let Some(event) = read(unsafe { note.as_ref() }) {
			handle(event);
		}
	});
	// SAFETY: The block captures only a function pointer and can run on the
	// posting thread; the center copies it.
	unsafe {
		NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
			Some(name),
			object,
			None,
			&block,
		)
	}
}

/// The `ShouldResume` option is a hint for media players: a two-way call
/// resumes without it.
fn interruption(note: &NSNotification) -> Option<Event> {
	let info = note.userInfo()?;
	let number = |key: &NSString| {
		let value = info.objectForKey(key)?;
		Some(value.downcast_ref::<NSNumber>()?.unsignedIntegerValue())
	};
	// SAFETY: Both keys are immutable NSString constants.
	let (kind, reason) =
		unsafe { (AVAudioSessionInterruptionTypeKey, AVAudioSessionInterruptionReasonKey) };
	match number(kind)? {
		INTERRUPTION_BEGAN if number(reason) == Some(APP_WAS_SUSPENDED) => {
			Some(Event::AppWasSuspended)
		},
		INTERRUPTION_BEGAN => Some(Event::InterruptionBegan),
		INTERRUPTION_ENDED => Some(Event::InterruptionEnded),
		_ => None,
	}
}

/// Restart every unit, or dispose them all if they are lost. Dropping their
/// callbacks tells the engine that its devices are gone; a call must not stay
/// open with only one direction or none.
fn handle(event: Event) {
	let mut state = ACTIVE.lock();
	let Some(active) = &mut *state else { return };
	let streams = &active.streams;
	if active.recovery.handle(event, || restart(streams)) {
		return;
	}
	let callbacks: Vec<_> = active
		.streams
		.drain(..)
		.map(|stream| stream.stop().1)
		.collect();
	*state = None;
	// As in `stop`, drop the callbacks outside the control lock.
	drop(state);
	drop(callbacks);
}

fn restart(streams: &[Stream]) -> Restart {
	if let Err(error) = activate(&shared()) {
		return Restart::refused(error.code());
	}
	Restart::start_all(
		streams,
		// SAFETY: Only initialized units are registered. Stop and disposal take
		// the same lock, so they cannot race the restart.
		|stream| unsafe { AudioOutputUnitStart(stream.unit) },
		|stream| {
			// SAFETY: As above.
			let _ = unsafe { AudioOutputUnitStop(stream.unit) };
		},
	)
}

/// Open a unit the session owns and return the flag that stops it.
pub(super) fn start(config: DeviceConfig, callback: Callback) -> VoiceResult<Arc<AtomicBool>> {
	autoreleasepool(|_| {
		let session = shared();
		if matches!(callback, Callback::Capture(_)) {
			microphone(&session)?;
		}
		let mut state = ACTIVE.lock();
		let active = match &mut *state {
			Some(active) => active,
			None => state.insert(Active::begin(&session, config)?),
		};
		match Stream::open(config, callback) {
			Ok(stream) => {
				let stopped = Arc::clone(stream.stopped());
				active.streams.push(stream);
				Ok(stopped)
			},
			Err((error, context)) => {
				if active.streams.is_empty() {
					*state = None;
				}
				// As in `stop`, drop the callback outside the control lock.
				drop(state);
				drop(context);
				Err(error)
			},
		}
	})
}

/// Dispose the unit `stopped` belongs to, unless a failed resume already did.
pub(super) fn stop(stopped: &Arc<AtomicBool>) -> VoiceResult<()> {
	autoreleasepool(|_| {
		let mut state = ACTIVE.lock();
		let Some(active) = &mut *state else {
			return Ok(());
		};
		let Some(index) = active
			.streams
			.iter()
			.position(|stream| Arc::ptr_eq(stream.stopped(), stopped))
		else {
			return Ok(());
		};
		let (result, context) = active.streams.swap_remove(index).stop();
		if active.streams.is_empty() {
			*state = None;
		}
		// A callback can itself own another device. Drop it outside the
		// control lock so its destructor may synchronously stop that unit.
		drop(state);
		drop(context);
		result
	})
}

#[cfg(test)]
mod tests {
	use std::{sync::mpsc, time::Duration};

	use objc2_foundation::NSMutableDictionary;

	use super::{
		super::{AudioUnit, AudioUnitUninitialize, Device, tests::EXCLUSIVE},
		*,
	};
	use crate::audio::PlaybackStream;

	fn units() -> Vec<AudioUnit> {
		let state = ACTIVE.lock();
		let active = state.as_ref().expect("audio is running");
		active.streams.iter().map(|stream| stream.unit).collect()
	}

	/// Post an interruption notification without the `ShouldResume` option.
	fn post_interruption(kind: usize, reason: Option<usize>) {
		// SAFETY: The keys are NSString constants and the values NSNumbers, as
		// in the notification AVAudioSession posts.
		unsafe {
			let info: Retained<NSMutableDictionary> = NSMutableDictionary::new();
			let kind = NSNumber::new_usize(kind);
			let _: () =
				msg_send![&*info, setObject: &*kind, forKey: AVAudioSessionInterruptionTypeKey];
			if let Some(reason) = reason.map(NSNumber::new_usize) {
				let _: () =
					msg_send![&*info, setObject: &*reason, forKey: AVAudioSessionInterruptionReasonKey];
			}
			NSNotificationCenter::defaultCenter().postNotificationName_object_userInfo(
				AVAudioSessionInterruptionNotification,
				Some(&shared()),
				Some(&info),
			);
		}
	}

	fn post(name: &NSString) {
		// SAFETY: We read no user info from the notifications posted here.
		unsafe {
			NSNotificationCenter::defaultCenter()
				.postNotificationName_object_userInfo(name, None, None);
		}
	}

	#[test]
	fn audio_resumes_after_an_interruption_or_a_suspension() {
		let _exclusive = EXCLUSIVE.lock();
		let (tx, rx) = mpsc::channel();
		let mut speaker = Device::start_playback(
			DeviceConfig { sample_rate: 48_000, period_ms: 20 },
			None,
			Box::new(move |samples| {
				samples.fill(0.0);
				let _ = tx.send(());
			}),
		)
		.expect("the speaker opens");
		// SAFETY: The names are immutable NSString constants.
		let (active, resigned) = unsafe {
			(UIApplicationDidBecomeActiveNotification, UIApplicationWillResignActiveNotification)
		};
		let interruptions: [fn(&NSString, &NSString); 3] = [
			|_, _| {
				post_interruption(INTERRUPTION_BEGAN, None);
				post_interruption(INTERRUPTION_ENDED, None);
			},
			|active, _| {
				post_interruption(INTERRUPTION_BEGAN, None);
				post(active);
			},
			|active, resigned| {
				post(resigned);
				post(active);
				post_interruption(INTERRUPTION_BEGAN, Some(APP_WAS_SUSPENDED));
			},
		];
		for interrupt in interruptions {
			for unit in units() {
				// SAFETY: The speaker keeps its unit alive. Interruptions stop it.
				assert_eq!(unsafe { AudioOutputUnitStop(unit) }, 0);
			}
			while rx.try_recv().is_ok() {}
			interrupt(active, resigned);
			rx.recv_timeout(Duration::from_secs(5))
				.expect("the speaker plays again");
		}
		speaker.stop().expect("the speaker stops");
	}

	#[test]
	fn a_media_services_reset_reports_that_the_speaker_stopped() {
		let _exclusive = EXCLUSIVE.lock();
		let mut speaker = PlaybackStream::start(48_000, 0).expect("the speaker opens");
		let writer = speaker.writer().expect("the speaker is open");
		// SAFETY: The name is an immutable NSString constant.
		post(unsafe { AVAudioSessionMediaServicesWereResetNotification });
		assert_eq!(writer.write(&[0.0]), Err("Native audio playback is closed".to_owned()));
		assert_eq!(speaker.stop(), Ok(()), "stopping a lost speaker is not an error");
	}

	#[test]
	fn a_speaker_that_cannot_resume_reports_that_it_stopped() {
		let _exclusive = EXCLUSIVE.lock();
		let mut speaker = PlaybackStream::start(48_000, 0).expect("the speaker opens");
		let writer = speaker.writer().expect("the speaker is open");
		for unit in units() {
			// SAFETY: The speaker keeps its unit alive. An uninitialized unit
			// cannot start.
			unsafe {
				assert_eq!(AudioOutputUnitStop(unit), 0);
				assert_eq!(AudioUnitUninitialize(unit), 0);
			}
		}
		post_interruption(INTERRUPTION_BEGAN, None);
		post_interruption(INTERRUPTION_ENDED, None);
		assert_eq!(writer.write(&[0.0]), Err("Native audio playback is closed".to_owned()));
		assert_eq!(speaker.stop(), Ok(()), "stopping a lost speaker is not an error");
	}
}
