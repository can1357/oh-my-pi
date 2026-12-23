//! A read lease on one user-established viewer window, not on a machine or
//! a transport. Only the host may issue a lease after interactive approval.
//! Nothing here opens a viewer, negotiates a connection, or forwards input.
use std::sync::{
	Arc,
	atomic::{AtomicU64, Ordering},
};

use napi::Result;
use napi_derive::napi;

use super::{
	CaptureCaps, CoreResult, DesktopCapture, DesktopError, DesktopSession, DesktopWindow,
	OperationToken, Request, Response, Target, Worker,
};
use crate::task;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "windows")]
mod windows;
#[cfg(target_os = "linux")]
use linux as platform;
#[cfg(target_os = "linux")]
pub(super) use linux::{capturing_viewer_window, x11_client_owner, x11_owner, x11_owner_pid};
#[cfg(target_os = "macos")]
use macos as platform;
#[cfg(target_os = "windows")]
use windows as platform;

pub(super) const SUPPORTED: bool =
	cfg!(any(target_os = "linux", target_os = "macos", target_os = "windows"));

#[napi(object)]
pub struct DesktopViewerBinding {
	pub binding_id: String,
	pub target:     String,
	pub owner_pid:  u32,
	pub viewer:     String,
	pub title:      String,
}

/// Also refuse known clients that cannot supply a verified connected surface.
/// This is only a denial signal: an app name cannot authorize a viewer lease.
fn suspicious_name(name: &str) -> bool {
	const NAMES: &[&str] = &[
		"Screen Sharing",
		"iPhone Mirroring",
		"ScreenContinuity",
		"Remote Desktop",
		"Microsoft Remote Desktop",
		"Remote Desktop Connection",
		"mstsc",
		"msrdc",
		"Windows App",
		"Apple Remote Desktop",
		"VNC Viewer",
		"vncviewer",
		"TigerVNC",
		"TeamViewer",
		"TeamViewerQS",
		"RustDesk",
		"AnyDesk",
		"Remmina",
		"Jump Desktop",
		"RealVNC Viewer",
		"Royal TSX",
		"Moonlight",
	];
	NAMES.iter().any(|known| name.eq_ignore_ascii_case(known))
}

fn deny() -> DesktopError {
	DesktopError::permission_denied(
		"viewer binding is no longer authorized; inspect and approve a new binding",
	)
}
fn unsupported() -> DesktopError {
	DesktopError::unsupported(
		"cannot verify an already-connected viewer surface on this exact window",
	)
}

#[derive(Default)]
pub(super) struct ViewerGrant(AtomicU64);

impl ViewerGrant {
	fn reserve(self: &Arc<Self>) -> CoreResult<Lease> {
		static NEXT: AtomicU64 = AtomicU64::new(1);
		let id = NEXT
			.try_update(Ordering::Relaxed, Ordering::Relaxed, |n| n.checked_add(1))
			.map_err(|_| DesktopError::internal("viewer generation exhausted"))?;
		self
			.0
			.compare_exchange(0, id, Ordering::AcqRel, Ordering::Acquire)
			.map_err(|_| {
				DesktopError::permission_denied("revoke the existing viewer binding first")
			})?;
		Ok(Lease { grant: Arc::clone(self), id })
	}

	pub(super) fn clear(&self) {
		self.0.store(0, Ordering::Release);
	}

	fn lease(self: &Arc<Self>, id: &str) -> CoreResult<Lease> {
		let id = id
			.strip_prefix("viewer:")
			.and_then(|s| s.parse::<u64>().ok())
			.filter(|id| *id != 0)
			.ok_or_else(deny)?;
		Ok(Lease { grant: Arc::clone(self), id })
	}
}

#[derive(Clone)]
pub(super) struct Lease {
	grant: Arc<ViewerGrant>,
	id:    u64,
}
impl Lease {
	fn check(&self) -> CoreResult<()> {
		(self.grant.0.load(Ordering::Acquire) == self.id)
			.then_some(())
			.ok_or_else(deny)
	}

