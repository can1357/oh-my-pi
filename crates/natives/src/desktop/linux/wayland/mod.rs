mod capture;
mod libei;
mod pipewire;
mod portal;
mod window_source;
mod xkb;

use std::{
	cell::OnceCell,
	os::{fd::AsRawFd, unix::net::UnixStream},
	path::PathBuf,
};

use image::RgbaImage;

use crate::desktop::{
	ax::AxHandle,
	backend::{AxBackend, Backend, DeliveryMode, ElementDelivery, ElementInput, PointerEvent},
	control::{self, OperationToken},
	error::{CoreResult, DesktopError},
	frame::{CapturedDisplay, DesktopImage, FrameGeometry, compose_displays},
	keys::KeyName,
	linux::ax::{self, AtSpiAx, AtSpiWindow, TextRoute, resolve_focus},
	types::{
		CaptureCaps, DesktopCapabilities, DesktopDisplay, DesktopWindow, DisplaySelector, Target,
	},
};

/// The display id of a share's first, and usually only, monitor.
const PORTAL_MONITOR: &str = "wayland-portal-0";

fn portal_monitor_id(index: usize) -> String {
	format!("wayland-portal-{index}")
}

/// The displays of a share's monitors, in order. The portal does not say which
/// monitor is primary, so only a lone one counts as such.
fn portal_displays(geometries: &[PortalGeometry]) -> Vec<DesktopDisplay> {
	geometries
		.iter()
		.enumerate()
		.map(|(index, geometry)| DesktopDisplay {
			id: portal_monitor_id(index),
			is_primary: geometries.len() == 1,
			..geometry.display()
		})
		.collect()
}

const UNPLACED: &str = "the screen-share portal did not report where each shared monitor is, so \
                        they cannot be combined, matched to a window or clicked on; capture one \
                        by its display id, or share a single monitor";

/// Whether the monitors' places are known as far as they matter: a lone one
/// is not told apart from others by its place.
fn all_placed(geometries: &[PortalGeometry]) -> bool {
	geometries.len() <= 1 || geometries.iter().all(|geometry| geometry.placed)
}

/// The monitors that `selector` picks for one image. `focused` is asked for
/// the focused window only when its place decides.
fn selected_displays(
	geometries: &[PortalGeometry],
	selector: &DisplaySelector,
	focused: impl FnOnce() -> CoreResult<Option<DesktopWindow>>,
) -> CoreResult<Vec<DesktopDisplay>> {
	let placed = all_placed(geometries);
	let by_window = placed && geometries.len() > 1 && matches!(selector, DisplaySelector::Active);
	let focused = if by_window { focused()? } else { None };
	let selected = selector.select(portal_displays(geometries), focused.as_ref())?;
	if selected.len() > 1 && !placed {
		return Err(DesktopError::capture_failed(UNPLACED));
	}
	Ok(selected)
}

/// Logical monitor geometry from the portal `ScreenCast` stream, paired with
/// the physical `PipeWire` buffer size.
///
/// The captured buffer is in physical pixels, while libei and AT-SPI address
/// the monitor in the compositor's logical coordinate space. On a scaled
/// monitor the two differ (e.g. a 2560×2880 buffer for a 1280×1440 logical
/// region at scale 2), so clicks must be mapped through the logical geometry
/// instead of treating buffer pixels as logical coordinates.
#[derive(Debug, Clone, Copy)]
struct PortalGeometry {
	logical_x:      i32,
	logical_y:      i32,
	logical_width:  u32,
	logical_height: u32,
	pixel_width:    u32,
	pixel_height:   u32,
	/// Whether the monitor's position was reported and its size is known.
	placed:         bool,
}

impl PortalGeometry {
	/// Build from the portal stream's `position`/`size` and the captured buffer
	/// dimensions. A missing or degenerate logical size falls back to the buffer
	/// size (scale 1), preserving behaviour on compositors that omit the
	/// mapping.
	fn new(
		position: Option<(i32, i32)>,
		size: Option<(i32, i32)>,
		pixel_width: u32,
		pixel_height: u32,
	) -> Self {
		let (logical_x, logical_y) = position.unwrap_or((0, 0));
		let (logical_width, logical_height) = match size {
			Some((w, h)) if w > 0 && h > 0 => (w as u32, h as u32),
			_ => (pixel_width, pixel_height),
		};
		let placed = position.is_some() && logical_width > 0 && logical_height > 0;
		Self {
			logical_x,
			logical_y,
			logical_width,
			logical_height,
			pixel_width,
			pixel_height,
			placed,
		}
	}

	/// Synthetic single-monitor display describing the captured buffer, with
	/// logical bounds and scale derived from the portal geometry.
	fn display(&self) -> DesktopDisplay {
		let scale = f64::from(self.pixel_width) / f64::from(self.logical_width.max(1));
		DesktopDisplay {
			id: PORTAL_MONITOR.to_string(),
			name: "Wayland portal monitor".to_string(),
			x: self.logical_x,
			y: self.logical_y,
			width: self.logical_width.max(1),
			height: self.logical_height.max(1),
			scale,
			pixel_x: 0,
			pixel_y: 0,
			pixel_width: self.pixel_width,
			pixel_height: self.pixel_height,
			is_primary: true,
		}
	}

	/// The part of a window (logical bounds in global compositor coordinates)
	/// on the captured monitor: its pixel crop rectangle within the captured
	/// buffer, and the frame mapping those pixels to that part. A window running
	/// past the monitor's edge is clipped to it, and the frame covers only the
	/// visible part. Pixel edges come from the clipped logical edges, so the
	/// monitor's own edges land exactly on the buffer's under fractional scale.
	///
	/// # Errors
	/// `CaptureFailed` when the toolkit could not report the window's global
	/// position (native Wayland clients answer with window-relative `0,0`, which
	/// would crop whatever sits at the monitor's top-left), or when no part of
	/// the window lies on the captured monitor.
	fn window_crop(
		&self,
		window: &AtSpiWindow,
	) -> CoreResult<((u32, u32, u32, u32), FrameGeometry)> {
		let AtSpiWindow { window, position_known } = window;
		if !position_known {
			return Err(DesktopError::capture_failed(format!(
				"Wayland window {} has no known screen position: its toolkit reports window-relative \
				 AT-SPI coordinates, so it cannot be located in the portal capture; capture the \
				 desktop instead",
				window.id
			)));
		}
		let outside = || {
			DesktopError::capture_failed(format!(
				"Wayland window {} is outside the selected portal monitor",
				window.id
			))
		};
		let left = i64::from(window.x).max(i64::from(self.logical_x));
		let top = i64::from(window.y).max(i64::from(self.logical_y));
		let right = (i64::from(window.x) + i64::from(window.width))
			.min(i64::from(self.logical_x) + i64::from(self.logical_width));
		let bottom = (i64::from(window.y) + i64::from(window.height))
			.min(i64::from(self.logical_y) + i64::from(self.logical_height));
		if left >= right || top >= bottom {
			return Err(outside());
		}
		let pixel = |edge: i64, origin: i32, logical: u32, pixels: u32| {
			let offset = (edge - i64::from(origin)) as f64;
			(offset * f64::from(pixels) / f64::from(logical)).round() as u32
		};
		let px_left = pixel(left, self.logical_x, self.logical_width, self.pixel_width);
		let px_top = pixel(top, self.logical_y, self.logical_height, self.pixel_height);
		let px_right = pixel(right, self.logical_x, self.logical_width, self.pixel_width);
		let px_bottom = pixel(bottom, self.logical_y, self.logical_height, self.pixel_height);
		if px_right <= px_left || px_bottom <= px_top {
			return Err(outside());
		}
		let (width, height) = (px_right - px_left, px_bottom - px_top);
		let part = (left as i32, top as i32, (right - left) as u32, (bottom - top) as u32);
		let frame = FrameGeometry::for_window_part(window, part, width, height);
		Ok(((px_left, px_top, width, height), frame))
	}
}

