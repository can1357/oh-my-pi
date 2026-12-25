//! Window-addressed input only. One handle retains the original owner, input
//! route, grant and observation. Cleanup never resolves a replacement target.
use std::sync::atomic::{AtomicU64, Ordering};

use napi_derive::napi;

use super::{
	control,
	keys::{PhysicalKey, physical_key},
	*,
};

#[napi(object)]
#[derive(Clone, Debug)]
pub struct DesktopGestureStep {
	pub op:        String,
	pub handle:    Option<String>,
	pub x:         Option<f64>,
	pub y:         Option<f64>,
	pub key:       Option<String>,
	pub button:    Option<String>,
	pub reference: Option<String>,
	pub pages:     Option<i32>,
}

#[napi(object)]
#[derive(Debug)]
pub struct DesktopGestureReceipt {
	pub handle: String,
	/// ready, submitted (not confirmation of effect), or finished.
	pub status: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Resource {
	Key(u32),
	Button(MouseButton),
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Edge {
	Down(Resource),
	Up(Resource),
	Motion,
	Scroll(i32),
}
pub(crate) type Point = (f64, f64);

/// A route pins the owner and native destination. Only release cleanup may
/// disregard focus; it must still establish the original recipient's identity.
/// `submit` is invoked immediately before the first OS send, not at validation.
pub(crate) trait Route: Send {
	fn verify(&self) -> CoreResult<()>;
	fn key(&self, key: PhysicalKey) -> CoreResult<u32>;
	fn emit(
		&mut self,
		edge: Edge,
		at: Point,
		held: &[Resource],
		cleanup: bool,
		submit: &mut dyn FnMut() -> CoreResult<()>,
	) -> CoreResult<()>;
}

struct Journal {
	route: Box<dyn Route>,
	held:  Vec<Resource>,
	at:    Point,
}

impl Journal {
	fn button_held(&self) -> bool {
		self.held.iter().any(|r| matches!(r, Resource::Button(_)))
	}

	fn send(
		&mut self,
		edge: Edge,
		at: Point,
		validate: impl FnOnce() -> CoreResult<()>,
	) -> CoreResult<()> {
		let release = if let Edge::Up(r) = edge {
			Some(
				self
					.held
					.iter()
					.position(|entry| *entry == r)
					.ok_or_else(|| {
						DesktopError::invalid_target("that input is not held by this handle; unsent")
					})?,
			)
		} else {
			None
		};
		let held = self.held.len();
		if let Edge::Down(r) = edge {
			if self.held.contains(&r) {
				return Err(DesktopError::invalid_target("that input is already held; unsent"));
			}
			// Reserve before posting so unwinding after an ambiguous down can
			// clean up.
			self.held.push(r);
		}
		let mut attempted = false;
		let mut validate = Some(validate);
		let result = self
			.route
			.emit(edge, at, &self.held[..held], false, &mut || {
				validate
					.take()
					.ok_or_else(|| DesktopError::internal("repeated gesture dispatch boundary"))?(
				)?;
				attempted = true;
				Ok(())
			});
		if !attempted && matches!(edge, Edge::Down(_)) {
			self.held.pop();
		}
		if attempted {
			self.at = at;
			if let Some(index) = release {
				self.held.remove(index);
			}
		}
		result.map_err(|mut e| {
			e.message.push_str(if attempted {
				"; delivery uncertain; do not replay"
			} else {
				"; this step was unsent"
			});
			e
		})
	}

	fn release_all(&mut self) -> CoreResult<()> {
		let mut failure = None;
		while let Some(&r) = self.held.last() {
			let result = control::cleanup(|| {
				self
					.route
					.emit(Edge::Up(r), self.at, &self.held, true, &mut || Ok(()))
			});
			self.held.pop();
			if let Err(error) = result {
				failure.get_or_insert(error);
			}
		}
		failure.map_or(Ok(()), |e| {
			Err(DesktopError::input_failed(format!(
				"release delivery uncertain: {e}; inspect before new input"
			)))
		})
	}
}
impl Drop for Journal {
	fn drop(&mut self) {
		let _ = self.release_all();
	}
}

const HARD_LIMIT: Duration = Duration::from_secs(60);
const IDLE_LIMIT: Duration = Duration::from_secs(10);

struct Hold {
	journal:  Journal,
	// Keep the actual task lease until every attempted release has completed.
	grant:    Option<Box<dyn Fn() -> bool + Send>>,
	physical: Box<dyn Fn() -> bool + Send>,
	hard:     Instant,
	idle:     Instant,
	failure:  Option<DesktopError>,
}

impl Hold {
	fn stop(&mut self, reason: DesktopError) -> DesktopError {
		if let Some(error) = &self.failure {
			return error.clone();
		}
		let mut error = reason;
		if let Err(cleanup) = self.journal.release_all() {
			error.message.push_str("; ");
			error.message.push_str(&cleanup.message);
		}
		self.grant.take();
		self.failure = Some(error.clone());
		error
	}

	fn check(&mut self, now: Instant) -> CoreResult<()> {
		let validity = if let Some(e) = &self.failure {
			return Err(e.clone());
		} else if self.grant.as_ref().is_none_or(|valid| !valid()) {
			Err(DesktopError::cancelled("host grant revoked; gesture stopped"))
		} else if now >= self.hard || now >= self.idle {
			Err(DesktopError::timeout("gesture expired; held input released"))
		} else if !(self.physical)() {
			Err(DesktopError::new(
				ErrorCode::UserIntervened,
				"physical intervention stopped the gesture",
			))
		} else {
			self.journal.route.verify()
		};
		validity.map_err(|error| self.stop(error))
	}
}

struct Armed(Arc<(Mutex<Hold>, parking_lot::Condvar)>);
impl Armed {
	fn new(
		journal: Journal,
		grant: Box<dyn Fn() -> bool + Send>,
		physical: Box<dyn Fn() -> bool + Send>,
	) -> CoreResult<Self> {
		let now = Instant::now();
		let this = Self(Arc::new((
			Mutex::new(Hold {
				journal,
				grant: Some(grant),
				physical,
				hard: now + HARD_LIMIT,
				idle: now + IDLE_LIMIT,
				failure: None,
			}),
			parking_lot::Condvar::new(),
		)));
		let watch = Arc::clone(&this.0);
		// Cleanup cannot depend on the session worker returning from a capture
		// or an accessibility provider. Serialize transitions, never duplicate
		// them.
		thread::Builder::new()
			.name("omp-window-gesture".into())
			.spawn(move || {
				let (lock, wake) = &*watch;
				let mut hold = lock.lock();
				loop {
					if hold.check(Instant::now()).is_err() {
						break;
					}
					let deadline = hold
						.hard
						.min(hold.idle)
						.min(Instant::now() + Duration::from_millis(100));
					wake.wait_until(&mut hold, deadline);
				}
			})
			.map_err(|e| {
				DesktopError::internal(format!("cannot start gesture release monitor: {e}"))
			})?;
		Ok(this)
	}

	fn lock(&self) -> parking_lot::MutexGuard<'_, Hold> {
		self.0.0.lock()
	}

	fn stop(&self, reason: DesktopError) -> DesktopError {
		let error = self.lock().stop(reason);
		self.0.1.notify_all();
		error
	}
}
impl Drop for Armed {
	fn drop(&mut self) {
		self.stop(DesktopError::cancelled("window gesture closed"));
	}
}

struct Active {
	armed:       Armed,
	handle:      String,
	window:      DesktopWindow,
	observation: String,
	dimensions:  (u32, u32),
	pixel:       Point,
}

impl Active {
	fn bound(&self, handle: &str, observation: &str, window: &DesktopWindow) -> CoreResult<()> {
		if self.handle == handle && self.observation == observation && exact(&self.window, window) {
			Ok(())
		} else {
			Err(DesktopError::invalid_target("gesture handle, observation or target changed; unsent"))
		}
	}
}

#[derive(Default)]
pub(super) struct Gestures(Option<Active>, Option<(String, DesktopError)>);
impl Gestures {
	pub(super) const fn active(&self) -> bool {
		self.0.is_some()
	}

