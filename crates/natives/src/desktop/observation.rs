//! Identity of a *delivered* full coordinate frame. The identity rides in
//! `Worker::frames`: its existing rendezvous/rollback transaction covers the
//! identity and geometry together. Crops never install a new full frame.

use std::{
	sync::{
		Arc, OnceLock,
		atomic::{AtomicU64, Ordering},
	},
	time::Instant,
};

use super::{
	AxSnapshot, AxSnapshotOptions, CoreResult, DesktopError, DesktopWindow, FrameGeometry, Target,
	Worker, ax,
};

static EPOCH: OnceLock<Instant> = OnceLock::new();
static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

/// Time at which the worker acquired the native RGBA buffer, not its PNG
/// encoding time or a timer tick. Shared by all sessions in this process.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Acquisition {
	instant:          Instant,
	buffer_timestamp: bool,
}

impl Acquisition {
	pub(super) fn now() -> Self {
		let instant = Instant::now();
		EPOCH.get_or_init(|| instant);
		Self { instant, buffer_timestamp: false }
	}

	pub(super) fn at(instant: Instant) -> Self {
		EPOCH.get_or_init(|| instant);
		Self { instant, buffer_timestamp: true }
	}

	pub(super) const fn kind(self) -> &'static str {
		if self.buffer_timestamp {
			"buffer"
		} else {
			"read"
		}
	}

	pub(super) fn millis(self) -> f64 {
		let epoch = *EPOCH.get_or_init(|| self.instant);
		if self.instant >= epoch {
			self.instant.duration_since(epoch).as_secs_f64() * 1000.0
		} else {
			-epoch.duration_since(self.instant).as_secs_f64() * 1000.0
		}
	}
}

#[derive(Debug, PartialEq, Eq)]
struct Owner {
	id:     String,
	pid:    u32,
	app:    String,
	bounds: (i32, i32, u32, u32),
}

impl Owner {
	fn from_window(w: &DesktopWindow) -> Option<Self> {
		Some(Self {
			id:     w.id.clone(),
			pid:    w.pid.filter(|pid| *pid != 0)?,
			app:    w.app.clone(),
			bounds: (w.x, w.y, w.width, w.height),
		})
	}

	fn matches(&self, w: &DesktopWindow) -> bool {
		w.pid == Some(self.pid)
			&& self.id == w.id
			&& self.app == w.app
			&& self.bounds == (w.x, w.y, w.width, w.height)
	}
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct ObservationId {
	pub(super) id:       String,
	pub(super) acquired: Acquisition,
	target:              Target,
	/// Identity plus the actual post-acquisition title for comparison with a
	/// user-reviewed descriptor. A rename alone is not window identity reuse.
	owner:               Option<(Owner, String)>,
}

impl ObservationId {
	/// With no trustworthy owner or isolation, the image remains an ordinary
	/// screenshot. It cannot authorize a raw feed or strict target action.
	pub(super) fn record(
		target: &Target,
		before: Option<&DesktopWindow>,
		after: Option<&DesktopWindow>,
		isolated: bool,
		usable: bool,
		acquired: Acquisition,
	) -> CoreResult<Option<Arc<Self>>> {
		if !usable
			|| (!matches!(target, Target::Window(_))
				&& !matches!(target.display_selector(), Some(super::DisplaySelector::Id(_))))
		{
			// A read of "active", "all" or the desktop is not an identified target
			// for an ongoing gesture, annotation, or subscription.
			return Ok(None);
		}
		let owner = if let Target::Window(id) = target {
			if !isolated {
				return Ok(None);
			}
			let Some(owner) = before.and_then(Owner::from_window) else {
				return Ok(None);
			};
			let current = after
				.filter(|w| &owner.id == id && owner.matches(w))
				.ok_or_else(drift)?;
			Some((owner, current.title.clone()))
		} else {
			None
		};
		let generation = NEXT_GENERATION
			.try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
			.map_err(|_| DesktopError::internal("observation generations exhausted"))?;
		Ok(Some(Arc::new(Self {
			id: format!("obs-{generation:x}"),
			acquired,
			owner,
			target: target.clone(),
		})))
	}

