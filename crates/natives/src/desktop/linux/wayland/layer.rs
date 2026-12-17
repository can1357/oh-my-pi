//! Shared Wayland `wlr-layer-shell` + `wl_shm` + `xdg-output` overlay helper.
//!
//! Provides click-through overlay surfaces on `Layer::Overlay` for both the
//! annotation presenter and the animated agent cursor without requiring
//! `libwayland-client` system linkage (pure-Rust socket backend).

use std::{
	fs::{File, OpenOptions},
	os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd},
	sync::{
		LazyLock,
		atomic::{AtomicU64, Ordering},
	},
	time::Duration,
};

use memmap2::MmapMut;
use wayland_client::{
	Connection, Dispatch, EventQueue, QueueHandle, WEnum,
	protocol::{
		wl_buffer::{self, WlBuffer},
		wl_compositor::WlCompositor,
		wl_output::{self, WlOutput},
		wl_region::WlRegion,
		wl_registry::{self, WlRegistry},
		wl_shm::{self, WlShm},
		wl_shm_pool::WlShmPool,
		wl_surface::WlSurface,
	},
};
use wayland_protocols::xdg::xdg_output::zv1::client::{
	zxdg_output_manager_v1::ZxdgOutputManagerV1,
	zxdg_output_v1::{self, ZxdgOutputV1},
};
use wayland_protocols_wlr::layer_shell::v1::client::{
	zwlr_layer_shell_v1::{Layer, ZwlrLayerShellV1},
	zwlr_layer_surface_v1::{self, Anchor, KeyboardInteractivity, ZwlrLayerSurfaceV1},
};

use crate::desktop::{CoreResult, DesktopError};

/// Compositor repaint delay after unmapping a surface before a capture reads
/// the screen.
const REPAINT: Duration = Duration::from_millis(20);

static SHM_COUNTER: AtomicU64 = AtomicU64::new(1);

fn werr(e: impl std::fmt::Display) -> DesktopError {
	DesktopError::window_unavailable(format!("Wayland layer overlay: {e}"))
}

#[derive(Clone, Debug)]
pub(crate) struct OutputInfo {
	pub id:     u32,
	#[allow(dead_code, reason = "Wayland output name is part of OutputInfo")]
	pub name:   String,
	pub x:      i32,
	pub y:      i32,
	pub width:  u32,
	pub height: u32,
	pub scale:  i32,
}

struct OutputEntry {
	id:           u32,
	wl_output:    WlOutput,
	xdg_output:   Option<ZxdgOutputV1>,
	name:         String,
	wl_x:         i32,
	wl_y:         i32,
	wl_width:     u32,
	wl_height:    u32,
	scale:        i32,
	logical_pos:  Option<(i32, i32)>,
	logical_size: Option<(u32, u32)>,
}

impl OutputEntry {
	fn to_info(&self) -> OutputInfo {
		let scale = self.scale.max(1);
		let (x, y) = self.logical_pos.unwrap_or((self.wl_x, self.wl_y));
		let (width, height) = self.logical_size.unwrap_or_else(|| {
			let s = scale as u32;
			(self.wl_width / s, self.wl_height / s)
		});
		OutputInfo { id: self.id, name: self.name.clone(), x, y, width, height, scale }
	}
}

struct State {
	compositor:         Option<WlCompositor>,
	shm:                Option<WlShm>,
	layer_shell:        Option<ZwlrLayerShellV1>,
	xdg_output_manager: Option<ZxdgOutputManagerV1>,
	outputs:            Vec<OutputEntry>,
	configured:         bool,
	closed:             bool,
	buffer_busy:        [bool; 2],
}

impl State {
	const fn new() -> Self {
		Self {
			compositor:         None,
			shm:                None,
			layer_shell:        None,
			xdg_output_manager: None,
			outputs:            Vec::new(),
			configured:         false,
			closed:             false,
			buffer_busy:        [false; 2],
		}
	}

