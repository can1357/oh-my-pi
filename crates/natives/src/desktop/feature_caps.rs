//! Capability discovery and opt-in, observation-bound native operations. A
//! capability describes a route, not an authorization or a successful action.

use napi::Result;
use napi_derive::napi;

use super::{
	CaptureCaps, CoreResult, DesktopCapture, DesktopError, DesktopSession, DesktopWindow,
	OperationToken, Request, Response, Target, Worker, paste, presenter, viewer,
};
use crate::task;

/// Routes available in the live desktop backend. An individual target or format
/// can still refuse.
#[napi(object)]
pub struct DesktopFeatureCapabilities {
	pub canvas:           bool,
	pub overlay:          bool,
	pub raw_window_feed:  bool,
	pub raw_display_feed: bool,
	pub gestures:         bool,
	pub ax_delta:         bool,
	pub rich_paste:       bool,
	pub paste_formats:    Vec<String>,
	pub viewer:           bool,
	pub system_audio:     bool,
	/// The animated agent cursor shows where this session's pointer input
	/// lands: enabled for the session, supported here and not failed.
	pub agent_cursor:     bool,
}

/// Window identity reviewed for a canvas basis or scoped observation.
#[napi(object)]
#[derive(Clone, Debug, Eq, PartialEq)]
#[cfg_attr(feature = "desktop-helper", derive(serde::Serialize))]
#[cfg_attr(feature = "desktop-helper", serde(rename_all = "camelCase"))]
pub struct DesktopObservationOwner {
	pub window_id: String,
	pub pid:       u32,
	pub app:       String,
	pub title:     String,
}

impl DesktopObservationOwner {
	/// The same window: its id, owning process and app. The title is display
	/// metadata, not identity: terminals and editors retitle constantly.
	pub(super) fn matches(&self, w: Option<&DesktopWindow>) -> bool {
		w.is_some_and(|w| w.id == self.window_id && w.pid == Some(self.pid) && w.app == self.app)
	}
}

/// How long a presentation stays up when the caller names no duration.
const DEFAULT_PRESENTATION_MS: u32 = 60_000;

impl Worker {
	pub(super) fn native_features(&mut self) -> CoreResult<DesktopFeatureCapabilities> {
		let backend = self.backend()?;
		let caps = backend.capabilities();
		let unlocked = !caps.screen_locked && !caps.display_asleep;
		let usable = unlocked && caps.capture;
		let window_metadata = match caps.backend.as_str() {
			"quartz" | "win32" | "x11" => true,
			"wayland" => caps.ax,
			_ => false,
		};
		let raw_window_feed = usable && backend.window_capture_isolated();
		let raw_display_feed = usable && backend.display_feed_supported();
		let overlay = presenter::abilities(Some(&caps.backend));
		let paste_formats = if caps.ax && paste::supported() {
			paste::supported_formats()
				.iter()
				.map(|s| (*s).to_owned())
				.collect::<Vec<_>>()
		} else {
			vec![]
		};
		let system_audio = cfg!(any(target_os = "macos", target_os = "windows", target_os = "linux"))
			&& !omp_voice::loopback::backend_status().starts_with("Unsupported");
		#[cfg(target_os = "macos")]
		let system_audio = system_audio && super::system_audio::macos_unavailable().is_none();
		Ok(DesktopFeatureCapabilities {
			canvas: usable || (unlocked && window_metadata),
			overlay: usable && (overlay.window || overlay.display),
			raw_window_feed,
			raw_display_feed,
			gestures: raw_window_feed
				&& caps.input
				&& caps.background_window_input
				&& caps.global_escape
				&& !caps.secure_input,
			ax_delta: caps.ax,
			rich_paste: paste_formats.iter().any(|s| s == "html"),
			paste_formats,
			viewer: raw_window_feed && caps.ax && viewer::SUPPORTED && caps.backend != "wayland",
			system_audio,
			agent_cursor: self.cursor.available(Some(&caps.backend)),
		})
	}

	pub(super) fn deny_viewer_target(&mut self, target: &Target) -> CoreResult<()> {
		if self.viewer.active() {
			return Err(DesktopError::permission_denied(
				"the bound viewer only permits specifically authorized snapshots",
			));
		}
		if matches!(target, Target::Window(_)) {
			let w = self.window(target)?;
			self.deny_viewer_mutation(&w)?;
		}
		Ok(())
	}