	pub(super) fn owner_metadata(&self) -> Option<(&str, u32, &str, &str)> {
		let (owner, title) = self.owner.as_ref()?;
		Some((&owner.id, owner.pid, &owner.app, title))
	}

	fn validate(&self, target: &Target, current: Option<&DesktopWindow>) -> CoreResult<()> {
		if self.target == *target
			&& match (&self.owner, current) {
				(Some((owner, _)), Some(w)) => owner.matches(w),
				(None, None) => !matches!(target, Target::Window(_)),
				_ => false,
			} {
			Ok(())
		} else {
			Err(drift())
		}
	}
}

fn drift() -> DesktopError {
	DesktopError::invalid_coordinate_frame(
		"observation target, owner or geometry changed; capture again",
	)
}

impl Worker {
	pub(super) fn observation_owner(
		&mut self,
		target: &Target,
	) -> CoreResult<Option<DesktopWindow>> {
		if matches!(target, Target::Window(_)) {
			self.window(target).map(Some)
		} else {
			Ok(None)
		}
	}

	pub(super) fn require_observation(
		&mut self,
		target: &Target,
		id: &str,
	) -> CoreResult<(FrameGeometry, Option<DesktopWindow>)> {
		let (frame, current) = self.require_pixel_observation(target, id)?;
		if frame.source_local_only {
			return Err(DesktopError::unsupported(
				"portal frame establishes stream pixels, not current global coordinates or \
				 accessibility scope",
			));
		}
		Ok((frame, current))
	}

	pub(super) fn require_pixel_observation(
		&mut self,
		target: &Target,
		id: &str,
	) -> CoreResult<(FrameGeometry, Option<DesktopWindow>)> {
		let frame = self.frame(target)?;
		let stamp = frame
			.observation
			.as_ref()
			.filter(|s| s.id == id && s.target == *target)
			.ok_or_else(|| {
				DesktopError::invalid_coordinate_frame(
					"not the latest delivered observation of this target",
				)
			})?;
		let checked = (|| {
			self.backend()?.validate_scoped_session()?;
			let current = self.observation_owner(target)?;
			stamp.validate(target, current.as_ref())?;
			self.backend()?.validate_observation_layout(&frame)?;
			frame.validate_window(current.as_ref())?;
			frame.validate_observed_source(target, current.as_ref())?;
			if let Some(window) = &current {
				let backend = self.backend()?;
				if !backend.window_capture_isolated() {
					return Err(DesktopError::unsupported(
						"backend does not isolate this window's pixels",
					));
				}
				backend.validate_isolated_window(window, &frame)?;
			}
			let state = self
				.backend()?
				.screen_state(target.display_selector().as_ref());
			if state.locked || state.display_asleep || self.window_covered(target)? {
				return Err(DesktopError::window_unavailable(
					"observation is locked, asleep or covered",
				));
			}
			Ok(current)
		})();
		match checked {
			Ok(current) => Ok((frame, current)),
			Err(error) => {
				// Do not resurrect this observation if a reused id moves back into
				// the same place or the screen unlocks. A wrong supplied id above
				// never revokes a different, valid observation.
				if let Some(frame) = self.frames.get_mut(target.key()) {
					frame.observation = None;
				}
				Err(error)
			},
		}
	}