	fn find_output(&self, x: i32, y: i32) -> Option<(u32, OutputInfo, WlOutput)> {
		let mut fallback = None;
		for entry in &self.outputs {
			let info = entry.to_info();
			if fallback.is_none() {
				fallback = Some((entry.id, info.clone(), entry.wl_output.clone()));
			}
			let x_end = i64::from(info.x) + i64::from(info.width);
			let y_end = i64::from(info.y) + i64::from(info.height);
			if i64::from(x) >= i64::from(info.x)
				&& i64::from(x) < x_end
				&& i64::from(y) >= i64::from(info.y)
				&& i64::from(y) < y_end
			{
				return Some((entry.id, info, entry.wl_output.clone()));
			}
		}
		fallback
	}
}

impl Dispatch<WlRegistry, ()> for State {
	fn event(
		state: &mut Self,
		registry: &WlRegistry,
		event: wl_registry::Event,
		(): &(),
		_: &Connection,
		qh: &QueueHandle<Self>,
	) {
		match event {
			wl_registry::Event::Global { name, interface, version } => match interface.as_str() {
				"wl_compositor" if state.compositor.is_none() => {
					state.compositor =
						Some(registry.bind::<WlCompositor, _, _>(name, version.min(6), qh, ()));
				},
				"wl_shm" if state.shm.is_none() => {
					state.shm = Some(registry.bind::<WlShm, _, _>(name, version.min(1), qh, ()));
				},
				"zwlr_layer_shell_v1" if state.layer_shell.is_none() => {
					state.layer_shell =
						Some(registry.bind::<ZwlrLayerShellV1, _, _>(name, version.min(4), qh, ()));
				},
				"zxdg_output_manager_v1" if state.xdg_output_manager.is_none() => {
					state.xdg_output_manager =
						Some(registry.bind::<ZxdgOutputManagerV1, _, _>(name, version.min(3), qh, ()));
				},
				"wl_output" => {
					let wl_output = registry.bind::<WlOutput, _, _>(name, version.min(4), qh, name);
					state.outputs.push(OutputEntry {
						id: name,
						wl_output,
						xdg_output: None,
						name: String::new(),
						wl_x: 0,
						wl_y: 0,
						wl_width: 0,
						wl_height: 0,
						scale: 1,
						logical_pos: None,
						logical_size: None,
					});
				},
				_ => {},
			},
			wl_registry::Event::GlobalRemove { name } => {
				if let Some(pos) = state.outputs.iter().position(|o| o.id == name) {
					let removed = state.outputs.remove(pos);
					if let Some(xdg) = removed.xdg_output {
						xdg.destroy();
					}
					removed.wl_output.release();
				}
			},
			_ => {},
		}
	}
}

impl Dispatch<WlCompositor, ()> for State {
	fn event(
		_: &mut Self,
		_: &WlCompositor,
		_: <WlCompositor as wayland_client::Proxy>::Event,
		(): &(),
		_: &Connection,
		_: &QueueHandle<Self>,
	) {
	}
}

impl Dispatch<WlShm, ()> for State {
	fn event(
		_: &mut Self,
		_: &WlShm,
		event: wl_shm::Event,
		(): &(),
		_: &Connection,
		_: &QueueHandle<Self>,
	) {
		let _ = event;
	}
}

impl Dispatch<WlShmPool, ()> for State {
	fn event(
		_: &mut Self,
		_: &WlShmPool,
		_: <WlShmPool as wayland_client::Proxy>::Event,
		(): &(),
		_: &Connection,
		_: &QueueHandle<Self>,
	) {
	}
}

impl Dispatch<WlBuffer, usize> for State {
	fn event(
		state: &mut Self,
		_: &WlBuffer,
		event: wl_buffer::Event,
		slot: &usize,
		_: &Connection,
		_: &QueueHandle<Self>,
	) {
		if matches!(event, wl_buffer::Event::Release)
			&& let Some(busy) = state.buffer_busy.get_mut(*slot)
		{
			*busy = false;
		}
	}
}

impl Dispatch<WlSurface, ()> for State {
	fn event(
		_: &mut Self,
		_: &WlSurface,
		_: <WlSurface as wayland_client::Proxy>::Event,
		(): &(),
		_: &Connection,
		_: &QueueHandle<Self>,
	) {
	}
}

