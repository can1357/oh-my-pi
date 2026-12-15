//! Unlike ordinary snapshots this path never reads the root, a WM frame or a
//! popup on behalf of a window. `NameWindowPixmap` must succeed on the client
//! itself. All provenance checks and the `GetImage` request share one server
//! grab.
use super::*;
use crate::desktop::{observation::Acquisition, viewer};

fn unavailable() -> DesktopError {
	DesktopError::unsupported(
		"X11 isolated capture requires the selected client's own redirected pixmap, verified local \
		 owner and no foreign or popup child surfaces",
	)
}

impl X11Capture {
	pub(crate) fn isolated_supported(&self) -> bool {
		self.composite
			&& self
				.conn
				.extension_information(x11rb::protocol::res::X11_EXTENSION_NAME)
				.is_ok_and(|info| info.is_some())
	}

	pub(crate) fn validate_scoped_owner(
		&self,
		window: &DesktopWindow,
		frame: &FrameGeometry,
	) -> CoreResult<()> {
		self.scoped_owner(window, Some(frame)).map(|_| ())
	}

	fn scoped_owner(
		&self,
		window: &DesktopWindow,
		base: Option<&FrameGeometry>,
	) -> CoreResult<((u32, u32), u64)> {
		let owner = viewer::x11_owner(&self.conn, &window.id)?;
		let generation = (u64::from(owner.0) << 32) | u64::from(owner.1);
		if window.pid != Some(owner.1)
			|| base.is_some_and(|f| f.source_generation != Some(generation))
		{
			return Err(DesktopError::invalid_coordinate_frame(
				"X11 window client or process identity changed",
			));
		}
		Ok((owner, generation))
	}

	/// Even the exact top-level pixmap can contain `XEmbed` children. Check
	/// every visible drawing descendant rather than treating a shared PID as
	/// ownership.
	fn verify_children(
		&self,
		client: Window,
		owner: (u32, u32),
		check: &dyn Fn() -> CoreResult<()>,
	) -> CoreResult<()> {
		const MAX_CHILDREN: usize = 256;
		let mut parents = vec![client];
		let mut count: usize = 0;
		while let Some(parent) = parents.pop() {
			check()?;
			let tree = self
				.conn
				.query_tree(parent)
				.map_err(request_failed)?
				.reply()
				.map_err(request_failed)?;
			count += tree.children.len();
			if count > MAX_CHILDREN {
				return Err(unavailable());
			}
			for child in tree.children {
				let attr = self
					.conn
					.get_window_attributes(child)
					.map_err(request_failed)?
					.reply()
					.map_err(request_failed)?;
				if attr.map_state != MapState::VIEWABLE || attr.class == WindowClass::INPUT_ONLY {
					continue;
				}
				if attr.override_redirect || viewer::x11_owner(&self.conn, &child.to_string())? != owner
				{
					return Err(unavailable());
				}
				parents.push(child);
			}
		}
		Ok(())
	}