pub struct WaylandBackend {
	display:           DisplaySelector,
	pipewire:          pipewire::Loaded,
	shares:            capture::share::Shares,
	ax:                Option<AtSpiAx>,
	ax_error:          Option<DesktopError>,
	input:             Option<libei::Libei>,
	/// Why native input can never work here, probed once without a prompt;
	/// `None` when it may.
	input_unavailable: OnceCell<Option<String>>,
	displays:          Vec<DesktopDisplay>,
	/// The PID that listens on the Wayland socket: gnome-shell on GNOME, whose
	/// own AT-SPI frames never count as the focused application window. On
	/// Plasma it is `kwin_wayland_wrapper`, which owns no frames.
	compositor_pid:    Option<u32>,
	/// Bus names of the applications that did not answer the last window
	/// listing, whose windows it therefore left out.
	unanswered:        Vec<String>,
	/// The compositor's own window list, where omp can read it; AT-SPI lists
	/// the windows otherwise.
	window_source:     Option<Box<dyn window_source::WindowSource>>,
}

/// Reads the compositor's PID from the peer credentials of its Wayland socket.
fn compositor_pid() -> Option<u32> {
	let display = PathBuf::from(std::env::var_os("WAYLAND_DISPLAY")?);
	let path = if display.is_absolute() {
		display
	} else {
		PathBuf::from(std::env::var_os("XDG_RUNTIME_DIR")?).join(display)
	};
	let socket = UnixStream::connect(path).ok()?;
	let mut credentials = libc::ucred { pid: 0, uid: 0, gid: 0 };
	let mut length = size_of::<libc::ucred>() as libc::socklen_t;
	// SAFETY: `credentials` and `length` are live, correctly sized out-params
	// for SO_PEERCRED on a connected Unix socket; the kernel keeps no pointer.
	let status = unsafe {
		libc::getsockopt(
			socket.as_raw_fd(),
			libc::SOL_SOCKET,
			libc::SO_PEERCRED,
			(&raw mut credentials).cast(),
			&raw mut length,
		)
	};
	(status == 0 && credentials.pid > 0).then_some(credentials.pid as u32)
}

/// The process name `/proc` reports for `pid`.
fn process_name(pid: u32) -> Option<String> {
	let comm = std::fs::read_to_string(format!("/proc/{pid}/comm")).ok()?;
	Some(comm.trim_end().to_owned())
}

impl WaylandBackend {
	pub fn new(display: DisplaySelector) -> Self {
		// Remove the world-readable RemoteDesktop restore token that pre-#7884
		// builds wrote during read-only calls; nothing reads it anymore (#7884).
		portal::remove_orphaned_remote_desktop_token();
		let (ax, ax_error) = match AtSpiAx::new() {
			Ok(ax) => (Some(ax.with_alert_windows()), None),
			Err(err) => (None, Some(err)),
		};
		let compositor_pid = compositor_pid();
		let compositor = compositor_pid.and_then(process_name);
		Self {
			display,
			pipewire: pipewire::library(),
			shares: capture::share::Shares::for_compositor(compositor.as_deref()),
			ax,
			ax_error,
			input: None,
			input_unavailable: OnceCell::new(),
			displays: Vec::new(),
			compositor_pid,
			unanswered: Vec::new(),
			window_source: window_source::for_compositor(compositor.as_deref()),
		}
	}

	/// Read on every call: a `LIBEI_SOCKET` set later in the session reaches
	/// EIS directly, whatever the cached portal probe found.
	fn input_unavailable(&self) -> Option<&str> {
		if std::env::var_os("LIBEI_SOCKET").is_some() {
			return None;
		}
		self
			.input_unavailable
			.get_or_init(portal::input_unavailable_reason)
			.as_deref()
	}

	fn window_input_error(target: &Target, kind: &str) -> CoreResult<()> {
		if let Target::Window(id) = target {
			return Err(DesktopError::background_unavailable(format!(
				"window {id} wayland-compositor-focus-only: Wayland cannot programmatically activate \
				 a non-focused window for {kind}; only the currently focused surface is reachable; \
				 use ax actions or desktop input"
			)));
		}
		Ok(())
	}

	fn run_input(
		&mut self,
		target: &Target,
		kind: &str,
		action: impl FnOnce(&mut libei::Libei) -> CoreResult<()>,
	) -> CoreResult<()> {
		control::check()?;
		Self::window_input_error(target, kind)?;
		self.refuse_input()?;
		if self.input.is_none() {
			self.input = Some(libei::Libei::new()?);
		}
		let input = self.input.as_mut().expect("libei was initialized");
		let result = action(input);
		if input.disconnected() {
			self.input = None;
		}
		result
	}

	fn atspi_windows(&mut self) -> CoreResult<Vec<AtSpiWindow>> {
		let listed = self
			.ax
			.as_ref()
			.ok_or_else(|| {
				self
					.ax_error
					.clone()
					.unwrap_or_else(DesktopError::ax_unsupported)
			})?
			.windows()?;
		self.unanswered = listed.unanswered;
		Ok(listed.windows)
	}

	/// Every window: front to back and placed on the desktop where the
	/// compositor lists them, and as far as AT-SPI knows them elsewhere.
	fn listed_windows(&mut self) -> CoreResult<Vec<AtSpiWindow>> {
		let Some(source) = &self.window_source else {
			return self.atspi_windows();
		};
		Ok(window_source::listed(source.as_ref())?
			.into_iter()
			.map(|listed| AtSpiWindow { window: listed.window, position_known: true })
			.collect())
	}

	/// The listed windows, with at most one of them focused.
	fn resolved_windows(&mut self) -> CoreResult<Vec<AtSpiWindow>> {
		let mut windows = self.listed_windows()?;
		if let Some(ax) = self.ax.as_ref() {
			resolve_focus(&mut windows, self.compositor_pid, !self.unanswered.is_empty(), |window| {
				ax.holds_focus(window)
			});
		}
		Ok(windows)
	}