impl Dispatch<WlRegion, ()> for State {
	fn event(
		_: &mut Self,
		_: &WlRegion,
		_: <WlRegion as wayland_client::Proxy>::Event,
		(): &(),
		_: &Connection,
		_: &QueueHandle<Self>,
	) {
	}
}

impl Dispatch<WlOutput, u32> for State {
	fn event(
		state: &mut Self,
		_: &WlOutput,
		event: wl_output::Event,
		id: &u32,
		_: &Connection,
		_: &QueueHandle<Self>,
	) {
		let Some(entry) = state.outputs.iter_mut().find(|o| o.id == *id) else {
			return;
		};
		match event {
			wl_output::Event::Geometry { x, y, .. } => {
				entry.wl_x = x;
				entry.wl_y = y;
			},
			wl_output::Event::Mode { flags, width, height, .. } => {
				if let WEnum::Value(mode) = flags
					&& mode.contains(wl_output::Mode::Current)
				{
					entry.wl_width = width.max(0) as u32;
					entry.wl_height = height.max(0) as u32;
				}
			},
			wl_output::Event::Scale { factor } => {
				entry.scale = factor.max(1);
			},
			wl_output::Event::Name { name } if entry.name.is_empty() => {
				entry.name = name;
			},
			_ => {},
		}
	}
}

impl Dispatch<ZxdgOutputManagerV1, ()> for State {
	fn event(
		_: &mut Self,
		_: &ZxdgOutputManagerV1,
		_: <ZxdgOutputManagerV1 as wayland_client::Proxy>::Event,
		(): &(),
		_: &Connection,
		_: &QueueHandle<Self>,
	) {
	}
}

impl Dispatch<ZxdgOutputV1, u32> for State {
	fn event(
		state: &mut Self,
		_: &ZxdgOutputV1,
		event: zxdg_output_v1::Event,
		id: &u32,
		_: &Connection,
		_: &QueueHandle<Self>,
	) {
		let Some(entry) = state.outputs.iter_mut().find(|o| o.id == *id) else {
			return;
		};
		match event {
			zxdg_output_v1::Event::LogicalPosition { x, y } => {
				entry.logical_pos = Some((x, y));
			},
			zxdg_output_v1::Event::LogicalSize { width, height } => {
				entry.logical_size = Some((width.max(0) as u32, height.max(0) as u32));
			},
			zxdg_output_v1::Event::Name { name } => {
				entry.name = name;
			},
			_ => {},
		}
	}
}

impl Dispatch<ZwlrLayerShellV1, ()> for State {
	fn event(
		_: &mut Self,
		_: &ZwlrLayerShellV1,
		_: <ZwlrLayerShellV1 as wayland_client::Proxy>::Event,
		(): &(),
		_: &Connection,
		_: &QueueHandle<Self>,
	) {
	}
}

impl Dispatch<ZwlrLayerSurfaceV1, ()> for State {
	fn event(
		state: &mut Self,
		layer_surface: &ZwlrLayerSurfaceV1,
		event: zwlr_layer_surface_v1::Event,
		(): &(),
		_: &Connection,
		_: &QueueHandle<Self>,
	) {
		match event {
			zwlr_layer_surface_v1::Event::Configure { serial, .. } => {
				layer_surface.ack_configure(serial);
				state.configured = true;
			},
			zwlr_layer_surface_v1::Event::Closed => {
				state.closed = true;
			},
			_ => {},
		}
	}
}