	fn revoke(&self) {
		let _ = self
			.grant
			.0
			.compare_exchange(self.id, 0, Ordering::AcqRel, Ordering::Acquire);
	}
}

pub(super) enum ViewerOp {
	Bind {
		target:         Target,
		observation_id: String,
		expected_pid:   u32,
		expected_title: String,
		lease:          Lease,
	},
	Capture {
		target:         Target,
		observation_id: String,
		caps:           CaptureCaps,
		lease:          Lease,
	},
	Revoke {
		id: u64,
	},
}
impl ViewerOp {
	pub(super) const fn target(&self) -> Option<&Target> {
		match self {
			Self::Bind { target, .. } | Self::Capture { target, .. } => Some(target),
			Self::Revoke { .. } => None,
		}
	}

	pub(super) const fn frame_target(&self) -> Option<&Target> {
		match self {
			Self::Capture { target, .. } => Some(target),
			_ => None,
		}
	}
}

#[derive(PartialEq, Eq)]
struct Evidence {
	window:  String,
	pid:     u32,
	title:   String,
	viewer:  &'static str,
	/// Stable native owner incarnation; a PID is not a process lifetime.
	started: u64,
	/// Native connected surface identity, NOT an asserted remote machine ID.
	surface: Surface,
}
#[derive(PartialEq, Eq)]
enum Surface {
	#[cfg(target_os = "macos")]
	Apple(super::ax::AxHandle, super::ax::AxHandle),
	#[cfg(target_os = "windows")]
	Rdp(usize, usize),
	#[cfg(target_os = "linux")]
	Vnc(Vec<u64>),
	#[cfg(test)]
	Fixture(u64),
}
struct Bound {
	lease: Lease,
	proof: Evidence,
}
impl Drop for Bound {
	fn drop(&mut self) {
		self.lease.revoke();
	}
}
#[derive(Default)]
pub(super) struct ViewerState(Option<Bound>);
impl ViewerState {
	pub(super) fn clear(&mut self) {
		self.0 = None;
	}

	pub(super) fn active(&self) -> bool {
		self
			.0
			.as_ref()
			.is_some_and(|bound| bound.lease.check().is_ok())
	}

	fn clear_id(&mut self, id: u64) {
		if self.0.as_ref().is_some_and(|bound| bound.lease.id == id) {
			self.clear();
		}
	}

	fn require(&self, lease: &Lease, target: &Target) -> CoreResult<&Evidence> {
		lease.check()?;
		let bound = self.0.as_ref().ok_or_else(deny)?;
		if bound.lease.id != lease.id
			|| !matches!(target, Target::Window(id) if id == &bound.proof.window)
		{
			return Err(deny());
		}
		Ok(&bound.proof)
	}

	fn verify(
		&mut self,
		lease: &Lease,
		target: &Target,
		current: CoreResult<Evidence>,
	) -> CoreResult<()> {
		let checked = current.and_then(|proof| {
			(self.require(lease, target)? == &proof)
				.then_some(())
				.ok_or_else(deny)
		});
		if checked.is_err() {
			self.clear_id(lease.id);
		}
		checked
	}
}

impl Worker {
	/// Separate from ordinary manually authorized local input: the new sensitive
	/// I/O routes cannot turn a viewer window into remote control.
	pub(super) fn deny_viewer_mutation(&mut self, window: &DesktopWindow) -> CoreResult<()> {
		#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
		if !platform::is_viewer(self, window)? {
			return Ok(());
		}
		Err(DesktopError::permission_denied(
			"sensitive desktop I/O is not authorized for a remote viewer",
		))
	}

