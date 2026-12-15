//! The X11 overlay: an override-redirect ARGB window with an empty input
//! shape (click-through, never focused) on a composited local display. X11
//! has no capture exclusion, so the session conceals it before captures.
//! Wayland offers no global overlay placement: unsupported there.

use std::{mem::offset_of, os::fd::AsRawFd, sync::LazyLock, time::Duration};

use x11rb::{
	connection::Connection,
	protocol::{
		render::{ConnectionExt as _, PictType},
		shape::{self, ConnectionExt as _},
		xproto::{
			AtomEnum, ClipOrdering, ColormapAlloc, ConfigureWindowAux, ConnectionExt as _,
			CreateGCAux, CreateWindowAux, ImageFormat, ImageOrder, PropMode, StackMode, WindowClass,
		},
	},
	rust_connection::RustConnection,
	wrapper::ConnectionExt as _,
};

use super::{CoreResult, Frame, Scope, Surface, WINDOWS, sprite};
use crate::desktop::{DesktopError, viewer};

/// The X server's compositor repaints asynchronously after an unmap; give it
/// a frame before a capture reads the screen.
const REPAINT: Duration = Duration::from_millis(20);

fn xerr(e: impl std::fmt::Display) -> DesktopError {
	DesktopError::window_unavailable(format!("X11 agent cursor: {e}"))
}

const PATH_BYTES: usize = size_of::<libc::sockaddr_un>() - offset_of!(libc::sockaddr_un, sun_path);

/// The Unix address of the listener a connection reached: only one X server
/// can be accepting connections at it, and `XRes` ownership covers a server
/// replaced at the same address. Keep the kernel's bytes and length, since
/// abstract names start with NUL and can contain or end in NUL. A TCP display
/// has no local identity here, so its cursor still counts as a cover.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(in crate::desktop) struct ServerId {
	len:  libc::socklen_t,
	path: [libc::c_char; PATH_BYTES],
}

impl ServerId {
	pub(in crate::desktop) fn peer(socket: &impl AsRawFd) -> Option<Self> {
		let mut addr = libc::sockaddr_un { sun_family: 0, sun_path: [0; PATH_BYTES] };
		let mut len = size_of::<libc::sockaddr_un>() as libc::socklen_t;
		// SAFETY: the borrowed socket stays live; len bounds the writable
		// address.
		if unsafe { libc::getpeername(socket.as_raw_fd(), (&raw mut addr).cast(), &raw mut len) } != 0
			|| addr.sun_family != libc::AF_UNIX as libc::sa_family_t
			|| len as usize <= offset_of!(libc::sockaddr_un, sun_path)
			|| len as usize > size_of::<libc::sockaddr_un>()
		{
			return None;
		}
		Some(Self { len, path: addr.sun_path })
	}
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) struct WindowId {
	server: ServerId,
	window: u32,
}

pub(in crate::desktop) fn owns_window(
	conn: &RustConnection,
	server: Option<&ServerId>,
	window: u32,
) -> bool {
	server.is_some_and(|server| {
		WINDOWS
			.lock()
			.iter()
			.any(|id| id.window == window && &id.server == server)
	}) && viewer::x11_client_owner(conn, window).is_ok_and(|(_, pid)| pid == std::process::id())
}

fn x11_session() -> bool {
	std::env::var_os("WAYLAND_DISPLAY").is_none() && std::env::var_os("DISPLAY").is_some()
}

pub(super) fn available(backend: Option<&str>) -> bool {
	static SUPPORTED: LazyLock<bool> = LazyLock::new(|| Overlay::connect().is_ok());
	backend.is_none_or(|b| b == "x11") && x11_session() && *SUPPORTED
}

pub(super) fn open() -> CoreResult<Box<dyn Surface>> {
	if !x11_session() {
		return Err(DesktopError::unsupported("the agent cursor needs an X11 session, not Wayland"));
	}
	let (conn, root, visual) = Overlay::connect()?;
	Ok(Box::new(create(conn, root, visual)?))
}

fn create(conn: RustConnection, root: u32, visual: u32) -> CoreResult<Overlay> {
	let side = u16::try_from(sprite::side(1.0)).map_err(xerr)?;
	let colormap = conn.generate_id().map_err(xerr)?;
	conn
		.create_colormap(ColormapAlloc::NONE, colormap, root, visual)
		.map_err(xerr)?
		.check()
		.map_err(xerr)?;
	let window = conn.generate_id().map_err(xerr)?;
	conn
		.create_window(
			32,
			window,
			root,
			0,
			0,
			side,
			side,
			0,
			WindowClass::INPUT_OUTPUT,
			visual,
			&CreateWindowAux::new()
				.override_redirect(1)
				.background_pixel(0)
				.border_pixel(0)
				.colormap(colormap),
		)
		.map_err(xerr)?
		.check()
		.map_err(xerr)?;
	// An empty input region: every press passes through to what is below.
	conn
		.shape_rectangles(shape::SO::SET, shape::SK::INPUT, ClipOrdering::UNSORTED, window, 0, 0, &[])
		.map_err(xerr)?
		.check()
		.map_err(xerr)?;
	conn
		.change_property8(
			PropMode::REPLACE,
			window,
			AtomEnum::WM_NAME,
			AtomEnum::STRING,
			b"Pi agent cursor",
		)
		.map_err(xerr)?;
	let gc = conn.generate_id().map_err(xerr)?;
	conn
		.create_gc(gc, window, &CreateGCAux::new())
		.map_err(xerr)?
		.check()
		.map_err(xerr)?;
	Ok(Overlay { conn, window, colormap, gc, side, pixels: Vec::new(), drawn: None, mapped: false })
}