fn connect_and_discover() -> CoreResult<(Connection, EventQueue<State>, QueueHandle<State>, State)>
{
	if std::env::var_os("WAYLAND_DISPLAY").is_none() {
		return Err(werr("WAYLAND_DISPLAY is not set"));
	}
	let conn = Connection::connect_to_env().map_err(werr)?;
	let display = conn.display();
	let mut event_queue: EventQueue<State> = conn.new_event_queue();
	let qh = event_queue.handle();
	let mut state = State::new();
	let _registry = display.get_registry(&qh, ());
	event_queue.roundtrip(&mut state).map_err(werr)?;
	if let Some(mgr) = state.xdg_output_manager.clone() {
		for entry in &mut state.outputs {
			entry.xdg_output = Some(mgr.get_xdg_output(&entry.wl_output, &qh, entry.id));
		}
	}
	// Second roundtrip collects wl_output + zxdg_output_v1 geometry/size events.
	event_queue.roundtrip(&mut state).map_err(werr)?;
	Ok((conn, event_queue, qh, state))
}

/// True when `WAYLAND_DISPLAY` is set and the compositor exposes
/// `wl_compositor`, `wl_shm`, and `zwlr_layer_shell_v1`. Cached per process
/// once `WAYLAND_DISPLAY` is present; returns `false` on compositors without
/// `zwlr_layer_shell_v1` (such as GNOME Mutter).
pub(crate) fn available() -> bool {
	if std::env::var_os("WAYLAND_DISPLAY").is_none() {
		return false;
	}
	static SUPPORTED: LazyLock<bool> = LazyLock::new(|| {
		let Ok(conn) = Connection::connect_to_env() else {
			return false;
		};
		let display = conn.display();
		let mut event_queue: EventQueue<State> = conn.new_event_queue();
		let qh = event_queue.handle();
		let mut state = State::new();
		let _registry = display.get_registry(&qh, ());
		if event_queue.roundtrip(&mut state).is_err() {
			return false;
		}
		state.compositor.is_some() && state.shm.is_some() && state.layer_shell.is_some()
	});
	*SUPPORTED
}

/// Enumerate compositor outputs with logical geometry from `xdg-output`
/// (falling back to `wl_output` geometry/mode).
pub(crate) fn outputs() -> Vec<OutputInfo> {
	let Ok((_, _, _, state)) = connect_and_discover() else {
		return Vec::new();
	};
	state.outputs.iter().map(OutputEntry::to_info).collect()
}

/// True when a portal display geometry maps unambiguously to a single Wayland
/// output (either the compositor has exactly one output, or exactly one
/// `xdg-output` matches the display's logical rect).
pub(crate) fn has_unambiguous_output(x: i32, y: i32, width: u32, height: u32) -> bool {
	let outs = outputs();
	if outs.len() == 1 {
		return true;
	}
	let mut matches = outs
		.iter()
		.filter(|o| o.x == x && o.y == y && o.width == width && o.height == height);
	matches.next().is_some() && matches.next().is_none()
}

fn create_shm_file(len: usize) -> CoreResult<File> {
	// SAFETY: static NUL-terminated name and valid flags for `memfd_create`.
	let fd = unsafe { libc::memfd_create(c"omp-wayland-shm".as_ptr(), libc::MFD_CLOEXEC) };
	let file = if fd >= 0 {
		// SAFETY: `memfd_create` returned a fresh owned file descriptor.
		let owned = unsafe { OwnedFd::from_raw_fd(fd) };
		File::from(owned)
	} else {
		let seq = SHM_COUNTER.fetch_add(1, Ordering::Relaxed);
		let path = std::env::temp_dir().join(format!("omp-wayland-shm-{}-{seq}", std::process::id()));
		let file = OpenOptions::new()
			.read(true)
			.write(true)
			.create_new(true)
			.open(&path)
			.map_err(werr)?;
		let _ = std::fs::remove_file(&path);
		file
	};
	file.set_len(len as u64).map_err(werr)?;
	Ok(file)
}

struct ShmBuffer {
	buffer: WlBuffer,
	pool:   WlShmPool,
	mmap:   MmapMut,
}