	fn invalidate(&mut self, mut reason: DesktopError) {
		if let Some(a) = self.0.take() {
			reason = a.armed.stop(reason);
			self.1 = Some((a.handle, reason));
		}
	}
}

fn exact(a: &DesktopWindow, b: &DesktopWindow) -> bool {
	a.pid.is_some()
		&& a.pid == b.pid
		&& a.id == b.id
		&& b.focused
		&& (a.x, a.y, a.width, a.height) == (b.x, b.y, b.width, b.height)
}
fn point(step: &DesktopGestureStep) -> CoreResult<Point> {
	step
		.x
		.zip(step.y)
		.filter(|(x, y)| x.is_finite() && y.is_finite())
		.ok_or_else(|| {
			DesktopError::invalid_coordinate_frame("gesture requires finite x and y; unsent")
		})
}
fn button(step: &DesktopGestureStep) -> CoreResult<Resource> {
	MouseButton::parse(step.button.as_deref()).map(Resource::Button)
}

impl Worker {
	pub(super) fn stop_gestures(&mut self) {
		if self.gestures.active() {
			self.cursor.button(false);
			self.gestures.invalidate(DesktopError::cancelled(
				"gesture stopped; prior input may be partial; no new input sent",
			));
		}
	}

	pub(super) fn poll_gestures(&mut self) {
		let Some(a) = self.gestures.0.as_ref() else {
			return;
		};
		let error = a.armed.lock().failure.clone();
		if let Some(e) = error {
			// The monitor released the inputs without another gesture step.
			self.cursor.button(false);
			self.gestures.invalidate(e);
		}
	}