struct Overlay {
	conn:     RustConnection,
	window:   u32,
	colormap: u32,
	gc:       u32,
	side:     u16,
	pixels:   Vec<u8>,
	drawn:    Option<Frame>,
	mapped:   bool,
}

impl Overlay {
	/// A connection to `$DISPLAY` with its root and a 32-bit ARGB visual,
	/// refused without a compositing manager (ARGB would paint black).
	fn connect() -> CoreResult<(RustConnection, u32, u32)> {
		let (conn, index) = x11rb::connect(None).map_err(xerr)?;
		let setup = conn.setup();
		let root = setup.roots[index].root;
		if setup.image_byte_order != ImageOrder::LSB_FIRST
			|| !setup
				.pixmap_formats
				.iter()
				.any(|f| f.depth == 32 && f.bits_per_pixel == 32 && f.scanline_pad == 32)
		{
			return Err(DesktopError::unsupported("unsupported X11 raster format"));
		}
		let shape = conn
			.shape_query_version()
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?;
		if (shape.major_version, shape.minor_version) < (1, 1) {
			return Err(DesktopError::unsupported("X11 input-shape support is required"));
		}
		let manager = conn
			.intern_atom(true, format!("_NET_WM_CM_S{index}").as_bytes())
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?
			.atom;
		if manager == 0
			|| conn
				.get_selection_owner(manager)
				.map_err(xerr)?
				.reply()
				.map_err(xerr)?
				.owner
				== 0
		{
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
			.ok_or_else(|| DesktopError::unsupported("no composited ARGB visual on the X screen"))?
			.visual;
		Ok((conn, root, visual))
	}
}

impl Surface for Overlay {
	fn show(&mut self, frame: &Frame, _: Scope, _: bool) -> CoreResult<()> {
		let offset = sprite::HOTSPOT.round() as i32;
		let c = &self.conn;
		c.configure_window(
			self.window,
			&ConfigureWindowAux::new()
				.x(frame.x.round() as i32 - offset)
				.y(frame.y.round() as i32 - offset)
				.stack_mode(StackMode::ABOVE),
		)
		.map_err(xerr)?;
		if !self.mapped {
			c.map_window(self.window).map_err(xerr)?;
			self.mapped = true;
			self.drawn = None;
		}
		let unchanged = self.drawn.is_some_and(|drawn| {
			drawn.press == frame.press
				&& drawn.ripples == frame.ripples
				&& drawn.opacity == frame.opacity
		});
		if !unchanged {
			sprite::render(frame, 1.0, &mut self.pixels);
			c.put_image(
				ImageFormat::Z_PIXMAP,
				self.window,
				self.gc,
				self.side,
				self.side,
				0,
				0,
				0,
				32,
				&self.pixels,
			)
			.map_err(xerr)?;
			self.drawn = Some(*frame);
		}
		c.flush().map_err(xerr)
	}

	fn hide(&mut self) -> CoreResult<()> {
		if !self.mapped {
			return Ok(());
		}
		self.conn.unmap_window(self.window).map_err(xerr)?;
		self.mapped = false;
		// Round trip: the server has processed the unmap once this answers.
		self
			.conn
			.get_input_focus()
			.map_err(xerr)?
			.reply()
			.map_err(xerr)?;
		std::thread::sleep(REPAINT);
		Ok(())
	}

	fn reduced_motion(&self) -> bool {
		false
	}

	fn capture_excluded(&self) -> bool {
		false
	}

	fn window(&self) -> Option<WindowId> {
		Some(WindowId { server: ServerId::peer(self.conn.stream())?, window: self.window })
	}
}

impl Drop for Overlay {
	fn drop(&mut self) {
		let _ = self.conn.free_gc(self.gc);
		let _ = self.conn.destroy_window(self.window);
		let _ = self.conn.free_colormap(self.colormap);
		let _ = self.conn.flush();
	}
}

#[cfg(test)]
pub(super) mod tests {
	use super::*;
	use crate::desktop::cursor::Registered;

	#[test]
	fn listeners_are_told_apart_by_their_exact_address() {
		use std::os::{
			linux::net::SocketAddrExt,
			unix::net::{SocketAddr, UnixListener, UnixStream},
		};

		let peer = |name: &[u8]| {
			let addr = SocketAddr::from_abstract_name(name).unwrap();
			let _listener = UnixListener::bind_addr(&addr).unwrap();
			ServerId::peer(&UnixStream::connect_addr(&addr).unwrap()).unwrap()
		};
		let mut name = format!("omp-x11-{}", std::process::id()).into_bytes();
		let first = peer(&name);
		name.push(0);
		assert!(first != peer(&name));
		assert!(ServerId::peer(&UnixStream::pair().unwrap().0).is_none());
	}

	pub(in crate::desktop) struct MappedCursor(Overlay);

	impl MappedCursor {
		pub(in crate::desktop) fn id(&self) -> u32 {
			self.0.window
		}

		pub(in crate::desktop) fn register(&self) -> impl Drop {
			Registered::new(&self.0)
		}
	}

	pub(in crate::desktop) fn mapped_cursor(server: &str, root: u32, visual: u32) -> MappedCursor {
		let (conn, _) = x11rb::connect(Some(server)).unwrap();
		let mut cursor = create(conn, root, visual).unwrap();
		cursor
			.show(
				&Frame {
					x:       50.,
					y:       50.,
					opacity: 1.,
					press:   0.,
					ripples: Default::default(),
				},
				Scope::Display,
				false,
			)
			.unwrap();
		cursor.conn.get_input_focus().unwrap().reply().unwrap();
		MappedCursor(cursor)
	}
}