impl ShmBuffer {
	fn new(
		shm: &WlShm,
		qh: &QueueHandle<State>,
		width: u32,
		height: u32,
		slot: usize,
	) -> CoreResult<Self> {
		let stride = width
			.checked_mul(4)
			.and_then(|s| i32::try_from(s).ok())
			.ok_or_else(|| werr("surface stride overflow"))?;
		let byte_len = (stride as usize)
			.checked_mul(height as usize)
			.ok_or_else(|| werr("surface byte size overflow"))?;
		let pool_size = i32::try_from(byte_len).map_err(|_| werr("surface exceeds wl_shm size"))?;
		let file = create_shm_file(byte_len)?;
		// SAFETY: The file is private and freshly created with exact `byte_len`.
		let mut mmap = unsafe { MmapMut::map_mut(&file) }.map_err(werr)?;
		mmap.fill(0);
		let pool = shm.create_pool(file.as_fd(), pool_size, qh, ());
		let buffer = pool.create_buffer(
			0,
			width as i32,
			height as i32,
			stride,
			wl_shm::Format::Argb8888,
			qh,
			slot,
		);
		Ok(Self { buffer, pool, mmap })
	}
}

pub(crate) struct LayerWindow {
	conn:            Connection,
	event_queue:     EventQueue<State>,
	qh:              QueueHandle<State>,
	state:           State,
	surface:         WlSurface,
	layer_surface:   ZwlrLayerSurfaceV1,
	buffers:         [ShmBuffer; 2],
	canvas:          Vec<u8>,
	width:           u32,
	height:          u32,
	x:               i32,
	y:               i32,
	output_id:       Option<u32>,
	namespace:       String,
	visible:         bool,
	needs_configure: bool,
}

impl LayerWindow {
	pub(crate) fn open(
		x: i32,
		y: i32,
		width: u32,
		height: u32,
		namespace: &str,
	) -> CoreResult<Self> {
		if width == 0 || height == 0 {
			return Err(werr("surface dimensions must be non-zero"));
		}
		let (conn, mut event_queue, qh, mut state) = connect_and_discover()?;
		let compositor = state
			.compositor
			.clone()
			.ok_or_else(|| werr("wl_compositor not available"))?;
		let shm = state
			.shm
			.clone()
			.ok_or_else(|| werr("wl_shm not available"))?;
		let layer_shell = state.layer_shell.clone().ok_or_else(|| {
			DesktopError::unsupported(
				"Wayland overlay requires a compositor advertising zwlr_layer_shell_v1 (unsupported \
				 on GNOME Mutter)",
			)
		})?;
		let surface = compositor.create_surface(&qh, ());
		let empty_region = compositor.create_region(&qh, ());
		surface.set_input_region(Some(&empty_region));
		empty_region.destroy();

		let (output_id, wl_output, top, left) = match state.find_output(x, y) {
			Some((id, info, out)) => (Some(id), Some(out), y - info.y, x - info.x),
			None => (None, None, y, x),
		};

		let layer_surface = Self::create_layer_surface(
			&layer_shell,
			&surface,
			wl_output.as_ref(),
			width,
			height,
			top,
			left,
			namespace,
			&qh,
			&mut event_queue,
			&mut state,
		)?;

		let buf0 = ShmBuffer::new(&shm, &qh, width, height, 0)?;
		let buf1 = ShmBuffer::new(&shm, &qh, width, height, 1)?;
		let canvas = vec![0u8; width as usize * height as usize * 4];

		Ok(Self {
			conn,
			event_queue,
			qh,
			state,
			surface,
			layer_surface,
			buffers: [buf0, buf1],
			canvas,
			width,
			height,
			x,
			y,
			output_id,
			namespace: namespace.to_owned(),
			visible: false,
			needs_configure: false,
		})
	}