	pub(super) fn present_canvas(
		&mut self,
		target: &Target,
		id: &str,
		canvas: u32,
		preview: bool,
		duration: std::time::Duration,
		token: &OperationToken,
	) -> CoreResult<()> {
		// Click-through and nonactivating: presenting reads no pixels and sends
		// no input, so it answers to session cancels, not to a control grant or
		// to the run that showed it.
		self.deny_viewer_target(target)?;
		let (frame, window) = self.canvas_presentation_frame(target, id)?;
		let caps = self.backend()?.capabilities();
		let abilities = presenter::abilities(Some(&caps.backend));
		if !(if window.is_some() {
			abilities.window
		} else {
			abilities.display
		}) {
			return Err(DesktopError::unsupported(
				"nonactivating annotation presentation unavailable on this backend",
			));
		}
		let snapshot =
			self
				.canvases
				.presented_snapshot(target, id, frame.dimensions(), canvas, preview)?;
		let displays = self.backend()?.displays()?;
		let (frame, window) = self.canvas_presentation_frame(target, id)?;
		let lease = token.for_presentation()?;
		self.presenter.show(
			presenter::Showing {
				target,
				geometry: &frame,
				basis: self.canvases.presentation_basis(target, id),
				window: window.as_ref(),
				displays: &displays,
				canvas,
				preview,
				snapshot,
				duration,
				display_server: caps.display_server.as_deref(),
			},
			lease,
		)
	}
}

#[napi]
impl DesktopSession {
	/// Discover native feature availability without opening an input, media or
	/// presentation session.
	#[napi]
	pub fn feature_capabilities(&self) -> Result<task::Promise<DesktopFeatureCapabilities>> {
		let c = self.core.clone();
		let token = c.cancellation.token();
		Ok(task::blocking("desktop.featureCapabilities", (), move |_| {
			match c.call(token, |reply| Request::Features { reply })? {
				Response::Features(v) => Ok(v),
				_ => Err(DesktopError::internal("unexpected desktop capability response").into()),
			}
		}))
	}

	/// Capture an isolated, explicitly identified window or named display. Never
	/// widens to a monitor crop.
	#[napi]
	pub fn capture_scoped(
		&self,
		target: String,
		caps: Option<CaptureCaps>,
		expected: Option<DesktopObservationOwner>,
	) -> Result<task::Promise<DesktopCapture>> {
		let c = self.core.clone();
		let token = c.cancellation.token();
		let target = Target::parse(&target);
		Ok(task::blocking("desktop.captureScoped", (), move |_| {
			match c.call(token, |reply| Request::ScopedCapture {
				target,
				caps: caps.unwrap_or_default(),
				expected,
				reply,
			})? {
				Response::Capture(v) => Ok(v),
				_ => Err(DesktopError::internal("unexpected isolated capture response").into()),
			}
		}))
	}

	/// Present one annotation scene over its approved native target, without
	/// activating it or intercepting input. Resolves once the overlay is
	/// placed; it stays for `durationMs` (1–600000, default 60000) unless
	/// `dismissCanvas`, a new presentation, drift or revocation of its target,
	/// or a session cancel (an interrupt, revocation, close) ends it first.
	/// The run that showed it may end meanwhile. Edits to that canvas appear
	/// live and animated.
	#[napi]
	pub fn present_canvas(
		&self,
		target: String,
		observation_id: String,
		canvas: u32,
		preview: Option<bool>,
		duration_ms: Option<u32>,
	) -> Result<task::Promise<()>> {
		if duration_ms.is_some_and(|ms| !(1..=600_000).contains(&ms)) {
			return Err(DesktopError::invalid_coordinate_frame("durationMs must be 1–600000").into());
		}
		let target = Target::parse(&target);
		let preview = preview.unwrap_or(false);
		let duration =
			std::time::Duration::from_millis(duration_ms.unwrap_or(DEFAULT_PRESENTATION_MS).into());
		Ok(self.unit("desktop.presentCanvas", move |reply| Request::PresentCanvas {
			target,
			observation_id,
			canvas,
			preview,
			duration,
			reply,
		}))
	}

	/// Dismiss this session's annotation surface even after its target or
	/// authority expired.
	#[napi]
	pub fn dismiss_canvas(&self) -> Result<task::Promise<()>> {
		Ok(self.unit("desktop.dismissCanvas", |reply| Request::DismissCanvas { reply }))
	}
}
