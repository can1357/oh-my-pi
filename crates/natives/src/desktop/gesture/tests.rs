use std::sync::atomic::AtomicBool;

use super::*;

#[derive(Default)]
struct Surface {
	diverted: AtomicBool,
	fail:     AtomicBool,
	events:   Mutex<Vec<Edge>>,
}
struct Fake(Arc<Surface>);
impl Route for Fake {
	fn verify(&self) -> CoreResult<()> {
		if self.0.diverted.load(Ordering::Relaxed) {
			Err(DesktopError::invalid_target("original focus lost"))
		} else {
			Ok(())
		}
	}

	fn key(&self, _: PhysicalKey) -> CoreResult<u32> {
		Ok(55)
	}

	fn emit(
		&mut self,
		edge: Edge,
		_: Point,
		_: &[Resource],
		cleanup: bool,
		submit: &mut dyn FnMut() -> CoreResult<()>,
	) -> CoreResult<()> {
		if !cleanup {
			self.verify()?;
		}
		submit()?;
		self.0.events.lock().push(edge);
		if self.0.fail.swap(false, Ordering::Relaxed) {
			Err(DesktopError::input_failed("acknowledgement lost"))
		} else {
			Ok(())
		}
	}
}
fn journal(s: &Arc<Surface>) -> Journal {
	Journal { route: Box::new(Fake(s.clone())), at: (2., 3.), held: vec![] }
}
fn hold(s: &Arc<Surface>) -> Hold {
	let now = Instant::now();
	Hold {
		journal:  journal(s),
		grant:    Some(Box::new(|| true)),
		physical: Box::new(|| true),
		hard:     now + HARD_LIMIT,
		idle:     now + IDLE_LIMIT,
		failure:  None,
	}
}
#[test]
fn focus_change_excludes_new_motion_and_releases_in_reverse() {
	let s = Arc::<Surface>::default();
	let mut h = hold(&s);
	let key = Resource::Key(55);
	let button = Resource::Button(MouseButton::Left);
	h.journal
		.send(Edge::Down(key), (2., 3.), || Ok(()))
		.unwrap();
	h.journal
		.send(Edge::Down(button), (2., 3.), || Ok(()))
		.unwrap();
	s.diverted.store(true, Ordering::Relaxed);
	assert!(h.check(Instant::now()).is_err());
	// Returning to the original focus cannot revive an invalidated handle.
	s.diverted.store(false, Ordering::Relaxed);
	assert!(h.check(Instant::now()).is_err());
	assert_eq!(*s.events.lock(), [
		Edge::Down(key),
		Edge::Down(button),
		Edge::Up(button),
		Edge::Up(key)
	]);
}
#[test]
fn revoke_user_intervention_and_expiry_release_even_without_another_step() {
	for cause in 0..3 {
		let s = Arc::<Surface>::default();
		let mut h = hold(&s);
		let k = Resource::Key(9);
		h.journal.send(Edge::Down(k), (2., 3.), || Ok(())).unwrap();
		let now = Instant::now();
		match cause {
			0 => h.grant = Some(Box::new(|| false)),
			1 => h.physical = Box::new(|| false),
			_ => h.idle = now,
		}
		assert!(h.check(now).is_err());
		assert_eq!(*s.events.lock(), [Edge::Down(k), Edge::Up(k)]);
	}
}
#[test]
fn a_chorded_drag_ends_with_the_last_button_not_the_last_key() {
	let mut j = journal(&Arc::default());
	let left = Resource::Button(MouseButton::Left);
	let right = Resource::Button(MouseButton::Right);
	for resource in [Resource::Key(9), left, right] {
		j.send(Edge::Down(resource), (2., 3.), || Ok(())).unwrap();
	}
	j.send(Edge::Up(left), (2., 3.), || Ok(())).unwrap();
	assert!(j.button_held());
	j.send(Edge::Up(right), (2., 3.), || Ok(())).unwrap();
	assert!(!j.button_held());
}

#[test]
fn cancellation_before_dispatch_never_releases_an_unsent_key() {
	let s = Arc::<Surface>::default();
	let mut j = journal(&s);
	let key = Resource::Key(9);
	assert!(
		j.send(Edge::Down(key), (0., 0.), || Err(DesktopError::cancelled("revoked")))
			.is_err()
	);
	drop(j);
	assert!(s.events.lock().is_empty());
}
#[test]
fn uncertain_down_is_released_on_drop_but_never_replayed() {
	let s = Arc::<Surface>::default();
	let mut j = journal(&s);
	s.fail.store(true, Ordering::Relaxed);
	let key = Resource::Key(9);
	let error = j.send(Edge::Down(key), (0., 0.), || Ok(())).unwrap_err();
	assert!(error.message.contains("uncertain"));
	drop(j);
	assert_eq!(*s.events.lock(), [Edge::Down(key), Edge::Up(key)]);
}
#[test]
fn competing_handle_owner_change_stale_frame_or_focus_never_authorizes_input() {
	let s = Arc::<Surface>::default();
	let a = Active {
		armed:       Armed(Arc::new((Mutex::new(hold(&s)), parking_lot::Condvar::new()))),
		handle:      "owner-1".into(),
		window:      DesktopWindow {
			id:      "w".into(),
			title:   String::new(),
			app:     "app".into(),
			pid:     Some(12),
			x:       0,
			y:       0,
			width:   40,
			height:  30,
			focused: true,
		},
		observation: "frame-4".into(),
		dimensions:  (40, 30),
		pixel:       (2., 3.),
	};
	let mut w = a.window.clone();
	assert!(a.bound("owner-2", "frame-4", &w).is_err());
	assert!(a.bound("owner-1", "frame-3", &w).is_err());
	w.pid = Some(13);
	assert!(a.bound("owner-1", "frame-4", &w).is_err());
	w.pid = Some(12);
	w.focused = false;
	assert!(a.bound("owner-1", "frame-4", &w).is_err());
	w.focused = true;
	w.id = "other".into();
	assert!(a.bound("owner-1", "frame-4", &w).is_err());
	assert!(s.events.lock().is_empty());
}
#[test]
fn cleanup_keeps_releasing_other_resources_when_one_up_is_unconfirmed() {
	let s = Arc::<Surface>::default();
	let mut j = journal(&s);
	let keys = [Resource::Key(1), Resource::Key(2)];
	for k in keys {
		j.send(Edge::Down(k), (0., 0.), || Ok(())).unwrap();
	}
	s.fail.store(true, Ordering::Relaxed);
	assert!(j.release_all().is_err());
	drop(j);
	assert_eq!(*s.events.lock(), [
		Edge::Down(keys[0]),
		Edge::Down(keys[1]),
		Edge::Up(keys[1]),
		Edge::Up(keys[0])
	]);
}