	/// The focused window, when both it and its position are known. A desktop
	/// capture works without a window list, so one that cannot be read only
	/// leaves the choice of monitor to the default.
	fn focused_window(&mut self) -> CoreResult<Option<DesktopWindow>> {
		let listed = self.resolved_windows();
		control::check()?;
		Ok(listed
			.unwrap_or_default()
			.into_iter()
			.find(|entry| entry.window.focused && entry.position_known)
			.map(|entry| entry.window))
	}

	/// The window `target` names, refused when the share would show another
	/// one in its place. Only a compositor's list tells which is in front.
	fn window_to_capture(&mut self, target: &Target, id: &str) -> CoreResult<AtSpiWindow> {
		let not_found = || DesktopError::window_not_found(format!("Wayland window {id} not found"));
		let Some(source) = &self.window_source else {
			return self
				.atspi_windows()?
				.into_iter()
				.find(|entry| entry.window.id == id)
				.ok_or_else(|| self.missing_window(target).unwrap_or_else(not_found));
		};
		let mut windows = window_source::listed(source.as_ref())?;
		let index = windows
			.iter()
			.position(|listed| listed.window.id == id)
			.ok_or_else(not_found)?;
		if let Some(above) = window_source::covering(&windows, index) {
			return Err(DesktopError::capture_failed(format!(
				"Wayland window {id} is covered by {} \"{}\", which a screen share would show in its \
				 place; bring the window to the front or capture the desktop instead",
				above.app, above.title
			)));
		}
		Ok(AtSpiWindow { window: windows.swap_remove(index).window, position_known: true })
	}
}

impl Backend for WaylandBackend {
	fn capabilities(&mut self) -> DesktopCapabilities {
		let input_unavailable = self.input.is_none() && self.input_unavailable().is_some();
		let input_permission = if self.input.is_some() {
			"granted"
		} else if input_unavailable {
			"unavailable"
		} else {
			"prompt-or-granted"
		};
		DesktopCapabilities {
			backend: "wayland".to_string(),
			display_server: Some("wayland".to_string()),
			// Without libpipewire the addon still loads, but capture() fails, so
			// the report must not advertise it.
			capture: self.pipewire.is_ok(),
			input: !input_unavailable,
			ax: self.ax.is_some(),
			background_window_input: false,
			takeover: false,
			applications: crate::desktop::applications::supported(),
			menus: self.ax.is_some(),
			held_input: !input_unavailable,
			secure_input: false,
			secure_input_app: None,
			spaces: false,
			global_escape: false,
			capture_permission: if self.pipewire.is_ok() {
				"prompt-or-granted".to_string()
			} else {
				"unavailable".to_string()
			},
			input_permission: input_permission.to_string(),
			ax_permission: if self.ax.is_some() {
				"granted".to_string()
			} else {
				"unavailable".to_string()
			},
			// The portal names the shared monitor only when a capture opens a
			// stream, so before the first one the count is unknown, not zero.
			display_count: (!self.displays.is_empty()).then_some(self.displays.len() as u32),
			screen_locked: false,
			display_asleep: false,
		}
	}

	fn refuse_input(&mut self) -> CoreResult<()> {
		if self.input.is_some() {
			return Ok(());
		}
		self
			.input_unavailable()
			.map_or(Ok(()), |reason| Err(DesktopError::permission_denied(reason)))
	}

	fn displays(&mut self) -> CoreResult<Vec<DesktopDisplay>> {
		Ok(self.displays.clone())
	}

	fn validate_scoped_session(&mut self) -> CoreResult<()> {
		crate::desktop::feed::validate_local_login()
	}

	fn window_capture_isolated(&self) -> bool {
		false
	}

	fn display_feed_supported(&self) -> bool {
		self.shares.generation().is_some()
	}

	fn validate_observation_layout(&mut self, frame: &FrameGeometry) -> CoreResult<()> {
		let generation = frame.source_generation.ok_or_else(|| {
			DesktopError::unsupported("Wayland coordinate frame has no pinned portal monitor")
		})?;
		let (_, geometry, _) = self.shares.pinned(generation, false, &control::check)?;
		frame.validate_layout(std::slice::from_ref(&geometry.display()))
	}

	fn capture_scoped(
		&mut self,
		target: &Target,
		_caps: &CaptureCaps,
		base: Option<&FrameGeometry>,
		_owner: Option<&DesktopWindow>,
		check: &dyn Fn() -> CoreResult<()>,
	) -> CoreResult<(RgbaImage, FrameGeometry, crate::desktop::observation::Acquisition)> {
		check()?;
		// ScreenCast's Window stream has an opaque stream ID, not an AT-SPI
		// bus name/object or an authenticated link to our selected window.
		// Picking a window or cropping a monitor cannot establish this link.
		if !matches!(target, Target::Display(_))
			|| !matches!(target.display_selector(), Some(DisplaySelector::Id(id)) if id == PORTAL_MONITOR)
		{
			return Err(DesktopError::unsupported(
				"Wayland scoped capture can only read the exact retained portal monitor; no portal \
				 window identity maps to this AT-SPI target",
			));
		}
		let generation = match base {
			None => self.shares.generation(),
			Some(frame) => frame.source_generation,
		}
		.ok_or_else(|| {
			DesktopError::unsupported(
				"Wayland has no identified live portal monitor share; scoped reads do not open a \
				 picker",
			)
		})?;
		let (image, geometry, received) = self.shares.pinned(generation, true, check)?;
		let image =
			image.ok_or_else(|| DesktopError::internal("PipeWire omitted the requested pixels"))?;
		let acquired = crate::desktop::observation::Acquisition::at(received.ok_or_else(|| {
			DesktopError::capture_failed("PipeWire buffer lacks its acquisition time")
		})?);
		let display = geometry.display();
		let mut frame = FrameGeometry::for_displays(std::slice::from_ref(&display));
		frame.source_local_only = true;
		frame.source_generation = Some(generation);
		frame.source_acquired = Some(acquired);
		if base.is_some_and(|b| !b.same_scope(&frame)) {
			return Err(DesktopError::invalid_coordinate_frame(
				"Wayland portal stream geometry changed",
			));
		}
		self.displays = vec![display];
		Ok((image, frame, acquired))
	}

	fn validate_frame_layout(&mut self, frame: &FrameGeometry) -> CoreResult<()> {
		control::check()?;
		// ScreenCast exposes geometry only when opening a stream. Enumeration can
		// use the last snapshot, but coordinate delivery needs fresh bounds.
		let geometries = self.shares.geometry(self.pipewire);
		control::check()?;
		let geometries = geometries.map_err(|error| {
			DesktopError::invalid_coordinate_frame(format!(
				"could not refresh Wayland display geometry: {error}"
			))
		})?;
		self.displays = portal_displays(&geometries);
		if !all_placed(&geometries) {
			return Err(DesktopError::invalid_coordinate_frame(UNPLACED));
		}
		frame.validate_layout(&self.displays)
	}