	pub(crate) fn isolated_window(
		&self,
		window: &DesktopWindow,
		base: Option<&FrameGeometry>,
		viewer: bool,
		check: &dyn Fn() -> CoreResult<()>,
	) -> CoreResult<(RgbaImage, FrameGeometry, Acquisition)> {
		let id = &window.id;
		let client: Window = id.parse().map_err(|_| unavailable())?;
		if !self.composite || client == self.root || client == x11rb::NONE {
			return Err(unavailable());
		}
		check()?;
		let grab = ServerGrab::checked(&self.conn)?;
		let (owner, generation) = self.scoped_owner(window, base)?;
		let attr = self
			.conn
			.get_window_attributes(client)
			.map_err(request_failed)?
			.reply()
			.map_err(|e| window_reply_failed(id, e))?;
		if attr.class != WindowClass::INPUT_OUTPUT
			|| attr.map_state != MapState::VIEWABLE
			|| attr.override_redirect
		{
			return Err(unavailable());
		}
		let geo = self
			.conn
			.get_geometry(client)
			.map_err(request_failed)?
			.reply()
			.map_err(|e| window_reply_failed(id, e))?;
		let origin = self
			.conn
			.translate_coordinates(client, self.root, 0, 0)
			.map_err(request_failed)?
			.reply()
			.map_err(|e| window_reply_failed(id, e))?;
		let bounds = (
			i32::from(origin.dst_x),
			i32::from(origin.dst_y),
			u32::from(geo.width),
			u32::from(geo.height),
		);
		// At depth 32, padding and real compositing alpha are distinguished
		// by the server's Render format, not by the core TrueColor masks.
		if geo.depth == 32
			&& self
				.pictformats
				.as_deref()
				.and_then(|f| visual_alpha(f, attr.visual))
				.is_none()
		{
			return Err(DesktopError::unsupported(
				"cannot determine the redirected window's compositor alpha format",
			));
		}
		if viewer {
			let title = self
				.property(client, self.intern("_NET_WM_NAME")?, self.intern("UTF8_STRING")?, 1024)
				.or_else(|| self.property(client, AtomEnum::WM_NAME.into(), AtomEnum::ANY, 1024))
				.map_or_default(|r| String::from_utf8_lossy_owned(r.value));
			let app = self
				.property(client, AtomEnum::WM_CLASS.into(), AtomEnum::STRING, 1024)
				.map_or_default(|r| parse_wm_class(&r.value));
			if title != window.title || app != window.app {
				return Err(DesktopError::invalid_coordinate_frame("X11 viewer surface changed"));
			}
		}
		if !origin.same_screen || bounds != (window.x, window.y, window.width, window.height) {
			return Err(DesktopError::invalid_coordinate_frame("X11 window geometry changed"));
		}
		let area = self.root_area(id, bounds)?;
		let mut frame = FrameGeometry::for_window_part(window, area, area.2, area.3);
		frame.source_generation = Some(generation);
		if !frame.fits_raw_source(crate::desktop::feed::MAX_SOURCE_PIXELS) {
			return Err(DesktopError::unsupported(
				"X11 isolated window exceeds the native raw source cap",
			));
		}
		if base.is_some_and(|b| !b.same_scope(&frame)) {
			return Err(DesktopError::invalid_coordinate_frame("X11 isolated window scope changed"));
		}
		self.verify_children(client, owner, check)?;
		let pixmap = self.conn.generate_id().map_err(request_failed)?;
		self
			.conn
			.composite_name_window_pixmap(client, pixmap)
			.map_err(request_failed)?
			.check()
			.map_err(|_| unavailable())?;
		let pixmap = NamedPixmap(&self.conn, pixmap);
		let shape = self.request_shape(client)?;
		let offset = (area.0 - bounds.0, area.1 - bounds.1);
		let border = i32::from(geo.border_width);
		let read = self.request_drawable(
			pixmap.1,
			attr.visual,
			offset.0 + border,
			offset.1 + border,
			area.2,
			area.3,
		)?;
		drop(pixmap);
		drop(grab);
		let reply = read.cookie.reply().map_err(request_failed)?;
		let acquired = Acquisition::now();
		check()?;
		let mut image = self.decode(&reply, area.2, area.3, read.masks)?;
		if let Some(shape) = shape
			&& let Some(rects) = shape.reply().map_err(request_failed)?
		{
			clip_to_shape(&mut image, offset, &rects);
		}
		check()?;
		Ok((image, frame, acquired))
	}

	pub(crate) fn scoped(
		&self,
		target: &Target,
		base: Option<&FrameGeometry>,
		owner: Option<&DesktopWindow>,
		check: &dyn Fn() -> CoreResult<()>,
	) -> CoreResult<(RgbaImage, FrameGeometry, Acquisition)> {
		match (target, owner) {
			(Target::Window(id), Some(window)) if &window.id == id => {
				self.isolated_window(window, base, false, check)
			},
			(Target::Display(_), None) => {
				let Some(DisplaySelector::Id(id)) = target.display_selector() else {
					return Err(DesktopError::invalid_target(
						"scoped X11 capture requires a named display",
					));
				};
				check()?;
				let grab = ServerGrab::checked(&self.conn)?;
				let mut display = self
					.displays()?
					.into_iter()
					.find(|d| d.id == id)
					.ok_or_else(|| DesktopError::invalid_target("X11 display is no longer present"))?;
				display.pixel_x = 0;
				display.pixel_y = 0;
				let frame = FrameGeometry::for_displays(std::slice::from_ref(&display));
				if id == "0" || !frame.fits_raw_source(crate::desktop::feed::MAX_SOURCE_PIXELS) {
					return Err(DesktopError::unsupported(
						"X11 scoped display needs a RandR monitor within the native raw source cap",
					));
				}
				if base.is_some_and(|b| !b.same_scope(&frame)) {
					return Err(DesktopError::invalid_coordinate_frame("X11 display scope changed"));
				}
				let read = self.request_root(display.x, display.y, display.width, display.height)?;
				drop(grab);
				let reply = read.cookie.reply().map_err(root_capture_failed)?;
				let acquired = Acquisition::now();
				check()?;
				let image = self.decode(&reply, display.width, display.height, read.masks)?;
				Ok((image, frame, acquired))
			},
			_ => Err(DesktopError::invalid_target(
				"scoped X11 capture requires an exact window and owner or named display",
			)),
		}
	}
}