	pub(super) fn gesture(
		&mut self,
		target: &Target,
		observation: &str,
		step: &DesktopGestureStep,
		token: &OperationToken,
	) -> CoreResult<DesktopGestureReceipt> {
		let result = self.gesture_step(target, observation, step, token);
		if let Err(error) = result {
			self.cursor.button(false);
			if let Some(active) = self.gestures.0.take() {
				let error = if active.armed.lock().failure.is_some() {
					error
				} else {
					active.armed.stop(error)
				};
				self.gestures.1 = Some((active.handle, error.clone()));
				return Err(error);
			}
			return Err(error);
		}
		result
	}

	fn gesture_step(
		&mut self,
		target: &Target,
		observation: &str,
		step: &DesktopGestureStep,
		token: &OperationToken,
	) -> CoreResult<DesktopGestureReceipt> {
		let Target::Window(_) = target else {
			return Err(DesktopError::invalid_target(
				"gesture requires an exact observed window; unsent",
			));
		};
		if !token.task_granted() {
			return Err(DesktopError::permission_denied(
				"host-approved task control required; unsent",
			));
		}
		let (frame, window) = self.require_observation(target, observation)?;
		let w = window
			.filter(|w| w.focused && w.pid.is_some())
			.ok_or_else(|| {
				DesktopError::invalid_target(
					"window no longer has verified ownership and focus; unsent",
				)
			})?;
		let start = matches!(step.op.as_str(), "start" | "startDrag");
		if start {
			if step.handle.is_some() || self.gestures.active() {
				return Err(DesktopError::input_busy("only one gesture may own input; unsent"));
			}
			let pixel = point(step)?;
			let at = frame.map_point(pixel.0, pixel.1, Some(&w))?;
			let grant = token.retain_task_control()?;
			#[cfg(target_os = "macos")]
			let physical = self.listener.gesture_guard()?;
			#[cfg(not(target_os = "macos"))]
			let physical = || true; // X11/Win32 routes themselves verify physical input.
			let route = self.backend()?.gesture_route(&w)?;
			route.verify()?;
			static NEXT: AtomicU64 = AtomicU64::new(1);
			let armed =
				Armed::new(Journal { route, held: vec![], at }, Box::new(grant), Box::new(physical))?;
			let id = NEXT
				.try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
				.map_err(|_| DesktopError::internal("gesture handles exhausted"))?;
			self.gestures.0 = Some(Active {
				armed,
				handle: format!("gesture:{id}"),
				window: w.clone(),
				observation: observation.into(),
				dimensions: frame.dimensions(),
				pixel,
			});
		}
		self.poll_gestures();
		let a = self.gestures.0.as_ref().ok_or_else(|| {
			self
				.gestures
				.1
				.as_ref()
				.filter(|(h, _)| Some(h) == step.handle.as_ref())
				.map_or_else(
					|| {
						DesktopError::cancelled(
							"gesture expired or target/user state changed; no new input sent",
						)
					},
					|(_, error)| error.clone(),
				)
		})?;
		let rebind = step.op == "rebindObservation";
		a.bound(
			if start {
				&a.handle
			} else {
				step.handle.as_deref().unwrap_or("")
			},
			if rebind { &a.observation } else { observation },
			&w,
		)?;
		a.armed.lock().check(Instant::now())?;
		let pixel = match step.op.as_str() {
			"advance" => point(step)?,
			"moveRelative" => {
				let d = point(step)?;
				(a.pixel.0 + d.0, a.pixel.1 + d.1)
			},
			_ => a.pixel,
		};
		let at = frame.map_point(pixel.0, pixel.1, Some(&w))?;
		let edge = match step.op.as_str() {
			"start" | "finish" => None,
			"rebindObservation" => {
				if a.dimensions != frame.dimensions() || a.armed.lock().journal.at != at {
					return Err(DesktopError::invalid_coordinate_frame(
						"new observation changes the gesture coordinate frame; unsent",
					));
				}
				None
			},
			"advance" | "moveRelative" => Some(Edge::Motion),
			"startDrag" | "holdButton" => Some(Edge::Down(button(step)?)),
			"releaseButton" => Some(Edge::Up(button(step)?)),
			"holdKey" | "releaseKey" => {
				let key = physical_key(
					step
						.key
						.as_deref()
						.ok_or_else(|| DesktopError::invalid_key("key required"))?,
				)?;
				let r = Resource::Key(a.armed.lock().journal.route.key(key)?);
				Some(if step.op == "holdKey" {
					Edge::Down(r)
				} else {
					Edge::Up(r)
				})
			},
			"scrollPage" | "scrollElement" => {
				if !a.armed.lock().journal.held.is_empty() {
					return Err(DesktopError::invalid_target(
						"release held keys/buttons before scrolling; unsent",
					));
				}
				let pages = step.pages.unwrap_or(1);
				if !matches!(pages, -1 | 1) {
					return Err(DesktopError::invalid_target(
						"one signed page per boundary is required; unsent",
					));
				}
				let height = if step.op == "scrollElement" {
					let reference = step.reference.as_deref().ok_or_else(|| {
						DesktopError::invalid_target("scrollElement requires an observed element ref")
					})?;
					self.registry.require_actionable(reference)?;
					let element = self.registry.resolve(reference)?;
					let ax = self.ax()?;
					if !element.identified()
						|| !ax.alive(&element)
						|| ax.window_id(&element, std::slice::from_ref(&w))? != w.id
					{
						return Err(DesktopError::stale_ref(
							"element identity or ownership could not be verified; unsent",
						));
					}
					let bounds = ax.props(&element)?.bounds.ok_or_else(|| {
						DesktopError::invalid_target("element has no verified bounds; unsent")
					})?;
					if !(at.0 >= bounds.x
						&& at.0 < bounds.x + bounds.width
						&& at.1 >= bounds.y
						&& at.1 < bounds.y + bounds.height)
					{
						return Err(DesktopError::invalid_target(
							"gesture anchor is outside observed element; unsent",
						));
					}
					let mut hit = ax.element_at(at.0, at.1)?;
					let mut matched = false;
					for _ in 0..64 {
						let Some(node) = hit else { break };
						if node == element {
							matched = true;
							break;
						}
						hit = ax.parent(&node)?;
					}
					if !matched {
						return Err(DesktopError::invalid_target(
							"observed element is not at the gesture anchor; unsent",
						));
					}
					bounds.height.min(f64::from(w.height))
				} else {
					f64::from(w.height)
				};
				if !height.is_finite() || height < 1. {
					return Err(DesktopError::invalid_coordinate_frame("invalid scroll extent; unsent"));
				}
				Some(Edge::Scroll((height.min(f64::from(i32::MAX)) as i32) * pages))
			},
			_ => return Err(DesktopError::invalid_target("unknown gesture step; unsent")),
		};
		let a = self.gestures.0.as_mut().expect("gesture validated");
		let mut hold = a.armed.lock();
		hold.check(Instant::now())?;
		let status = if let Some(edge) = edge {
			self.cursor.track(at, cursor::Scope::window(&w));
			let Hold { journal, physical, grant, hard, idle, .. } = &mut *hold;
			journal.send(edge, at, || {
				if !(physical)() {
					return Err(DesktopError::new(
						ErrorCode::UserIntervened,
						"physical input during gesture",
					));
				}
				if grant.as_ref().is_none_or(|live| !live()) || Instant::now() >= (*idle).min(*hard) {
					return Err(DesktopError::cancelled("gesture authorization expired"));
				}
				token.check()?;
				control::dispatching()
			})?;
			if let Edge::Down(Resource::Button(_)) | Edge::Up(Resource::Button(_)) = edge {
				// Releasing one button need not end a chorded drag.
				self.cursor.button(journal.button_held());
			}
			// The OS accepting a post is not evidence that the target processed
			// it. If the boundary changed during delivery, invalidate without
			// replay (including the remaining releases).
			hold.check(Instant::now()).map_err(|mut error| {
				error.message.push_str(
					"; the step was submitted before this change; delivery uncertain, do not replay",
				);
				error
			})?;
			a.pixel = pixel;
			"submitted"
		} else if step.op == "finish" {
			control::dispatching()?;
			hold.journal.release_all()?;
			self.cursor.button(false);
			"finished"
		} else {
			if rebind {
				a.observation = observation.into();
			}
			"ready"
		};
		hold.idle = Instant::now() + IDLE_LIMIT;
		drop(hold);
		let receipt = DesktopGestureReceipt { handle: a.handle.clone(), status: status.into() };
		if status == "finished" {
			self.gestures.0.take();
		}
		Ok(receipt)
	}
}

#[cfg(test)]
mod tests;

#[napi]
impl DesktopSession {
	#[napi]
	pub fn gesture(
		&self,
		target: String,
		observation: String,
		step: DesktopGestureStep,
	) -> napi::Result<task::Promise<DesktopGestureReceipt>> {
		let c = Arc::clone(&self.core);
		let token = c.cancellation.token();
		Ok(task::blocking("desktop.gesture", (), move |_| {
			match c.call(token, |reply| Request::Gesture {
				target: Target::parse(&target),
				observation,
				step,
				reply,
			})? {
				Response::Gesture(receipt) => Ok(receipt),
				_ => Err(DesktopError::internal("unexpected gesture response")),
			}
			.map_err(Into::into)
		}))
	}
}