	fn windows(&mut self) -> CoreResult<Vec<DesktopWindow>> {
		Ok(self
			.resolved_windows()?
			.into_iter()
			.map(|entry| entry.window)
			.collect())
	}

	fn missing_window(&self, target: &Target) -> Option<DesktopError> {
		// Window ids are `atspi:{bus name}:{object path}`.
		let skipped = match target {
			Target::Window(id) => {
				let bus = id.strip_prefix("atspi:")?.split_once(":/")?.0;
				self.unanswered.iter().any(|name| name == bus)
			},
			Target::Desktop | Target::Display(_) => !self.unanswered.is_empty(),
		};
		skipped.then(ax::not_answering)
	}

	/// Reads the unresolved list. A native app's frame has no known position,
	/// so it must keep failing this check until the real outputs are counted;
	/// resolving focus here would refuse GNOME display typing that `main` allows
	/// through the shell frame, or, with a one-monitor shortcut, type on a
	/// monitor the agent cannot see.
	fn focused_keyboard_window(&mut self) -> CoreResult<DesktopWindow> {
		let entry = self
			.listed_windows()?
			.into_iter()
			.find(|entry| entry.window.focused)
			.ok_or_else(|| {
				self.missing_window(&Target::Desktop).unwrap_or_else(|| {
					DesktopError::invalid_target("no focused Wayland window was found")
				})
			})?;
		if !entry.position_known {
			return Err(DesktopError::invalid_target(
				"the focused Wayland surface has no known global position; cannot safely target \
				 display keyboard input",
			));
		}
		Ok(entry.window)
	}

	fn capture(
		&mut self,
		target: &Target,
		_caps: &CaptureCaps,
		selector: Option<&DisplaySelector>,
	) -> CoreResult<(RgbaImage, FrameGeometry)> {
		// A kept share holds the output's position and size from when it opened;
		// a window crop needs them as they are now, so validate the layout first.
		if matches!(target, Target::Window(_))
			&& matches!(self.shares, capture::share::Shares::Kept(_))
		{
			self.shares.geometry(self.pipewire)?;
		}
		let share = self.shares.open(self.pipewire)?;
		let geometries = share.geometries();
		let (selected, window) = match target {
			Target::Desktop | Target::Display(_) => {
				let explicit = target.display_selector();
				let selector = selector
					.or(explicit.as_ref())
					.unwrap_or(&self.display)
					.clone();
				(selected_displays(&geometries, &selector, || self.focused_window())?, None)
			},
			Target::Window(_) if !all_placed(&geometries) => {
				return Err(DesktopError::capture_failed(UNPLACED));
			},
			Target::Window(id) => {
				let entry = self.window_to_capture(target, id)?;
				let layout = portal_displays(&geometries);
				(DisplaySelector::Active.select(layout, Some(&entry.window))?, Some(entry))
			},
		};
		let monitors = share.read(|index| {
			let id = portal_monitor_id(index);
			selected.iter().any(|display| display.id == id)
		})?;
		let geometries: Vec<_> = monitors.iter().map(|monitor| monitor.geometry).collect();
		self.displays = portal_displays(&geometries);
		if let Some(entry) = window {
			let (geometry, image) = monitors
				.into_iter()
				.find_map(|monitor| Some((monitor.geometry, monitor.image?)))
				.ok_or_else(|| DesktopError::internal("the window's monitor was not read"))?;
			let ((x, y, width, height), frame) = geometry.window_crop(&entry)?;
			let cropped = image::imageops::crop_imm(&image, x, y, width, height).to_image();
			return Ok((cropped, frame));
		}
		let received = monitors.iter().filter_map(|monitor| monitor.received).min();
		let captured = self
			.displays
			.iter()
			.zip(monitors)
			.filter_map(|(display, monitor)| {
				Some(CapturedDisplay { display: display.clone(), image: monitor.image? })
			})
			.collect();
		let DesktopImage { image, mut frame } = compose_displays(captured)?;
		frame.source_local_only = true;
		frame.source_generation = self.shares.generation();
		frame.source_acquired = received.map(crate::desktop::observation::Acquisition::at);
		Ok((image, frame))
	}

	fn pointer(
		&mut self,
		target: &Target,
		ev: PointerEvent,
		_frame: &FrameGeometry,
		_mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		self.run_input(target, "pointer input", |input| input.pointer(ev))
	}

	fn type_text(
		&mut self,
		target: &Target,
		text: &str,
		_mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		self.run_input(target, "keyboard input", |input| input.type_text(text))
	}

	fn key_chord(
		&mut self,
		target: &Target,
		keys: &[KeyName],
		_mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		self.run_input(target, "keyboard input", |input| input.key_chord(keys))
	}

	fn hold_keys(
		&mut self,
		target: &Target,
		keys: &[KeyName],
		duration: std::time::Duration,
		_mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		self.run_input(target, "held keyboard input", |input| input.hold_keys(keys, duration))
	}

	fn menu_items(
		&mut self,
		window: &DesktopWindow,
		path: &[String],
	) -> CoreResult<Vec<crate::desktop::menus::DesktopMenuItem>> {
		super::menus::items(window, path)
	}

	fn menu_select(
		&mut self,
		window: &DesktopWindow,
		path: &[String],
		token: &OperationToken,
	) -> CoreResult<()> {
		token.check()?;
		super::menus::select(window, path)
	}

	/// Text goes in through the element's AT-SPI text interface, which needs
	/// neither focus nor keys. Anything else is refused before anything
	/// reaches the element's app: the default focuses the element and then
	/// sends through its window's keyboard path, which Wayland always refuses,
	/// so the refused call still moved focus inside that app (GNOME announced
	/// "… is ready").
	fn element_input(
		&mut self,
		element: &AxHandle,
		input: &ElementInput,
		_mode: DeliveryMode,
		token: &OperationToken,
	) -> CoreResult<ElementDelivery> {
		token.check()?;
		let route = match (input, &self.ax) {
			(ElementInput::Text(text), Some(ax)) => Some(ax.type_text(element, text)?),
			(ElementInput::Text(_), None) => Some(TextRoute::Absent),
			(ElementInput::Chord(_), _) => None,
		};
		element_input_outcome(route)
	}

	fn raise_window(&mut self, id: &str, token: &OperationToken) -> CoreResult<()> {
		token.check()?;
		Err(DesktopError::background_unavailable(format!(
			"window {id} wayland-compositor-focus-only: Wayland cannot programmatically activate a \
			 non-focused window; only the currently focused surface is reachable"
		)))
	}

