use std::{
	os::fd::{AsFd, AsRawFd, OwnedFd},
	sync::Arc,
};

use parking_lot::Mutex;
use x11rb::{
	connection::{Connection, RequestConnection},
	protocol::{
		randr::ConnectionExt as _,
		render::{ConnectionExt as _, PictType},
		screensaver::ConnectionExt as _,
		shape::{self, ConnectionExt as _},
		xproto::{
			AtomEnum, ClipOrdering, ColormapAlloc, ConfigureWindowAux, ConnectionExt as _,
			CreateGCAux, CreateWindowAux, ImageFormat, ImageOrder, MapState, Rectangle, StackMode,
			WindowClass,
		},
	},
	rust_connection::RustConnection,
	wrapper::ConnectionExt as _,
};

use super::super::{
	Anchor, CoreResult, DesktopError, Exclusion, Frame, Rect,
	ui_thread::{UiThread, bgra},
};
use crate::desktop::cursor;

fn xerr(e: impl std::fmt::Display) -> DesktopError {
	DesktopError::window_unavailable(format!("X11 annotation: {e}"))
}
fn changed() -> DesktopError {
	DesktopError::window_unavailable("X11 annotation target, visibility or compositor changed")
}
fn local_x11() -> bool {
	std::env::var_os("WAYLAND_DISPLAY").is_none()
		&& !std::env::var("XDG_SESSION_TYPE").is_ok_and(|s| s.eq_ignore_ascii_case("wayland"))
}
fn local_address(server: &str) -> bool {
	server.starts_with(':') || server.starts_with("unix:") || server.starts_with("unix/:")
}

pub(super) fn available(backend: Option<&str>) -> bool {
	backend == Some("x11")
		&& local_x11()
		&& std::env::var("DISPLAY")
			.is_ok_and(|s| local_address(&s) && Session::connect(&s, None).is_ok())
}

#[derive(Default)]
struct Interrupt {
	stopped:       bool,
	fd:            Option<OwnedFd>,
	pending_lease: Option<std::fs::File>,
}
impl Interrupt {
	fn stop(&mut self) {
		self.stopped = true;
		self.pending_lease = None;
		if let Some(fd) = &self.fd {
			// SAFETY: This owned duplicate names only our presenter connection.
			unsafe {
				libc::shutdown(fd.as_raw_fd(), libc::SHUT_RDWR);
			}
		}
	}
}
struct Session {
	conn:         RustConnection,
	server:       Option<cursor::ServerId>,
	root:         u32,
	visual:       u32,
	manager:      u32,
	manager_atom: u32,
}
impl Session {
	fn connect(server: &str, interrupt: Option<&Mutex<Interrupt>>) -> CoreResult<Self> {
		if !local_x11() || !local_address(server) {
			return Err(DesktopError::unsupported(
				"X11 annotation placement requires a local X11 display",
			));
		}
		let (conn, index) = x11rb::connect(Some(server)).map_err(xerr)?;
		if let Some(interrupt) = interrupt {
			let mut interrupt = interrupt.lock();
			if interrupt.stopped {
				return Err(DesktopError::closed());
			}
			interrupt.fd = Some(conn.stream().as_fd().try_clone_to_owned().map_err(xerr)?);
		}
		let root = conn.setup().roots[index].root;
		let shape = conn
			.shape_query_version()
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?;
		if (shape.major_version, shape.minor_version) < (1, 1) {
			return Err(DesktopError::unsupported("X11 input-shape support is required"));
		}
		let manager_atom = conn
			.intern_atom(true, format!("_NET_WM_CM_S{index}").as_bytes())
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?
			.atom;
		if manager_atom == 0 {
			return Err(DesktopError::unsupported("no X11 compositing manager"));
		}
		let manager = conn
			.get_selection_owner(manager_atom)
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?
			.owner;
		if manager == 0 {
			return Err(DesktopError::unsupported("no active X11 compositing manager"));
		}
		let formats = conn
			.render_query_pict_formats()
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?;
		let visual = formats
			.screens
			.get(index)
			.into_iter()
			.flat_map(|s| &s.depths)
			.filter(|d| d.depth == 32)
			.flat_map(|d| &d.visuals)
			.find(|v| {
				formats.formats.iter().any(|f| {
					let d = f.direct;
					f.id == v.format
						&& f.type_ == PictType::DIRECT
						&& [d.red_mask, d.green_mask, d.blue_mask, d.alpha_mask] == [255; 4]
						&& [d.red_shift, d.green_shift, d.blue_shift, d.alpha_shift] == [16, 8, 0, 24]
				})
			})
			.ok_or_else(|| {
				DesktopError::unsupported("no composited ARGB visual on the target X screen")
			})?
			.visual;
		if !conn
			.setup()
			.pixmap_formats
			.iter()
			.any(|f| f.depth == 32 && f.bits_per_pixel == 32 && f.scanline_pad == 32)
		{
			return Err(DesktopError::unsupported("unsupported X11 raster format"));
		}
		conn
			.screensaver_query_info(root)
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?;
		conn
			.randr_get_monitors(root, true)
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?;
		let server = cursor::ServerId::peer(conn.stream());
		Ok(Self { conn, server, root, visual, manager_atom, manager })
	}