	fn viewer_proof(&mut self, window: &DesktopWindow) -> CoreResult<Evidence> {
		let pid = window.pid.filter(|id| *id != 0).ok_or_else(unsupported)?;
		#[cfg(any(target_os = "macos", target_os = "windows", target_os = "linux"))]
		{
			let (viewer, started, surface) = platform::surface(self, window, pid)?;
			Ok(Evidence {
				window: window.id.clone(),
				title: window.title.clone(),
				pid,
				viewer,
				started,
				surface,
			})
		}
		#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
		{
			let _ = pid;
			Err(unsupported())
		}
	}

	fn approved_window(
		&mut self,
		target: &Target,
		observation_id: &str,
	) -> CoreResult<DesktopWindow> {
		let Target::Window(id) = target else {
			return Err(unsupported());
		};
		let (_, window) = self.require_observation(target, observation_id)?;
		window
			.filter(|window| &window.id == id)
			.ok_or_else(unsupported)
	}

	pub(super) fn viewer_dispatch(
		&mut self,
		op: &ViewerOp,
		token: &OperationToken,
	) -> CoreResult<Response> {
		match op {
			ViewerOp::Revoke { id } => {
				self.viewer.clear_id(*id);
				Ok(Response::Unit)
			},
			ViewerOp::Bind { target, observation_id, expected_pid, expected_title, lease } => {
				lease.check()?;
				let window = self.approved_window(target, observation_id)?;
				if window.pid != Some(*expected_pid) || &window.title != expected_title {
					return Err(deny());
				}
				let proof = self.viewer_proof(&window)?;
				token.check()?;
				lease.check()?;
				let receipt = DesktopViewerBinding {
					binding_id: format!("viewer:{}", lease.id),
					target:     proof.window.clone(),
					owner_pid:  proof.pid,
					viewer:     proof.viewer.into(),
					title:      proof.title.clone(),
				};
				self.viewer.0 = Some(Bound { lease: lease.clone(), proof });
				Ok(Response::ViewerBinding(receipt))
			},
			ViewerOp::Capture { target, observation_id, caps, lease } => {
				let result = (|| {
					self.viewer.require(lease, target)?;
					let window = self.approved_window(target, observation_id)?;
					let proof = self.viewer_proof(&window);
					self.viewer.verify(lease, target, proof)?;
					let bounds = (window.x, window.y, window.width, window.height);
					#[cfg(target_os = "linux")]
					let _scope = linux::CaptureScope::enter(window);
					let capture = self.capture_frame(target, caps, token, true)?;
					if capture.screen_locked || capture.covered || capture.target != target.key() {
						return Err(deny());
					}
					lease.check()?;
					let live = self.explicit_window(target)?;
					if (live.x, live.y, live.width, live.height) != bounds {
						return Err(deny());
					}
					let proof = self.viewer_proof(&live);
					self.viewer.verify(lease, target, proof)?;
					token.check()?;
					Ok(Response::Capture(capture))
				})();
				if result.is_err() {
					self.viewer.clear_id(lease.id);
				}
				result
			},
		}
	}
}

#[napi]
impl DesktopSession {
	#[napi]
	pub fn bind_viewer(
		&self,
		target: String,
		observation_id: String,
		expected_pid: u32,
		expected_title: String,
	) -> Result<task::Promise<DesktopViewerBinding>> {
		let c = Arc::clone(&self.core);
		let token = c.cancellation.token();
		let lease = c.viewer_grant.reserve()?;
		Ok(task::blocking("desktop.bindViewer", (), move |_| {
			let result = (|| {
				let response = c.call(token, |reply| Request::Viewer {
					op: ViewerOp::Bind {
						target: Target::parse(&target),
						observation_id,
						expected_pid,
						expected_title,
						lease: lease.clone(),
					},
					reply,
				})?;
				lease.check()?;
				match response {
					Response::ViewerBinding(b) => Ok(b),
					_ => Err(DesktopError::internal("unexpected viewer response")),
				}
			})();
			if result.is_err() {
				lease.revoke();
			}
			result.map_err(Into::into)
		}))
	}