	fn ax(&mut self) -> Option<&mut dyn AxBackend> {
		self.ax.as_mut().map(|ax| ax as &mut dyn AxBackend)
	}
}

/// What `el.type` gets on Wayland from the element's AT-SPI text `route`, or
/// `el.press(keys)` when there is none: only inserted text goes in, since keys
/// need the element's window focused, which Wayland leaves to the user.
fn element_input_outcome(route: Option<TextRoute>) -> CoreResult<ElementDelivery> {
	Err(DesktopError::background_unavailable(match route {
		Some(TextRoute::Inserted) => return Ok(ElementDelivery::Delivered),
		Some(TextRoute::Declined(why)) => format!(
			"wayland-compositor-focus-only: Wayland cannot programmatically activate the element's \
			 window, and its accessibility text route was not used, since {why}, so el.type is \
			 refused before the element is focused; nothing was sent. Click the field where a \
			 desktop screenshot shows it (AX bounds are window-relative here) and then type with \
			 desktop input"
		),
		Some(TextRoute::Absent) => "wayland-compositor-focus-only: Wayland cannot programmatically \
		                            activate the element's window, and the element took no text \
		                            through its AT-SPI text interface, so el.type is refused before \
		                            the element is focused; nothing was sent. Use setValue, or \
		                            click the field where a desktop screenshot shows it (AX bounds \
		                            are window-relative here) and then type with desktop input"
			.to_owned(),
		None => "wayland-compositor-focus-only: Wayland cannot programmatically activate the \
		         element's window, so el.type and el.press(keys) are refused before the element is \
		         focused; nothing was sent. Use setValue, or click the field where a desktop \
		         screenshot shows it (AX bounds are window-relative here) and then type with \
		         desktop input"
			.to_owned(),
	}))
}

#[cfg(test)]
mod tests {
	use std::{
		io::ErrorKind,
		os::unix::net::UnixListener,
		sync::{Mutex, mpsc},
		thread,
	};

	use super::*;

	static LIBEI_ENV_LOCK: Mutex<()> = Mutex::new(());

	fn backend_without_services() -> WaylandBackend {
		WaylandBackend {
			display:           DisplaySelector::All,
			pipewire:          Err("libpipewire-0.3.so.0 could not be loaded (not installed)"),
			shares:            capture::share::Shares::PerCapture,
			ax:                None,
			ax_error:          None,
			input:             None,
			input_unavailable: OnceCell::from(None),
			displays:          Vec::new(),
			compositor_pid:    None,
			unanswered:        Vec::new(),
			window_source:     None,
		}
	}
	/// Holds `LIBEI_ENV_LOCK` with `LIBEI_SOCKET` set to a test's value (removed
	/// for `None`) and puts the previous value back when dropped, also while a
	/// failing test unwinds, so no later test sees a leaked value.
	struct LibeiSocket {
		previous: Option<std::ffi::OsString>,
		_lock:    std::sync::MutexGuard<'static, ()>,
	}

	impl LibeiSocket {
		fn set(value: Option<&std::ffi::OsStr>) -> Self {
			let lock = LIBEI_ENV_LOCK
				.lock()
				.unwrap_or_else(std::sync::PoisonError::into_inner);
			let previous = std::env::var_os("LIBEI_SOCKET");
			// SAFETY: LIBEI_ENV_LOCK is held, and every test that writes
			// LIBEI_SOCKET or asserts on what it reads takes it first; std
			// serializes the other env reads.
			unsafe {
				match value {
					Some(value) => std::env::set_var("LIBEI_SOCKET", value),
					None => std::env::remove_var("LIBEI_SOCKET"),
				}
			}
			Self { previous, _lock: lock }
		}
	}

	impl Drop for LibeiSocket {
		fn drop(&mut self) {
			// SAFETY: as in `set`; the lock field is released only after this
			// body.
			unsafe {
				match self.previous.take() {
					Some(previous) => std::env::set_var("LIBEI_SOCKET", previous),
					None => std::env::remove_var("LIBEI_SOCKET"),
				}
			}
		}
	}

	struct Listed(Vec<DesktopWindow>);

	impl window_source::WindowSource for Listed {
		fn windows(&self) -> CoreResult<Vec<window_source::ListedWindow>> {
			Ok(self
				.0
				.iter()
				.cloned()
				.map(|window| window_source::ListedWindow { window, covers: true })
				.collect())
		}
	}

	/// A compositor that lists its windows needs no accessibility for them to
	/// be found, placed and captured; only one that nothing covers can be, as
	/// the share shows what is on top.
	#[test]
	fn a_compositor_window_list_replaces_accessibility() {
		let window = |id: &str, x, focused| DesktopWindow {
			id: id.into(),
			title: format!("{id} title"),
			focused,
			..portal_window(x, 0, 1000, 800, true).window
		};
		let mut backend = backend_without_services();
		backend.window_source = Some(Box::new(Listed(vec![
			window("front", 0, false),
			window("behind", 900, false),
			window("beside", 1900, true),
		])));
		let ids: Vec<_> = backend
			.windows()
			.expect("the compositor lists its windows")
			.into_iter()
			.map(|window| window.id)
			.collect();
		assert_eq!(ids, ["front", "behind", "beside"]);
		let focused = backend
			.focused_window()
			.expect("not cancelled")
			.expect("one window is active");
		assert_eq!(focused.id, "beside");

		let mut capture = |id: &str| backend.window_to_capture(&Target::Window(id.into()), id);
		for uncovered in ["front", "beside"] {
			let entry = capture(uncovered).unwrap_or_else(|error| panic!("{uncovered}: {error}"));
			assert_eq!(entry.window.id, uncovered);
		}
		let Err(covered) = capture("behind") else {
			panic!("a covered window would show the window above it");
		};
		assert_eq!(covered.code.as_str(), "CaptureFailed");
		assert!(covered.message.contains("covered by A \"front title\""), "{covered}");
		let Err(gone) = capture("closed") else {
			panic!("an unlisted window was found");
		};
		assert_eq!(gone.code.as_str(), "WindowNotFound");
	}