	fn property(&self, window: u32, name: &[u8], type_: AtomEnum) -> CoreResult<u32> {
		let atom = self
			.conn
			.intern_atom(true, name)
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?
			.atom;
		let r = self
			.conn
			.get_property(false, window, atom, type_, 0, 1)
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?;
		r.value32().and_then(|mut i| i.next()).ok_or_else(changed)
	}

	fn bounds(&self, id: u32) -> CoreResult<Rect> {
		let g = self
			.conn
			.get_geometry(id)
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?;
		let t = self
			.conn
			.translate_coordinates(id, self.root, 0, 0)
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?;
		Ok(Rect {
			x:      t.dst_x.into(),
			y:      t.dst_y.into(),
			width:  g.width.into(),
			height: g.height.into(),
		})
	}

	fn current(&self, a: Anchor, surface: Option<u32>) -> CoreResult<Option<u32>> {
		let c = &self.conn;
		if c
			.get_selection_owner(self.manager_atom)
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?
			.owner
			!= self.manager
			|| !matches!(
				c.screensaver_query_info(self.root)
					.map_err(xerr)?
					.reply()
					.map_err(xerr)?
					.state,
				0 | 3
			) {
			return Err(changed());
		}
		let monitors = c
			.randr_get_monitors(self.root, true)
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?;
		let active = monitors.monitors.iter().any(|m| {
			m.name == a.display
				&& (Rect {
					x:      m.x.into(),
					y:      m.y.into(),
					width:  m.width.into(),
					height: m.height.into(),
				}) == a.display_bounds
		});
		if !active || a.scale != 1.0 {
			return Err(changed());
		}
		if let Some(s) = surface
			&& (c
				.get_input_focus()
				.map_err(xerr)?
				.reply()
				.map_err(xerr)?
				.focus
				== s
				|| self.bounds(s)? != a.bounds
				|| c
					.get_window_attributes(s)
					.map_err(xerr)?
					.reply()
					.map_err(xerr)?
					.map_state
					!= MapState::VIEWABLE)
		{
			return Err(changed());
		}
		let Some((window, pid, full)) = a.window else {
			return Ok(None);
		};
		if self.property(window, b"_NET_WM_PID", AtomEnum::CARDINAL)? != pid
			|| self.property(self.root, b"_NET_ACTIVE_WINDOW", AtomEnum::WINDOW)? != window
			|| self.bounds(window)? != full
			|| c
				.get_window_attributes(window)
				.map_err(xerr)?
				.reply()
				.map_err(xerr)?
				.map_state
				!= MapState::VIEWABLE
		{
			return Err(changed());
		}
		let mut frame = window;
		for _ in 0..32 {
			let parent = c
				.query_tree(frame)
				.map_err(xerr)?
				.reply()
				.map_err(xerr)?
				.parent;
			if parent == self.root {
				break;
			}
			frame = parent;
		}
		let tree = c
			.query_tree(self.root)
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?;
		let idx = tree
			.children
			.iter()
			.position(|&w| w == frame)
			.ok_or_else(changed)?;
		if let Some(s) = surface
			&& tree.children.get(idx + 1) != Some(&s)
		{
			return Err(changed());
		}
		for &w in &tree.children[idx + 1..] {
			if Some(w) == surface {
				continue;
			}
			let attr = c
				.get_window_attributes(w)
				.map_err(xerr)?
				.reply()
				.map_err(xerr)?;
			if attr.map_state != MapState::VIEWABLE || attr.class == WindowClass::INPUT_ONLY {
				continue;
			}
			let r = self.bounds(w)?;
			if intersects(r, a.bounds) && !cursor::owns_window(c, self.server.as_ref(), w) {
				return Err(changed());
			}
		}
		Ok(Some(frame))
	}
}
fn intersects(a: Rect, b: Rect) -> bool {
	let overlap = |u: i32, n: u32, v: i32, m: u32| {
		i64::from(u) < i64::from(v) + i64::from(m) && i64::from(v) < i64::from(u) + i64::from(n)
	};
	overlap(a.x, a.width, b.x, b.width) && overlap(a.y, a.height, b.y, b.height)
}
struct Shown {
	session: Session,
	id:      u32,
	anchor:  Anchor,
	/// The window's background pixmap, which damage is written into.
	pixmap:  u32,
	gc:      u32,
	width:   u16,
	height:  u16,
	_lease:  std::fs::File,
}
impl Shown {
	/// Write damage into the background pixmap and repaint just those areas.
	fn apply(&self, frame: Frame) -> CoreResult<()> {
		let c = &self.session.conn;
		let msb = c.setup().image_byte_order == ImageOrder::MSB_FIRST;
		let limit = c.maximum_request_bytes().min(2 * 1024 * 1024) - 32;
		for mut patch in frame.patches {
			let r = patch.rect;
			if u64::from(r.x) + u64::from(r.width) > u64::from(self.width)
				|| u64::from(r.y) + u64::from(r.height) > u64::from(self.height)
				|| patch.pixels.len() != r.width as usize * r.height as usize * 4
			{
				return Err(DesktopError::invalid_coordinate_frame(
					"annotation damage exceeds surface",
				));
			}
			bgra(&mut patch.pixels);
			if msb {
				for pixel in patch.pixels.as_chunks_mut::<4>().0 {
					pixel.reverse();
				}
			}
			put(c, self.pixmap, self.gc, (r.x, r.y, r.width), &patch.pixels, limit)?;
			c.clear_area(false, self.id, r.x as i16, r.y as i16, r.width as u16, r.height as u16)
				.map_err(xerr)?;
		}
		c.sync().map_err(xerr)?;
		Ok(())
	}
}
/// Upload rows of `pixels` (depth-32 Z-pixmap) at `x,y`, `width` wide, in
/// requests within the server's limit.
fn put(
	c: &RustConnection,
	pixmap: u32,
	gc: u32,
	(x, y, width): (u32, u32, u32),
	pixels: &[u8],
	limit: usize,
) -> CoreResult<()> {
	let stride = width as usize * 4;
	let rows = (limit / stride).min(pixels.len() / stride);
	if rows == 0 {
		return Err(DesktopError::unsupported("annotation row exceeds X11 request limit"));
	}
	for (i, chunk) in pixels.chunks(rows * stride).enumerate() {
		c.put_image(
			ImageFormat::Z_PIXMAP,
			pixmap,
			gc,
			width as u16,
			(chunk.len() / stride) as u16,
			x as i16,
			(y as usize + i * rows) as i16,
			0,
			32,
			chunk,
		)
		.map_err(xerr)?
		.check()
		.map_err(xerr)?;
	}
	Ok(())
}
impl Drop for Shown {
	fn drop(&mut self) {
		if let Ok(cookie) = self.session.conn.destroy_window(self.id) {
			let _ = cookie.check();
		}
	}
}