	#[allow(clippy::too_many_arguments, reason = "internal layer-surface helper")]
	fn create_layer_surface(
		layer_shell: &ZwlrLayerShellV1,
		surface: &WlSurface,
		output: Option<&WlOutput>,
		width: u32,
		height: u32,
		top: i32,
		left: i32,
		namespace: &str,
		qh: &QueueHandle<State>,
		event_queue: &mut EventQueue<State>,
		state: &mut State,
	) -> CoreResult<ZwlrLayerSurfaceV1> {
		state.configured = false;
		state.closed = false;
		let layer_surface = layer_shell.get_layer_surface(
			surface,
			output,
			Layer::Overlay,
			namespace.to_owned(),
			qh,
			(),
		);
		layer_surface.set_size(width, height);
		layer_surface.set_anchor(Anchor::Top | Anchor::Left);
		layer_surface.set_exclusive_zone(-1);
		layer_surface.set_keyboard_interactivity(KeyboardInteractivity::None);
		layer_surface.set_margin(top, 0, 0, left);
		surface.commit();
		event_queue.roundtrip(state).map_err(werr)?;
		if state.closed {
			layer_surface.destroy();
			return Err(werr("compositor closed layer surface during configure"));
		}
		if !state.configured {
			event_queue.roundtrip(state).map_err(werr)?;
		}
		if state.closed {
			layer_surface.destroy();
			return Err(werr("compositor closed layer surface"));
		}
		Ok(layer_surface)
	}

	pub(crate) const fn is_closed(&self) -> bool {
		self.state.closed
	}

	pub(crate) const fn is_visible(&self) -> bool {
		self.visible
	}

	/// Non-blocking event pump. Returns `false` if the compositor disconnected
	/// or closed the layer surface.
	pub(crate) fn pump(&mut self) -> bool {
		if self.event_queue.dispatch_pending(&mut self.state).is_err() {
			return false;
		}
		let _ = self.conn.flush();
		if let Some(guard) = self.conn.prepare_read() {
			let mut pfd = libc::pollfd {
				fd:      guard.connection_fd().as_raw_fd(),
				events:  libc::POLLIN,
				revents: 0,
			};
			// SAFETY: `pfd` points to one valid `pollfd` for the duration of the
			// non-blocking poll.
			let ready = unsafe { libc::poll(&raw mut pfd, 1, 0) };
			if ready > 0 && (pfd.revents & libc::POLLIN) != 0 {
				if guard.read().is_err() {
					return false;
				}
				if self.event_queue.dispatch_pending(&mut self.state).is_err() {
					return false;
				}
			} else if ready < 0 {
				drop(guard);
			} else if (pfd.revents & (libc::POLLERR | libc::POLLHUP)) != 0 {
				drop(guard);
				return false;
			} else {
				drop(guard);
			}
		}
		!self.state.closed
	}

	pub(crate) fn move_to(&mut self, x: i32, y: i32) -> CoreResult<()> {
		if self.x == x && self.y == y {
			return Ok(());
		}
		let (target_output_id, wl_output, top, left) = match self.state.find_output(x, y) {
			Some((id, info, out)) => (Some(id), Some(out), y - info.y, x - info.x),
			None => (None, None, y, x),
		};
		if target_output_id == self.output_id {
			self.layer_surface.set_margin(top, 0, 0, left);
			self.surface.commit();
			self.conn.flush().map_err(werr)?;
		} else {
			let compositor = self
				.state
				.compositor
				.clone()
				.ok_or_else(|| werr("wl_compositor not available"))?;
			let layer_shell = self
				.state
				.layer_shell
				.clone()
				.ok_or_else(|| werr("zwlr_layer_shell_v1 not available"))?;
			let surface = compositor.create_surface(&self.qh, ());
			let empty_region = compositor.create_region(&self.qh, ());
			surface.set_input_region(Some(&empty_region));
			empty_region.destroy();
			let layer_surface = Self::create_layer_surface(
				&layer_shell,
				&surface,
				wl_output.as_ref(),
				self.width,
				self.height,
				top,
				left,
				&self.namespace,
				&self.qh,
				&mut self.event_queue,
				&mut self.state,
			)?;
			self.layer_surface.destroy();
			self.surface.attach(None, 0, 0);
			self.surface.commit();
			let _ = self.event_queue.roundtrip(&mut self.state);
			self.surface.destroy();
			self.surface = surface;
			self.layer_surface = layer_surface;
			self.output_id = target_output_id;
			self.visible = false;
			self.needs_configure = false;
		}
		self.x = x;
		self.y = y;
		Ok(())
	}