	/// A display frame's AX is a window tree, never a display-wide query. Fix
	/// the exact root *before* walking, and verify that same visible window
	/// after the walk. Wayland's `focused_keyboard_window` rejects toolkit
	/// bounds that are merely window-relative rather than global.
	pub(super) fn observation_snapshot(
		&mut self,
		target: &Target,
		options: &AxSnapshotOptions,
	) -> CoreResult<AxSnapshot> {
		let frame = self.frame(target)?;
		if frame.source_local_only {
			return Err(DesktopError::unsupported(
				"portal frame cannot locate a window's accessibility tree on the current monitor \
				 layout",
			));
		}
		if let Some(stamp) = &frame.observation {
			self.require_observation(target, &stamp.id)?;
		}
		if matches!(target, Target::Window(_)) {
			let tree = self.snapshot(target, options)?;
			if let Some(stamp) = &frame.observation {
				self.require_observation(target, &stamp.id)?;
			}
			return Ok(tree);
		}
		let window = self.backend()?.focused_keyboard_window()?;
		if !frame.contains_ax_window(&window) {
			return Err(DesktopError::invalid_target(
				"focused accessibility window is not entirely on a captured display",
			));
		}
		let owner = Owner::from_window(&window).ok_or_else(|| {
			DesktopError::invalid_target("cannot bind focused accessibility window to a process")
		})?;
		let covered = self.backend()?.window_covered(&owner.id);
		let root = ax::WindowRoot::listed(self.ax()?, window)?;
		let backend = self
			.backend
			.as_mut()
			.map_err(|e| e.clone())?
			.ax()
			.ok_or_else(DesktopError::ax_unsupported)?;
		let mut tree = ax::snapshot(backend, &mut self.registry, &root, options)?;
		let after = self.backend()?.focused_keyboard_window()?;
		if !owner.matches(&after) || !frame.contains_ax_window(&after) {
			return Err(drift());
		}
		self.backend()?.validate_observation_layout(&frame)?;
		tree.covered = covered || self.backend()?.window_covered(&owner.id);
		Ok(tree)
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn window() -> DesktopWindow {
		DesktopWindow {
			id:      "w".into(),
			title:   "document".into(),
			app:     "editor".into(),
			pid:     Some(42),
			x:       0,
			y:       0,
			width:   100,
			height:  60,
			focused: true,
		}
	}

	#[test]
	fn observation_refuses_reuse_drift_loss_and_monitor_crops() {
		let before = window();
		let target = Target::Window(before.id.clone());
		let record = |after: Option<&DesktopWindow>, isolated| {
			ObservationId::record(&target, Some(&before), after, isolated, true, Acquisition::now())
		};
		let stamp = record(Some(&before), true).unwrap().unwrap();
		for changed in [
			DesktopWindow { pid: Some(99), ..window() },
			DesktopWindow { app: "other".into(), ..window() },
			DesktopWindow { x: 1, ..window() },
			DesktopWindow { width: 20, ..window() },
		] {
			assert!(record(Some(&changed), true).is_err());
			assert!(stamp.validate(&target, Some(&changed)).is_err());
		}
		assert!(stamp.validate(&target, None).is_err());
		assert!(record(Some(&before), false).unwrap().is_none());
		assert!(
			stamp
				.validate(&target, Some(&DesktopWindow { title: "saved".into(), ..window() }))
				.is_ok()
		);
		let saved = DesktopWindow { title: "saved".into(), ..window() };
		let updated = record(Some(&saved), true).unwrap().unwrap();
		assert_eq!(updated.owner_metadata(), Some(("w", 42, "editor", "saved")));
	}

	#[test]
	fn display_observation_never_authorizes_an_off_display_ax_tree() {
		use super::super::DesktopDisplay;
		let d = DesktopDisplay {
			id:           "left".into(),
			name:         "left".into(),
			x:            -100,
			y:            0,
			width:        100,
			height:       100,
			scale:        1.,
			pixel_x:      0,
			pixel_y:      0,
			pixel_width:  100,
			pixel_height: 100,
			is_primary:   false,
		};
		let mut frame = FrameGeometry::for_displays(&[d]);
		assert!(
			frame
				.validate_observed_source(&Target::parse("display:left"), None)
				.is_ok()
		);
		assert!(
			frame
				.validate_observed_source(&Target::parse("display:right"), None)
				.is_err()
		);
		assert!(frame.contains_ax_window(&DesktopWindow { x: -100, ..window() }));
		assert!(!frame.contains_ax_window(&DesktopWindow { x: -50, ..window() }));
		assert!(!frame.contains_ax_window(&window()));
		frame.source_local_only = true;
		assert!(!frame.contains_ax_window(&DesktopWindow { x: -100, ..window() }));
		frame.source_generation = Some(9);
		let mut rebound = frame.clone();
		rebound.source_generation = Some(10);
		assert!(!frame.same_scope(&rebound));
	}
}