pub(super) const fn raster(a: &Anchor) -> (u32, u32) {
	(a.bounds.width, a.bounds.height)
}

pub(in crate::desktop::presenter) struct Native(UiThread);
impl Native {
	pub(super) fn open(
		a: Anchor,
		_: (u32, u32),
		server: Option<&str>,
		lease: &std::fs::File,
	) -> CoreResult<Self> {
		let interrupt = Arc::new(Mutex::new(Interrupt {
			pending_lease: Some(lease.try_clone().map_err(xerr)?),
			..Interrupt::default()
		}));
		let closing = interrupt.clone();
		let server = server
			.ok_or_else(|| DesktopError::unsupported("no original X11 display address"))?
			.to_owned();
		UiThread::start(
			move || {
				let session = Session::connect(&server, Some(&interrupt))?;
				let lease = interrupt
					.lock()
					.pending_lease
					.take()
					.ok_or_else(DesktopError::closed)?;
				let frame = session.current(a, None)?;
				let c = &session.conn;
				let width = u16::try_from(a.bounds.width).map_err(xerr)?;
				let height = u16::try_from(a.bounds.height).map_err(xerr)?;
				let left = i16::try_from(a.bounds.x).map_err(xerr)?;
				let top = i16::try_from(a.bounds.y).map_err(xerr)?;
				if height > i16::MAX as u16 {
					return Err(DesktopError::unsupported(
						"X11 surface exceeds native coordinate range",
					));
				}
				let cmap = c.generate_id().map_err(xerr)?;
				c.create_colormap(ColormapAlloc::NONE, cmap, session.root, session.visual)
					.map_err(xerr)?
					.check()
					.map_err(xerr)?;
				let pix = c.generate_id().map_err(xerr)?;
				c.create_pixmap(32, pix, session.root, width, height)
					.map_err(xerr)?
					.check()
					.map_err(xerr)?;
				let gc = c.generate_id().map_err(xerr)?;
				c.create_gc(gc, pix, &CreateGCAux::new())
					.map_err(xerr)?
					.check()
					.map_err(xerr)?;
				// A new pixmap's contents are undefined: start transparent.
				c.poly_fill_rectangle(pix, gc, &[Rectangle { x: 0, y: 0, width, height }])
					.map_err(xerr)?
					.check()
					.map_err(xerr)?;
				let id = c.generate_id().map_err(xerr)?;
				let attr = CreateWindowAux::new()
					.override_redirect(1)
					.background_pixmap(pix)
					.border_pixel(0)
					.colormap(cmap);
				c.create_window(
					32,
					id,
					session.root,
					left,
					top,
					width,
					height,
					0,
					WindowClass::INPUT_OUTPUT,
					session.visual,
					&attr,
				)
				.map_err(xerr)?
				.check()
				.map_err(xerr)?;
				c.shape_rectangles(
					shape::SO::SET,
					shape::SK::INPUT,
					ClipOrdering::UNSORTED,
					id,
					0,
					0,
					&[],
				)
				.map_err(xerr)?
				.check()
				.map_err(xerr)?;
				c.change_property32(
					x11rb::protocol::xproto::PropMode::REPLACE,
					id,
					AtomEnum::WM_HINTS,
					AtomEnum::WM_HINTS,
					&[1, 0, 0, 0, 0, 0, 0, 0, 0],
				)
				.map_err(xerr)?
				.check()
				.map_err(xerr)?;
				if frame != session.current(a, None)? {
					return Err(changed());
				}
				if let Some(frame) = frame {
					c.configure_window(
						id,
						&ConfigureWindowAux::new()
							.sibling(frame)
							.stack_mode(StackMode::ABOVE),
					)
					.map_err(xerr)?
					.check()
					.map_err(xerr)?;
				}
				c.map_window(id).map_err(xerr)?.check().map_err(xerr)?;
				let shown =
					Shown { session, id, anchor: a, pixmap: pix, gc, width, height, _lease: lease };
				shown.session.current(a, Some(id))?;
				Ok(shown)
			},
			|s| s.session.current(s.anchor, Some(s.id)).is_ok(),
			|s, frame| s.apply(frame).is_ok(),
			Some(Box::new(move || closing.lock().stop())),
		)
		.map(Self)
	}