	#[test]
	fn a_window_of_an_application_that_did_not_answer_reports_the_timeout() {
		use crate::desktop::error::ErrorCode;
		let code = |backend: &WaylandBackend, target: &str| {
			backend
				.missing_window(&Target::parse(target))
				.map(|error| error.code)
		};
		let mut backend = backend_without_services();
		backend.unanswered = vec![":1.8".to_owned()];
		assert_eq!(
			code(&backend, "atspi::1.8:/org/a11y/atspi/accessible/2"),
			Some(ErrorCode::Timeout)
		);
		assert_eq!(code(&backend, "atspi::1.7:/org/a11y/atspi/accessible/2"), None);
		assert_eq!(
			backend
				.missing_window(&Target::Desktop)
				.map(|error| error.code),
			Some(ErrorCode::Timeout)
		);
		backend.unanswered.clear();
		assert_eq!(code(&backend, "atspi::1.8:/org/a11y/atspi/accessible/2"), None);
		assert_eq!(
			backend
				.missing_window(&Target::Desktop)
				.map(|error| error.code),
			None
		);
	}
	fn with_fake_libei(action: impl FnOnce(&mut WaylandBackend)) -> bool {
		let socket = std::env::temp_dir().join(format!("omp-libei-test-{}", std::process::id()));
		let _env = LibeiSocket::set(Some(socket.as_os_str()));
		let _ = std::fs::remove_file(&socket);
		let listener = UnixListener::bind(&socket).expect("bind fake libei socket");
		listener
			.set_nonblocking(true)
			.expect("make fake libei socket nonblocking");
		let (stop_tx, stop_rx) = mpsc::channel();
		let accepted = thread::spawn(move || {
			loop {
				match listener.accept() {
					Ok(_) => return true,
					Err(err) if err.kind() == ErrorKind::WouldBlock => {
						if !matches!(
							stop_rx.recv_timeout(std::time::Duration::from_millis(10)),
							Err(mpsc::RecvTimeoutError::Timeout)
						) {
							return false;
						}
					},
					Err(err) => panic!("fake libei listener: {err}"),
				}
			}
		});
		let mut backend = WaylandBackend::new(DisplaySelector::All);
		action(&mut backend);
		let _ = stop_tx.send(());
		let connected = accepted.join().expect("fake libei listener");
		let _ = std::fs::remove_file(socket);
		connected
	}

	#[test]
	fn readonly_backend_creation_does_not_connect_to_libei() {
		let mut capabilities = None;
		let connected = with_fake_libei(|backend| capabilities = Some(backend.capabilities()));
		assert!(!connected, "read-only backend construction connected to libei");
		let capabilities = capabilities.expect("Wayland capabilities");
		assert!(capabilities.input);
		assert_eq!(capabilities.input_permission, "prompt-or-granted");
	}

	/// Runs `action` with `LIBEI_SOCKET` unset, under the same lock as
	/// `with_fake_libei`: `input_unavailable` reads the variable on every call,
	/// so a fake socket from a test on another thread would otherwise report
	/// input as reachable.
	fn without_libei_socket(action: impl FnOnce()) {
		let _env = LibeiSocket::set(None);
		action();
	}

	#[test]
	fn a_desktop_without_a_remote_desktop_portal_reports_and_refuses_input() {
		without_libei_socket(|| {
			let mut backend = backend_without_services();
			backend.input_unavailable = OnceCell::from(Some("no RemoteDesktop portal".to_owned()));
			let capabilities = backend.capabilities();
			assert!(!capabilities.input);
			assert!(!capabilities.held_input);
			assert_eq!(capabilities.input_permission, "unavailable");
			let source = control::CancellationSource::default();
			let error = backend
				.type_text(&Target::Desktop, "x", DeliveryMode::Foreground, &source.token())
				.unwrap_err();
			assert_eq!(error.code.as_str(), "PermissionDenied");
			assert!(error.message.contains("no RemoteDesktop portal"), "{}", error.message);
			assert!(backend.input.is_none());
		});
	}

	#[test]
	fn desktop_input_connects_to_libei_lazily() {
		let connected = with_fake_libei(|backend| {
			let _ = backend.type_text(
				&Target::Desktop,
				"hello",
				DeliveryMode::Foreground,
				&control::CancellationSource::default().token(),
			);
		});
		assert!(connected, "desktop input did not connect to libei");
	}

	/// A probe that already found no portal must not hide an EIS socket set
	/// later in the session.
	#[test]
	fn a_socket_set_after_the_portal_probe_still_reaches_libei() {
		let connected = with_fake_libei(|backend| {
			backend.input_unavailable = OnceCell::from(Some("no RemoteDesktop portal".to_owned()));
			assert!(backend.capabilities().input);
			let _ = backend.type_text(
				&Target::Desktop,
				"hello",
				DeliveryMode::Foreground,
				&control::CancellationSource::default().token(),
			);
		});
		assert!(connected, "a cached portal absence blocked the LIBEI_SOCKET route");
	}

	#[test]
	fn failed_input_request_allows_another_connection_attempt() {
		let connected = with_fake_libei(|backend| {
			let socket = std::env::var_os("LIBEI_SOCKET").expect("fake libei socket");
			unsafe {
				std::env::set_var(
					"LIBEI_SOCKET",
					std::path::Path::new(&socket).with_extension("missing"),
				)
			};
			let first = backend
				.type_text(
					&Target::Desktop,
					"hello",
					DeliveryMode::Foreground,
					&control::CancellationSource::default().token(),
				)
				.expect_err("missing socket must fail");
			assert_eq!(first.code.as_str(), "PermissionDenied");
			let caps = backend.capabilities();
			assert!(caps.input);
			assert_eq!(caps.input_permission, "prompt-or-granted");
			unsafe { std::env::set_var("LIBEI_SOCKET", socket) };
			let _ = backend.type_text(
				&Target::Desktop,
				"hello",
				DeliveryMode::Foreground,
				&control::CancellationSource::default().token(),
			);
		});
		assert!(connected, "a failed input request prevented the next connection attempt");
	}

	#[test]
	fn display_enumeration_preserves_last_capture_snapshot() {
		let mut backend = backend_without_services();
		backend
			.displays
			.push(PortalGeometry::new(None, None, 1920, 1080).display());
		let displays = backend.displays().unwrap();
		assert_eq!(displays.len(), 1);
		assert_eq!((displays[0].width, displays[0].height), (1920, 1080));
	}

	#[test]
	fn display_count_is_unknown_until_the_first_capture() {
		let mut backend = backend_without_services();
		assert_eq!(backend.capabilities().display_count, None);
		backend
			.displays
			.push(PortalGeometry::new(None, None, 1920, 1080).display());
		assert_eq!(backend.capabilities().display_count, Some(1));
	}

	#[test]
	fn display_validation_never_trusts_cached_portal_geometry() {
		let mut backend = backend_without_services();
		backend
			.displays
			.push(PortalGeometry::new(None, None, 1920, 1080).display());
		let frame = FrameGeometry::for_displays(&backend.displays);
		let error = backend.validate_frame_layout(&frame).unwrap_err();
		assert_eq!(error.code.as_str(), "InvalidCoordinateFrame");
	}

	/// The refusal comes before any AT-SPI call: the default path's first step,
	/// the window lookup, would fail `AxUnsupported` here instead, and its next
	/// step focuses the element.
	#[test]
	fn element_input_is_refused_before_anything_reaches_the_app() {
		let mut backend = backend_without_services();
		let source = control::CancellationSource::default();
		for input in [ElementInput::Text("zz".into()), ElementInput::Chord(vec![KeyName::Enter])] {
			let error = backend
				.element_input(&AxHandle::Test(1), &input, DeliveryMode::Foreground, &source.token())
				.err()
				.expect("Wayland element input is refused");
			assert_eq!(error.code.as_str(), "BackgroundUnavailable");
			assert!(error.message.contains("nothing was sent"), "{}", error.message);
		}
		assert!(backend.input.is_none());
	}

