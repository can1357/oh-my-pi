use std::sync::{
	Arc, Weak,
	atomic::{AtomicBool, AtomicU64, Ordering},
};

use napi::Result;
use napi_derive::napi;

use super::CanvasStore;
use crate::{
	desktop::{
		CoreResult, DesktopError, DesktopObservationOwner, DesktopSession, DesktopWindow,
		FrameGeometry, Request, Response, Target, Worker,
	},
	task,
};

/// A window-local logical coordinate space, not a screenshot or an input grant.
#[napi(object)]
pub struct DesktopCanvasBasis {
	pub basis_id: String,
	pub width:    u32,
	pub height:   u32,
}

const PREFIX: &str = "canvas-basis-";
static NEXT: AtomicU64 = AtomicU64::new(1);

pub(super) fn is_basis(id: &str) -> bool {
	id.starts_with(PREFIX)
}

pub(super) struct Binding {
	id:     String,
	window: DesktopWindow,
	size:   (u32, u32),
	/// Allocated only for a visible presentation. The helper may observe
	/// drift between worker calls, even if the window later moves back.
	live:   Option<Arc<AtomicBool>>,
}

impl Binding {
	/// The same window in the same place. A retitle keeps the basis: a terminal
	/// spinner or an editor's dirty mark is not a different window.
	fn matches(&self, w: &DesktopWindow) -> bool {
		let old = &self.window;
		old.id == w.id
			&& old.pid == w.pid
			&& old.app == w.app
			&& (old.x, old.y, old.width, old.height) == (w.x, w.y, w.width, w.height)
			&& self
				.live
				.as_ref()
				.is_none_or(|live| live.load(Ordering::Acquire))
	}
}

impl CanvasStore {
	pub(in crate::desktop) fn presentation_basis(
		&mut self,
		target: &Target,
		id: &str,
	) -> Option<Weak<AtomicBool>> {
		let binding = self.bases.get_mut(target.key()).filter(|b| b.id == id)?;
		let live = binding
			.live
			.get_or_insert_with(|| Arc::new(AtomicBool::new(true)));
		Some(Arc::downgrade(live))
	}

	fn revoke(&mut self, target: &str) {
		if let Some(binding) = self.bases.remove(target) {
			self.scenes.retain(|_, s| s.observation != binding.id);
		}
	}

	/// Once the session has seen a moved, replaced or missing window, moving
	/// it back cannot revive its old canvases.
	pub(in crate::desktop) fn observe_windows(&mut self, windows: &[DesktopWindow]) {
		if self.bases.is_empty() {
			return;
		}
		self.bases.retain(|id, basis| {
			if windows
				.iter()
				.find(|w| &w.id == id)
				.is_some_and(|w| basis.matches(w))
			{
				true
			} else {
				self.scenes.retain(|_, s| s.observation != basis.id);
				false
			}
		});
	}

	/// Only a delivered replacement retires the previous (still valid) basis.
	pub(in crate::desktop) fn finish_basis(&mut self, delivered: bool) {
		if let Some(binding) = self.pending_basis.take()
			&& delivered
		{
			self.revoke(&binding.window.id);
			self.bases.insert(binding.window.id.clone(), binding);
		}
	}
}

fn stale() -> DesktopError {
	DesktopError::invalid_coordinate_frame(
		"not a current canvas basis for this window: the window moved, resized or was replaced (its \
		 canvases were dropped), or the ID is from another window; call `win.canvasBasis()` again \
		 and rebuild the scene for its dimensions",
	)
}

impl Worker {
	fn read_canvas_window(
		&mut self,
		target: &Target,
		presenting: bool,
	) -> CoreResult<(DesktopWindow, (u32, u32))> {
		let Target::Window(id) = target else {
			return Err(DesktopError::invalid_target("canvas basis requires an exact window"));
		};
		if self
			.canvases
			.bases
			.get(id)
			.is_some_and(|basis| basis.live.is_some())
		{
			self.presenter.poll_basis();
		}
		let current = (|| {
			let backend = self.backend()?;
			backend.validate_scoped_session()?;
			let state = backend.screen_state(None);
			if state.locked || state.display_asleep || (presenting && backend.window_covered(id)) {
				return Err(DesktopError::window_unavailable(
					"canvas window is locked, asleep or covered",
				));
			}
			let window = backend.canvas_window(id)?;
			if window.id != *id || window.pid.is_none_or(|pid| pid == 0) {
				return Err(DesktopError::window_unavailable("canvas window has no verifiable owner"));
			}
			let size = backend.canvas_logical_size(&window)?;
			if size.0 == 0 || size.1 == 0 {
				return Err(DesktopError::window_unavailable("canvas window has no logical extent"));
			}
			if presenting {
				backend.validate_canvas_presentation_window(&window)?;
			}
			Ok((window, size))
		})();
		if self.canvases.bases.get(id).is_some_and(|b| {
			!current
				.as_ref()
				.is_ok_and(|(w, size)| b.matches(w) && b.size == *size)
		}) {
			self.canvases.revoke(id);
		}
		current
	}