	pub(super) fn active(&self) -> bool {
		self.0.active()
	}

	pub(super) fn push(&self, frame: Frame) -> Result<(), Frame> {
		self.0.push(frame)
	}

	/// X11 offers no capture exclusion: display captures cannot overlap.
	#[allow(clippy::unused_self, reason = "the same surface interface as the other platforms")]
	pub(super) const fn exclusion(&self) -> Exclusion {
		Exclusion { by_system: false, window: None }
	}
}

#[cfg(test)]
mod tests {
	use x11rb::protocol::xproto::PropMode;

	use super::*;
	use crate::desktop::{cursor::mapped_cursor, error::ErrorCode};

	fn mapped(s: &Session) -> u32 {
		let c = &s.conn;
		let id = c.generate_id().unwrap();
		c.create_window(
			0,
			id,
			s.root,
			0,
			0,
			100,
			100,
			0,
			WindowClass::INPUT_OUTPUT,
			0,
			&CreateWindowAux::new(),
		)
		.unwrap()
		.check()
		.unwrap();
		c.map_window(id).unwrap().check().unwrap();
		id
	}

	fn target(server: &str) -> (Session, Anchor) {
		let s = Session::connect(server, None).unwrap();
		let c = &s.conn;
		let id = mapped(&s);
		let pid = std::process::id();
		let atom = |name| c.intern_atom(false, name).unwrap().reply().unwrap().atom;
		c.change_property32(PropMode::REPLACE, id, atom(b"_NET_WM_PID"), AtomEnum::CARDINAL, &[pid])
			.unwrap();
		c.change_property32(
			PropMode::REPLACE,
			s.root,
			atom(b"_NET_ACTIVE_WINDOW"),
			AtomEnum::WINDOW,
			&[id],
		)
		.unwrap();
		let display = c
			.randr_get_monitors(s.root, true)
			.unwrap()
			.reply()
			.unwrap()
			.monitors[0]
			.name;
		let bounds = s.bounds(id).unwrap();
		let display_bounds = s.bounds(s.root).unwrap();
		(s, Anchor { window: Some((id, pid, bounds)), display, display_bounds, scale: 1., bounds })
	}