	#[test]
	fn cancelled_mutations_stop_before_initializing_input() {
		let mut backend = backend_without_services();
		let source = control::CancellationSource::default();
		let token = source.token();
		source.cancel();
		assert!(
			backend
				.type_text(&Target::Desktop, "hello", DeliveryMode::Foreground, &token)
				.is_err()
		);
		assert!(backend.input.is_none());
		assert!(
			backend
				.key_chord(&Target::Desktop, &[KeyName::Enter], DeliveryMode::Foreground, &token)
				.is_err()
		);
		assert!(backend.input.is_none());
	}

	#[test]
	fn window_foreground_delivery_reports_compositor_constraint() {
		let mut backend = backend_without_services();
		let target = Target::Window("w1".to_string());
		let err = backend
			.type_text(
				&target,
				"hello",
				DeliveryMode::Foreground,
				&control::CancellationSource::default().token(),
			)
			.expect_err("window foreground input must fail");
		assert_eq!(err.code.as_str(), "BackgroundUnavailable");
	}

	#[test]
	fn window_raise_reports_compositor_constraint() {
		let mut backend = backend_without_services();
		let err = backend
			.raise_window("w1", &control::CancellationSource::default().token())
			.expect_err("Wayland window raise must fail");
		assert_eq!(err.code.as_str(), "BackgroundUnavailable");
	}

	#[test]
	fn capabilities_report_no_capture_without_libpipewire() {
		let mut backend = backend_without_services();
		let caps = backend.capabilities();
		assert!(!caps.capture);
		assert_eq!(caps.capture_permission, "unavailable");
		let err = backend
			.capture(&Target::Desktop, &CaptureCaps::default(), None)
			.expect_err("capture must fail without libpipewire");
		assert_eq!(err.code.as_str(), "CaptureFailed");
		assert!(
			err.message
				.contains("libpipewire-0.3.so.0 could not be loaded"),
			"{}",
			err.message
		);
	}

	fn portal_window(x: i32, y: i32, width: u32, height: u32, position_known: bool) -> AtSpiWindow {
		AtSpiWindow {
			window: DesktopWindow {
				id: "w".into(),
				title: "T".into(),
				app: "A".into(),
				pid: None,
				x,
				y,
				width,
				height,
				focused: false,
			},
			position_known,
		}
	}

	#[test]
	fn scaled_monitor_maps_screenshot_pixel_to_logical_point() {
		// 2560x2880 buffer for a 1280x1440 logical region at scale 2 (issue
		// #11540).
		let geometry = PortalGeometry::new(Some((0, 0)), Some((1280, 1440)), 2560, 2880);
		let display = geometry.display();
		assert_eq!((display.width, display.height), (1280, 1440));
		assert!((display.scale - 2.0).abs() < f64::EPSILON);
		let frame = FrameGeometry::for_displays(&[display]);
		// A lower-half click that the old identity mapping pushed outside the
		// 1280x1440 input region now lands inside it.
		let (lx, ly) = frame.map_point(1066.0, 1867.0, None).unwrap();
		assert!((lx - 533.0).abs() < 1e-6, "logical x {lx}");
		assert!((ly - 933.5).abs() < 1e-6, "logical y {ly}");
		assert!(lx < 1280.0 && ly < 1440.0, "mapped point must stay inside the logical region");
	}

	#[test]
	fn monitor_offset_is_added_to_logical_point() {
		let geometry = PortalGeometry::new(Some((100, 50)), Some((1280, 1440)), 2560, 2880);
		let frame = FrameGeometry::for_displays(&[geometry.display()]);
		assert_eq!(frame.map_point(1280.0, 1440.0, None).unwrap(), (740.0, 770.0));
	}

	#[test]
	fn missing_portal_size_falls_back_to_buffer_scale_one() {
		let geometry = PortalGeometry::new(None, None, 1920, 1080);
		let display = geometry.display();
		assert_eq!((display.x, display.y), (0, 0));
		assert_eq!((display.width, display.height), (1920, 1080));
		assert!((display.scale - 1.0).abs() < f64::EPSILON);
		// Degenerate (zero) portal dimensions take the same fallback.
		let degenerate = PortalGeometry::new(Some((0, 0)), Some((0, 0)), 1920, 1080);
		assert_eq!(degenerate.display().width, 1920);
	}

	/// With several monitors, a guessed place could show or click the wrong
	/// one, so without every place only a single monitor is captured.
	#[test]
	fn monitors_without_a_known_place_are_not_combined_or_matched_to_a_window() {
		let known = PortalGeometry::new(Some((0, 0)), Some((1920, 1080)), 0, 0);
		let no_position = PortalGeometry::new(None, Some((1920, 1080)), 0, 0);
		let no_size = PortalGeometry::new(Some((1920, 0)), None, 0, 0);
		let pick = |share: &[PortalGeometry], selector: DisplaySelector| {
			selected_displays(share, &selector, || panic!("no window can be matched to a monitor"))
		};
		for share in [[no_position; 2], [known, no_size]] {
			let named = pick(&share, DisplaySelector::Id("wayland-portal-1".into()))
				.expect("a named monitor needs no place");
			assert_eq!(named[0].id, "wayland-portal-1");
			let active = pick(&share, DisplaySelector::Active).expect("one monitor is picked");
			assert_eq!(active.len(), 1);
			let error = pick(&share, DisplaySelector::All).expect_err("the places are unknown");
			assert_eq!(error.code.as_str(), "CaptureFailed");
		}
		let lone = pick(&[no_position], DisplaySelector::All).expect("a lone monitor needs no place");
		assert_eq!(lone.len(), 1);
	}

