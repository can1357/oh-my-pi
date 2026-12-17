//! Shared Wayland `wlr-layer-shell` + `wl_shm` + `xdg-output` overlay helper.
//!
//! Provides click-through overlay surfaces on `Layer::Overlay` for both the
//! annotation presenter and the animated agent cursor without requiring
//! `libwayland-client` system linkage (pure-Rust socket backend).

use std::{
	fs::File,
	os::fd::{AsFd, AsRawFd, FromRawFd, OwnedFd},
	sync::LazyLock,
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

fn werr(e: impl std::fmt::Display) -> DesktopError {
	DesktopError::window_unavailable(format!("Wayland layer overlay: {e}"))
}

#[derive(Clone, Debug)]
pub(crate) struct OutputInfo {
	pub x:      i32,
	pub y:      i32,
	pub width:  u32,
	pub height: u32,
}

struct OutputEntry {
	id:           u32,
	wl_output:    WlOutput,
	xdg_output:   Option<ZxdgOutputV1>,
	wl_x:         i32,
	wl_y:         i32,
	wl_width:     u32,
	wl_height:    u32,
	scale:        i32,
	logical_pos:  Option<(i32, i32)>,
	logical_size: Option<(u32, u32)>,
}

struct OutputMetrics {
	wl_x:         i32,
	wl_y:         i32,
	wl_width:     u32,
	wl_height:    u32,
	scale:        i32,
	logical_pos:  Option<(i32, i32)>,
	logical_size: Option<(u32, u32)>,
}

impl OutputMetrics {
	fn to_info(&self) -> OutputInfo {
		let scale = self.scale.max(1);
		let (x, y) = self.logical_pos.unwrap_or((self.wl_x, self.wl_y));
		let (width, height) = self.logical_size.unwrap_or_else(|| {
			let s = scale as u32;
			(self.wl_width / s, self.wl_height / s)
		});
		OutputInfo { x, y, width, height }
	}
}

impl OutputEntry {
	fn to_info(&self) -> OutputInfo {
		OutputMetrics {
			wl_x:         self.wl_x,
			wl_y:         self.wl_y,
			wl_width:     self.wl_width,
			wl_height:    self.wl_height,
			scale:        self.scale,
			logical_pos:  self.logical_pos,
			logical_size: self.logical_size,
		}
		.to_info()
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
	outputs_changed:    bool,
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
			outputs_changed:    false,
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
				state.outputs_changed = true;
			},
			zxdg_output_v1::Event::LogicalSize { width, height } => {
				entry.logical_size = Some((width.max(0) as u32, height.max(0) as u32));
				state.outputs_changed = true;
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

fn matches_unambiguous_output(
	outs: &[OutputInfo],
	x: i32,
	y: i32,
	width: u32,
	height: u32,
) -> bool {
	let mut matches = outs
		.iter()
		.filter(|o| o.x == x && o.y == y && o.width == width && o.height == height);
	matches.next().is_some() && matches.next().is_none()
}

/// True when a portal display geometry matches exactly one Wayland output's
/// logical rect.
pub(crate) fn has_unambiguous_output(x: i32, y: i32, width: u32, height: u32) -> bool {
	let outs = outputs();
	matches_unambiguous_output(&outs, x, y, width, height)
}

fn create_shm_file(len: usize) -> CoreResult<File> {
	// SAFETY: static NUL-terminated name and valid flags for `memfd_create`.
	let fd = unsafe { libc::memfd_create(c"omp-wayland-shm".as_ptr(), libc::MFD_CLOEXEC) };
	if fd < 0 {
		return Err(werr(std::io::Error::last_os_error()));
	}
	// SAFETY: `memfd_create` returned a fresh owned file descriptor.
	let owned = unsafe { OwnedFd::from_raw_fd(fd) };
	let file = File::from(owned);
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
	last_slot:       Option<usize>,
	prev_damage:     Vec<(u32, u32, u32, u32)>,
	width:           u32,
	height:          u32,
	x:               i32,
	y:               i32,
	top:             i32,
	left:            i32,
	output_id:       Option<u32>,
	expected_output: Option<OutputInfo>,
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

		let (output_id, expected_output, wl_output, top, left) = match state.find_output(x, y) {
			Some((id, info, out)) => (Some(id), Some(info.clone()), Some(out), y - info.y, x - info.x),
			None => (None, None, None, y, x),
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
		Ok(Self {
			conn,
			event_queue,
			qh,
			state,
			surface,
			layer_surface,
			buffers: [buf0, buf1],
			last_slot: None,
			prev_damage: Vec::new(),
			width,
			height,
			x,
			y,
			top,
			left,
			output_id,
			expected_output,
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
		let (target_output_id, expected_output, wl_output, top, left) = match self
			.state
			.find_output(x, y)
		{
			Some((id, info, out)) => (Some(id), Some(info.clone()), Some(out), y - info.y, x - info.x),
			None => (None, None, None, y, x),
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
			self.expected_output = expected_output;
			self.visible = false;
			self.needs_configure = false;
		}
		self.x = x;
		self.y = y;
		self.top = top;
		self.left = left;
		Ok(())
	}

	fn pick_buffer(&mut self) -> Option<usize> {
		if !self.state.buffer_busy[0] {
			return Some(0);
		}
		if !self.state.buffer_busy[1] {
			return Some(1);
		}
		let _ = self.pump();
		if !self.state.buffer_busy[0] {
			Some(0)
		} else if !self.state.buffer_busy[1] {
			Some(1)
		} else {
			None
		}
	}

	fn wait_for_buffer(&mut self) -> CoreResult<usize> {
		loop {
			if let Some(slot) = self.pick_buffer() {
				return Ok(slot);
			}
			if self.state.closed {
				return Err(werr("compositor closed layer surface"));
			}
			self
				.event_queue
				.blocking_dispatch(&mut self.state)
				.map_err(werr)?;
		}
	}

	/// Re-run the `zwlr_layer_surface_v1` configure handshake after a
	/// null-buffer unmap (`hide`) so strict compositors (`KWin`, newer wlroots)
	/// accept the next buffer attach without a protocol error. Restores the
	/// full layer role state that layer-shell resets to defaults after unmap.
	fn ensure_configured(&mut self) -> CoreResult<()> {
		if !self.needs_configure {
			return Ok(());
		}
		self.state.configured = false;
		self.layer_surface.set_size(self.width, self.height);
		self.layer_surface.set_anchor(Anchor::Top | Anchor::Left);
		self.layer_surface.set_exclusive_zone(-1);
		self
			.layer_surface
			.set_keyboard_interactivity(KeyboardInteractivity::None);
		self.layer_surface.set_margin(self.top, 0, 0, self.left);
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
		// Skip intermediate frames when the compositor still holds both buffers
		// so we never write into an unreleased `wl_buffer`.
		let Some(slot) = self.pick_buffer() else {
			return Ok(());
		};
		self.buffers[slot].mmap[..expected].copy_from_slice(bgra_pixels);
		self.state.buffer_busy[slot] = true;
		self.last_slot = Some(slot);
		self.prev_damage.clear();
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
		let slot = self.wait_for_buffer()?;
		let stride = self.width as usize * 4;
		// When switching to the alternate double-buffer slot, replay only the
		// previous frame's damaged rects from the last committed buffer so we
		// avoid a shadow buffer and full-surface copies.
		if let Some(prev) = self.last_slot
			&& prev != slot
		{
			let (first, second) = self.buffers.split_at_mut(1);
			let (src_buf, dst_buf) = if prev == 0 {
				(&first[0].mmap, &mut second[0].mmap)
			} else {
				(&second[0].mmap, &mut first[0].mmap)
			};
			for &(px, py, pw, ph) in &self.prev_damage {
				let row_bytes = pw as usize * 4;
				for row in 0..ph as usize {
					let offset = (py as usize + row) * stride + px as usize * 4;
					dst_buf[offset..offset + row_bytes]
						.copy_from_slice(&src_buf[offset..offset + row_bytes]);
				}
			}
		}
		self.prev_damage.clear();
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
			let dst = &mut self.buffers[slot].mmap;
			for row in 0..ph as usize {
				let src_start = row * row_bytes;
				let dst_start = (py as usize + row) * stride + px as usize * 4;
				dst[dst_start..dst_start + row_bytes]
					.copy_from_slice(&data[src_start..src_start + row_bytes]);
			}
			self.prev_damage.push((px, py, pw, ph));
		}
		self.state.buffer_busy[slot] = true;
		self.last_slot = Some(slot);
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

	pub(crate) fn output_changed(&self) -> bool {
		if self.state.outputs_changed {
			return true;
		}
		let Some(expected) = &self.expected_output else {
			return false;
		};
		let Some((_, current, _)) = self.state.find_output(self.x, self.y) else {
			return true;
		};
		current.x != expected.x
			|| current.y != expected.y
			|| current.width != expected.width
			|| current.height != expected.height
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
		if self.visible {
			self.surface.attach(None, 0, 0);
			self.surface.commit();
			let _ = self.conn.flush();
			let _ = self.event_queue.roundtrip(&mut self.state);
			std::thread::sleep(REPAINT);
			self.visible = false;
		}
		self.layer_surface.destroy();
		self.surface.destroy();
		for buf in &self.buffers {
			buf.buffer.destroy();
			buf.pool.destroy();
		}
		let _ = self.conn.flush();
		let _ = self.event_queue.roundtrip(&mut self.state);
	}
}

#[cfg(test)]
mod tests {
	use super::{OutputInfo, OutputMetrics, matches_unambiguous_output};

	#[test]
	fn output_metrics_prefers_xdg_logical_geometry() {
		let info = OutputMetrics {
			wl_x:         0,
			wl_y:         0,
			wl_width:     3840,
			wl_height:    2160,
			scale:        2,
			logical_pos:  Some((1920, 0)),
			logical_size: Some((1742, 980)),
		}
		.to_info();
		assert_eq!((info.x, info.y, info.width, info.height), (1920, 0, 1742, 980));
	}

	#[test]
	fn output_metrics_falls_back_to_wl_output_mode_divided_by_scale() {
		let info = OutputMetrics {
			wl_x:         100,
			wl_y:         200,
			wl_width:     2560,
			wl_height:    1440,
			scale:        2,
			logical_pos:  None,
			logical_size: None,
		}
		.to_info();
		assert_eq!((info.x, info.y, info.width, info.height), (100, 200, 1280, 720));
	}

	#[test]
	fn unambiguous_output_requires_exact_rect_match_even_on_single_output() {
		let single = [OutputInfo { x: 0, y: 0, width: 1742, height: 980 }];
		assert!(matches_unambiguous_output(&single, 0, 0, 1742, 980));
		// Region or virtual-monitor share on a single-output host must not pass.
		assert!(!matches_unambiguous_output(&single, 100, 100, 800, 600));
		assert!(!matches_unambiguous_output(&single, 0, 0, 1920, 1080));

		let dual = [OutputInfo { x: 0, y: 0, width: 1920, height: 1080 }, OutputInfo {
			x:      1920,
			y:      0,
			width:  1920,
			height: 1080,
		}];
		assert!(matches_unambiguous_output(&dual, 1920, 0, 1920, 1080));
		assert!(!matches_unambiguous_output(&dual, 0, 1080, 1920, 1080));
	}
}