	#[test]
	#[ignore = "set OMP_TEST_X11_DISPLAYS to two fresh, identically configured Xvfb + picom displays"]
	fn only_a_live_cursor_is_exempt_from_canvas_occlusion() {
		let servers = std::env::var("OMP_TEST_X11_DISPLAYS").unwrap();
		let (left, right) = servers.split_once(',').unwrap();
		let (a, anchor_a) = target(left);
		let (b, anchor_b) = target(right);
		let cursor = mapped_cursor(left, a.root, a.visual);
		let guard = cursor.register();
		// A cursor already over the target must not prevent opening.
		assert_eq!(a.current(anchor_a, None).unwrap(), Some(anchor_a.window.unwrap().0));

		let canvas = mapped(&b);
		let other = mapped_cursor(right, b.root, b.visual);
		assert_eq!(cursor.id(), other.id(), "the two servers must assign the same cursor XID");
		// The same PID and XID on the other server are not enough.
		assert_eq!(b.current(anchor_b, Some(canvas)).unwrap_err().code, ErrorCode::WindowUnavailable);
		let _registered = other.register();
		// Moving onto an existing canvas must not dismiss it.
		assert_eq!(b.current(anchor_b, Some(canvas)).unwrap(), Some(anchor_b.window.unwrap().0));
		drop(guard);
		// Same PID and XID, but now an unregistered cover on the left only.
		assert_eq!(a.current(anchor_a, None).unwrap_err().code, ErrorCode::WindowUnavailable);
		assert_eq!(b.current(anchor_b, Some(canvas)).unwrap(), Some(anchor_b.window.unwrap().0));
		let _cover = mapped(&b);
		assert_eq!(b.current(anchor_b, Some(canvas)).unwrap_err().code, ErrorCode::WindowUnavailable);
	}
}