	/// A 4K monitor at 1.3x beside a lower 1440p one at 1x: each monitor's
	/// pixels sit apart in the composite, and a click on them lands on that
	/// monitor.
	#[test]
	fn a_click_on_a_composite_lands_on_the_monitor_it_shows() {
		let displays = portal_displays(&[
			PortalGeometry::new(Some((0, 0)), Some((2954, 1662)), 3840, 2160),
			PortalGeometry::new(Some((2954, 222)), Some((2560, 1440)), 2560, 1440),
		]);
		assert_eq!(displays[0].id, "wayland-portal-0");
		assert_eq!(displays[1].id, "wayland-portal-1");
		let colors = [image::Rgba([200, 0, 0, 255]), image::Rgba([0, 0, 200, 255])];
		let captured = displays
			.into_iter()
			.zip(colors)
			.map(|(display, color)| CapturedDisplay {
				image: RgbaImage::from_pixel(display.pixel_width, display.pixel_height, color),
				display,
			})
			.collect();
		let DesktopImage { image, frame } =
			compose_displays(captured).expect("both monitors fit one image");
		for ([px, py], color, [expected_x, expected_y]) in [
			([1920u32, 1080u32], colors[0], [1477.0, 831.0]),
			([3830, 1080], colors[0], [2946.3, 831.0]),
			([3850, 1225], colors[1], [2961.7, 942.4]),
			([5504, 1225], colors[1], [4234.1, 942.4]),
		] {
			assert_eq!(*image.get_pixel(px, py), color, "pixel {px},{py}");
			let (x, y) = frame
				.map_point(f64::from(px), f64::from(py), None)
				.expect("the pixel shows a monitor");
			assert!(
				(x - expected_x).abs() < 1.0 && (y - expected_y).abs() < 1.0,
				"{px},{py} mapped to {x},{y}, not {expected_x},{expected_y}"
			);
		}
		frame
			.map_point(3850.0, 100.0, None)
			.expect_err("a pixel above the lower monitor shows no monitor");
	}

	#[test]
	fn window_crop_scales_logical_bounds_to_buffer_pixels() {
		let geometry = PortalGeometry::new(Some((0, 0)), Some((1280, 1440)), 2560, 2880);
		let (crop, _) = geometry
			.window_crop(&portal_window(100, 200, 300, 400, true))
			.expect("window inside monitor");
		assert_eq!(crop, (200, 400, 600, 800));
	}

	#[test]
	fn window_crop_rejects_window_outside_monitor() {
		let geometry = PortalGeometry::new(Some((0, 0)), Some((1280, 1440)), 2560, 2880);
		for window in [portal_window(2000, 0, 100, 100, true), portal_window(-100, 0, 100, 100, true)]
		{
			let err = geometry
				.window_crop(&window)
				.expect_err("window outside monitor");
			assert!(err.message.contains("outside the selected portal monitor"), "{err}");
		}
	}

	#[test]
	fn window_crop_clips_window_to_monitor_and_frames_the_visible_part() {
		// Monitors left of and above the primary, at 1x and 1.5x; windows run
		// past the right, bottom, bottom-right and top-left edges. Rows: window,
		// visible part, pixel crop.
		let cases = [
			((-1920, -1080, 1920, 1080), 1920, 1080, [
				((-101, -980, 400, 200), (-101, -980, 101, 200), (1819, 100, 101, 200)),
				((-1820, -51, 400, 200), (-1820, -51, 400, 51), (100, 1029, 400, 51)),
				((-101, -51, 400, 200), (-101, -51, 101, 51), (1819, 1029, 101, 51)),
				((-2221, -1131, 400, 200), (-1920, -1080, 99, 149), (0, 0, 99, 149)),
			]),
			((-1280, -720, 1280, 720), 1920, 1080, [
				((-101, -621, 400, 200), (-101, -621, 101, 200), (1769, 149, 151, 300)),
				((-1179, -51, 400, 200), (-1179, -51, 400, 51), (152, 1004, 600, 76)),
				((-101, -51, 400, 200), (-101, -51, 101, 51), (1769, 1004, 151, 76)),
				((-1381, -821, 400, 200), (-1280, -720, 299, 99), (0, 0, 449, 149)),
			]),
		];
		for ((origin_x, origin_y, logical_width, logical_height), pixel_width, pixel_height, rows) in
			cases
		{
			let geometry = PortalGeometry::new(
				Some((origin_x, origin_y)),
				Some((logical_width, logical_height)),
				pixel_width,
				pixel_height,
			);
			let scale = f64::from(pixel_width) / f64::from(logical_width);
			for (bounds, visible, expected_crop) in rows {
				let (x, y, width, height) = bounds;
				let entry = portal_window(x, y, width, height, true);
				let (crop, frame) = geometry
					.window_crop(&entry)
					.unwrap_or_else(|err| panic!("{bounds:?}: {err}"));
				assert_eq!(crop, expected_crop, "{bounds:?}");
				assert_eq!(frame.window_part(&entry.window), visible, "{bounds:?}");
				assert!(frame.validate_window(Some(&entry.window)).is_ok(), "{bounds:?}");
				// The crop's last pixel shows the monitor point at its buffer
				// pixel.
				let (px, py) = (f64::from(crop.2 - 1), f64::from(crop.3 - 1));
				let (lx, ly) = frame.map_point(px, py, Some(&entry.window)).unwrap();
				let expected_x = f64::from(origin_x) + (f64::from(crop.0) + px) / scale;
				let expected_y = f64::from(origin_y) + (f64::from(crop.1) + py) / scale;
				assert!(
					(lx - expected_x).abs() < 0.5 && (ly - expected_y).abs() < 0.5,
					"{bounds:?}: ({lx}, {ly}) != ({expected_x}, {expected_y})"
				);
			}
		}
	}

	#[test]
	fn window_crop_accepts_fractional_scale_rounding_at_monitor_edges() {
		let geometry = PortalGeometry::new(Some((-1280, -720)), Some((1280, 720)), 1920, 1080);
		let window = portal_window(-279, -219, 279, 219, true);
		let (crop, frame) = geometry
			.window_crop(&window)
			.expect("fully contained window at the monitor edges");
		assert_eq!(crop, (1502, 752, 418, 328));
		assert_eq!(frame.window_part(&window.window), (-279, -219, 279, 219));
	}

	#[test]
	fn window_crop_refuses_unknown_screen_position() {
		// Native Wayland clients report AT-SPI Screen extents of 0,0 wherever
		// the compositor placed them; cropping there captured whatever sat at the
		// monitor's top-left instead of the window (issue #13854).
		let geometry = PortalGeometry::new(Some((0, 0)), Some((1920, 1080)), 1920, 1080);
		let err = geometry
			.window_crop(&portal_window(0, 0, 1159, 896, false))
			.expect_err("unknown position must not be cropped");
		assert_eq!(err.code.as_str(), "CaptureFailed");
		assert!(err.message.contains("no known screen position"), "{err}");
	}

	#[test]
	fn element_input_goes_in_only_as_inserted_text() {
		assert!(matches!(
			element_input_outcome(Some(TextRoute::Inserted)),
			Ok(ElementDelivery::Delivered)
		));
		let Err(declined) =
			element_input_outcome(Some(TextRoute::Declined("it skips the validator")))
		else {
			panic!("a declined route reported delivery");
		};
		assert_eq!(declined.code.as_str(), "BackgroundUnavailable");
		assert!(declined.message.contains("since it skips the validator"), "{declined}");
		for route in [Some(TextRoute::Absent), None] {
			let Err(err) = element_input_outcome(route) else {
				panic!("{route:?} reported delivery");
			};
			assert_eq!(err.code.as_str(), "BackgroundUnavailable");
			assert!(err.message.contains("nothing was sent"), "{err}");
		}
	}
}