	fn pick_buffer(&mut self) -> usize {
		if !self.state.buffer_busy[0] {
			return 0;
		}
		if !self.state.buffer_busy[1] {
			return 1;
		}
		let _ = self.pump();
		if self.state.buffer_busy[0] {
			usize::from(!self.state.buffer_busy[1])
		} else {
			0
		}
	}

	/// Re-run the `zwlr_layer_surface_v1` configure handshake after a
	/// null-buffer unmap (`hide`) so strict compositors (`KWin`, newer wlroots)
	/// accept the next buffer attach without a protocol error.
	fn ensure_configured(&mut self) -> CoreResult<()> {
		if !self.needs_configure {
			return Ok(());
		}
		self.state.configured = false;
		self.surface.commit();
		self.event_queue.roundtrip(&mut self.state).map_err(werr)?;
		if self.state.closed {
			return Err(werr("compositor closed layer surface on reconfigure"));
		}
		if !self.state.configured {
			self.event_queue.roundtrip(&mut self.state).map_err(werr)?;
		}
		if self.state.closed {
			return Err(werr("compositor closed layer surface on reconfigure"));
		}
		self.needs_configure = false;
		Ok(())
	}

	pub(crate) fn present_full(&mut self, bgra_pixels: &[u8]) -> CoreResult<()> {
		let expected = self.width as usize * self.height as usize * 4;
		if bgra_pixels.len() != expected {
			return Err(werr("pixel buffer size does not match surface dimensions"));
		}
		self.ensure_configured()?;
		let slot = self.pick_buffer();
		self.buffers[slot].mmap[..expected].copy_from_slice(bgra_pixels);
		self.state.buffer_busy[slot] = true;
		self.surface.attach(Some(&self.buffers[slot].buffer), 0, 0);
		self
			.surface
			.damage_buffer(0, 0, self.width as i32, self.height as i32);
		self.surface.commit();
		self.conn.flush().map_err(werr)?;
		self.visible = true;
		Ok(())
	}

	pub(crate) fn present_patches(
		&mut self,
		patches: &[(u32, u32, u32, u32, &[u8])],
	) -> CoreResult<()> {
		if patches.is_empty() && self.visible {
			return Ok(());
		}
		self.ensure_configured()?;
		let stride = self.width as usize * 4;
		for &(px, py, pw, ph, data) in patches {
			if px + pw > self.width
				|| py + ph > self.height
				|| data.len() != pw as usize * ph as usize * 4
			{
				return Err(DesktopError::invalid_coordinate_frame(
					"annotation damage exceeds surface",
				));
			}
			let row_bytes = pw as usize * 4;
			for row in 0..ph as usize {
				let src_start = row * row_bytes;
				let dst_start = (py as usize + row) * stride + px as usize * 4;
				self.canvas[dst_start..dst_start + row_bytes]
					.copy_from_slice(&data[src_start..src_start + row_bytes]);
			}
		}
		let slot = self.pick_buffer();
		let expected = self.canvas.len();
		self.buffers[slot].mmap[..expected].copy_from_slice(&self.canvas);
		self.state.buffer_busy[slot] = true;
		self.surface.attach(Some(&self.buffers[slot].buffer), 0, 0);
		if self.visible {
			for &(px, py, pw, ph, _) in patches {
				self
					.surface
					.damage_buffer(px as i32, py as i32, pw as i32, ph as i32);
			}
		} else {
			self
				.surface
				.damage_buffer(0, 0, self.width as i32, self.height as i32);
		}
		self.surface.commit();
		self.conn.flush().map_err(werr)?;
		self.visible = true;
		Ok(())
	}

	pub(crate) fn hide(&mut self) {
		if !self.visible {
			return;
		}
		self.surface.attach(None, 0, 0);
		self.surface.commit();
		let _ = self.event_queue.roundtrip(&mut self.state);
		self.visible = false;
		self.needs_configure = true;
		std::thread::sleep(REPAINT);
	}
}

impl Drop for LayerWindow {
	fn drop(&mut self) {
		self.layer_surface.destroy();
		self.surface.destroy();
		for buf in &self.buffers {
			buf.buffer.destroy();
			buf.pool.destroy();
		}
		let _ = self.conn.flush();
	}
}
