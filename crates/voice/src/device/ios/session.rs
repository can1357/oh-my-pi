//! `AVAudioSession` is process-wide. Serialize opening and closing units,
//! not their audio callbacks or the microphone permission prompt.

use std::ptr::NonNull;

use block2::RcBlock;
use objc2::{
	MainThreadMarker, class, msg_send,
	rc::{Retained, autoreleasepool},
	runtime::{AnyObject, Bool, NSObjectProtocol, ProtocolObject},
};
use objc2_foundation::{NSError, NSNotification, NSNotificationCenter, NSNumber, NSString};
use parking_lot::Mutex;

use super::{AudioOutputUnitStart, AudioUnit, Callback, DeviceConfig, Stream, VoiceResult};

#[link(name = "AVFAudio", kind = "framework")]
unsafe extern "C" {
	static AVAudioSessionCategoryPlayAndRecord: &'static NSString;
	static AVAudioSessionModeVoiceChat: &'static NSString;
	static AVAudioSessionInterruptionNotification: &'static NSString;
	static AVAudioSessionInterruptionTypeKey: &'static NSString;
	static AVAudioSessionInterruptionOptionKey: &'static NSString;
}

const ALLOW_BLUETOOTH_HFP: usize = 0x4;
const DEFAULT_TO_SPEAKER: usize = 0x8;
const NOTIFY_OTHERS_ON_DEACTIVATION: usize = 1;
const INTERRUPTION_ENDED: usize = 0;
const SHOULD_RESUME: usize = 1;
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

struct Active {
	previous: Previous,
	observer: Retained<ProtocolObject<dyn NSObjectProtocol>>,
	units:    Vec<AudioUnit>,
}

#[allow(
	clippy::non_send_fields_in_send_ty,
	reason = "AVAudioSession strings are immutable and the observer token is opaque to the backend"
)]
// SAFETY: The session lock protects the non-owning unit handles through
// disposal. The saved immutable strings and notification registration can
// be released on any thread; the token is only used to remove the observer.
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
		let block = RcBlock::new(|note: NonNull<NSNotification>| {
			// SAFETY: The center provides a live notification for the block.
			interrupted(unsafe { note.as_ref() });
		});
		// SAFETY: Observe this session only. The block captures nothing and
		// can run on the posting thread; the center copies it.
		let observer = unsafe {
			NSNotificationCenter::defaultCenter().addObserverForName_object_queue_usingBlock(
				Some(AVAudioSessionInterruptionNotification),
				Some(session),
				None,
				&block,
			)
		};
		Ok(Self { previous, observer, units: Vec::new() })
	}
}

impl Drop for Active {
	fn drop(&mut self) {
		let session = shared();
		// SAFETY: The token came from this center. Deactivate after all our
		// units have stopped, notifying apps that can resume playback.
		let _: SessionResult = unsafe {
			NSNotificationCenter::defaultCenter().removeObserver((*self.observer).as_ref());
			msg_send![&*session, setActive: false, withOptions: NOTIFY_OTHERS_ON_DEACTIVATION, error: _]
		};
		self.previous.restore(&session);
	}
}

fn interrupted(note: &NSNotification) {
	let Some(info) = note.userInfo() else { return };
	let number = |key: &NSString| {
		info.objectForKey(key).and_then(|value| {
			value
				.downcast_ref::<NSNumber>()
				.map(NSNumber::unsignedIntegerValue)
		})
	};
	// SAFETY: Both keys are immutable NSString constants.
	let (kind, options) = unsafe {
		(number(AVAudioSessionInterruptionTypeKey), number(AVAudioSessionInterruptionOptionKey))
	};
	if kind != Some(INTERRUPTION_ENDED) || options.unwrap_or_default() & SHOULD_RESUME == 0 {
		return;
	}
	let active = ACTIVE.lock();
	if let Some(active) = &*active
		&& activate(&shared()).is_ok()
	{
		for &unit in &active.units {
			// SAFETY: Only initialized units are registered. Stop and disposal
			// take the same lock, so they cannot race the restart.
			unsafe { AudioOutputUnitStart(unit) };
		}
	}
}

pub(super) fn start(config: DeviceConfig, callback: Callback) -> VoiceResult<Stream> {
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
				active.units.push(stream.unit);
				Ok(stream)
			},
			Err((error, context)) => {
				if active.units.is_empty() {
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

pub(super) fn stop(stream: Stream) -> VoiceResult<()> {
	autoreleasepool(|_| {
		let mut state = ACTIVE.lock();
		let unit = stream.unit;
		let (result, context) = stream.stop();
		if let Some(active) = &mut *state {
			active.units.retain(|&other| other != unit);
			if active.units.is_empty() {
				*state = None;
			}
		}
		// A callback can itself own another device. Drop it outside the
		// control lock so its destructor may synchronously stop that unit.
		drop(state);
		drop(context);
		result
	})
}