	#[napi]
	pub fn capture_viewer(
		&self,
		binding_id: String,
		target: String,
		observation_id: String,
		caps: Option<CaptureCaps>,
	) -> Result<task::Promise<DesktopCapture>> {
		let c = Arc::clone(&self.core);
		let token = c.cancellation.token();
		let lease = c.viewer_grant.lease(&binding_id)?;
		lease.check()?;
		Ok(task::blocking("desktop.captureViewer", (), move |_| {
			let result = (|| {
				let response = c.call(token, |reply| Request::Viewer {
					op: ViewerOp::Capture {
						target: Target::parse(&target),
						observation_id,
						caps: caps.unwrap_or_default(),
						lease: lease.clone(),
					},
					reply,
				})?;
				lease.check()?;
				match response {
					Response::Capture(frame) => Ok(frame),
					_ => Err(DesktopError::internal("unexpected viewer frame response")),
				}
			})();
			if result.is_err() {
				lease.revoke();
			}
			result.map_err(Into::into)
		}))
	}

	#[napi]
	pub fn revoke_viewer(&self, binding_id: String) -> Result<task::Promise<()>> {
		let lease = self.core.viewer_grant.lease(&binding_id)?;
		lease.revoke(); // No worker wait: suppress pixels in an already-running capture.
		Ok(self.unit("desktop.revokeViewer", move |reply| Request::Viewer {
			op: ViewerOp::Revoke { id: lease.id },
			reply,
		}))
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	fn proof() -> Evidence {
		Evidence {
			window:  "42".into(),
			pid:     5,
			title:   "work".into(),
			viewer:  "fixture",
			started: 9,
			surface: Surface::Fixture(3),
		}
	}
	fn bound() -> (ViewerState, Lease) {
		let lease = Arc::new(ViewerGrant::default()).reserve().unwrap();
		(ViewerState(Some(Bound { lease: lease.clone(), proof: proof() })), lease)
	}
	#[test]
	fn viewer_never_redirects_or_widens_a_lease() {
		let (mut state, lease) = bound();
		let target = Target::Window("42".into());
		assert!(state.verify(&lease, &target, Ok(proof())).is_ok());
		for target in
			[Target::Desktop, Target::Display("display:1".into()), Target::Window("43".into())]
		{
			assert!(state.require(&lease, &target).is_err());
		}
		for rebinding in [
			Evidence { pid: 17, ..proof() },
			Evidence { started: 10, ..proof() },
			Evidence { window: "43".into(), ..proof() },
			Evidence { title: "other session".into(), ..proof() },
			Evidence { surface: Surface::Fixture(4), ..proof() },
		] {
			let (mut state, lease) = bound();
			assert!(state.verify(&lease, &target, Ok(rebinding)).is_err());
			assert!(lease.check().is_err());
		}
	}
	#[test]
	fn viewer_disconnect_or_window_loss_retires_even_if_the_same_surface_returns() {
		for failure in [unsupported(), DesktopError::window_not_found("fixture viewer destroyed")] {
			let (mut state, lease) = bound();
			let target = Target::Window("42".into());
			assert!(state.verify(&lease, &target, Err(failure)).is_err());
			assert!(state.verify(&lease, &target, Ok(proof())).is_err());
			assert!(!state.active());
		}
	}
	#[test]
	fn viewer_release_invalidates_waiting_frames_and_cannot_revoke_successor() {
		let (mut state, lease) = bound();
		let waiting = lease.clone();
		lease.grant.clear();
		assert!(waiting.check().is_err());
		assert!(!state.active());
		let next = lease.grant.reserve().unwrap();
		state.clear();
		assert!(next.check().is_ok());
		state.0 = Some(Bound { lease: next.clone(), proof: proof() });
		state.clear_id(lease.id);
		assert!(state.active());
		drop(state);
		assert!(next.check().is_err());
	}
}