	pub(in crate::desktop) fn create_canvas_basis(
		&mut self,
		target: &Target,
		expected: &DesktopObservationOwner,
	) -> CoreResult<DesktopCanvasBasis> {
		let (window, size) = self.read_canvas_window(target, false)?;
		if !expected.matches(Some(&window)) {
			return Err(DesktopError::window_unavailable(
				"approved window no longer matches its owner",
			));
		}
		if let Some(binding) = self.canvases.bases.get(target.key()) {
			return Ok(DesktopCanvasBasis {
				basis_id: binding.id.clone(),
				width:    size.0,
				height:   size.1,
			});
		}
		let generation = NEXT
			.try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
			.map_err(|_| DesktopError::internal("canvas basis generations exhausted"))?;
		let basis = DesktopCanvasBasis {
			basis_id: format!("{PREFIX}{generation:x}"),
			width:    size.0,
			height:   size.1,
		};
		self.canvases.pending_basis =
			Some(Binding { id: basis.basis_id.clone(), window, size, live: None });
		Ok(basis)
	}

	fn require_canvas_window(
		&mut self,
		target: &Target,
		id: &str,
		presenting: bool,
	) -> CoreResult<(DesktopWindow, (u32, u32))> {
		// A mismatched token must not disturb another current basis.
		if self
			.canvases
			.bases
			.get(target.key())
			.is_none_or(|b| b.id != id)
		{
			return Err(stale());
		}
		let space = self.read_canvas_window(target, presenting)?;
		self
			.canvases
			.bases
			.contains_key(target.key())
			.then_some(space)
			.ok_or_else(stale)
	}

	pub(in crate::desktop) fn canvas_dimensions(
		&mut self,
		target: &Target,
		id: &str,
	) -> CoreResult<(u32, u32)> {
		if is_basis(id) {
			self
				.require_canvas_window(target, id, false)
				.map(|(_, size)| size)
		} else {
			self
				.require_pixel_observation(target, id)
				.map(|(frame, _)| frame.dimensions())
		}
	}

	pub(in crate::desktop) fn canvas_presentation_frame(
		&mut self,
		target: &Target,
		id: &str,
	) -> CoreResult<(FrameGeometry, Option<DesktopWindow>)> {
		if is_basis(id) {
			let (w, (width, height)) = self.require_canvas_window(target, id, true)?;
			// Placement only: map the logical grid over the whole native window;
			// never install this geometry in the input/pixel frame map.
			Ok((FrameGeometry::for_window(&w, width, height), Some(w)))
		} else if matches!(target, Target::Display(_))
			&& self
				.backend()
				.is_ok_and(|b| b.capabilities().backend == "wayland")
		{
			let (frame, window) = self.require_pixel_observation(target, id)?;
			#[cfg(target_os = "linux")]
			{
				let displays = self.backend()?.displays()?;
				let display_id = match target {
					Target::Display(key) => key.strip_prefix("display:").unwrap_or(""),
					_ => "",
				};
				let unambiguous = displays
					.iter()
					.find(|d| d.id == display_id)
					.is_some_and(|d| {
						crate::desktop::linux::wayland::layer::has_unambiguous_output(
							d.x, d.y, d.width, d.height,
						)
					});
				if !unambiguous {
					return Err(DesktopError::unsupported(
						"Wayland display presentation requires a single or unambiguously matched output",
					));
				}
			}
			Ok((frame, window))
		} else {
			self.require_observation(target, id)
		}
	}
}

#[napi]
impl DesktopSession {
	/// Bind private annotations to the reviewed window's logical size, without
	/// acquiring pixels.
	#[napi]
	pub fn canvas_basis(
		&self,
		target: String,
		expected: DesktopObservationOwner,
	) -> Result<task::Promise<DesktopCanvasBasis>> {
		let core = self.core.clone();
		let token = core.cancellation.token();
		let target = Target::parse(&target);
		Ok(task::blocking("desktop.canvasBasis", (), move |_| {
			match core.call(token, |reply| Request::CanvasBasis { target, expected, reply })? {
				Response::CanvasBasis(v) => Ok(v),
				_ => Err(DesktopError::internal("unexpected canvas basis response").into()),
			}
		}))
	}
}
