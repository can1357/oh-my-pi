use std::{collections::HashMap, time::Duration};

use atspi::{
	CoordType, Layer, ObjectRef, ObjectRefOwned, Role, State, StateSet,
	proxy::{
		accessible::{AccessibleProxy, ObjectRefExt},
		bus::BusProxy,
	},
	zbus::{self, Connection, names::UniqueName, proxy::CacheProperties},
};
use tokio::{
	runtime::{Builder, Runtime},
	sync::{Mutex, mpsc},
	time::Instant,
};

use crate::desktop::{
	ax::{
		AxBounds, AxHandle, AxProps, WalkBounds, bounded_number, masks, normalize_role_atspi,
		text_readback,
	},
	backend::{AxBackend, AxRead},
	control::cancellable,
	error::{CoreResult, DesktopError, ErrorCode},
	types::DesktopWindow,
};

mod combo;
mod menus;

/// How long an application gets to answer before it counts as not answering:
/// one request reads one element (about a dozen calls) or walks a short chain
/// of its parents or children, and a read of a whole application or menu
/// bounds each call instead. libatspi gives each call 800 ms; a text edit in
/// an office suite can take 2 s.
///
/// at-spi2-core's ATK bridge (GTK 3 apps) replies to `DoAction` before it runs
/// the action inside its D-Bus dispatch, so an action that opens a modal
/// dialog leaves the app answering no request until that dialog closes.
const REPLY_TIMEOUT: Duration = Duration::from_secs(5);
/// Most windows [`AtSpiAx::windows`] lists.
const MAX_WINDOWS: usize = 48;

pub struct AtSpiAx {
	rt:            Runtime,
	connection:    Connection,
	/// [`REPLY_TIMEOUT`] outside tests.
	reply_timeout: Duration,
	/// The display server's own list of windows, where it knows where each one
	/// is (X11).
	native:        Option<Box<dyn NativeWindows>>,
	/// Wayland lists message dialogs by AT-SPI identity, without native title
	/// matching.
	alert_windows: bool,
	frames:        FrameCache,
}

/// A native top-level window's geometry as the display server reports it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct NativeGeometry {
	pub x:      i32,
	pub y:      i32,
	pub width:  u32,
	pub height: u32,
	/// The shadow a client-side-decorated window draws inside its own surface
	/// (`_GTK_FRAME_EXTENTS`): left, right, top, bottom.
	pub shadow: [u32; 4],
}

/// Where the display server put each top-level window.
///
/// GTK4 answers `CoordType::Screen` with `0,0` for every element, on X11 as
/// on Wayland, while its `CoordType::Window` extents are right. Where the
/// display server knows the window's position, an element's screen position
/// is its window position plus that.
pub(crate) trait NativeWindows: Send + Sync {
	fn windows(&self) -> CoreResult<Vec<DesktopWindow>>;
	/// The current geometry of native window `id`; `None` once it is gone or
	/// off screen (unmapped, minimized).
	fn geometry(&self, id: &str) -> Option<NativeGeometry>;
}

/// What a tree walk learns about frames, kept from one `window_root` to the
/// next so the walk looks each up once.
#[derive(Default)]
struct FrameCache {
	/// Each element's top-level frame; `None` inside a popup, whose window
	/// extents GTK4 before 4.18 measures from the widget it hangs off rather
	/// than from where it is drawn.
	frame_of:  HashMap<ObjectRefOwned, Option<ObjectRefOwned>>,
	/// Whether each frame's toolkit answers screen coordinates with window
	/// ones (GTK4).
	unplaced:  HashMap<ObjectRefOwned, bool>,
	/// Each frame's native window id, once one matched.
	native_of: HashMap<ObjectRefOwned, String>,
	/// Each frame's window geometry as one operation read it; `None` when no
	/// window shows the frame. Cleared by [`Self::refresh`].
	geometry:  HashMap<ObjectRefOwned, Option<NativeGeometry>>,
}

/// Where a frame whose screen position its toolkit cannot report sits on
/// screen: the origin of its window coordinates and its size.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Placement {
	x:      i32,
	y:      i32,
	width:  i32,
	height: i32,
}

impl Placement {
	fn contains(self, x: i32, y: i32) -> bool {
		x >= self.x
			&& y >= self.y
			&& i64::from(x) < i64::from(self.x) + i64::from(self.width)
			&& i64::from(y) < i64::from(self.y) + i64::from(self.height)
	}
}

/// Where a frame of `frame_width` x `frame_height` in native window `native`
/// starts on screen: at the window's origin when the frame fills it, inside
/// the client-side shadow when the frame fills what the shadow leaves. `None`
/// when the size fits neither, so the frame's place in the window is unknown.
fn placement(frame_width: i32, frame_height: i32, native: &NativeGeometry) -> Option<Placement> {
	let [left, right, top, bottom] = native.shadow.map(i64::from);
	let (width, height) = (i64::from(native.width), i64::from(native.height));
	let (frame_width_64, frame_height_64) = (i64::from(frame_width), i64::from(frame_height));
	let (x, y) = if (frame_width_64, frame_height_64) == (width, height) {
		(0, 0)
	} else if (frame_width_64, frame_height_64) == (width - left - right, height - top - bottom) {
		(left, top)
	} else {
		return None;
	};
	Some(Placement {
		x:      i32::try_from(i64::from(native.x) + x).ok()?,
		y:      i32::try_from(i64::from(native.y) + y).ok()?,
		width:  frame_width,
		height: frame_height,
	})
}

/// Whether the user can operate an element. GTK4 marks an enabled control
/// only `Sensitive`, which AT-SPI allows for a control the user can operate;
/// toolkits drop both states from a greyed-out one.
fn state_enabled(states: StateSet) -> bool {
	states.contains(State::Enabled) || states.contains(State::Sensitive)
}

/// The refusal of a press or value write on an element that reports itself
/// disabled: GTK 3 and Chromium answer a disabled control's action with
/// success and do nothing, while GTK and Qt take a disabled field's text or
/// value.
const DISABLED: &str = "the element reports itself disabled, so nothing was sent: wait for it to \
                        become enabled, or do what enables it first";

/// How long a press or value write waits for the element's states before it
/// goes ahead without them, under the request's own deadline.
const STATE_READ: Duration = Duration::from_millis(500);

/// The states of an element still in its application: `None` when they
/// cannot be read within [`STATE_READ`] or include `Defunct` (Chrome reports
/// only that for a node that left the page).
async fn live_states(accessible: &AccessibleProxy<'_>) -> Option<StateSet> {
	tokio::time::timeout(STATE_READ, accessible.get_state())
		.await
		.ok()?
		.ok()
		.filter(|states| !states.contains(State::Defunct))
}

/// Refuses a value write to an element that reports itself disabled, read
/// right before the write.
async fn refuse_disabled(accessible: &AccessibleProxy<'_>) -> CoreResult<()> {
	if live_states(accessible)
		.await
		.is_some_and(|states| !state_enabled(states))
	{
		return Err(DesktopError::ax_failed(DISABLED));
	}
	Ok(())
}

fn unanswered(who: &str, within: Duration) -> DesktopError {
	DesktopError::timeout(format!(
		"AT-SPI: {who} did not answer within {} s. An app answers no accessibility request while it \
		 is busy, and a GTK 3 app none while a modal dialog that an accessibility action (press, \
		 menu select) opened is up; use screenshots and pointer or key input until it answers again",
		within.as_secs_f64()
	))
}

/// The error for a lookup that missed what an application that did not answer
/// [`AtSpiAx::windows`] holds.
pub(crate) fn not_answering() -> DesktopError {
	unanswered("the application", REPLY_TIMEOUT)
}

/// `error`, saying that an action or value the application did not confirm
/// may still take effect.
fn unconfirmed(mut error: DesktopError) -> DesktopError {
	if error.code == ErrorCode::Timeout {
		error
			.message
			.push_str(". What was sent to it may still take effect when it answers");
	}
	error
}

/// `future`, or [`unanswered`] once it has waited `within`.
async fn answered<T>(
	who: &str,
	within: Duration,
	future: impl Future<Output = T>,
) -> CoreResult<T> {
	tokio::time::timeout(within, future)
		.await
		.map_err(|_| unanswered(who, within))
}

/// The windows of the applications that answered, and the bus names of those
/// that did not.
pub struct AtSpiWindows {
	pub windows:    Vec<AtSpiWindow>,
	pub unanswered: Vec<String>,
}

/// An AT-SPI top-level frame and whether its reported screen position is real.
///
/// Native Wayland clients cannot learn where the compositor placed them, so
/// their toolkits answer `CoordType::Screen` with window-relative coordinates
/// (usually `0,0`). Consumers that map `window` bounds onto a desktop capture
/// (the Wayland window crop) must refuse when `position_known` is false.
pub struct AtSpiWindow {
	pub window:         DesktopWindow,
	/// Screen and window-relative origins differ, so `window.x`/`window.y` are
	/// global compositor coordinates. False also covers a window genuinely at
	/// the global origin, which is indistinguishable over AT-SPI.
	pub position_known: bool,
}

/// Leaves `focused` set on at most one window. Shell surfaces report the
/// Active state at all times: the compositor's own frames (gnome-shell's "Main
/// stage") and untitled frames (plasma-keyboard's). When several windows are
/// active, the compositor's frames drop out first, then untitled ones, until
/// one is left; a shell frame alone keeps focus, as in the GNOME overview. When
/// only untitled frames are left (an untitled app beside plasma-keyboard), the
/// one that `holds_focus` (contains the keyboard-focused element) wins. Two
/// active titled application windows leave none focused, rather than naming
/// one at random.
/// If an application did not answer, a shell or untitled candidate needs
/// positive keyboard focus: Active alone may merely outlive the skipped app.
pub fn resolve_focus(
	windows: &mut [AtSpiWindow],
	compositor_pid: Option<u32>,
	unanswered: bool,
	mut holds_focus: impl FnMut(&DesktopWindow) -> bool,
) {
	let mut active: Vec<usize> = (0..windows.len())
		.filter(|&index| windows[index].window.focused)
		.collect();
	if active.len() < 2 && !unanswered {
		return;
	}
	let all_active = active.clone();
	if active.len() > 1 && compositor_pid.is_some() {
		active.retain(|&index| windows[index].window.pid != compositor_pid);
	}
	let mut focus_checked = false;
	if active.len() > 1 {
		let titled: Vec<usize> = active
			.iter()
			.copied()
			.filter(|&index| !windows[index].window.title.trim().is_empty())
			.collect();
		active = if titled.is_empty() {
			focus_checked = true;
			active
				.into_iter()
				.filter(|&index| holds_focus(&windows[index].window))
				.collect()
		} else {
			titled
		};
	}
	let focused = match active.as_slice() {
		[only] => {
			let window = &windows[*only].window;
			let shell_candidate = window.title.trim().is_empty()
				|| compositor_pid.is_some_and(|pid| window.pid == Some(pid));
			(!unanswered || !shell_candidate || focus_checked || holds_focus(window)).then_some(*only)
		},
		_ => None,
	};
	for index in all_active {
		windows[index].window.focused = Some(index) == focused;
	}
}

/// Bound standalone child reads and focus searches independently of tree walks.
const MAX_CHILDREN: u32 = 5_000;
// Bound in-flight replies to avoid flooding the application's bus.
const CHILD_READ_CONCURRENCY: usize = 32;
/// Most elements a walk has unanswered questions about at once.
const WALK_OVERLAP: usize = 4;

/// Read at most `limit` children by index; a stale count never authorizes an
/// unbounded whole-list request. Failed indices count as unread; if none
/// answers, the first error is returned.
async fn children_of(
	proxy: &atspi::proxy::accessible::AccessibleProxy<'_>,
	count: Option<u32>,
	limit: u32,
) -> zbus::Result<(Vec<ObjectRefOwned>, u32)> {
	use futures::StreamExt;

	let Some(count) = count else {
		return Ok((Vec::new(), crate::desktop::ax::UNKNOWN_UNREAD_CHILDREN));
	};
	let read = limit.min(count);
	let mut replies = futures::stream::iter(0..read)
		.map(|index| proxy.get_child_at_index(index as i32))
		.buffered(CHILD_READ_CONCURRENCY);
	let mut children = Vec::with_capacity(read as usize);
	let mut first_error = None;
	let mut unread = count - read;
	while let Some(reply) = replies.next().await {
		match reply {
			Ok(child) if !child.is_null() => children.push(child),
			Ok(_) => unread += 1,
			Err(err) => {
				unread += 1;
				first_error.get_or_insert(err);
			},
		}
	}
	if children.is_empty()
		&& let Some(err) = first_error
	{
		return Err(err);
	}
	Ok((children, unread))
}

/// `accessible`'s parent, `None` when it answers a null reference. That has the
/// null path and, from the desktop, an empty bus name, or from GTK 3 the
/// application's own. `atspi` decodes neither from a property to a reference
/// `is_null` recognizes, and the accessibility bus disconnects a client that
/// sends to the empty name.
async fn parent_of(accessible: &AccessibleProxy<'_>) -> zbus::Result<Option<ObjectRefOwned>> {
	let parent = accessible.parent().await?;
	let null = parent.path_as_str() == ObjectRef::Null.path_as_str()
		|| parent.name().is_none_or(|name| name.is_empty());
	Ok((!null).then_some(parent))
}

/// Tells a walk about the element being read: gets its children once they are
/// read, and closes once the last question about the element is out.
type Asking = mpsc::UnboundedSender<Vec<ObjectRefOwned>>;

impl AtSpiAx {
	pub(crate) fn new() -> CoreResult<Self> {
		let rt = Builder::new_current_thread()
			.enable_all()
			.build()
			.map_err(|err| DesktopError::ax_failed(format!("AT-SPI runtime: {err}")))?;
		// Not `AccessibilityConnection::new`: it also asks every application for
		// a peer-to-peer address, so one application that does not answer
		// would hang every new session and menu command.
		let connection = rt
			.block_on(async {
				let session = Connection::session().await?;
				let address = BusProxy::new(&session).await?.get_address().await?;
				atspi::zbus::connection::Builder::address(address.as_str())?
					.build()
					.await
			})
			.map_err(|err| DesktopError::ax_failed(format!("AT-SPI connection: {err}")))?;
		Ok(Self {
			rt,
			connection,
			reply_timeout: REPLY_TIMEOUT,
			native: None,
			alert_windows: false,
			frames: FrameCache::default(),
		})
	}

	/// Places elements of toolkits that cannot report screen positions by
	/// where `native` says their window is.
	pub(crate) fn with_native_windows(mut self, native: Box<dyn NativeWindows>) -> Self {
		self.native = Some(native);
		self
	}

	/// Lists GTK message dialogs where no native title matching is needed.
	pub(crate) const fn with_alert_windows(mut self) -> Self {
		self.alert_windows = true;
		self
	}

	/// Runs `future` until it finishes or the current operation is cancelled,
	/// so a call no application answers never holds the desktop worker past
	/// the run that made it.
	fn run<T>(&self, future: impl Future<Output = T>) -> CoreResult<T> {
		self.rt.block_on(cancellable(future))
	}

	/// Single-element reads and mutations retain an operation budget.
	/// Application, focus, ownership and hit-test scans use per-call replies.
	fn request<T>(&self, future: impl Future<Output = CoreResult<T>>) -> CoreResult<T> {
		self.run(answered("the application", self.reply_timeout, future))??
	}

	/// One call to an application, bounded on its own: for reads of a whole
	/// application or menu, which can take longer than one reply may.
	async fn reply<T>(&self, call: impl Future<Output = T>) -> CoreResult<T> {
		answered("the application", self.reply_timeout, call).await
	}

	const fn object(h: &AxHandle) -> &ObjectRefOwned {
		match h {
			AxHandle::AtSpi(object) => object,
			#[cfg(test)]
			_ => panic!("AT-SPI backend received a non-AT-SPI handle"),
		}
	}

	pub(crate) fn windows(&self) -> CoreResult<AtSpiWindows> {
		self.run(async {
			let apps = Self::apps(&self.connection)
				.await
				.map_err(DesktopError::ax_failed)?;
			// Every application is asked at once, so ones that do not answer
			// cost the listing one reply limit together, not one each, and are
			// left out rather than holding back every other application's.
			let answers =
				futures::future::join_all(apps.iter().map(|app| self.app_windows(app, MAX_WINDOWS)))
					.await;
			let mut listed = AtSpiWindows { windows: Vec::new(), unanswered: Vec::new() };
			for (app, answer) in apps.iter().zip(answers) {
				match answer {
					Ok(windows) => listed.windows.extend(windows),
					Err(error) if error.code == ErrorCode::Timeout => {
						listed
							.unanswered
							.extend(app.name().map(ToString::to_string));
					},
					Err(error) => return Err(error),
				}
			}
			listed.windows.truncate(MAX_WINDOWS);
			Ok(listed)
		})?
	}

	/// Whether the window's frame contains the keyboard-focused element. A
	/// lookup that fails counts as not holding focus.
	pub(crate) fn holds_focus(&self, window: &DesktopWindow) -> bool {
		self
			.run(async {
				let Ok(app) = self.app_for_window(window).await else {
					return false;
				};
				let Ok(frames) =
					Self::frames(&self.connection, &app, self.reply_timeout, self.alert_windows).await
				else {
					return false;
				};
				for frame in frames {
					if atspi_window_id(&frame) == window.id {
						return Self::find_focused(&self.connection, frame, 0, self.reply_timeout)
							.await
							.is_ok_and(|found| found.is_some());
					}
				}
				false
			})
			.unwrap_or(false)
	}

	async fn app_windows(&self, app: &ObjectRefOwned, limit: usize) -> CoreResult<Vec<AtSpiWindow>> {
		let mut windows = Vec::new();
		let app_proxy = self
			.reply(app.as_accessible_proxy(&self.connection))
			.await?
			.map_err(|err| DesktopError::ax_failed(format!("AT-SPI application: {err}")))?;
		let app_name = self.reply(app_proxy.name()).await?.unwrap_or_default();
		let pid = if let Some(bus_name) = app.name() {
			let dbus = self
				.reply(atspi::zbus::fdo::DBusProxy::new(&self.connection))
				.await?
				.ok();
			if let Some(dbus) = dbus {
				self
					.reply(dbus.get_connection_unix_process_id(bus_name.clone().into()))
					.await?
					.ok()
			} else {
				None
			}
		} else {
			None
		};
		let children = self
			.reply(app_proxy.get_children())
			.await?
			.unwrap_or_default();
		for frame in children {
			let frame_proxy = self
				.reply(frame.as_accessible_proxy(&self.connection))
				.await?
				.map_err(|err| DesktopError::ax_failed(format!("AT-SPI frame: {err}")))?;
			if !self
				.reply(frame_proxy.get_role())
				.await?
				.is_ok_and(|role| top_level_role(role, true, self.alert_windows))
			{
				continue;
			}
			let title = self.reply(frame_proxy.name()).await?.unwrap_or_default();
			let state = self.reply(frame_proxy.get_state()).await?.ok();
			let Ok(component) = self
				.reply(Self::component(&self.connection, &frame))
				.await?
			else {
				continue;
			};
			let Ok((x, y, width, height)) =
				self.reply(component.get_extents(CoordType::Screen)).await?
			else {
				continue;
			};
			if width < 16 || height < 16 {
				continue;
			}
			let position_known = self
				.reply(component.get_extents(CoordType::Window))
				.await?
				.is_ok_and(|(window_x, window_y, ..)| (window_x, window_y) != (x, y));
			let id = atspi_window_id(&frame);
			windows.push(AtSpiWindow {
				window: DesktopWindow {
					id,
					title,
					app: app_name.clone(),
					pid,
					x,
					y,
					width: width as u32,
					height: height as u32,
					focused: state.as_ref().is_some_and(|states| {
						states.contains(State::Focused) || states.contains(State::Active)
					}),
				},
				position_known,
			});
			if windows.len() == limit {
				break;
			}
		}
		Ok(windows)
	}

	async fn apps(connection: &Connection) -> Result<Vec<ObjectRefOwned>, String> {
		// The registry implements too little of the D-Bus properties interface
		// to cache its properties.
		let root = AccessibleProxy::builder(connection)
			.destination("org.a11y.atspi.Registry")
			.map_err(|err| err.to_string())?
			.cache_properties(CacheProperties::No)
			.build()
			.await
			.map_err(|err| err.to_string())?;
		root.get_children().await.map_err(|err| err.to_string())
	}

	async fn app_for_window(&self, win: &DesktopWindow) -> CoreResult<ObjectRefOwned> {
		let failed = |err: String| DesktopError::ax_failed(format!("AT-SPI window root: {err}"));
		let apps = Self::apps(&self.connection).await.map_err(failed)?;
		let mut matches = Vec::new();
		let mut unanswered_apps = false;
		for app in apps {
			if win.id.starts_with("atspi:") {
				if app
					.name()
					.is_some_and(|name| win.id.starts_with(&format!("atspi:{name}:")))
				{
					matches.push(app);
				}
				continue;
			}
			// The bus names an application's process without asking it.
			if let Some(pid) = win.pid {
				let Some(bus_name) = app.name() else {
					continue;
				};
				let dbus = self
					.reply(atspi::zbus::fdo::DBusProxy::new(&self.connection))
					.await?
					.map_err(|err| failed(err.to_string()))?;
				if self
					.reply(dbus.get_connection_unix_process_id(bus_name.clone().into()))
					.await?
					.ok()
					== Some(pid)
				{
					matches.push(app);
				}
				continue;
			}
			let proxy = self
				.reply(app.as_accessible_proxy(&self.connection))
				.await?
				.map_err(|err| failed(err.to_string()))?;
			match answered("the application", self.reply_timeout, proxy.name()).await {
				Ok(name)
					if name
						.as_deref()
						.unwrap_or_default()
						.eq_ignore_ascii_case(&win.app) =>
				{
					matches.push(app.clone());
				},
				Ok(_) => {},
				Err(_) => unanswered_apps = true,
			}
		}
		// Without a process, an application that did not answer may be the
		// named one, or another of that name.
		if unanswered_apps {
			return Err(unanswered("an application", self.reply_timeout));
		}
		if matches.len() == 1 {
			Ok(matches.remove(0))
		} else {
			Err(failed(format!(
				"application '{}' (pid {:?}) has {} AT-SPI matches; refusing ambiguous ownership",
				win.app,
				win.pid,
				matches.len()
			)))
		}
	}

	/// `app`'s children that are top-level windows. Each reply, not the
	/// traversal, gets a deadline.
	async fn frames(
		connection: &Connection,
		app: &ObjectRefOwned,
		reply_timeout: Duration,
		alert_windows: bool,
	) -> CoreResult<Vec<ObjectRefOwned>> {
		let proxy = answered("the application", reply_timeout, app.as_accessible_proxy(connection))
			.await?
			.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
		let children = answered("the application", reply_timeout, proxy.get_children())
			.await?
			.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
		let mut frames = Vec::new();
		for child in children {
			let child_proxy =
				answered("the application", reply_timeout, child.as_accessible_proxy(connection))
					.await?
					.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
			if answered("the application", reply_timeout, child_proxy.get_role())
				.await?
				.is_ok_and(|role| top_level_role(role, true, alert_windows))
			{
				frames.push(child);
			}
		}
		Ok(frames)
	}

	async fn component<'a>(
		connection: &'a Connection,
		object: &'a ObjectRefOwned,
	) -> Result<atspi::proxy::component::ComponentProxy<'a>, String> {
		let name = object
			.name()
			.ok_or_else(|| "AT-SPI object has no bus name".to_string())?
			.clone();
		atspi::proxy::component::ComponentProxy::builder(connection)
			.destination(name)
			.map_err(|err| err.to_string())?
			.path(object.path().clone())
			.map_err(|err| err.to_string())?
			.build()
			.await
			.map_err(|err| err.to_string())
	}

	/// `object`'s `Action` proxy, without zbus's property cache: the cache
	/// fills itself with `GetAll`, which Qt 5 crashes on and newer Qt refuses,
	/// so `NActions` is read with `Get`.
	async fn action<'a>(
		connection: &'a Connection,
		object: &'a ObjectRefOwned,
	) -> Result<atspi::proxy::action::ActionProxy<'a>, String> {
		let name = object
			.name()
			.ok_or_else(|| "AT-SPI object has no bus name".to_string())?
			.clone();
		atspi::proxy::action::ActionProxy::builder(connection)
			.destination(name)
			.map_err(|err| err.to_string())?
			.path(object.path().clone())
			.map_err(|err| err.to_string())?
			.cache_properties(atspi::zbus::proxy::CacheProperties::No)
			.build()
			.await
			.map_err(|err| err.to_string())
	}

	/// The top-level window holding `object`. Follows ownership, never screen
	/// containment: overlapping windows and same-process dialogs are distinct
	/// input destinations.
	async fn top_level(
		connection: &Connection,
		mut object: ObjectRefOwned,
		reply_timeout: Duration,
		alert_windows: bool,
	) -> CoreResult<ObjectRefOwned> {
		for _ in 0..64 {
			let proxy =
				answered("the application", reply_timeout, object.as_accessible_proxy(connection))
					.await?
					.map_err(|err| DesktopError::ax_failed(format!("AT-SPI window owner: {err}")))?;
			let role = answered("the application", reply_timeout, proxy.get_role())
				.await?
				.map_err(|err| DesktopError::ax_failed(format!("AT-SPI window role: {err}")))?;
			if top_level_role(role, false, alert_windows) {
				return Ok(object);
			}
			let parent = answered("the application", reply_timeout, parent_of(&proxy))
				.await?
				.map_err(|err| DesktopError::ax_failed(format!("AT-SPI window parent: {err}")))?;
			let Some(parent) = parent else {
				break;
			};
			if top_level_role(role, true, alert_windows)
				&& Self::is_application(connection, &parent, reply_timeout).await?
			{
				return Ok(object);
			}
			if parent == object {
				break;
			}
			drop(proxy);
			object = parent;
		}
		Err(DesktopError::ax_failed("AT-SPI element has no identifiable top-level window"))
	}

	async fn is_application(
		connection: &Connection,
		object: &ObjectRefOwned,
		reply_timeout: Duration,
	) -> CoreResult<bool> {
		let Ok(proxy) =
			answered("the application", reply_timeout, object.as_accessible_proxy(connection)).await?
		else {
			return Ok(false);
		};
		Ok(answered("the application", reply_timeout, proxy.get_role())
			.await?
			.is_ok_and(|role| role == Role::Application))
	}

	/// Each call has its own reply timeout: reading a whole application can
	/// take longer than one reply may.
	async fn find_focused(
		connection: &Connection,
		root: ObjectRefOwned,
		depth: u8,
		reply_timeout: Duration,
	) -> CoreResult<Option<ObjectRefOwned>> {
		// Chromium/Electron frames report children that are the AT-SPI null
		// object.
		if depth > 40 || root.is_null() {
			return Ok(None);
		}
		let proxy = answered("the application", reply_timeout, root.as_accessible_proxy(connection))
			.await?
			.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
		let state = answered("the application", reply_timeout, proxy.get_state()).await?;
		if state.is_ok_and(|state| state.contains(State::Focused)) {
			return Ok(Some(root));
		}
		let count = answered("the application", reply_timeout, proxy.child_count())
			.await?
			.ok()
			.map(|count| count.max(0) as u32);
		let (children, _) =
			answered("the application", reply_timeout, children_of(&proxy, count, MAX_CHILDREN))
				.await?
				.unwrap_or_default();
		for child in children {
			if let Some(found) =
				Box::pin(Self::find_focused(connection, child, depth + 1, reply_timeout)).await?
			{
				return Ok(Some(found));
			}
		}
		Ok(None)
	}

	/// `h`'s children, at most `limit`, with the number left unread.
	/// `count` is its `ChildCount` when already read.
	fn read_children(
		&self,
		h: &AxHandle,
		count: Option<u32>,
		limit: u32,
	) -> CoreResult<(Vec<AxHandle>, u32)> {
		let object = Self::object(h).clone();
		self.request(async {
			let failed = |err: String| DesktopError::ax_failed(format!("AT-SPI children: {err}"));
			let proxy = object
				.as_accessible_proxy(&self.connection)
				.await
				.map_err(|err| failed(err.to_string()))?;
			let count = match count {
				Some(count) => Some(count),
				None => proxy
					.child_count()
					.await
					.ok()
					.map(|count| count.max(0) as u32),
			};
			let (children, unread) = children_of(&proxy, count, limit)
				.await
				.map_err(|err| failed(err.to_string()))?;
			Ok((children.into_iter().map(AxHandle::AtSpi).collect(), unread))
		})
	}

	/// An element's properties, with its bounds when `bounds` asks for them,
	/// and at most `children` children when requested.
	fn read_node(
		&mut self,
		h: &AxHandle,
		bounds: WalkBounds,
		children: Option<u32>,
	) -> CoreResult<(AxProps, Vec<ObjectRefOwned>)> {
		let Self { rt, connection, native, frames, reply_timeout, .. } = self;
		rt.block_on(cancellable(answered(
			"the application",
			*reply_timeout,
			Self::read_element(
				connection,
				&Mutex::new(frames),
				native.as_deref(),
				Self::object(h),
				bounds,
				children,
				None,
			),
		)))??
	}

	/// [`Self::read_node`] on `bus`: first the fields and interfaces, then
	/// children and only the interfaces the element implements.
	async fn read_element(
		bus: &zbus::Connection,
		frames: &Mutex<&mut FrameCache>,
		native: Option<&dyn NativeWindows>,
		object: &ObjectRefOwned,
		bounds: WalkBounds,
		children: Option<u32>,
		asking: Option<Asking>,
	) -> CoreResult<(AxProps, Vec<ObjectRefOwned>)> {
		let proxy = object
			.as_accessible_proxy(bus)
			.await
			.map_err(|err| DesktopError::ax_failed(format!("AT-SPI accessible: {err}")))?;
		let (title, description, role_name, state, interfaces, child_count) = futures::join!(
			proxy.name(),
			proxy.description(),
			proxy.get_role_name(),
			proxy.get_state(),
			proxy.get_interfaces(),
			proxy.child_count(),
		);
		let native_role = match role_name {
			Ok(role) if !role.is_empty() => role,
			// AccessKit apps (Slint, egui) have no `GetRoleName`, and a localized
			// name only for an element the app describes itself.
			_ => match proxy.get_localized_role_name().await {
				Ok(role) if !role.is_empty() => role,
				_ => match proxy.get_role().await {
					Ok(role) if role != Role::Invalid => role.name(),
					_ => "unknown",
				}
				.to_owned(),
			},
		};
		// An element whose interfaces cannot be read is asked on each.
		let has = |interface| {
			interfaces
				.as_ref()
				.ok()
				.is_none_or(|interfaces| interfaces.contains(interface))
		};
		// Each part drops its `asking` right before its last question.
		let (value_asking, place_asking, action_asking) =
			(asking.clone(), asking.clone(), asking.clone());
		let (value, bounds, actions, child_refs) = futures::join!(
			async {
				let has_number = interfaces
					.as_ref()
					.is_ok_and(|interfaces| interfaces.contains(atspi::Interface::Value));
				let (text_asking, number_asking) = if has_number {
					(None, value_asking)
				} else {
					(value_asking, None)
				};
				let text = if has(atspi::Interface::Text) {
					text_value(bus, object, text_asking).await
				} else {
					None
				};
				// A spin button's text is its value as shown; a slider or scroll
				// bar has only a number. Unlike text, it is asked only of an
				// element that lists `Value`: an element that cannot list its
				// interfaces shows no number, as before.
				match text {
					None if has_number => numeric_value(bus, object, number_asking).await,
					text => text,
				}
			},
			async {
				if bounds == WalkBounds::Read && has(atspi::Interface::Component) {
					FrameCache::screen_bounds(frames, bus, native, object, place_asking).await
				} else {
					None
				}
			},
			async {
				if !has(atspi::Interface::Action) {
					return Vec::new();
				}
				match Self::action(bus, object).await {
					Ok(action) => action_names(&action, action_asking)
						.await
						.unwrap_or_default(),
					Err(_) => Vec::new(),
				}
			},
			async {
				if let Some(limit) = children {
					let count = child_count.as_ref().ok().map(|n| (*n).max(0) as u32);
					let read = children_of(&proxy, count, limit)
						.await
						.map_err(|err| DesktopError::ax_failed(format!("AT-SPI children: {err}")))?;
					if let Some(asking) = asking {
						let _ = asking.send(read.0.clone());
					}
					Ok(read)
				} else {
					Ok((Vec::new(), 0))
				}
			},
		);
		let (child_refs, unread_children) = child_refs?;
		let unread_children = if child_count.is_err() {
			crate::desktop::ax::UNKNOWN_UNREAD_CHILDREN
		} else {
			unread_children
		};
		let child_count = child_count.unwrap_or(0).max(0) as u32;
		let state = state.ok();
		let multiline = state
			.as_ref()
			.is_some_and(|states| states.contains(State::MultiLine));
		let props = AxProps {
			#[cfg(test)]
			read_as_fingerprint: None,
			role: normalize_role_atspi(&native_role, multiline),
			native_role,
			title: title.ok().filter(|s| !s.is_empty()),
			value,
			description: description.ok().filter(|s| !s.is_empty()),
			url: None,
			enabled: state.is_some_and(state_enabled),
			focused: state
				.as_ref()
				.is_some_and(|states| states.contains(State::Focused)),
			bounds,
			actions,
			child_count,
			identity: None,
			partial: false,
			label_complete: false,
			selected: state
				.filter(|states| states.contains(State::Selectable) || states.contains(State::Selected))
				.map(|states| states.contains(State::Selected)),
			role_name: None,
			unread_children,
		};
		Ok((props, child_refs))
	}

	/// The deepest element under `root` at screen point (`x`, `y`). A placed
	/// frame is hit-tested in its window coordinates.
	async fn descend(
		connection: &Connection,
		root: ObjectRefOwned,
		placement: Option<Placement>,
		x: i32,
		y: i32,
		reply_timeout: Duration,
	) -> CoreResult<Option<AxHandle>> {
		let (coords, x, y) = match placement {
			Some(placement) => {
				(CoordType::Window, x.saturating_sub(placement.x), y.saturating_sub(placement.y))
			},
			None => (CoordType::Screen, x, y),
		};
		let mut current = root;
		let mut ancestors = Vec::new();
		for _ in 0..64 {
			let has_component = {
				let accessible =
					answered("the application", reply_timeout, current.as_accessible_proxy(connection))
						.await?
						.map_err(|err| {
							DesktopError::ax_failed(format!("AT-SPI hit-test element: {err}"))
						})?;
				answered("the application", reply_timeout, accessible.get_interfaces())
					.await?
					.map_err(|err| {
						DesktopError::ax_failed(format!("AT-SPI hit-test interfaces: {err}"))
					})?
					.contains(atspi::Interface::Component)
			};
			if !has_component {
				return Ok(Some(AxHandle::AtSpi(current)));
			}
			// GetAccessibleAtPoint returns an immediate child, not
			// necessarily the leaf that owns the requested pixel.
			let component =
				answered("the application", reply_timeout, Self::component(connection, &current))
					.await?
					.map_err(DesktopError::ax_failed)?;
			let child = answered(
				"the application",
				reply_timeout,
				component.get_accessible_at_point(x, y, coords),
			)
			.await?
			.map_err(|err| DesktopError::ax_failed(format!("AT-SPI element at point: {err}")))?;
			if child.is_null() || child == current {
				return Ok(Some(AxHandle::AtSpi(current)));
			}
			// GTK4 returns the deepest element from the frame, then offsets the
			// point twice below it and can name a child the point is not in.
			if placement.is_some() {
				let component =
					answered("the application", reply_timeout, Self::component(connection, &child))
						.await?
						.map_err(DesktopError::ax_failed)?;
				let inside =
					answered("the application", reply_timeout, component.get_extents(CoordType::Window))
						.await?
						.is_ok_and(|(left, top, width, height)| {
							Placement { x: left, y: top, width, height }.contains(x, y)
						});
				if !inside {
					return Ok(Some(AxHandle::AtSpi(current)));
				}
			}
			if ancestors.contains(&child) {
				return Err(DesktopError::ax_failed("AT-SPI hit-test hierarchy contains a cycle"));
			}
			ancestors.push(current);
			current = child;
		}
		Err(DesktopError::ax_failed("AT-SPI hit-test hierarchy exceeds the depth limit"))
	}
}

impl FrameCache {
	/// `object`'s bounds in screen coordinates. A toolkit that cannot place its
	/// windows (GTK4) reports every element at screen `0,0`; such an element is
	/// placed by its window extents and where `native` says its frame is, and
	/// is left as reported where `native` cannot say.
	async fn screen_bounds(
		frames: &Mutex<&mut Self>,
		connection: &zbus::Connection,
		native: Option<&dyn NativeWindows>,
		object: &ObjectRefOwned,
		asking: Option<Asking>,
	) -> Option<AxBounds> {
		let component = AtSpiAx::component(connection, object).await.ok()?;
		// Only an element `native` may have to place is asked anything more.
		let asking = asking.filter(|_| native.is_some());
		let (mut x, mut y, width, height) = component.get_extents(CoordType::Screen).await.ok()?;
		if width < 0 || height < 0 {
			return None;
		}
		if (x, y) == (0, 0)
			&& let Some(native) = native
		{
			let placement = {
				let mut frames = frames.lock().await;
				match frames.frame(connection, object).await {
					Some(frame) => frames.placement(connection, native, &frame).await,
					None => None,
				}
			};
			if let Some(placement) = placement {
				drop(asking);
				if let Ok((window_x, window_y, ..)) = component.get_extents(CoordType::Window).await {
					x = placement.x.saturating_add(window_x);
					y = placement.y.saturating_add(window_y);
				}
			}
		}
		Some(AxBounds {
			x:      f64::from(x),
			y:      f64::from(y),
			width:  f64::from(width),
			height: f64::from(height),
		})
	}

	/// Whether `frame` holds screen point (`x`, `y`): `Some` with where it sits
	/// when its toolkit cannot place it, `Some(None)` when it reports screen
	/// positions itself. Such a frame `native` cannot place either (minimized,
	/// another workspace) holds no point.
	async fn claim(
		&mut self,
		connection: &zbus::Connection,
		native: Option<&dyn NativeWindows>,
		frame: &ObjectRefOwned,
		x: i32,
		y: i32,
	) -> CoreResult<Option<Option<Placement>>> {
		if let Some(native) = native
			&& self.unplaced(connection, frame).await
		{
			let placement = self.placement(connection, native, frame).await;
			return Ok(placement
				.filter(|placement| placement.contains(x, y))
				.map(Some));
		}
		let contains = AtSpiAx::component(connection, frame)
			.await
			.map_err(DesktopError::ax_failed)?
			.contains(x, y, CoordType::Screen)
			.await
			.map_err(|err| DesktopError::ax_failed(format!("AT-SPI frame hit test: {err}")))?;
		Ok(contains.then_some(None))
	}

	/// Where `frame` sits on screen, from its native window, when its toolkit
	/// cannot say; `None` when it can.
	async fn placement(
		&mut self,
		connection: &zbus::Connection,
		native: &dyn NativeWindows,
		frame: &ObjectRefOwned,
	) -> Option<Placement> {
		if !self.unplaced(connection, frame).await {
			return None;
		}
		let (.., width, height) = AtSpiAx::component(connection, frame)
			.await
			.ok()?
			.get_extents(CoordType::Window)
			.await
			.ok()?;
		let geometry = self.native_geometry(connection, native, frame).await?;
		placement(width, height, &geometry)
	}

	/// Whether `frame`'s toolkit answers screen coordinates with window ones.
	/// GTK4 puts its frames at screen `0,0` and answers `Contains` true even
	/// for a point above and left of them.
	async fn unplaced(&mut self, connection: &zbus::Connection, frame: &ObjectRefOwned) -> bool {
		if let Some(&unplaced) = self.unplaced.get(frame) {
			return unplaced;
		}
		let Ok(component) = AtSpiAx::component(connection, frame).await else {
			return false;
		};
		let unplaced = component
			.get_extents(CoordType::Screen)
			.await
			.is_ok_and(|(x, y, ..)| (x, y) == (0, 0))
			&& component
				.contains(-1, -1, CoordType::Screen)
				.await
				.unwrap_or(false);
		self.unplaced.insert(frame.clone(), unplaced);
		unplaced
	}

	/// The top-level frame holding `object`: its ancestor that is a child of the
	/// application, whatever its role. `None` inside a popup.
	async fn frame(
		&mut self,
		connection: &zbus::Connection,
		object: &ObjectRefOwned,
	) -> Option<ObjectRefOwned> {
		let mut chain: Vec<ObjectRefOwned> = Vec::new();
		// Index in `chain` of the outermost popup met so far.
		let mut popup = None;
		let mut current = object.clone();
		let frame = loop {
			if let Some(frame) = self.frame_of.get(&current) {
				break frame.clone();
			}
			if chain.len() == 64 {
				return None;
			}
			let proxy = current.as_accessible_proxy(connection).await.ok()?;
			if proxy.get_role().await.ok()? == Role::Application {
				break chain.last().cloned();
			}
			if let Ok(component) = AtSpiAx::component(connection, &current).await
				&& component
					.get_layer()
					.await
					.is_ok_and(|layer| layer == Layer::Popup)
			{
				popup = Some(chain.len());
			}
			let parent = parent_of(&proxy).await.ok()??;
			if parent == current {
				return None;
			}
			drop(proxy);
			chain.push(std::mem::replace(&mut current, parent));
		};
		let outside_popup = |index: usize| popup.is_none_or(|popup| index > popup);
		let own = frame
			.clone()
			.filter(|_| chain.is_empty() || outside_popup(0));
		for (index, object) in chain.into_iter().enumerate() {
			self
				.frame_of
				.insert(object, frame.clone().filter(|_| outside_popup(index)));
		}
		own
	}

	/// Starts a new operation: windows are read again, so a moved window is
	/// seen and a frame whose window was hidden is matched again once shown.
	fn refresh(&mut self) {
		self.geometry.clear();
	}

	/// The geometry of the native window showing `frame`, read once per
	/// operation; its window is matched by process and title until it is gone.
	async fn native_geometry(
		&mut self,
		connection: &zbus::Connection,
		native: &dyn NativeWindows,
		frame: &ObjectRefOwned,
	) -> Option<NativeGeometry> {
		if let Some(&geometry) = self.geometry.get(frame) {
			return geometry;
		}
		let mut geometry = self.native_of.get(frame).and_then(|id| native.geometry(id));
		if geometry.is_none() {
			let id = native_window(connection, native, frame).await;
			geometry = id.as_deref().and_then(|id| native.geometry(id));
			match id.filter(|_| geometry.is_some()) {
				Some(id) => self.native_of.insert(frame.clone(), id),
				None => self.native_of.remove(frame),
			};
		}
		self.geometry.insert(frame.clone(), geometry);
		geometry
	}
}

/// The native window showing `frame`, the one window of its process with its
/// title.
async fn native_window(
	connection: &zbus::Connection,
	native: &dyn NativeWindows,
	frame: &ObjectRefOwned,
) -> Option<String> {
	let title = frame
		.as_accessible_proxy(connection)
		.await
		.ok()?
		.name()
		.await
		.ok()?;
	let pid = zbus::fdo::DBusProxy::new(connection)
		.await
		.ok()?
		.get_connection_unix_process_id(frame.name()?.clone().into())
		.await
		.ok()?;
	native_window_for_frame(connection, frame, &native.windows().ok()?, pid, &title, REPLY_TIMEOUT)
		.await
		.ok()
}

fn atspi_window_id(frame: &ObjectRefOwned) -> String {
	let name = frame.name().map_or_default(ToString::to_string);
	format!("atspi:{name}:{}", frame.path())
}

/// How long a numeric write's read-back waits for the value to arrive, for
/// a toolkit that applies the write a moment after answering it.
const VALUE_SETTLE: Duration = Duration::from_millis(500);

/// Sets an element's numeric value and reads it back: a toolkit clamps the
/// value to its range, rounds it to its steps or ignores it while answering
/// the write (Qt answers every `CurrentValue` write), so the call reports
/// what the element holds. The proxy keeps no property cache, whose
/// `GetAll` crashes Qt 6 before 6.9.2 (QTBUG-137344).
async fn write_value(
	connection: &atspi::zbus::Connection,
	name: &UniqueName<'static>,
	object: &ObjectRefOwned,
	value: f64,
) -> CoreResult<()> {
	let failed = |err: atspi::zbus::Error| DesktopError::ax_failed(format!("AT-SPI value: {err}"));
	let proxy = atspi::proxy::value::ValueProxy::builder(connection)
		.destination(name.clone())
		.and_then(|b| b.path(object.path().clone()))
		.map_err(failed)?
		.cache_properties(atspi::zbus::proxy::CacheProperties::No)
		.build()
		.await
		.map_err(failed)?;
	proxy.set_current_value(value).await.map_err(failed)?;
	let deadline = tokio::time::Instant::now() + VALUE_SETTLE;
	loop {
		let Ok(actual) = proxy.current_value().await else {
			return Err(DesktopError::ax_failed(format!(
				"wrote {value}, but the control's value could not be read back; inspect the target \
				 before writing again"
			)));
		};
		// Within float precision: a toolkit that stores the value as `float`
		// reads back 0.3 as 0.30000001192092896.
		if (actual - value).abs() <= value.abs().max(1.0) * f64::from(f32::EPSILON) {
			return Ok(());
		}
		if tokio::time::Instant::now() >= deadline {
			// The range only where it explains the value: an unbounded control
			// reports ±f64::MAX, hundreds of digits each.
			let range = match futures::join!(proxy.minimum_value(), proxy.maximum_value()) {
				(Ok(min), _) if value < min && min != -f64::MAX => {
					format!(" (its minimum is {min})")
				},
				(_, Ok(max)) if value > max && max != f64::MAX => {
					format!(" (its maximum is {max})")
				},
				_ => String::new(),
			};
			return Err(DesktopError::ax_failed(format!(
				"wrote {value}; the control now reads {actual}{range}. The app may have clamped, \
				 rounded or not taken it: inspect the target before writing again"
			)));
		}
		tokio::time::sleep(Duration::from_millis(25)).await;
	}
}

/// Replaces an element's text and reads it back: Gecko (Firefox, Thunderbird)
/// accepts the write and keeps the old text. A field that hides its text reads
/// back one mask character per character, whatever its role (a GTK4 entry
/// with visibility off is a plain `Text`), so there the length is the check.
/// Where the old text already showed that mask, a write the field ignored
/// reads back the same, so the field must first read back empty after a
/// clear. A hidden field's text never enters an error.
async fn write_text(
	connection: &atspi::zbus::Connection,
	accessible: &atspi::proxy::accessible::AccessibleProxy<'_>,
	name: &UniqueName<'static>,
	object: &ObjectRefOwned,
	value: &str,
	emptied: &mut bool,
) -> CoreResult<()> {
	let editable = atspi::proxy::editable_text::EditableTextProxy::builder(connection)
		.destination(name.clone())
		.and_then(|b| b.path(object.path().clone()))
		.map_err(|err| DesktopError::ax_failed(err.to_string()))?
		.build()
		.await
		.map_err(|err| DesktopError::ax_failed(format!("AT-SPI editable text: {err}")))?;
	let read = async || text_contents(connection, name, object).await.ok();
	let replace = async |text: &str| {
		if !editable
			.set_text_contents(text)
			.await
			.map_err(|err| DesktopError::ax_failed(format!("AT-SPI text value: {err}")))?
		{
			return Err(DesktopError::ax_failed("AT-SPI text value was rejected"));
		}
		CoreResult::Ok(read().await)
	};
	let old = read().await;
	refuse_disabled(accessible).await?;
	let actual = replace(value).await?;
	if actual.as_deref() == Some(value) {
		return Ok(());
	}
	if actual.as_deref().is_some_and(|actual| masks(actual, value)) {
		if !old.as_deref().is_none_or(|old| masks(old, value)) {
			return Ok(());
		}
		if replace("").await?.as_deref() != Some("") {
			return text_readback(value, value, None, true);
		}
		// Keep the confirmed clear outside the request future so dropping the
		// rewrite on timeout or cancellation does not lose the warning.
		*emptied = true;
		let rewritten = replace(value).await?;
		if rewritten
			.as_deref()
			.is_some_and(|actual| masks(actual, value))
		{
			return Ok(());
		}
		return text_readback(value, value, None, true);
	}
	// A role that cannot be read counts as a password field's, so what such a
	// field reads never enters an error.
	let secure = accessible
		.get_role()
		.await
		.ok()
		.is_none_or(|role| role == Role::PasswordText);
	text_readback(value, value, actual.as_deref(), secure)
}

fn text_write_error(mut error: DesktopError, emptied: bool) -> DesktopError {
	if emptied {
		error
			.message
			.push_str(". setValue emptied the field before this write, so it may now be empty");
	}
	error
}
/// The whole text of an element with the `Text` interface.
async fn text_contents(
	connection: &atspi::zbus::Connection,
	name: &UniqueName<'static>,
	object: &ObjectRefOwned,
) -> atspi::zbus::Result<String> {
	whole_text(&text_proxy(connection, name, object).await?).await
}

/// All of the text `text` reads.
async fn whole_text(text: &atspi::proxy::text::TextProxy<'_>) -> atspi::zbus::Result<String> {
	let count = text.character_count().await?;
	text.get_text(0, count).await
}

/// What the AT-SPI text route did with text typed into an element.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum TextRoute {
	/// The element took the text, and reads back as typing would leave it.
	Inserted,
	/// The element offers no route that leaves it as typing would; nothing
	/// was written.
	Absent,
	/// The element offers the interfaces, but its toolkit applies a write
	/// differently from typing, for the reason given; nothing was written.
	Declined(&'static str),
}

/// Why a Qt single-line field declines the route. Qt's widgets apply an
/// accessible insert, delete or replace on a line edit as `setText` of the
/// whole new text (`QAccessibleLineEdit` in `simplewidgets.cpp`, Qt 5.15 and
/// 6), and spin boxes, date edits and editable combo boxes pass theirs to
/// their line edit, so the write skips what typing goes through. Qt's
/// multi-line text edits insert through a `QTextCursor`, as typing does.
pub(crate) const QT_LINE_EDIT_SETS_TEXT: &str =
	"Qt applies an accessibility insert to a single-line field by replacing its whole text, which \
	 skips the field's validator and input mask and does not count as a user edit";

/// Puts `text` into an element as focusing it and typing would, through the
/// element's AT-SPI `Text` and `EditableText` interfaces: the text replaces
/// the element's selection, or goes in at its caret. An unfocused GTK entry
/// takes it only for an empty or fully selected value: then either
/// selection-on-focus setting leaves the same result.
/// No keys are sent and no focus moves. `Absent` means the element took
/// nothing, so keys may follow: its application's `toolkit` is neither GTK
/// nor Qt (unnamed included), it lacks either interface, is or may be a
/// password field, is read-only or disabled, its text or caret could not be
/// read, or it left its text as it was after the write. `Declined` means the
/// same for a single-line field of a Qt application
/// ([`QT_LINE_EDIT_SETS_TEXT`]) or a GTK entry whose focus selection is
/// unknown. Text changed to anything other than what typing would give is an
/// error, after which nothing more is sent.
///
/// GTK applies the insert through the field's own `insert-text` handlers, and
/// Qt's multi-line edits through a `QTextCursor`, so the field validates and
/// signals the edit as for typing; a GTK 4 entry records no undo step for it.
/// Other toolkits keep keys, as their inserts were not shown to act as typing:
/// Firefox 160 answers `true` and keeps the old text, and Writer
/// (`LibreOffice`) took the insert in 1 of 10 tries.
///
/// Only printable ASCII goes this way, into a field whose text has no
/// character outside the Basic Multilingual Plane: `InsertText`'s length is
/// UTF-8 bytes in GTK 3 (`gtk_editable_insert_text`) and UTF-16 units in Qt
/// (`QString::resize` in its `AtSpiAdaptor`), and Qt's offsets count UTF-16
/// units where GTK's count characters, so outside those limits the units
/// disagree. Control characters, such as a newline, are keys that act (Return
/// submits a form), not text to insert.
async fn insert_typed_text(
	connection: &atspi::zbus::Connection,
	accessible: &atspi::proxy::accessible::AccessibleProxy<'_>,
	name: &UniqueName<'static>,
	object: &ObjectRefOwned,
	toolkit: &str,
	text: &str,
) -> CoreResult<TextRoute> {
	const ABSENT: CoreResult<TextRoute> = Ok(TextRoute::Absent);
	let qt = toolkit.eq_ignore_ascii_case("qt");
	if !qt && !toolkit.eq_ignore_ascii_case("gtk") {
		return ABSENT;
	}
	if text.is_empty() || !text.bytes().all(|byte| (b' '..=b'~').contains(&byte)) {
		return ABSENT;
	}
	let Ok(interfaces) = accessible.get_interfaces().await else {
		return ABSENT;
	};
	if !interfaces.contains(atspi::Interface::EditableText)
		|| !interfaces.contains(atspi::Interface::Text)
	{
		return ABSENT;
	}
	// A role that cannot be read counts as a password field's, as for setValue.
	if accessible
		.get_role()
		.await
		.ok()
		.is_none_or(|role| role == Role::PasswordText)
	{
		return ABSENT;
	}
	// Typing changes nothing in a read-only or disabled field, while an insert
	// would: Qt's line edit takes one either way.
	let Ok(states) = accessible.get_state().await else {
		return ABSENT;
	};
	if !states.contains(State::Editable)
		|| states.contains(State::ReadOnly)
		|| !state_enabled(states)
	{
		return ABSENT;
	}
	if qt && !states.contains(State::MultiLine) {
		return Ok(TextRoute::Declined(QT_LINE_EDIT_SETS_TEXT));
	}
	let Ok(reader) = text_proxy(connection, name, object).await else {
		return ABSENT;
	};
	let Ok(before) = whole_text(&reader).await else {
		return ABSENT;
	};
	let length = before.chars().count();
	// A field showing a mask hides its text (a GTK 4 entry with visibility off
	// is a plain `Text`), so where its caret falls cannot be checked.
	if crate::desktop::ax::masked(&before) || length != before.encode_utf16().count() {
		return ABSENT;
	}
	let Ok(caret) = reader.caret_offset().await else {
		return ABSENT;
	};
	let (start, end) = match reader.get_n_selections().await {
		Ok(0) => (caret, caret),
		Ok(_) => match reader.get_selection(0).await {
			Ok((from, to)) => (from.min(to), from.max(to)),
			Err(_) => return ABSENT,
		},
		Err(_) => return ABSENT,
	};
	// GTK's per-application select-on-focus setting is not exposed by AT-SPI.
	// Only an empty or already fully selected value gives the same edit with
	// either setting, so no inferred selection may delete existing text.
	if !(qt
		|| states.contains(State::Focused)
		|| states.contains(State::MultiLine)
		|| start == 0 && usize::try_from(end).ok() == Some(length))
	{
		return Ok(TextRoute::Declined("the field's selection after focusing is unknown"));
	}
	let (Ok(first), Ok(last)) = (usize::try_from(start), usize::try_from(end)) else {
		return ABSENT;
	};
	if last > length {
		return ABSENT;
	}
	let expected: String = before
		.chars()
		.take(first)
		.chain(text.chars())
		.chain(before.chars().skip(last))
		.collect();
	let Ok(editable) = atspi::proxy::editable_text::EditableTextProxy::builder(connection)
		.destination(name.clone())
		.and_then(|b| b.path(object.path().clone()))
	else {
		return ABSENT;
	};
	let Ok(editable) = editable.build().await else {
		return ABSENT;
	};
	// ASCII: as many bytes as characters and UTF-16 units.
	let inserted = i32::try_from(text.len())
		.map_err(|_| DesktopError::ax_failed("text is too long for an AT-SPI insert"))?;
	// The app's answers are not proof either way; what the field reads is.
	if start < end {
		let _ = editable.delete_text(start, end).await;
	}
	let _ = editable.insert_text(start, text, inserted).await;
	let actual = whole_text(&reader).await.ok();
	if actual
		.as_deref()
		.is_some_and(|actual| actual == expected || masks(actual, &expected))
	{
		// A GTK 3 text view does not move its caret on an insert
		// (`gtktextviewaccessible.c`); typing leaves it after the text.
		let _ = reader.set_caret_offset(start + inserted).await;
		return Ok(TextRoute::Inserted);
	}
	if actual.as_deref() == Some(before.as_str()) {
		return ABSENT;
	}
	let secure = actual.as_deref().is_some_and(crate::desktop::ax::masked);
	text_readback(text, &expected, actual.as_deref(), secure).map(|()| TextRoute::Inserted)
}

/// The element's `Text` interface, read live: its caret and length change
/// under every write.
async fn text_proxy(
	connection: &atspi::zbus::Connection,
	name: &UniqueName<'static>,
	object: &ObjectRefOwned,
) -> atspi::zbus::Result<atspi::proxy::text::TextProxy<'static>> {
	atspi::proxy::text::TextProxy::builder(connection)
		.destination(name.clone())?
		.path(object.path().clone())?
		.cache_properties(atspi::zbus::proxy::CacheProperties::No)
		.build()
		.await
}

/// The text of an element with the `Text` interface, up to 16,384 characters.
/// The proxy keeps no property cache: zbus fills one with `GetAll`, which
/// crashes Qt 5 and Qt 6 before 6.9.2, and GTK 3 and Firefox apps on
/// at-spi2-core before 2.45; newer Qt refuses it.
async fn text_value(
	connection: &atspi::zbus::Connection,
	object: &ObjectRefOwned,
	asking: Option<Asking>,
) -> Option<String> {
	let text = atspi::proxy::text::TextProxy::builder(connection)
		.destination(object.name()?.clone())
		.ok()?
		.path(object.path().clone())
		.ok()?
		.cache_properties(atspi::zbus::proxy::CacheProperties::No)
		.build()
		.await
		.ok()?;
	let count = text.character_count().await.unwrap_or(0).min(16_384);
	drop(asking);
	text.get_text(0, count).await.ok().filter(|s| !s.is_empty())
}

/// The current value of an element with the `Value` interface (a slider, a
/// scroll bar, a progress bar), without a property cache for the reason
/// [`text_value`] gives. A value that is not finite is left out.
async fn numeric_value(
	connection: &atspi::zbus::Connection,
	object: &ObjectRefOwned,
	asking: Option<Asking>,
) -> Option<String> {
	let value = atspi::proxy::value::ValueProxy::builder(connection)
		.destination(object.name()?.clone())
		.ok()?
		.path(object.path().clone())
		.ok()?
		.cache_properties(atspi::zbus::proxy::CacheProperties::No)
		.build()
		.await
		.ok()?;
	drop(asking);
	let value = value.current_value().await.ok()?;
	value.is_finite().then(|| bounded_number(value))
}

/// How an AT-SPI frame title and a native window title relate: `Exact` when
/// they are equal, `Suffixed` when the frame appends ` - <suffix>` to the
/// native title. Chromium with more than one profile names its frames this
/// way (the profile name) while leaving the X11 title untouched.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum TitleMatch {
	Exact,
	Suffixed,
}

fn title_match(frame_title: &str, window_title: &str) -> Option<TitleMatch> {
	if frame_title == window_title {
		return Some(TitleMatch::Exact);
	}
	frame_title
		.strip_prefix(window_title)
		.and_then(|rest| rest.strip_prefix(" - "))
		.filter(|suffix| !suffix.trim().is_empty())
		.map(|_| TitleMatch::Suffixed)
}

// Keep only the best candidate. A later exact match supersedes even
// multiple suffix matches, but a second exact match settles ambiguity.
struct Candidates<T> {
	best:      Option<(TitleMatch, T)>,
	ambiguous: bool,
}

impl<T> Candidates<T> {
	fn new() -> Self {
		Self { best: None, ambiguous: false }
	}

	fn add(&mut self, kind: TitleMatch, value: T) -> bool {
		match self.best.as_ref().map(|(k, _)| *k) {
			Some(old) if old == kind => self.ambiguous = true,
			Some(TitleMatch::Exact) => return false,
			_ => {
				self.best = Some((kind, value));
				self.ambiguous = false;
			},
		}
		self.ambiguous && kind == TitleMatch::Exact
	}

	fn unique(self) -> Option<T> {
		if self.ambiguous {
			return None;
		}
		self.best.map(|(_, value)| value)
	}
}

fn native_candidate<'a>(
	windows: &'a [DesktopWindow],
	pid: u32,
	title: &str,
) -> CoreResult<&'a DesktopWindow> {
	let mut matches = Candidates::new();
	for window in windows {
		if window.id.starts_with("atspi:") || window.pid != Some(pid) {
			continue;
		}
		if let Some(kind) = title_match(title, &window.title)
			&& matches.add(kind, window)
		{
			break;
		}
	}
	if matches.ambiguous {
		return Err(DesktopError::ax_failed(
			"AT-SPI frame matches multiple native windows; refusing ambiguous input ownership",
		));
	}
	matches
		.unique()
		.ok_or_else(|| DesktopError::window_not_found("AT-SPI frame has no matching native window"))
}

// Both directions must choose the same pair. Do not use geometry to break ties.
async fn frame_candidate(
	connection: &Connection,
	app: &ObjectRefOwned,
	win: &DesktopWindow,
	timeout: Duration,
) -> CoreResult<(ObjectRefOwned, String)> {
	let failed = |err: zbus::Error| DesktopError::ax_failed(format!("AT-SPI frame lookup: {err}"));
	let proxy = answered("the application", timeout, app.as_accessible_proxy(connection))
		.await?
		.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
	let children = answered("the application", timeout, proxy.get_children())
		.await?
		.map_err(failed)?;
	let mut matches = Candidates::new();
	for frame in children {
		let proxy = answered("the application", timeout, frame.as_accessible_proxy(connection))
			.await?
			.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
		let role = answered("the application", timeout, proxy.get_role())
			.await?
			.map_err(failed)?;
		if !top_level_role(role, true, false) {
			continue;
		}
		let title = answered("the application", timeout, proxy.name())
			.await?
			.map_err(failed)?;
		drop(proxy);
		if let Some(kind) = title_match(&title, &win.title)
			&& matches.add(kind, (frame, title))
		{
			break;
		}
	}
	matches.unique().ok_or_else(|| {
		DesktopError::ax_failed(format!(
			"AT-SPI window root: window '{}' has no unique matching AT-SPI frame",
			win.title
		))
	})
}

async fn native_window_for_frame(
	connection: &Connection,
	frame: &ObjectRefOwned,
	windows: &[DesktopWindow],
	pid: u32,
	title: &str,
	timeout: Duration,
) -> CoreResult<String> {
	let win = native_candidate(windows, pid, title)?;
	let proxy = frame
		.as_accessible_proxy(connection)
		.await
		.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
	let app = proxy
		.parent()
		.await
		.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
	if !AtSpiAx::is_application(connection, &app, timeout).await? {
		return Err(DesktopError::ax_failed("AT-SPI frame is not an application child"));
	}
	let (chosen, name) = frame_candidate(connection, &app, win, timeout).await?;
	if &chosen != frame || name != title {
		return Err(DesktopError::ax_failed("AT-SPI frame does not uniquely own this native window"));
	}
	Ok(win.id.clone())
}

/// Whether `role` marks a top-level window: `Frame`, `Dialog` and `Window`
/// anywhere, and `FileChooser` as a child of the application. GTK3 message
/// dialogs are `Alert`s; include them only without native window matching,
/// since their accessible name need not match their native title.
const fn top_level_role(role: Role, child_of_application: bool, alert_windows: bool) -> bool {
	match role {
		Role::Frame | Role::Dialog | Role::Window => true,
		Role::FileChooser => child_of_application,
		Role::Alert => child_of_application && alert_windows,
		_ => false,
	}
}

/// Machine names that activate an element, compared by [`folds_to`]: GTK
/// (`click`, `activate`), Qt (`Toggle`), Chromium and Electron (`click`,
/// `open`, `jump`, `clickAncestor`, and `doDefault` on elements without a
/// verb), and `do default` / `do-default` from other ATK bridges. `press`
/// itself matches before these are tried.
const ACTIVATIONS: [&str; 8] =
	["click", "clickancestor", "activate", "invoke", "toggle", "open", "jump", "dodefault"];

/// Chromium's, Firefox's and `LibreOffice`'s activation of menu items,
/// options and tabs, taken only when an element has none of [`ACTIVATIONS`]:
/// a GTK colour swatch lists `select` (set the selected flag) before
/// `activate`.
const SELECT: &str = "select";

/// Whether `name` is `safe`, ignoring case and the spaces, hyphens and
/// underscores toolkits spell action names with.
fn folds_to(name: &str, safe: &str) -> bool {
	name
		.bytes()
		.filter(|byte| !matches!(byte, b' ' | b'-' | b'_'))
		.map(|byte| byte.to_ascii_lowercase())
		.eq(safe.bytes())
}

/// Generic press means activation, not action zero (GTK4 text views put
/// `buffer.delete-line` there). Explicit advertised actions remain available.
fn action_index<'a>(
	actions: impl Iterator<Item = &'a str> + Clone,
	requested: &str,
) -> Option<usize> {
	let position = |matches: &dyn Fn(&str) -> bool| actions.clone().position(matches);
	position(&|name| name.eq_ignore_ascii_case(requested)).or_else(|| {
		requested.eq_ignore_ascii_case("press").then(|| {
			position(&|name| ACTIVATIONS.iter().any(|safe| folds_to(name, safe)))
				.or_else(|| position(&|name| folds_to(name, SELECT)))
		})?
	})
}

/// The most actions read of one element: the count comes from the app.
const MAX_ACTIONS: i32 = 256;

/// The machine names of an element's actions, by index (`press`, `click`,
/// `activate`): what libatspi's `atspi_action_get_action_name` reads.
/// `GetActions` returns localized names instead: Firefox reports each as `;;`,
/// Chromium, Electron and the GTK3 build of `LibreOffice` as empty strings, and
/// every toolkit translates them under a non-English locale.
async fn action_names(
	proxy: &atspi::proxy::action::ActionProxy<'_>,
	asking: Option<Asking>,
) -> atspi::zbus::Result<Vec<String>> {
	let count = proxy.n_actions().await?.clamp(0, MAX_ACTIONS);
	drop(asking);
	futures::future::try_join_all((0..count).map(|index| proxy.get_name(index))).await
}

/// The index of `action` among `proxy`'s actions, matched by machine name. A
/// generic press of a checkbox, radio button or toggle button falls back on
/// `check` or `uncheck`, the only activation Chromium and Electron give them.
async fn resolve_action(
	proxy: &atspi::proxy::action::ActionProxy<'_>,
	accessible: &atspi::proxy::accessible::AccessibleProxy<'_>,
	action: &str,
) -> CoreResult<i32> {
	let names = action_names(proxy, None)
		.await
		.map_err(|err| DesktopError::ax_failed(format!("AT-SPI actions: {err}")))?;
	let names = || names.iter().map(String::as_str);
	let mut index = action_index(names(), action);
	if index.is_none()
		&& action.eq_ignore_ascii_case("press")
		&& matches!(
			accessible.get_role().await,
			Ok(Role::CheckBox
				| Role::CheckMenuItem
				| Role::RadioButton
				| Role::RadioMenuItem
				| Role::ToggleButton)
		) {
		index = names().position(|name| {
			name.eq_ignore_ascii_case("check") || name.eq_ignore_ascii_case("uncheck")
		});
	}
	let index = index
		.ok_or_else(|| DesktopError::ax_failed(format!("AT-SPI action '{action}' is unavailable")))?;
	i32::try_from(index).map_err(|err| DesktopError::ax_failed(err.to_string()))
}

impl AxBackend for AtSpiAx {
	fn paste_bus(&self) -> Option<(&tokio::runtime::Runtime, &atspi::zbus::Connection)> {
		Some((&self.rt, &self.connection))
	}

	fn window_root(&mut self, win: &DesktopWindow) -> CoreResult<AxHandle> {
		self.frames = FrameCache::default();
		let failed = |err: String| DesktopError::ax_failed(format!("AT-SPI window root: {err}"));
		self
			.run(async {
				let app = self.app_for_window(win).await?;
				if win.id.starts_with("atspi:") {
					return Self::frames(&self.connection, &app, self.reply_timeout, self.alert_windows)
						.await?
						.into_iter()
						.find(|frame| atspi_window_id(frame) == win.id)
						.ok_or_else(|| failed("frame id not found".into()));
				}
				let (frame, title) =
					frame_candidate(&self.connection, &app, win, self.reply_timeout).await?;
				// Without a native provider, preserve only the original exact-title
				// path.
				if let (Some(native), Some(pid)) = (&self.native, win.pid) {
					if native_candidate(&native.windows()?, pid, &title)?.id != win.id {
						return Err(failed("frame belongs to another native window".into()));
					}
				} else if title != win.title {
					return Err(failed("cannot verify suffixed frame ownership".into()));
				}
				Ok(frame)
			})?
			.map(AxHandle::AtSpi)
	}

	fn window_id(&mut self, h: &AxHandle, windows: &[DesktopWindow]) -> CoreResult<String> {
		let object = Self::object(h).clone();
		self.run(async {
			let connection = &self.connection;
			let object =
				Self::top_level(connection, object, self.reply_timeout, self.alert_windows).await?;
			// The ancestry scan is per-reply; the following single-window
			// identification keeps its operation budget.
			answered("the application", self.reply_timeout, async {
				let id = atspi_window_id(&object);
				if windows.iter().any(|window| window.id == id) {
					return Ok(id);
				}
				let name = object
					.name()
					.ok_or_else(|| DesktopError::ax_failed("AT-SPI window has no bus owner"))?;
				let dbus = atspi::zbus::fdo::DBusProxy::new(connection)
					.await
					.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
				let pid = dbus
					.get_connection_unix_process_id(name.clone().into())
					.await
					.map_err(|err| DesktopError::ax_failed(format!("AT-SPI window pid: {err}")))?;
				let title = object
					.as_accessible_proxy(connection)
					.await
					.map_err(|err| DesktopError::ax_failed(format!("AT-SPI window owner: {err}")))?
					.name()
					.await
					.map_err(|err| DesktopError::ax_failed(format!("AT-SPI window title: {err}")))?;
				native_window_for_frame(connection, &object, windows, pid, &title, self.reply_timeout)
					.await
			})
			.await?
		})?
	}

	fn props(&mut self, h: &AxHandle) -> CoreResult<AxProps> {
		self.frames.refresh();
		self
			.read_node(h, WalkBounds::Read, None)
			.map(|(props, _)| props)
	}

	fn walk_node(
		&mut self,
		h: &AxHandle,
		bounds: WalkBounds,
		max_children: u32,
	) -> CoreResult<(AxProps, Vec<AxHandle>)> {
		let (props, children) = self.read_node(h, bounds, Some(max_children))?;
		Ok((props, children.into_iter().map(AxHandle::AtSpi).collect()))
	}

	/// Asks about the next element once the one before it has listed its
	/// children and been asked everything. The first settles which element is
	/// next and that the walk visits it, so nothing is asked that a walk
	/// reading one by one would not ask. The second keeps every question about
	/// an element ahead of those about later ones, so an application that
	/// answers in order spends nothing on them first, and each element keeps
	/// the reply limit it has when read alone.
	fn walk_reads(
		&mut self,
		root: &AxHandle,
		bounds: WalkBounds,
		max_nodes: u32,
		max_depth: u32,
	) -> CoreResult<Vec<(AxHandle, CoreResult<AxRead>)>> {
		use futures::{StreamExt, stream::FuturesOrdered};

		let Self { rt, connection, native, frames, reply_timeout, .. } = self;
		let (connection, native, frames) = (&*connection, native.as_deref(), &Mutex::new(frames));
		rt.block_on(cancellable(async {
			let mut reads = Vec::new();
			let mut unread = vec![(Self::object(root).clone(), 0)];
			let mut reading = FuturesOrdered::new();
			let mut asked = 0;
			// What the element asked about last lists, at depth `below`.
			let mut listing: Option<mpsc::UnboundedReceiver<_>> = None;
			let mut below = 0;
			// Until when the first of `reading` may take: the limit from its
			// start, or from the end of the one before it if that came later.
			let mut until = Instant::now() + *reply_timeout;
			loop {
				if listing.is_none()
					&& asked < max_nodes
					&& reading.len() < WALK_OVERLAP
					&& let Some((object, depth)) = unread.pop()
				{
					asked += 1;
					let children = if depth < max_depth {
						max_nodes - asked
					} else {
						0
					};
					let (asking, list) = mpsc::unbounded_channel();
					listing = Some(list);
					below = depth + 1;
					if reading.is_empty() {
						until = Instant::now() + *reply_timeout;
					}
					reading.push_back(async move {
						let read = Self::read_element(
							connection,
							frames,
							native,
							&object,
							bounds,
							Some(children),
							Some(asking),
						)
						.await
						.map(|(props, children)| {
							(props, children.into_iter().map(AxHandle::AtSpi).collect())
						});
						(AxHandle::AtSpi(object), read)
					});
				}
				if listing.is_none() && reading.is_empty() {
					return Ok(reads);
				}
				tokio::select! {
					biased;
					children = async { listing.as_mut().unwrap().recv().await }, if listing.is_some() => {
						match children {
							Some(children) => {
								unread.extend(children.into_iter().rev().map(|child| (child, below)));
							},
							None => listing = None,
						}
					},
					Some(read) = reading.next() => {
						reads.push(read);
						until = Instant::now() + *reply_timeout;
					},
					() = tokio::time::sleep_until(until) => {
						return Err(unanswered("the application", *reply_timeout));
					},
				}
			}
		}))?
	}

	fn children(&mut self, h: &AxHandle) -> CoreResult<Vec<AxHandle>> {
		self
			.read_children(h, None, MAX_CHILDREN)
			.map(|(children, _)| children)
	}

	fn parent(&mut self, h: &AxHandle) -> CoreResult<Option<AxHandle>> {
		let object = Self::object(h).clone();
		self.request(async {
			let proxy = object
				.as_accessible_proxy(&self.connection)
				.await
				.map_err(|err| DesktopError::ax_failed(format!("AT-SPI parent: {err}")))?;
			let parent = parent_of(&proxy)
				.await
				.map_err(|err| DesktopError::ax_failed(format!("AT-SPI parent: {err}")))?;
			Ok(parent.map(AxHandle::AtSpi))
		})
	}

	fn perform(&mut self, h: &AxHandle, action: &str) -> CoreResult<()> {
		let object = Self::object(h).clone();
		self
			.request(async {
				let proxy = Self::action(&self.connection, &object)
					.await
					.map_err(DesktopError::ax_failed)?;
				let accessible = object
					.as_accessible_proxy(&self.connection)
					.await
					.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
				let index = resolve_action(&proxy, &accessible, action).await?;
				let role = accessible
					.get_role()
					.await
					.map_err(|err| DesktopError::ax_failed(format!("AT-SPI role: {err}")))?;
				if role == Role::ComboBox {
					let name = proxy
						.get_name(index)
						.await
						.map_err(|err| DesktopError::ax_failed(format!("AT-SPI actions: {err}")))?;
					if combo::opens_grabbing_list(&name) {
						return Err(self.combo_press_refusal(&object).await?);
					}
				}
				// Qt drops `Visible` and `Showing` from a control in a hidden part
				// of its window and still runs its action; a control scrolled out
				// of view stays `Visible`.
				if action.eq_ignore_ascii_case("press")
					&& let Some(states) = live_states(&accessible).await
				{
					if !state_enabled(states) {
						return Err(DesktopError::ax_failed(DISABLED));
					}
					if !states.contains(State::Visible) && !states.contains(State::Showing) {
						return Err(DesktopError::ax_failed(
							"the element is not shown, so a person could not click it and nothing was \
							 sent: read the window again",
						));
					}
				}
				proxy
					.do_action(index)
					.await
					.map_err(|err| DesktopError::ax_failed(format!("AT-SPI action: {err}")))?
					.ok_or_else(|| DesktopError::ax_failed(format!("AT-SPI action '{action}' failed")))
			})
			.map_err(unconfirmed)
	}

	fn perform_menu(&mut self, h: &AxHandle, action: &str, path: &[String]) -> CoreResult<()> {
		let object = Self::object(h).clone();
		self
			.request(async {
				let role = object
					.as_accessible_proxy(&self.connection)
					.await
					.map_err(|err| DesktopError::ax_failed(err.to_string()))?
					.get_role()
					.await
					.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
				if !action.eq_ignore_ascii_case("press") || role != Role::ComboBox {
					return Err(DesktopError::new(
						ErrorCode::Unsupported,
						"choosing a menu item in the action that opens the menu is available on Linux \
						 only for a combo box's press, and on macOS",
					));
				}
				let [value] = path else {
					return Err(DesktopError::ax_failed(
						"a combo box option is one title: pass menu: [\"<option>\"]",
					));
				};
				self.combo_choose(&object, value).await
			})
			.map_err(unconfirmed)
	}

	fn set_value(&mut self, h: &AxHandle, value: &str) -> CoreResult<()> {
		let object = Self::object(h).clone();
		let mut emptied = false;
		self
			.request(async {
				let name = object
					.name()
					.ok_or_else(|| DesktopError::ax_failed("AT-SPI object has no bus name"))?
					.clone();
				let accessible = object
					.as_accessible_proxy(&self.connection)
					.await
					.map_err(|err| DesktopError::ax_failed(err.to_string()))?;
				let interfaces = accessible
					.get_interfaces()
					.await
					.map_err(|err| DesktopError::ax_failed(format!("AT-SPI interfaces: {err}")))?;
				if interfaces.contains(atspi::Interface::EditableText) {
					return write_text(
						&self.connection,
						&accessible,
						&name,
						&object,
						value,
						&mut emptied,
					)
					.await;
				}
				if accessible
					.get_role()
					.await
					.map_err(|err| DesktopError::ax_failed(format!("AT-SPI role: {err}")))?
					== Role::ComboBox
				{
					return self.combo_choose(&object, value).await;
				}
				if !interfaces.contains(atspi::Interface::Value) {
					return Err(DesktopError::ax_failed(
						"AT-SPI element has no writable value interface",
					));
				}
				let numeric = value.parse::<f64>().map_err(|_| {
					DesktopError::ax_failed("AT-SPI value is not editable text or a number")
				})?;
				if !numeric.is_finite() {
					return Err(DesktopError::ax_failed("AT-SPI numeric value must be finite"));
				}
				refuse_disabled(&accessible).await?;
				write_value(&self.connection, &name, &object, numeric).await
			})
			.map_err(|error| text_write_error(unconfirmed(error), emptied))
	}

	fn focus(&mut self, h: &AxHandle) -> CoreResult<()> {
		let object = Self::object(h).clone();
		self
			.request(async {
				let component = Self::component(&self.connection, &object)
					.await
					.map_err(DesktopError::ax_failed)?;
				component
					.grab_focus()
					.await
					.map_err(|err| DesktopError::ax_failed(format!("AT-SPI focus: {err}")))?
					.ok_or_else(|| DesktopError::ax_failed("AT-SPI focus request was rejected"))
			})
			.map_err(unconfirmed)
	}

	fn element_at(&mut self, x: f64, y: f64) -> CoreResult<Option<AxHandle>> {
		let x = x.round() as i32;
		let y = y.round() as i32;
		let Self { rt, connection, native, frames: cache, reply_timeout, alert_windows } = self;
		cache.refresh();
		rt.block_on(cancellable(async {
			let bus = &*connection;
			let mut root: Option<(ObjectRefOwned, Option<Placement>)> = None;
			for app in Self::apps(connection)
				.await
				.map_err(DesktopError::ax_failed)?
			{
				let frames = Self::frames(connection, &app, *reply_timeout, *alert_windows).await?;
				for frame in frames {
					// This probes one frame, not the traversal: retain its
					// single-element operation budget.
					let Some(placement) = answered(
						"the application",
						*reply_timeout,
						cache.claim(bus, native.as_deref(), &frame, x, y),
					)
					.await??
					else {
						continue;
					};
					// AT-SPI enumeration is not stacking order. Never choose an
					// arbitrary frame when two top-levels contain the point.
					if let Some((previous, _)) = &root {
						if previous != &frame {
							return Err(DesktopError::ax_failed(
								"multiple AT-SPI windows contain this point; topmost ownership is \
								 ambiguous",
							));
						}
					} else {
						root = Some((frame, placement));
					}
				}
			}
			let Some((root, placement)) = root else {
				return Ok(None);
			};
			Self::descend(bus, root, placement, x, y, *reply_timeout).await
		}))?
	}

	fn focused_element(&mut self) -> CoreResult<Option<AxHandle>> {
		self.run(async {
			let mut unanswered_app = false;
			for app in Self::apps(&self.connection)
				.await
				.map_err(DesktopError::ax_failed)?
			{
				match Self::find_focused(&self.connection, app, 0, self.reply_timeout).await {
					Ok(Some(found)) => return Ok(Some(AxHandle::AtSpi(found))),
					Ok(None) => {},
					// The focus may be in an application that does not answer,
					// which no other application's lack of focus rules out.
					Err(error) if error.code == ErrorCode::Timeout => unanswered_app = true,
					Err(error) => return Err(error),
				}
			}
			if unanswered_app {
				Err(unanswered("an application", self.reply_timeout))
			} else {
				Ok(None)
			}
		})?
	}

	fn attributes(&mut self, h: &AxHandle) -> CoreResult<Vec<(String, String)>> {
		let object = Self::object(h).clone();
		self.request(async {
			let proxy = object
				.as_accessible_proxy(&self.connection)
				.await
				.map_err(|err| DesktopError::ax_failed(format!("AT-SPI attributes: {err}")))?;
			let mut attrs: Vec<_> = proxy
				.get_attributes()
				.await
				.map_err(|err| DesktopError::ax_failed(format!("AT-SPI attributes: {err}")))?
				.into_iter()
				.map(|(key, mut value)| {
					value.truncate(200);
					(key, value)
				})
				.collect();
			attrs.sort_by(|a, b| a.0.cmp(&b.0));
			Ok(attrs)
		})
	}
}

/// An element's own focus state and the toolkit reporting it, which decides
/// what that state means.
pub struct ElementFocus {
	pub focused: bool,
	/// The application's `toolkit_name`, such as `gtk`, `GTK` or `Chromium`;
	/// empty when the application does not report it.
	pub toolkit: String,
	/// The application's (deprecated) `Version`; empty when not reported.
	pub version: String,
}

impl AtSpiAx {
	/// The element's focus state, and its application's toolkit as far as the
	/// application reports it: missing toolkit metadata leaves the toolkit
	/// unknown rather than failing the read.
	pub(crate) fn element_focus(&self, h: &AxHandle) -> CoreResult<ElementFocus> {
		fn failed(error: impl std::fmt::Display) -> DesktopError {
			DesktopError::ax_failed(format!("AT-SPI focus state: {error}"))
		}
		let object = Self::object(h).clone();
		self.request(async {
			let connection = &self.connection;
			let proxy = object
				.as_accessible_proxy(connection)
				.await
				.map_err(failed)?;
			let focused = proxy
				.get_state()
				.await
				.map_err(failed)?
				.contains(State::Focused);
			let (toolkit, version) = app_toolkit(connection, &proxy).await.unwrap_or_default();
			Ok(ElementFocus { focused, toolkit, version })
		})
	}

	/// Puts `text` into the element through its AT-SPI text interfaces, as
	/// typing it would ([`insert_typed_text`]).
	pub(crate) fn type_text(&self, h: &AxHandle, text: &str) -> CoreResult<TextRoute> {
		let object = Self::object(h).clone();
		let Some(name) = object.name().cloned() else {
			return Ok(TextRoute::Absent);
		};
		self.request(async {
			let connection = &self.connection;
			let Ok(accessible) = object.as_accessible_proxy(connection).await else {
				return Ok(TextRoute::Absent);
			};
			let (toolkit, _) = app_toolkit(connection, &accessible)
				.await
				.unwrap_or_default();
			insert_typed_text(connection, &accessible, &name, &object, &toolkit, text).await
		})
	}
}

/// The toolkit name and version the element's application reports, if any.
async fn app_toolkit(
	connection: &atspi::zbus::Connection,
	accessible: &atspi::proxy::accessible::AccessibleProxy<'_>,
) -> Option<(String, String)> {
	let app = accessible.get_application().await.ok()?;
	let app = atspi::proxy::application::ApplicationProxy::builder(connection)
		.destination(app.name()?.clone())
		.ok()?
		.path(app.path().clone())
		.ok()?
		// atk-bridge answers `Get` for these properties, not `GetAll`.
		.cache_properties(zbus::proxy::CacheProperties::No)
		.build()
		.await
		.ok()?;
	let toolkit = app.toolkit_name().await.ok()?;
	let version = app.version().await.unwrap_or_default();
	Some((toolkit, version))
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn text_value_reads_text_without_get_all() {
		use atspi::zbus::{
			MessageStream, connection::Builder as ConnectionBuilder, message::Type, zvariant::Value,
		};
		use futures::StreamExt;

		const TEXT: &str = "org.a11y.atspi.Text";
		const PROPERTIES: &str = "org.freedesktop.DBus.Properties";
		const PEER: &str = ":1.7";

		// Reject GetAll on any interface rather than crashing as affected apps
		// do.
		async fn app(server: atspi::zbus::Connection, calls: &mut Vec<(String, String)>) {
			let mut stream = MessageStream::from(&server);
			while let Some(message) = stream.next().await {
				let message = message.unwrap();
				if message.message_type() != Type::MethodCall {
					continue;
				}
				let header = message.header();
				let interface = header.interface().unwrap().as_str();
				let member = header.member().unwrap().as_str();
				match (interface, member) {
					(PROPERTIES, "GetAll") => {
						let requested: String = message.body().deserialize().unwrap();
						calls.push((member.to_owned(), requested));
						server
							.reply_error(
								&header,
								"org.freedesktop.DBus.Error.NotSupported",
								&"GetAll is unsafe",
							)
							.await
							.unwrap();
					},
					(PROPERTIES, "Get") => {
						let (requested, property): (String, String) =
							message.body().deserialize().unwrap();
						assert_eq!((requested.as_str(), property.as_str()), (TEXT, "CharacterCount"));
						calls.push((member.to_owned(), format!("{requested}.{property}")));
						server.reply(&header, &Value::from(12_i32)).await.unwrap();
					},
					(TEXT, "GetText") => {
						let (start, end): (i32, i32) = message.body().deserialize().unwrap();
						let result: String = "initial text"
							.chars()
							.skip(usize::try_from(start).unwrap())
							.take(usize::try_from(end - start).unwrap())
							.collect();
						server.reply(&header, &result).await.unwrap();
					},
					_ => panic!("unexpected AT-SPI call: {interface}.{member}"),
				}
			}
		}

		let rt = Builder::new_current_thread().enable_all().build().unwrap();
		let (text, calls) = rt.block_on(async {
			let (client, server) = tokio::net::UnixStream::pair().unwrap();
			let server = ConnectionBuilder::unix_stream(server)
				.server(atspi::zbus::Guid::generate())
				.unwrap()
				.p2p()
				.build();
			let client = ConnectionBuilder::unix_stream(client).p2p().build();
			let (server, client) = tokio::try_join!(server, client).unwrap();
			let object = ObjectRefOwned::from_static_str_unchecked(PEER, "/text");
			let mut calls = Vec::new();
			let text = tokio::select! {
				text = text_value(&client, &object, None) => text,
				() = app(server, &mut calls) => unreachable!("the app stopped answering"),
			};
			(text, calls)
		});

		assert!(
			calls.iter().all(|(member, _)| member != "GetAll"),
			"unsafe property calls: {calls:?}"
		);
		assert_eq!(text.as_deref(), Some("initial text"));
		assert!(
			calls.iter().any(|(member, property)| member == "Get"
				&& property == "org.a11y.atspi.Text.CharacterCount")
		);
	}

	#[test]
	fn generic_press_never_selects_an_unrelated_editing_action() {
		let actions = ["buffer.delete-line", "clipboard.cut", "activate"];
		assert_eq!(action_index(actions.into_iter(), "press"), Some(2));
		assert_eq!(action_index(actions[..2].iter().copied(), "press"), None);
		assert_eq!(action_index(actions.into_iter(), "buffer.delete-line"), Some(0));
		assert_eq!(action_index(std::iter::empty(), "press"), None);
	}

	/// Machine names in order, as the GTK 3, GTK 4, Qt 5, Qt 6 and Chromium
	/// 156 matrix fixtures on Ubuntu 22.04 list them (the colour swatch as GTK
	/// declares it), with the action `action_index` resolves a generic press to.
	#[test]
	fn generic_press_takes_each_toolkits_activation() {
		let cases: [(&str, &[&str], Option<usize>); 10] = [
			("GTK 4 label", &["clipboard.copy", "link.open", "menu.popup"], None),
			("Qt slider", &["SetFocus", "Increase", "Decrease"], None),
			("Qt menu bar item", &["ShowMenu"], None),
			("Chromium ARIA menu item", &["select", "showContextMenu"], Some(0)),
			("Chromium tab", &["doDefault", "showContextMenu"], Some(0)),
			("Chromium section", &["clickAncestor", "showContextMenu"], Some(0)),
			("GTK colour swatch", &["select", "activate", "customize"], Some(1)),
			("spaced spelling", &["Do Default"], Some(0)),
			("hyphenated spelling", &["do-default"], Some(0)),
			("context menu only", &["showContextMenu"], None),
		];
		for (widget, actions, expected) in cases {
			assert_eq!(action_index(actions.iter().copied(), "press"), expected, "{widget}");
		}
	}

	#[test]
	fn a_text_write_the_app_ignores_fails() {
		use std::sync::{Arc, Mutex};

		use atspi::zbus::{connection::Builder as ConnectionBuilder, interface};

		/// Which writes a field applies: all (GTK, Qt, `LibreOffice`), none while
		/// answering true (Gecko), or the first two and then it refuses.
		#[derive(Clone, Copy)]
		enum Writes {
			All,
			Ignored,
			TwoThenRefused,
		}

		/// `org.a11y.atspi.EditableText`, counting the writes it gets.
		struct Editable {
			text:   Arc<Mutex<String>>,
			writes: Writes,
			count:  Arc<Mutex<usize>>,
		}

		#[interface(name = "org.a11y.atspi.EditableText")]
		impl Editable {
			fn set_text_contents(&self, new_contents: String) -> bool {
				let mut count = self.count.lock().unwrap();
				*count += 1;
				let applies = match self.writes {
					Writes::All => true,
					Writes::Ignored => false,
					Writes::TwoThenRefused if *count > 2 => return false,
					Writes::TwoThenRefused => true,
				};
				if applies {
					*self.text.lock().unwrap() = new_contents;
				}
				true
			}
		}

		/// How a field shows its text: as is, or one `●` per character (GTK,
		/// Gecko) or per UTF-16 unit (Qt).
		#[derive(Clone, Copy)]
		enum Shown {
			Plain,
			PerChar,
			PerUtf16,
		}

		fn shown(text: &str, shown: Shown) -> String {
			match shown {
				Shown::Plain => text.to_owned(),
				Shown::PerChar => "●".repeat(text.chars().count()),
				Shown::PerUtf16 => "●".repeat(text.encode_utf16().count()),
			}
		}

		/// `org.a11y.atspi.Text`, reading what the field shows.
		struct Text {
			text:  Arc<Mutex<String>>,
			shown: Shown,
		}

		#[interface(name = "org.a11y.atspi.Text")]
		impl Text {
			#[zbus(property)]
			fn character_count(&self) -> i32 {
				shown(&self.text.lock().unwrap(), self.shown)
					.chars()
					.count() as i32
			}

			fn get_text(&self, start_offset: i32, end_offset: i32) -> String {
				shown(&self.text.lock().unwrap(), self.shown)
					.chars()
					.skip(start_offset as usize)
					.take((end_offset - start_offset) as usize)
					.collect()
			}
		}

		struct Accessible(Role);

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl Accessible {
			fn get_role(&self) -> u32 {
				self.0 as u32
			}
		}

		/// An error naming what the field reads, one that quotes no text, or one
		/// saying the field was emptied.
		enum Verdict {
			Ok,
			Reads(&'static str),
			Hidden,
			Emptied,
		}

		const PEER: &str = ":1.7";
		// Path, which writes the field applies, role (`None`: unreadable), how it
		// shows its text (`None`: no `Text`), its old text, the verdict, and how
		// many writes it gets.
		type Case = (&'static str, Writes, Option<Role>, Option<Shown>, &'static str, Verdict, usize);
		let password = Some(Role::PasswordText);
		let masked = Some(Shown::PerChar);
		// As many characters as "new ä€😀", so it shows the same mask.
		let same_length = "abcdefg";
		let cases: [Case; 12] = [
			("/gtk", Writes::All, Some(Role::Entry), Some(Shown::Plain), "old", Verdict::Ok, 1),
			(
				"/gecko",
				Writes::Ignored,
				Some(Role::Entry),
				Some(Shown::Plain),
				"old",
				Verdict::Reads(r#"the field now reads "old""#),
				1,
			),
			// The mask changed length, so one write is proof.
			("/gtk_password", Writes::All, password, masked, "old", Verdict::Ok, 1),
			("/gecko_password", Writes::Ignored, password, masked, "old", Verdict::Hidden, 1),
			// The old text shows the same mask: the field must clear first.
			("/gtk_password_same_length", Writes::All, password, masked, same_length, Verdict::Ok, 3),
			(
				"/gecko_password_same_length",
				Writes::Ignored,
				password,
				masked,
				same_length,
				Verdict::Hidden,
				2,
			),
			(
				"/refused_after_clear",
				Writes::TwoThenRefused,
				password,
				masked,
				same_length,
				Verdict::Emptied,
				3,
			),
			("/qt_password", Writes::All, password, Some(Shown::PerUtf16), "old", Verdict::Ok, 1),
			// A GTK4 entry with visibility off and no password purpose.
			("/gtk4_hidden", Writes::All, Some(Role::Text), masked, "old", Verdict::Ok, 1),
			(
				"/gtk4_hidden_ignored",
				Writes::Ignored,
				Some(Role::Text),
				masked,
				"old",
				Verdict::Hidden,
				1,
			),
			("/no_role", Writes::Ignored, None, Some(Shown::Plain), "old", Verdict::Hidden, 1),
			("/no_text", Writes::All, password, None, "old", Verdict::Hidden, 1),
		];
		let counts: Vec<_> = cases.iter().map(|_| Arc::new(Mutex::new(0))).collect();
		let rt = Builder::new_current_thread().enable_all().build().unwrap();
		let results = rt.block_on(async {
			let (client, server) = tokio::net::UnixStream::pair().unwrap();
			let mut builder = ConnectionBuilder::unix_stream(server)
				.server(atspi::zbus::Guid::generate())
				.unwrap()
				.p2p();
			for (&(path, writes, role, shown, old, ..), count) in cases.iter().zip(&counts) {
				let text = Arc::new(Mutex::new(old.to_owned()));
				let count = count.clone();
				builder = builder
					.serve_at(path, Editable { text: text.clone(), writes, count })
					.unwrap();
				if let Some(shown) = shown {
					builder = builder.serve_at(path, Text { text, shown }).unwrap();
				}
				if let Some(role) = role {
					builder = builder.serve_at(path, Accessible(role)).unwrap();
				}
			}
			let client = ConnectionBuilder::unix_stream(client).p2p().build();
			let (server, client) = tokio::try_join!(builder.build(), client).unwrap();
			let mut results = Vec::new();
			for &(path, ..) in &cases {
				let object = ObjectRefOwned::from_static_str_unchecked(PEER, path);
				let name = object.name().unwrap().clone();
				let accessible = object.as_accessible_proxy(&client).await.unwrap();
				let mut emptied = false;
				results.push(
					write_text(&client, &accessible, &name, &object, "new ä€😀", &mut emptied)
						.await
						.map_err(|error| text_write_error(error, emptied)),
				);
			}
			drop(server);
			results
		});
		for (((path, .., verdict, writes), result), count) in cases.iter().zip(results).zip(&counts) {
			assert_eq!(*count.lock().unwrap(), *writes, "{path}: writes");
			match (verdict, result) {
				(Verdict::Ok, Ok(())) => {},
				(Verdict::Reads(text), Err(err)) if err.message.contains(text) => {},
				(Verdict::Hidden, Err(err))
					if !err.message.contains("new")
						&& !err.message.contains(r#""old""#)
						&& !err.message.contains("emptied") => {},
				(Verdict::Emptied, Err(err))
					if err.message.contains("emptied") && !err.message.contains("new") => {},
				(_, result) => panic!("{path}: {result:?}"),
			}
		}
	}

	#[test]
	fn a_numeric_write_the_app_clamps_or_ignores_fails() {
		use std::sync::{Arc, Mutex};

		use atspi::zbus::{connection::Builder as ConnectionBuilder, interface};

		/// What a control does with a write: takes it, clamps it to its range
		/// (GTK, Qt), keeps its old value while answering (Qt), takes it after
		/// the first read back, or stores it as `float`.
		#[derive(Clone, Copy)]
		enum Takes {
			Exact,
			Clamped,
			Ignored,
			Later,
			Single,
		}

		/// `org.a11y.atspi.Value` with optional bounds.
		struct Value {
			current: Arc<Mutex<f64>>,
			pending: Mutex<Option<f64>>,
			takes:   Takes,
			bounds:  Option<(f64, f64)>,
		}

		#[interface(name = "org.a11y.atspi.Value")]
		impl Value {
			#[zbus(property)]
			fn current_value(&self) -> f64 {
				let current = *self.current.lock().unwrap();
				// A write the toolkit applies late shows from the second read on.
				let pending = self.pending.lock().unwrap().take();
				if let Some(value) = pending {
					*self.current.lock().unwrap() = value;
				}
				current
			}

			#[zbus(property)]
			fn set_current_value(&mut self, value: f64) {
				let mut current = self.current.lock().unwrap();
				match self.takes {
					Takes::Exact => *current = value,
					Takes::Clamped => {
						let (min, max) = self.bounds.unwrap_or((0.0, 100.0));
						*current = value.clamp(min, max);
					},
					Takes::Ignored => {},
					Takes::Later => *self.pending.get_mut().unwrap() = Some(value),
					#[expect(clippy::cast_possible_truncation, reason = "a float-storing toolkit")]
					Takes::Single => *current = f64::from(value as f32),
				}
			}

			#[zbus(property)]
			fn minimum_value(&self) -> atspi::zbus::fdo::Result<f64> {
				self.range(|(min, _)| min)
			}

			#[zbus(property)]
			fn maximum_value(&self) -> atspi::zbus::fdo::Result<f64> {
				self.range(|(_, max)| max)
			}
		}

		impl Value {
			fn range(&self, bound: impl FnOnce((f64, f64)) -> f64) -> atspi::zbus::fdo::Result<f64> {
				self
					.bounds
					.map(bound)
					.ok_or_else(|| atspi::zbus::fdo::Error::Failed("no range".to_owned()))
			}
		}

		const PEER: &str = ":1.7";
		// Path, what the control does, its bounds, the value written,
		// and the error's text (`None`: the write succeeds).
		type Case = (&'static str, Takes, Option<(f64, f64)>, f64, Option<&'static str>);
		let bounded = Some((0.0, 100.0));
		let cases: [Case; 8] = [
			("/exact", Takes::Exact, bounded, 37.25, None),
			("/later", Takes::Later, bounded, 37.0, None),
			("/single", Takes::Single, bounded, 0.3, None),
			(
				"/minimum_only",
				Takes::Clamped,
				Some((0.0, f64::MAX)),
				-1.0,
				Some("wrote -1; the control now reads 0 (its minimum is 0)."),
			),
			(
				"/maximum_only",
				Takes::Clamped,
				Some((-f64::MAX, 100.0)),
				150.0,
				Some("wrote 150; the control now reads 100 (its maximum is 100)."),
			),
			(
				"/clamped",
				Takes::Clamped,
				bounded,
				150.0,
				Some("wrote 150; the control now reads 100 (its maximum is 100)"),
			),
			("/ignored", Takes::Ignored, bounded, 37.0, Some("wrote 37; the control now reads 20.")),
			("/unranged", Takes::Clamped, None, 150.0, Some("wrote 150; the control now reads 100.")),
		];
		let rt = Builder::new_current_thread().enable_all().build().unwrap();
		let results = rt.block_on(async {
			let (client, server) = tokio::net::UnixStream::pair().unwrap();
			let mut builder = ConnectionBuilder::unix_stream(server)
				.server(atspi::zbus::Guid::generate())
				.unwrap()
				.p2p();
			for &(path, takes, bounds, ..) in &cases {
				let current = Arc::new(Mutex::new(20.0));
				let control = Value { current, pending: Mutex::new(None), takes, bounds };
				builder = builder.serve_at(path, control).unwrap();
			}
			let client = ConnectionBuilder::unix_stream(client).p2p().build();
			let (server, client) = tokio::try_join!(builder.build(), client).unwrap();
			let mut results = Vec::new();
			for &(path, _, _, value, _) in &cases {
				let object = ObjectRefOwned::from_static_str_unchecked(PEER, path);
				let name = object.name().unwrap().clone();
				results.push(write_value(&client, &name, &object, value).await);
			}
			drop(server);
			results
		});
		for ((path, .., error), result) in cases.iter().zip(results) {
			match (error, result) {
				(None, Ok(())) => {},
				(Some(text), Err(err)) if err.message.contains(text) => {},
				(_, result) => panic!("{path}: {result:?}"),
			}
		}
	}

	#[test]
	fn typed_text_goes_in_where_typing_would_put_it_or_not_at_all() {
		use std::sync::{Arc, Mutex};

		use atspi::zbus::{connection::Builder as ConnectionBuilder, interface};

		const PEER: &str = ":1.7";

		/// What a field does with an edit: applies it as GTK 3 does (`length`
		/// in bytes, caret left where it was), answers true and keeps its text
		/// (Firefox 160), applies a delete but not the insert after it, or puts
		/// in something else.
		#[derive(Clone, Copy, PartialEq)]
		enum Edits {
			Applied,
			Ignored,
			DeleteOnly,
			Garbled,
		}

		struct Field {
			text:      String,
			caret:     i32,
			selection: Option<(i32, i32)>,
			edits:     Edits,
			/// How many edits (deletes and inserts) it got.
			writes:    usize,
			/// One mask character per character, as a hidden GTK 4 entry.
			hidden:    bool,
		}

		type Shared = Arc<Mutex<Field>>;

		struct Text(Shared);

		#[interface(name = "org.a11y.atspi.Text")]
		impl Text {
			#[zbus(property)]
			fn character_count(&self) -> i32 {
				self.0.lock().unwrap().text.chars().count() as i32
			}

			#[zbus(property)]
			fn caret_offset(&self) -> i32 {
				self.0.lock().unwrap().caret
			}

			fn get_text(&self, start: i32, end: i32) -> String {
				let field = self.0.lock().unwrap();
				let text = field
					.text
					.chars()
					.skip(start as usize)
					.take((end - start) as usize);
				if field.hidden {
					text.map(|_| '●').collect()
				} else {
					text.collect()
				}
			}

			fn get_n_selections(&self) -> i32 {
				i32::from(self.0.lock().unwrap().selection.is_some())
			}

			#[zbus(out_args("start_offset", "end_offset"))]
			fn get_selection(&self, selection_num: i32) -> (i32, i32) {
				assert_eq!(selection_num, 0, "only the first selection is read");
				self.0.lock().unwrap().selection.unwrap_or_default()
			}

			fn set_caret_offset(&self, offset: i32) -> bool {
				self.0.lock().unwrap().caret = offset;
				true
			}
		}

		struct Editable(Shared);

		#[interface(name = "org.a11y.atspi.EditableText")]
		impl Editable {
			fn delete_text(&self, start: i32, end: i32) -> bool {
				let mut field = self.0.lock().unwrap();
				field.writes += 1;
				if field.edits != Edits::Ignored {
					let kept: String = field.text.chars().take(start as usize).collect();
					let rest: String = field.text.chars().skip(end as usize).collect();
					field.text = kept + &rest;
					field.selection = None;
				}
				true
			}

			fn insert_text(&self, position: i32, text: String, length: i32) -> bool {
				let mut field = self.0.lock().unwrap();
				field.writes += 1;
				let inserted = match field.edits {
					Edits::Applied => text[..length as usize].to_owned(),
					Edits::Ignored | Edits::DeleteOnly => return true,
					Edits::Garbled => format!("{text}?"),
				};
				let kept: String = field.text.chars().take(position as usize).collect();
				let rest: String = field.text.chars().skip(position as usize).collect();
				field.text = kept + &inserted + &rest;
				true
			}
		}

		struct Accessible {
			/// `None`: the role cannot be read.
			role:     Option<Role>,
			editable: bool,
			states:   StateSet,
		}

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl Accessible {
			fn get_role(&self) -> atspi::zbus::fdo::Result<u32> {
				self
					.role
					.map(|role| role as u32)
					.ok_or_else(|| atspi::zbus::fdo::Error::Failed("no role".into()))
			}

			fn get_state(&self) -> Vec<u32> {
				let bits = self.states.bits();
				vec![bits as u32, (bits >> 32) as u32]
			}

			fn get_interfaces(&self) -> Vec<String> {
				let mut names = vec!["org.a11y.atspi.Accessible", "org.a11y.atspi.Text"];
				if self.editable {
					names.push("org.a11y.atspi.EditableText");
				}
				names.into_iter().map(str::to_owned).collect()
			}
		}

		/// The outcome: taken, and the field's text and caret afterward; not
		/// taken (keys may follow), or declined with a reason; or an error
		/// naming what the field reads.
		#[derive(Debug, PartialEq)]
		enum Outcome {
			Taken(&'static str, i32),
			NotTaken,
			Declined,
			Reads(&'static str),
		}

		struct Case {
			path:      &'static str,
			text:      &'static str,
			old:       &'static str,
			caret:     i32,
			selection: Option<(i32, i32)>,
			edits:     Edits,
			role:      Option<Role>,
			editable:  bool,
			states:    StateSet,
			hidden:    bool,
			toolkit:   &'static str,
			outcome:   Outcome,
			writes:    usize,
		}

		let field = |path, old, caret, outcome, writes| Case {
			path,
			text: "AB",
			old,
			caret,
			selection: None,
			edits: Edits::Applied,
			role: Some(Role::Entry),
			editable: true,
			// GTK 4 reports `Sensitive` without `Enabled`. Focused, so the
			// caret and selection count.
			states: StateSet::new(State::Editable | State::Sensitive | State::Focused),
			hidden: false,
			toolkit: "gtk",
			outcome,
			writes,
		};
		let cases = [
			field("/caret", "hello", 2, Outcome::Taken("heABllo", 4), 1),
			// Select-on-focus can be off: do not delete an unfocused entry's
			// text without evidence that its whole value is selected.
			Case {
				states: StateSet::new(State::Editable | State::Sensitive),
				..field("/unfocused_entry", "hello", 2, Outcome::Declined, 0)
			},
			// Both setting values agree for a full selection or an empty value.
			Case {
				states: StateSet::new(State::Editable | State::Sensitive),
				selection: Some((5, 0)),
				..field("/unfocused_selected", "hello", 0, Outcome::Taken("AB", 2), 2)
			},
			Case {
				states: StateSet::new(State::Editable | State::Sensitive),
				..field("/unfocused_empty", "", 0, Outcome::Taken("AB", 2), 1)
			},
			// A text view keeps its caret when focused.
			Case {
				states: StateSet::new(State::Editable | State::Sensitive | State::MultiLine),
				..field("/unfocused_text_view", "hello", 2, Outcome::Taken("heABllo", 4), 1)
			},
			// LibreOffice reports `-1` for a paragraph without the caret.
			field("/no_caret", "hello", -1, Outcome::NotTaken, 0),
			Case {
				selection: Some((6, 11)),
				..field("/selection", "hello world", 3, Outcome::Taken("hello AB", 8), 2)
			},
			// A selection made from its end backward.
			Case {
				selection: Some((11, 6)),
				..field("/backward", "hello world", 3, Outcome::Taken("hello AB", 8), 2)
			},
			Case { edits: Edits::Ignored, ..field("/gecko", "hello", 5, Outcome::NotTaken, 1) },
			// The read-back repeats the written text, which an error never quotes.
			Case {
				edits: Edits::Garbled,
				..field(
					"/garbled",
					"hello",
					5,
					Outcome::Reads(r#"now reads "hello<the written text>?""#),
					1,
				)
			},
			// The selection went, the text did not: the field changed.
			Case {
				selection: Some((6, 11)),
				edits: Edits::DeleteOnly,
				..field("/delete_only", "hello world", 3, Outcome::Reads(r#"now reads "hello ""#), 2)
			},
			// No edit interface (Chromium): nothing is tried.
			Case { editable: false, ..field("/chromium", "hello", 5, Outcome::NotTaken, 0) },
			// Qt's line edit would take an insert typing could not make.
			Case {
				states: StateSet::new(State::Editable | State::Sensitive | State::ReadOnly),
				..field("/read_only", "hello", 5, Outcome::NotTaken, 0)
			},
			Case {
				states: StateSet::new(State::Editable),
				..field("/disabled", "hello", 5, Outcome::NotTaken, 0)
			},
			Case { role: Some(Role::PasswordText), ..field("/password", "", 0, Outcome::NotTaken, 0) },
			Case { role: None, ..field("/no_role", "hello", 5, Outcome::NotTaken, 0) },
			// A hidden field takes the text; its mask shows as many characters.
			Case { hidden: true, ..field("/hidden", "", 0, Outcome::Taken("●●", 2), 1) },
			// A hidden field that already holds text hides where its caret is.
			Case { hidden: true, ..field("/hidden_text", "pw", 2, Outcome::NotTaken, 0) },
			// Qt counts offsets in UTF-16 units, GTK in characters.
			field("/astral", "😀x", 2, Outcome::NotTaken, 0),
			// Lengths are bytes in GTK 3 and UTF-16 units in Qt.
			Case { text: "é", ..field("/accented", "hello", 5, Outcome::NotTaken, 0) },
			// Return is a key that acts, not text.
			Case { text: "a\n", ..field("/newline", "hello", 5, Outcome::NotTaken, 0) },
			Case { text: "", ..field("/empty", "hello", 5, Outcome::NotTaken, 0) },
			// A Qt line edit applies the insert as `setText`, past its validator:
			// a digits-only field would hold "AB" after a reported success.
			Case { toolkit: "Qt", ..field("/qt_line_edit", "12", 2, Outcome::Declined, 0) },
			// A toolkit whose insert was never measured, or one the application
			// does not name, keeps keys: a Qt line edit read as unnamed would
			// otherwise take `setText` and report success.
			Case { toolkit: "", ..field("/unnamed_toolkit", "12", 2, Outcome::NotTaken, 0) },
			Case { toolkit: "VCL", ..field("/other_toolkit", "12", 2, Outcome::NotTaken, 0) },
			// A Qt multi-line edit inserts through a text cursor, as typing does.
			Case {
				toolkit: "Qt",
				states: StateSet::new(State::Editable | State::Enabled | State::MultiLine),
				..field("/qt_text_edit", "12", 2, Outcome::Taken("12AB", 4), 1)
			},
		];
		let fields: Vec<Shared> = cases
			.iter()
			.map(|case| {
				Arc::new(Mutex::new(Field {
					text:      case.old.to_owned(),
					caret:     case.caret,
					selection: case.selection,
					edits:     case.edits,
					writes:    0,
					hidden:    case.hidden,
				}))
			})
			.collect();
		let rt = Builder::new_current_thread().enable_all().build().unwrap();
		let results = rt.block_on(async {
			let (client, server) = tokio::net::UnixStream::pair().unwrap();
			let mut builder = ConnectionBuilder::unix_stream(server)
				.server(atspi::zbus::Guid::generate())
				.unwrap()
				.p2p();
			for (case, field) in cases.iter().zip(&fields) {
				builder = builder
					.serve_at(case.path, Text(field.clone()))
					.unwrap()
					.serve_at(case.path, Editable(field.clone()))
					.unwrap()
					.serve_at(case.path, Accessible {
						role:     case.role,
						editable: case.editable,
						states:   case.states,
					})
					.unwrap();
			}
			let client = ConnectionBuilder::unix_stream(client).p2p().build();
			let (server, client) = tokio::try_join!(builder.build(), client).unwrap();
			let mut results = Vec::new();
			for case in &cases {
				let object = ObjectRefOwned::from_static_str_unchecked(PEER, case.path);
				let name = object.name().unwrap().clone();
				let accessible = object.as_accessible_proxy(&client).await.unwrap();
				results.push(
					insert_typed_text(&client, &accessible, &name, &object, case.toolkit, case.text)
						.await,
				);
			}
			drop(server);
			results
		});
		for ((case, result), field) in cases.iter().zip(results).zip(&fields) {
			let field = field.lock().unwrap();
			assert_eq!(field.writes, case.writes, "{}: edits", case.path);
			match (&case.outcome, result) {
				(Outcome::Taken(text, caret), Ok(TextRoute::Inserted)) => {
					let shown = if field.hidden {
						"●".repeat(field.text.chars().count())
					} else {
						field.text.clone()
					};
					assert_eq!((shown.as_str(), field.caret), (*text, *caret), "{}", case.path);
				},
				(Outcome::NotTaken, Ok(TextRoute::Absent)) => {
					assert_eq!(field.text, case.old, "{}: text changed", case.path);
				},
				(Outcome::Declined, Ok(TextRoute::Declined(reason))) => {
					assert_eq!(field.text, case.old, "{}: text changed", case.path);
					assert!(!reason.is_empty(), "{}: missing decline reason", case.path);
				},
				(Outcome::Reads(text), Err(err)) if err.message.contains(text) => {},
				(outcome, result) => panic!("{}: expected {outcome:?}, got {result:?}", case.path),
			}
		}
	}

	#[test]
	fn frame_ownership_requires_unique_process_and_title() {
		let window = |id: &str, pid: u32| DesktopWindow {
			id:      id.to_owned(),
			pid:     Some(pid),
			title:   "Document".into(),
			app:     "Editor".into(),
			x:       0,
			y:       0,
			width:   100,
			height:  100,
			focused: false,
		};
		let mut windows = vec![window("1", 10), window("2", 20)];
		assert_eq!(native_candidate(&windows, 20, "Document").unwrap().id, "2");
		assert!(native_candidate(&windows, 30, "Document").is_err());
		windows.push(window("3", 20));
		assert!(native_candidate(&windows, 20, "Document").is_err());
	}

	#[test]
	fn title_match_accepts_one_chromium_profile_suffix() {
		assert_eq!(title_match("Doc - Alex", "Doc"), Some(TitleMatch::Suffixed));
		assert_eq!(title_match("Doc", "Doc"), Some(TitleMatch::Exact));
		// A bare prefix or an empty suffix is not a profile suffix.
		assert_eq!(title_match("Document", "Doc"), None);
		assert_eq!(title_match("Doc - ", "Doc"), None);
		assert_eq!(title_match("Doc", "Other"), None);
	}

	#[test]
	fn a_chromium_profile_suffixed_frame_matches_its_window() {
		let window = |id: &str, pid: u32, title: &str| DesktopWindow {
			id:      id.to_owned(),
			pid:     Some(pid),
			title:   title.into(),
			app:     "Google Chrome".into(),
			x:       0,
			y:       0,
			width:   100,
			height:  100,
			focused: false,
		};
		// Two Chrome windows of the same process; the frame's name carries
		// the profile suffix the X11 title does not.
		let windows = vec![
			window("1", 20, "Search - Google Chrome"),
			window("2", 20, "Amazon DCV - Google Chrome"),
		];
		assert_eq!(
			native_candidate(&windows, 20, "Amazon DCV - Google Chrome - Alex")
				.unwrap()
				.id,
			"2"
		);
		assert_eq!(
			native_candidate(&windows, 20, "Search - Google Chrome - Work")
				.unwrap()
				.id,
			"1"
		);
		let duplicate =
			[window("1", 20, "Search - Google Chrome"), window("2", 20, "Search - Google Chrome")];
		let err = native_candidate(&duplicate, 20, "Search - Google Chrome - Alex")
			.err()
			.expect("ambiguous suffix");
		assert!(err.message.contains("multiple native windows"));
		// An exact match still wins over a suffixed one.
		let mut windows = windows;
		windows.push(window("3", 20, "Amazon DCV - Google Chrome - Alex"));
		assert_eq!(
			native_candidate(&windows, 20, "Amazon DCV - Google Chrome - Alex")
				.unwrap()
				.id,
			"3"
		);
	}

	#[test]
	fn shell_frames_yield_focus_to_the_active_application_window() {
		let frame = |title: &str, pid: u32, focused: bool| AtSpiWindow {
			window:         DesktopWindow {
				id: format!("{title}-{pid}"),
				pid: Some(pid),
				title: title.into(),
				app: "app".into(),
				x: 0,
				y: 0,
				width: 100,
				height: 100,
				focused,
			},
			position_known: false,
		};
		let focused = |windows: &[AtSpiWindow]| -> Vec<String> {
			windows
				.iter()
				.filter(|w| w.window.focused)
				.map(|w| w.window.title.clone())
				.collect()
		};

		// Only an all-untitled tie asks which frame holds keyboard focus.
		let no_lookup = |_: &DesktopWindow| -> bool { panic!("focus lookup was not needed") };

		// GNOME: gnome-shell (the compositor, pid 1) keeps its "Main stage"
		// active.
		let mut gnome = vec![frame("Main stage", 1, true), frame("notes.txt - gedit", 7, true)];
		resolve_focus(&mut gnome, Some(1), false, no_lookup);
		assert_eq!(focused(&gnome), ["notes.txt - gedit"]);

		// KDE: plasma-keyboard's untitled frame stays active.
		let mut kde = vec![frame("", 5, true), frame("notes.txt — Kate", 8, true)];
		resolve_focus(&mut kde, None, false, no_lookup);
		assert_eq!(focused(&kde), ["notes.txt — Kate"]);

		// The GNOME overview: only the shell is active, and it keeps focus.
		let mut overview = vec![frame("Main stage", 1, true), frame("notes.txt - gedit", 7, false)];
		resolve_focus(&mut overview, Some(1), false, no_lookup);
		assert_eq!(focused(&overview), ["Main stage"]);

		// Two active application windows: none is named.
		let mut two = vec![frame("Main stage", 1, true), frame("A", 7, true), frame("B", 9, true)];
		resolve_focus(&mut two, Some(1), false, no_lookup);
		assert!(focused(&two).is_empty());

		// An untitled application window still wins over gnome-shell's frame.
		let mut untitled = vec![frame("Main stage", 1, true), frame("", 7, true)];
		resolve_focus(&mut untitled, Some(1), false, no_lookup);
		assert_eq!(focused(&untitled), [""]);

		// KDE with an untitled app beside plasma-keyboard: the frame holding
		// keyboard focus wins.
		let mut kde_untitled = vec![frame("", 5, true), frame("", 8, true)];
		resolve_focus(&mut kde_untitled, None, false, |window| window.pid == Some(8));
		let ids: Vec<&str> = kde_untitled
			.iter()
			.filter(|w| w.window.focused)
			.map(|w| w.window.id.as_str())
			.collect();
		assert_eq!(ids, ["-8"]);

		// A shell's permanent Active state cannot stand in for a skipped app.
		let mut skipped_gnome = vec![frame("Main stage", 1, true)];
		resolve_focus(&mut skipped_gnome, Some(1), true, |_| false);
		assert!(focused(&skipped_gnome).is_empty());
		let mut skipped_kde = vec![frame("", 5, true)];
		resolve_focus(&mut skipped_kde, None, true, |_| false);
		assert!(focused(&skipped_kde).is_empty());

		// Positive keyboard focus still permits the overview or an untitled app.
		let mut focused_overview = vec![frame("Main stage", 1, true)];
		resolve_focus(&mut focused_overview, Some(1), true, |_| true);
		assert_eq!(focused(&focused_overview), ["Main stage"]);
		let mut focused_untitled = vec![frame("", 8, true)];
		resolve_focus(&mut focused_untitled, None, true, |_| true);
		assert_eq!(focused(&focused_untitled), [""]);

		// A named application's Active state does not require a shell probe.
		let mut answered_app = vec![frame("notes.txt", 7, true)];
		resolve_focus(&mut answered_app, Some(1), true, no_lookup);
		assert_eq!(focused(&answered_app), ["notes.txt"]);

		// An all-untitled tie already proves keyboard focus, so do not scan
		// twice.
		let mut checked_kde = vec![frame("", 5, true), frame("", 8, true)];
		let mut probes = 0;
		resolve_focus(&mut checked_kde, None, true, |window| {
			probes += 1;
			window.pid == Some(8)
		});
		assert!(!checked_kde[0].window.focused);
		assert!(checked_kde[1].window.focused);
		assert_eq!(probes, 2);
	}

	#[test]
	fn file_dialogs_are_top_levels_only_under_the_application() {
		use atspi::zbus::{
			connection::Builder as ConnectionBuilder, interface, zvariant::OwnedObjectPath,
		};

		/// An `org.a11y.atspi.Accessible` node with its role, parent and
		/// children.
		struct Node {
			role:     Role,
			parent:   &'static str,
			children: Vec<&'static str>,
		}

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl Node {
			fn get_role(&self) -> u32 {
				self.role as u32
			}

			fn get_children(&self) -> Vec<(String, OwnedObjectPath)> {
				let object = |path: &&str| (PEER.to_owned(), OwnedObjectPath::try_from(*path).unwrap());
				self.children.iter().map(object).collect()
			}

			#[zbus(property)]
			fn parent(&self) -> (String, OwnedObjectPath) {
				(PEER.to_owned(), OwnedObjectPath::try_from(self.parent).unwrap())
			}
		}

		const PEER: &str = ":1.7";
		let rt = Builder::new_current_thread().enable_all().build().unwrap();
		let (top_levels, owners) = rt.block_on(async {
			let (client, server) = tokio::net::UnixStream::pair().unwrap();
			// A file dialog holding its own chooser widget, and a frame that
			// embeds one.
			let tree = [
				("/app", Role::Application, "/org/a11y/atspi/null", vec!["/dialog", "/frame"]),
				("/dialog", Role::FileChooser, "/app", vec!["/filler"]),
				("/filler", Role::Filler, "/dialog", vec!["/widget"]),
				("/widget", Role::FileChooser, "/filler", vec!["/open"]),
				("/open", Role::Button, "/widget", vec![]),
				("/frame", Role::Frame, "/app", vec!["/embedded"]),
				("/embedded", Role::FileChooser, "/frame", vec!["/ok"]),
				("/ok", Role::Button, "/embedded", vec![]),
			];
			let mut server = ConnectionBuilder::unix_stream(server)
				.server(atspi::zbus::Guid::generate())
				.unwrap()
				.p2p();
			for (path, role, parent, children) in tree {
				server = server
					.serve_at(path, Node { role, parent, children })
					.unwrap();
			}
			let client = ConnectionBuilder::unix_stream(client).p2p().build();
			let (server, client) = tokio::try_join!(server.build(), client).unwrap();
			let object = |path| ObjectRefOwned::from_static_str_unchecked(PEER, path);
			let path = |object: ObjectRefOwned| object.path_as_str().to_owned();
			let top_levels = AtSpiAx::frames(&client, &object("/app"), REPLY_TIMEOUT, false).await;
			let mut owners = Vec::new();
			for element in ["/open", "/dialog", "/ok"] {
				owners.push(
					AtSpiAx::top_level(&client, object(element), REPLY_TIMEOUT, false)
						.await
						.map(path)
						.ok(),
				);
			}
			drop(server);
			(top_levels.map(|items| items.into_iter().map(path).collect::<Vec<_>>()), owners)
		});
		assert_eq!(top_levels.unwrap(), vec!["/dialog".to_owned(), "/frame".to_owned()]);
		assert_eq!(owners, [Some("/dialog".into()), Some("/dialog".into()), Some("/frame".into())]);
	}

	#[test]
	fn focused_search_skips_null_child_refs() {
		use atspi::zbus::{
			connection::Builder as ConnectionBuilder, interface, zvariant::OwnedObjectPath,
		};

		/// Minimal `org.a11y.atspi.Accessible` node: a state set plus `(name,
		/// path)` children.
		struct Node {
			state:    Vec<u32>,
			children: Vec<(String, OwnedObjectPath)>,
		}

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl Node {
			#[zbus(property)]
			fn child_count(&self) -> i32 {
				self.children.len() as i32
			}

			fn get_state(&self) -> Vec<u32> {
				self.state.clone()
			}

			fn get_child_at_index(&self, index: i32) -> (String, OwnedObjectPath) {
				self.children[index as usize].clone()
			}
		}

		const PEER: &str = ":1.7";
		let path = |p: &str| OwnedObjectPath::try_from(p).unwrap();
		let focused = State::Focused as u64;
		let rt = Builder::new_current_thread().enable_all().build().unwrap();
		let found = rt.block_on(async {
			let (client, server) = tokio::net::UnixStream::pair().unwrap();
			let root = Node {
				state:    vec![0, 0],
				// Chromium frames report children that are all the AT-SPI null
				// object.
				children: vec![
					(PEER.to_owned(), path("/org/a11y/atspi/null")),
					(PEER.to_owned(), path("/focus")),
				],
			};
			let leaf =
				Node { state: vec![focused as u32, (focused >> 32) as u32], children: Vec::new() };
			let guid = atspi::zbus::Guid::generate();
			let server = ConnectionBuilder::unix_stream(server)
				.server(guid)
				.unwrap()
				.p2p()
				.serve_at("/root", root)
				.unwrap()
				.serve_at("/focus", leaf)
				.unwrap()
				.build();
			let client = ConnectionBuilder::unix_stream(client).p2p().build();
			let (server, client) = tokio::try_join!(server, client).unwrap();
			let root = ObjectRefOwned::from_static_str_unchecked(PEER, "/root");
			let found = AtSpiAx::find_focused(&client, root, 0, REPLY_TIMEOUT).await;
			drop(server);
			found
		});
		let found = found.expect("null child refs must not fail the focused search");
		assert_eq!(
			found
				.map(|object| object.path_as_str().to_owned())
				.as_deref(),
			Some("/focus")
		);
	}

	mod long_lists {
		use std::sync::{
			Arc,
			atomic::{AtomicU32, Ordering},
		};

		use atspi::zbus::{
			Connection, connection::Builder as ConnectionBuilder, fdo, interface,
			zvariant::OwnedObjectPath,
		};

		use super::*;

		const PEER: &str = ":1.7";

		/// A table that reports a million children, as Qt does for a
		/// 250,000-row `QTableView`, and counts each request for all of them.
		struct Table {
			whole_reads: Arc<AtomicU32>,
			/// The child that holds focus.
			focused_at:  i32,
			/// Whether it fails every request for one child.
			refuses:     bool,
			failed_at:   Option<i32>,
		}

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl Table {
			#[allow(clippy::unused_self, reason = "the fake table's count is fixed")]
			#[zbus(property)]
			fn child_count(&self) -> i32 {
				1_000_000
			}

			#[allow(clippy::unused_self, reason = "the fake table is never focused")]
			fn get_state(&self) -> Vec<u32> {
				vec![0, 0]
			}

			fn get_children(&self) -> fdo::Result<Vec<(String, OwnedObjectPath)>> {
				self.whole_reads.fetch_add(1, Ordering::SeqCst);
				Err(fdo::Error::LimitsExceeded("a million children".into()))
			}

			fn get_child_at_index(&self, index: i32) -> fdo::Result<(String, OwnedObjectPath)> {
				if self.refuses || self.failed_at == Some(index) {
					return Err(fdo::Error::Failed("no such child".into()));
				}
				let path = if index == self.focused_at {
					"/focus"
				} else {
					"/cell"
				};
				Ok((PEER.to_owned(), OwnedObjectPath::try_from(path).unwrap()))
			}
		}

		struct Cell {
			count_reads: Arc<AtomicU32>,
			state:       Vec<u32>,
		}

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl Cell {
			#[allow(clippy::unused_self, reason = "fake cells have no children")]
			#[zbus(property)]
			fn child_count(&self) -> i32 {
				self.count_reads.fetch_add(1, Ordering::SeqCst);
				0
			}

			fn get_state(&self) -> Vec<u32> {
				self.state.clone()
			}

			#[allow(clippy::unused_self, reason = "fake cells have no children")]
			fn get_children(&self) -> Vec<(String, OwnedObjectPath)> {
				Vec::new()
			}
		}

		/// Runs `check` against a client connected to an app serving the
		/// table at `/table`, one that answers no request for a child at
		/// `/refusing`, a plain cell at `/cell` and a focused cell at `/focus`;
		/// returns its result and how often a table was asked for all of its
		/// children.
		fn with_table<T>(check: impl AsyncFnOnce(&Connection) -> T) -> (T, u32) {
			let focused = State::Focused as u64;
			let whole_reads = Arc::new(AtomicU32::new(0));
			let rt = Builder::new_current_thread().enable_all().build().unwrap();
			let result = rt.block_on(async {
				let (client, server) = tokio::net::UnixStream::pair().unwrap();
				let table = Table {
					whole_reads: whole_reads.clone(),
					focused_at:  2,
					refuses:     false,
					failed_at:   None,
				};
				let refusing = Table {
					whole_reads: whole_reads.clone(),
					focused_at:  -1,
					refuses:     true,
					failed_at:   None,
				};
				let partial = Table {
					whole_reads: whole_reads.clone(),
					focused_at:  -1,
					refuses:     false,
					failed_at:   Some(1),
				};
				let server = ConnectionBuilder::unix_stream(server)
					.server(atspi::zbus::Guid::generate())
					.unwrap()
					.p2p()
					.serve_at("/table", table)
					.unwrap()
					.serve_at("/refusing", refusing)
					.unwrap()
					.serve_at("/cell", Cell {
						count_reads: Arc::new(AtomicU32::new(0)),
						state:       vec![0, 0],
					})
					.unwrap()
					.serve_at("/partial", partial)
					.unwrap()
					.serve_at("/focus", Cell {
						count_reads: whole_reads.clone(),
						state:       vec![focused as u32, (focused >> 32) as u32],
					})
					.unwrap()
					.build();
				let client = ConnectionBuilder::unix_stream(client).p2p().build();
				let (server, client) = tokio::try_join!(server, client).unwrap();
				let result = check(&client).await;
				drop(server);
				result
			});
			(result, whole_reads.load(Ordering::SeqCst))
		}

		/// Proxy for `path`'s accessible and its child count.
		async fn table(
			client: &Connection,
			path: &'static str,
		) -> (atspi::proxy::accessible::AccessibleProxy<'static>, u32) {
			let proxy = atspi::proxy::accessible::AccessibleProxy::builder(client)
				.destination(PEER)
				.unwrap()
				.path(path)
				.unwrap()
				.cache_properties(atspi::zbus::proxy::CacheProperties::No)
				.build()
				.await
				.unwrap();
			let count = proxy.child_count().await.unwrap() as u32;
			(proxy, count)
		}

		#[test]
		fn an_unknown_child_count_leaves_children_unread_without_asking_for_all() {
			let ((children, unread), whole_reads) = with_table(async |client| {
				let (proxy, _) = table(client, "/table").await;
				children_of(&proxy, None, 800).await.unwrap()
			});
			assert!(children.is_empty());
			assert_eq!(unread, u32::MAX);
			assert_eq!(whole_reads, 0);
		}

		#[test]
		fn a_small_stale_count_never_requests_all_children_or_exceeds_the_budget() {
			let ((children, unread), whole_reads) = with_table(async |client| {
				let (proxy, _) = table(client, "/table").await;
				children_of(&proxy, Some(4), 2).await.unwrap()
			});
			assert_eq!((children.len(), unread, whole_reads), (2, 2, 0));
		}

		#[test]
		fn a_focused_root_does_not_read_its_child_count() {
			let (found, count_reads) = with_table(async |client| {
				AtSpiAx::find_focused(
					client,
					ObjectRefOwned::from_static_str_unchecked(PEER, "/focus"),
					0,
					Duration::from_secs(1),
				)
				.await
				.unwrap()
			});
			assert!(found.is_some());
			assert_eq!(count_reads, 0);
		}

		#[test]
		fn a_failed_index_is_counted_as_unread() {
			let ((children, unread), whole_reads) = with_table(async |client| {
				let (proxy, count) = table(client, "/partial").await;
				children_of(&proxy, Some(count), 3).await.unwrap()
			});
			assert_eq!((children.len(), unread, whole_reads), (2, 999_998, 0));
		}

		#[test]
		fn a_long_list_is_read_by_index_up_to_the_limit() {
			let ((children, unread), whole_reads) = with_table(async |client| {
				let (proxy, count) = table(client, "/table").await;
				children_of(&proxy, Some(count), 6_000).await.unwrap()
			});
			assert_eq!((children.len(), unread, whole_reads), (6_000, 994_000, 0));
		}

		#[test]
		fn a_long_list_that_answers_no_child_fails_the_read() {
			let (read, whole_reads) = with_table(async |client| {
				let (proxy, count) = table(client, "/refusing").await;
				children_of(&proxy, Some(count), 800).await
			});
			assert!(read.is_err(), "{read:?}");
			assert_eq!(whole_reads, 0);
		}

		#[test]
		fn the_focused_search_finds_a_cell_of_a_long_table_without_reading_it_whole() {
			let (found, whole_reads) = with_table(async |client| {
				let table = ObjectRefOwned::from_static_str_unchecked(PEER, "/table");
				AtSpiAx::find_focused(client, table, 0, REPLY_TIMEOUT).await
			});
			let found = found.expect("the focused search must not fail");
			assert_eq!(
				(
					found
						.map(|object| object.path_as_str().to_owned())
						.as_deref(),
					whole_reads
				),
				(Some("/focus"), 0)
			);
		}
	}

	#[test]
	fn actions_match_by_machine_name_not_localized_name() {
		use atspi::zbus::{
			MessageStream, connection::Builder as ConnectionBuilder, message::Type, zvariant::Value,
		};
		use futures::StreamExt;

		/// Path, localized names (`GetActions`), machine names (`GetName`),
		/// `NActions`, role, requested action and the index it must resolve to.
		type Case = (
			&'static str,
			&'static [&'static str],
			&'static [&'static str],
			i32,
			Role,
			&'static str,
			Option<i32>,
		);
		const CASES: [Case; 7] = [
			// Firefox.
			("/firefox", &[";;"], &["press"], 1, Role::Button, "press", Some(0)),
			// A GTK app under a German locale.
			("/german", &["Klicken"], &["click"], 1, Role::Button, "press", Some(0)),
			// Chromium's checkbox and radio button, and VS Code's Toggle Panel: a
			// toggle button.
			(
				"/checkbox",
				&["", ""],
				&["uncheck", "showContextMenu"],
				2,
				Role::CheckBox,
				"press",
				Some(0),
			),
			(
				"/radio",
				&["", ""],
				&["check", "showContextMenu"],
				2,
				Role::RadioButton,
				"press",
				Some(0),
			),
			(
				"/toggle",
				&["", ""],
				&["check", "showContextMenu"],
				2,
				Role::ToggleButton,
				"press",
				Some(0),
			),
			// No activation at all is still refused.
			("/menu_only", &["Show menu"], &["showMenu"], 1, Role::Button, "press", None),
			// An app reporting a nonsense count is read only up to the cap.
			("/huge", &[], &["press"], i32::MAX, Role::Button, "press", Some(0)),
		];
		const PEER: &str = ":1.7";

		/// Rejects `GetAll` rather than emulating Qt 5's crash. A proxy that
		/// caches properties therefore cannot read `NActions`.
		async fn app(server: atspi::zbus::Connection) {
			let mut stream = MessageStream::from(&server);
			while let Some(Ok(message)) = stream.next().await {
				if message.message_type() != Type::MethodCall {
					continue;
				}
				let header = message.header();
				let path = header.path().unwrap().to_string();
				let member = header.member().unwrap().to_string();
				let Some(case) = CASES.iter().find(|case| case.0 == path) else {
					server
						.reply_error(&header, "org.freedesktop.DBus.Error.UnknownObject", &"")
						.await
						.unwrap();
					continue;
				};
				match member.as_str() {
					"Get" => {
						let (_, property): (String, String) = message.body().deserialize().unwrap();
						assert_eq!(property, "NActions");
						server.reply(&header, &Value::from(case.3)).await.unwrap();
					},
					"GetName" => {
						let index: i32 = message.body().deserialize().unwrap();
						let name = usize::try_from(index)
							.ok()
							.and_then(|index| case.2.get(index))
							.copied()
							.unwrap_or("");
						server.reply(&header, &name).await.unwrap();
					},
					"GetActions" => {
						let actions: Vec<_> = case.1.iter().map(|name| (*name, "", "")).collect();
						server.reply(&header, &actions).await.unwrap();
					},
					"GetRole" => server.reply(&header, &(case.4 as u32)).await.unwrap(),
					_ => server
						.reply_error(&header, "org.freedesktop.DBus.Error.UnknownInterface", &"")
						.await
						.unwrap(),
				}
			}
		}

		let rt = Builder::new_current_thread().enable_all().build().unwrap();
		let (results, huge) = rt.block_on(async {
			let (client, server) = tokio::net::UnixStream::pair().unwrap();
			let server = ConnectionBuilder::unix_stream(server)
				.server(atspi::zbus::Guid::generate())
				.unwrap()
				.p2p()
				.build();
			let client = ConnectionBuilder::unix_stream(client).p2p().build();
			let (server, client) = tokio::try_join!(server, client).unwrap();
			let reads = async {
				let mut results = Vec::new();
				for (path, .., requested, _) in CASES {
					let object = ObjectRefOwned::from_static_str_unchecked(PEER, path);
					let accessible = object.as_accessible_proxy(&client).await.unwrap();
					let action = AtSpiAx::action(&client, &object).await.unwrap();
					results.push(resolve_action(&action, &accessible, requested).await.ok());
				}
				let object = ObjectRefOwned::from_static_str_unchecked(PEER, "/huge");
				let action = AtSpiAx::action(&client, &object).await.unwrap();
				(results, action_names(&action, None).await.unwrap().len())
			};
			tokio::select! {
				reads = reads => reads,
				() = app(server) => unreachable!("the app stopped answering"),
			}
		});
		let expected: Vec<_> = CASES.iter().map(|case| case.6).collect();
		assert_eq!(results, expected);
		assert_eq!(huge, MAX_ACTIONS as usize);
	}

	#[test]
	fn sensitive_controls_are_enabled() {
		// GTK4 marks an enabled control only `Sensitive`.
		assert!(state_enabled(StateSet::new(State::Sensitive | State::Focusable)));
		assert!(state_enabled(StateSet::new(State::Enabled | State::Sensitive)));
		// GTK4's Back button with no history, GTK3's Save on a read-only file.
		assert!(!state_enabled(StateSet::new(State::Focusable | State::Showing)));
	}

	#[test]
	fn placement_fits_the_frame_to_its_native_window() {
		let window =
			NativeGeometry { x: 300, y: 200, width: 890, height: 550, shadow: [0; 4] };
		assert_eq!(
			placement(890, 550, &window),
			Some(Placement { x: 300, y: 200, width: 890, height: 550 })
		);
		// GTK4's window coordinates start inside the shadow it draws.
		let shadowed = NativeGeometry { width: 942, height: 604, shadow: [26, 26, 23, 31], ..window };
		assert_eq!(
			placement(890, 550, &shadowed),
			Some(Placement { x: 326, y: 223, width: 890, height: 550 })
		);
		assert_eq!(placement(400, 300, &shadowed), None);
		assert!(Placement { x: 300, y: 200, width: 890, height: 550 }.contains(300, 749));
		assert!(!Placement { x: 300, y: 200, width: 890, height: 550 }.contains(1190, 400));
	}

	const PEER: &str = ":1.7";

	type Rect = (i32, i32, i32, i32);

	const fn inside((left, top, width, height): Rect, x: i32, y: i32) -> bool {
		x >= left && y >= top && x < left + width && y < top + height
	}

	fn object_path(path: &str) -> atspi::zbus::zvariant::OwnedObjectPath {
		atspi::zbus::zvariant::OwnedObjectPath::try_from(path).unwrap()
	}

	/// A fake `org.a11y.atspi.Accessible` with its role, name and parent.
	struct Node {
		role:     Role,
		name:     &'static str,
		parent:   &'static str,
		children: Vec<&'static str>,
	}

	#[atspi::zbus::interface(name = "org.a11y.atspi.Accessible")]
	impl Node {
		fn get_children(&self) -> Vec<(String, atspi::zbus::zvariant::OwnedObjectPath)> {
			self
				.children
				.iter()
				.map(|&path| (PEER.to_owned(), object_path(path)))
				.collect()
		}

		fn get_role(&self) -> u32 {
			self.role as u32
		}

		#[allow(clippy::unused_self, reason = "every fake node has a Component")]
		fn get_interfaces(&self) -> Vec<&'static str> {
			vec!["org.a11y.atspi.Accessible", "org.a11y.atspi.Component"]
		}

		#[zbus(property)]
		fn name(&self) -> String {
			self.name.to_owned()
		}

		#[zbus(property)]
		fn parent(&self) -> (String, atspi::zbus::zvariant::OwnedObjectPath) {
			(PEER.to_owned(), object_path(self.parent))
		}
	}

	/// A fake `org.a11y.atspi.Component`. `lies` answers `Contains` true for
	/// any point, as GTK4 does; `at_point` lists, per coordinate type, where
	/// `GetAccessibleAtPoint` names which child.
	struct Extents {
		screen:   Rect,
		window:   Rect,
		lies:     bool,
		popup:    bool,
		at_point: Vec<(CoordType, Rect, &'static str)>,
	}

	impl Extents {
		/// What GTK4 reports for an element at `window`: screen `0,0`.
		fn gtk4(window: Rect) -> Self {
			let (.., width, height) = window;
			Self { screen: (0, 0, width, height), window, lies: true, popup: false, at_point: vec![] }
		}

		/// What a toolkit that reports screen positions does.
		fn placed(screen: Rect, window: Rect) -> Self {
			Self { screen, window, lies: false, popup: false, at_point: vec![] }
		}

		fn at(mut self, coords: CoordType, rect: Rect, child: &'static str) -> Self {
			self.at_point.push((coords, rect, child));
			self
		}
	}

	#[atspi::zbus::interface(name = "org.a11y.atspi.Component")]
	impl Extents {
		fn get_extents(&self, coords: u32) -> Rect {
			if coords == CoordType::Window as u32 {
				self.window
			} else {
				self.screen
			}
		}

		fn contains(&self, x: i32, y: i32, coords: u32) -> bool {
			self.lies || inside(self.get_extents(coords), x, y)
		}

		fn get_accessible_at_point(
			&self,
			x: i32,
			y: i32,
			coords: u32,
		) -> (String, atspi::zbus::zvariant::OwnedObjectPath) {
			let child = self
				.at_point
				.iter()
				.find(|(at, rect, _)| *at as u32 == coords && inside(*rect, x, y))
				.map_or("/org/a11y/atspi/null", |(.., child)| child);
			(PEER.to_owned(), object_path(child))
		}

		fn get_layer(&self) -> u32 {
			if self.popup {
				Layer::Popup as u32
			} else {
				Layer::Widget as u32
			}
		}
	}

	/// The bus daemon's process lookup, for the frames' process.
	struct Bus {
		pid: u32,
	}

	#[atspi::zbus::interface(name = "org.freedesktop.DBus")]
	impl Bus {
		#[zbus(name = "GetConnectionUnixProcessID")]
		fn pid(&self, name: String) -> u32 {
			assert_eq!(name, PEER);
			self.pid
		}
	}

	/// The display server's windows, all 890x550 and of process 7, and how
	/// many geometry reads it answered.
	struct Native(std::sync::Mutex<Vec<DesktopWindow>>, std::sync::atomic::AtomicU32);

	impl Native {
		fn new(windows: &[(&str, &str, i32, i32)]) -> Self {
			let windows = windows
				.iter()
				.map(|&(id, title, x, y)| window(id, title, x, y));
			Self(std::sync::Mutex::new(windows.collect()), std::sync::atomic::AtomicU32::new(0))
		}

		fn reads(&self) -> u32 {
			self.1.load(std::sync::atomic::Ordering::Relaxed)
		}
	}

	fn window(id: &str, title: &str, x: i32, y: i32) -> DesktopWindow {
		DesktopWindow {
			id: id.into(),
			pid: Some(7),
			title: title.into(),
			app: "app".into(),
			x,
			y,
			width: 890,
			height: 550,
			focused: false,
		}
	}

	impl NativeWindows for Native {
		fn windows(&self) -> CoreResult<Vec<DesktopWindow>> {
			Ok(self.0.lock().unwrap().clone())
		}

		fn geometry(&self, id: &str) -> Option<NativeGeometry> {
			self.1.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
			let windows = self.0.lock().unwrap();
			let window = windows.iter().find(|window| window.id == id)?;
			Some(NativeGeometry {
				x:      window.x,
				y:      window.y,
				width:  window.width,
				height: window.height,
				shadow: [0; 4],
			})
		}
	}

	/// Serves `tree` as process 7 and returns the server and a client
	/// connection to it.
	async fn serve(
		tree: Vec<(&'static str, Node, Option<Extents>)>,
	) -> (atspi::zbus::Connection, atspi::zbus::Connection) {
		use atspi::zbus::connection::Builder as ConnectionBuilder;

		let (client, server) = tokio::net::UnixStream::pair().unwrap();
		let mut server = ConnectionBuilder::unix_stream(server)
			.server(atspi::zbus::Guid::generate())
			.unwrap()
			.p2p()
			.serve_at("/org/freedesktop/DBus", Bus { pid: 7 })
			.unwrap();
		let mut children = HashMap::<_, Vec<_>>::new();
		for (path, node, _) in &tree {
			children.entry(node.parent).or_default().push(*path);
		}
		for (path, mut node, extents) in tree {
			node.children = children.remove(path).unwrap_or_default();
			server = server.serve_at(path, node).unwrap();
			if let Some(extents) = extents {
				server = server.serve_at(path, extents).unwrap();
			}
		}
		let client = ConnectionBuilder::unix_stream(client).p2p().build();
		tokio::try_join!(server.build(), client).unwrap()
	}

	fn node(role: Role, name: &'static str, parent: &'static str) -> Node {
		Node { role, name, parent, children: Vec::new() }
	}

	fn object(path: &'static str) -> ObjectRefOwned {
		ObjectRefOwned::from_static_str_unchecked(PEER, path)
	}

	async fn read_bounds(
		cache: &Mutex<&mut FrameCache>,
		client: &atspi::zbus::Connection,
		native: Option<&dyn NativeWindows>,
		path: &'static str,
	) -> Option<(f64, f64, f64, f64)> {
		let bounds = FrameCache::screen_bounds(cache, client, native, &object(path), None).await?;
		Some((bounds.x, bounds.y, bounds.width, bounds.height))
	}

	#[test]
	fn reverse_lookup_refuses_a_sibling_of_the_exact_frame() {
		let rt = Builder::new_current_thread().enable_all().build().unwrap();
		rt.block_on(async {
			let (_server, client) = serve(vec![
				("/app", node(Role::Application, "app", "/null"), None),
				("/review", node(Role::Frame, "Doc - Review", "/app"), None),
				("/doc", node(Role::Frame, "Doc", "/app"), None),
			])
			.await;
			let native = Native::new(&[("1", "Doc", 0, 0)]);
			assert_eq!(native_window(&client, &native, &object("/review")).await, None);
			assert_eq!(
				native_window(&client, &native, &object("/doc"))
					.await
					.as_deref(),
				Some("1")
			);
		});
	}

	#[test]
	fn elements_reported_at_the_screen_origin_are_placed_by_their_window() {
		let rt = Builder::new_current_thread().enable_all().build().unwrap();
		let (bounds, walk_reads) = rt.block_on(async {
			// What Files (GTK 4.14) reports, with an open popover, and a control
			// of a toolkit that reports real screen positions.
			let (server, client) = serve(vec![
				("/app", node(Role::Application, "org.gnome.Nautilus", "/null"), None),
				("/frame", node(Role::Frame, "Desktop", "/app"), Some(Extents::gtk4((0, 0, 890, 550)))),
				("/list", node(Role::List, "", "/frame"), None),
				(
					"/downloads",
					node(Role::ListItem, "Downloads", "/list"),
					Some(Extents::gtk4((6, 242, 168, 36))),
				),
				(
					"/placed",
					node(Role::Button, "Open", "/frame"),
					Some(Extents::placed((280, 75, 67, 46), (15, 3, 67, 46))),
				),
				(
					"/popover",
					node(Role::Menu, "", "/frame"),
					Some(Extents { popup: true, ..Extents::gtk4((614, 6, 250, 322)) }),
				),
				(
					"/item",
					node(Role::MenuItem, "", "/popover"),
					Some(Extents::gtk4((662, 52, 190, 32))),
				),
			])
			.await;
			let native = Native::new(&[("42", "Desktop", 300, 200)]);
			let mut cache = FrameCache::default();
			// One walk reads the frame's window once, whatever it places and
			// however many elements it asks about at a time.
			let shared = Mutex::new(&mut cache);
			let mut bounds = futures::future::join_all(
				["/downloads", "/frame", "/placed", "/item"]
					.map(|path| read_bounds(&shared, &client, Some(&native), path)),
			)
			.await;
			let walk_reads = native.reads();
			// The window was replaced by one elsewhere before the next operation.
			*native.0.lock().unwrap() = vec![window("43", "Desktop", 500, 100)];
			cache.refresh();
			bounds
				.push(read_bounds(&Mutex::new(&mut cache), &client, Some(&native), "/downloads").await);
			// Without a display server that knows (Wayland), as reported.
			bounds.push(read_bounds(&Mutex::new(&mut cache), &client, None, "/downloads").await);
			drop(server);
			(bounds, walk_reads)
		});
		assert_eq!(walk_reads, 1);
		assert_eq!(bounds, [
			Some((306.0, 442.0, 168.0, 36.0)),
			Some((300.0, 200.0, 890.0, 550.0)),
			Some((280.0, 75.0, 67.0, 46.0)),
			// GTK 4.14 measures a popover from the widget it hangs off.
			Some((0.0, 0.0, 190.0, 32.0)),
			Some((506.0, 342.0, 168.0, 36.0)),
			Some((0.0, 0.0, 168.0, 36.0)),
		]);
	}

	#[test]
	fn gtk4_frames_are_hit_tested_where_their_window_is() {
		let rt = Builder::new_current_thread().enable_all().build().unwrap();
		let (claims, found) = rt.block_on(async {
			let (server, client) = serve(vec![
				("/app", node(Role::Application, "app", "/null"), None),
				(
					"/frame",
					node(Role::Frame, "Desktop", "/app"),
					Some(Extents::gtk4((0, 0, 890, 550)).at(
						CoordType::Window,
						(6, 242, 168, 36),
						"/downloads",
					)),
				),
				(
					"/downloads",
					node(Role::ListItem, "Downloads", "/frame"),
					// GTK4 offsets the point again below the frame and names a
					// child the point is not in.
					Some(Extents::gtk4((6, 242, 168, 36)).at(
						CoordType::Window,
						(0, 0, 890, 550),
						"/stray",
					)),
				),
				(
					"/stray",
					node(Role::Label, "", "/downloads"),
					Some(Extents::gtk4((700, 500, 10, 10))),
				),
				// A GTK4 window the display server does not show (minimized).
				("/hidden", node(Role::Frame, "Hidden", "/app"), Some(Extents::gtk4((0, 0, 890, 550)))),
				// A toolkit that reports screen positions, its window at 0,0.
				(
					"/editor",
					node(Role::Frame, "Editor", "/app"),
					Some(Extents::placed((0, 0, 400, 300), (0, 0, 400, 300)).at(
						CoordType::Screen,
						(10, 10, 50, 20),
						"/open",
					)),
				),
				(
					"/open",
					node(Role::Button, "Open", "/editor"),
					Some(Extents::placed((10, 10, 50, 20), (10, 10, 50, 20))),
				),
			])
			.await;
			let windows = Native::new(&[("42", "Desktop", 300, 200)]);
			let native: Option<&dyn NativeWindows> = Some(&windows);
			let mut cache = FrameCache::default();
			let mut claims = Vec::new();
			for (path, x, y, native) in [
				("/frame", 390, 460, native),
				("/frame", 1250, 100, native),
				("/hidden", 390, 460, native),
				("/editor", 20, 15, native),
				("/editor", 500, 500, native),
				// Without a display server that knows (Wayland), as on `main`.
				("/frame", 1250, 100, None),
			] {
				claims.push(
					cache
						.claim(&client, native, &object(path), x, y)
						.await
						.unwrap(),
				);
			}
			// The hidden window is shown again: the next operation finds it.
			windows
				.0
				.lock()
				.unwrap()
				.push(window("44", "Hidden", 100, 50));
			cache.refresh();
			claims.push(
				cache
					.claim(&client, native, &object("/hidden"), 390, 460)
					.await
					.unwrap(),
			);
			let mut found = Vec::new();
			for (path, placement, x, y) in
				[("/frame", claims[0].flatten(), 390, 460), ("/editor", None, 20, 15)]
			{
				let element = AtSpiAx::descend(&client, object(path), placement, x, y, REPLY_TIMEOUT)
					.await
					.unwrap();
				found.push(element.map(|element| AtSpiAx::object(&element).path_as_str().to_owned()));
			}
			drop(server);
			(claims, found)
		});
		let placed = Placement { x: 300, y: 200, width: 890, height: 550 };
		let shown = Placement { x: 100, y: 50, width: 890, height: 550 };
		assert_eq!(claims, [
			Some(Some(placed)),
			None,
			None,
			Some(None),
			None,
			Some(None),
			Some(Some(shown)),
		]);
		assert_eq!(found, [Some("/downloads".to_owned()), Some("/open".to_owned())]);
	}

	mod unanswered {
		use std::sync::{Arc, Mutex};

		use atspi::zbus::{
			Guid, connection::Builder as ConnectionBuilder, interface, zvariant::OwnedObjectPath,
		};

		use super::*;
		use crate::desktop::control;

		const PEER: &str = ":1.7";
		/// Long enough for every call this process answers itself.
		const HUNG_CALL_TIMEOUT: Duration = Duration::from_secs(1);

		fn path(p: &str) -> OwnedObjectPath {
			OwnedObjectPath::try_from(p).unwrap()
		}

		/// The backend over a peer-to-peer connection to what `serve` serves.
		fn backend(
			reply_timeout: Duration,
			serve: impl FnOnce(ConnectionBuilder<'static>) -> ConnectionBuilder<'static>,
		) -> (AtSpiAx, Connection) {
			let rt = Builder::new_current_thread().enable_all().build().unwrap();
			let (server, connection) = rt.block_on(async {
				let (client, server) = tokio::net::UnixStream::pair().unwrap();
				let server = ConnectionBuilder::unix_stream(server)
					.server(Guid::generate())
					.unwrap()
					.p2p();
				let client = ConnectionBuilder::unix_stream(client).p2p().build();
				tokio::try_join!(serve(server).build(), client).unwrap()
			});
			(
				AtSpiAx {
					rt,
					connection,
					reply_timeout,
					native: None,
					alert_windows: false,
					frames: FrameCache::default(),
				},
				server,
			)
		}

		/// An element of an application that answers no method call, as a GTK 3
		/// app does while a dialog an accessibility action opened is up. (It
		/// has no properties: the server answers those inline, so a property
		/// that never answers would silence every other element too.)
		struct Silent {
			/// Cancelled when the first call arrives, as the host cancels a run
			/// that times out.
			cancel: Option<control::CancellationSource>,
		}

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl Silent {
			async fn get_role_name(&self) -> String {
				if let Some(cancel) = &self.cancel {
					cancel.cancel();
				}
				std::future::pending().await
			}

			async fn get_state(&self) -> Vec<u32> {
				std::future::pending().await
			}

			async fn get_children(&self) -> Vec<(String, OwnedObjectPath)> {
				std::future::pending().await
			}
		}

		struct Element {
			delay:    Duration,
			name:     &'static str,
			role:     Role,
			focused:  bool,
			children: Vec<(String, OwnedObjectPath)>,
		}

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl Element {
			#[zbus(property)]
			fn child_count(&self) -> i32 {
				self.children.len() as i32
			}

			#[zbus(property)]
			fn name(&self) -> String {
				self.name.to_owned()
			}

			async fn get_role(&self) -> u32 {
				tokio::time::sleep(self.delay).await;
				self.role as u32
			}

			async fn get_state(&self) -> Vec<u32> {
				tokio::time::sleep(self.delay).await;
				let state = if self.focused {
					State::Focused as u64
				} else {
					0
				};
				vec![state as u32, (state >> 32) as u32]
			}

			fn get_children(&self) -> Vec<(String, OwnedObjectPath)> {
				self.children.clone()
			}

			fn get_child_at_index(&self, index: i32) -> (String, OwnedObjectPath) {
				self.children[index as usize].clone()
			}
		}

		/// A frame at `(x, y)` on screen, and at the origin in window
		/// coordinates.
		struct Extents {
			x:     i32,
			y:     i32,
			delay: Duration,
		}

		#[interface(name = "org.a11y.atspi.Component")]
		impl Extents {
			async fn get_extents(&self, coord_type: u32) -> (i32, i32, i32, i32) {
				tokio::time::sleep(self.delay).await;
				if coord_type == CoordType::Window as u32 {
					(0, 0, 300, 200)
				} else {
					(self.x, self.y, 300, 200)
				}
			}
		}

		fn silent_element(
			reply_timeout: Duration,
			cancel: Option<control::CancellationSource>,
		) -> (AtSpiAx, Connection) {
			backend(reply_timeout, |server| server.serve_at("/silent", Silent { cancel }).unwrap())
		}

		#[test]
		fn a_request_the_application_never_answers_times_out() {
			let (mut ax, _server) = silent_element(HUNG_CALL_TIMEOUT, None);
			let element = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/silent"));
			assert_eq!(ax.props(&element).unwrap_err().code, ErrorCode::Timeout);
		}

		#[test]
		fn a_cancel_frees_a_request_the_application_never_answers() {
			let source = control::CancellationSource::default();
			let (mut ax, _server) = silent_element(REPLY_TIMEOUT, Some(source.clone()));
			let element = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/silent"));
			let error =
				control::with_token_for_test(&source.token(), || ax.props(&element)).unwrap_err();
			assert_eq!(error.code, ErrorCode::Cancelled);
		}

		/// The desktop answers a null parent with an empty bus name, a GTK 3
		/// element outside its application's tree with the application's own.
		#[test]
		fn an_element_with_a_null_parent_has_none() {
			struct Orphan(&'static str);

			#[interface(name = "org.a11y.atspi.Accessible")]
			impl Orphan {
				#[zbus(property)]
				fn parent(&self) -> (String, OwnedObjectPath) {
					(self.0.to_owned(), path("/org/a11y/atspi/null"))
				}
			}

			let (mut ax, _server) = backend(HUNG_CALL_TIMEOUT, |server| {
				server
					.serve_at("/desktop", Orphan(""))
					.unwrap()
					.serve_at("/widget", Orphan(PEER))
					.unwrap()
			});
			for at in ["/desktop", "/widget"] {
				let orphan = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, at));
				assert!(ax.parent(&orphan).unwrap().is_none(), "{at}");
			}
		}

		/// A window of a row with one cell, then two buttons. The cell answers
		/// for its place only once the first button was asked about, and names
		/// its action "late" if that was already so.
		fn overlapping_window(asked: &Arc<tokio::sync::Semaphore>) -> (AtSpiAx, Connection) {
			struct Node {
				role:     &'static str,
				children: &'static [&'static str],
				asked:    Option<Arc<tokio::sync::Semaphore>>,
			}

			#[interface(name = "org.a11y.atspi.Accessible")]
			impl Node {
				#[zbus(property)]
				fn child_count(&self) -> i32 {
					self.children.len() as i32
				}

				fn get_role_name(&self) -> &str {
					if let Some(asked) = &self.asked {
						asked.add_permits(1);
					}
					self.role
				}

				fn get_child_at_index(&self, index: i32) -> (String, OwnedObjectPath) {
					(PEER.to_owned(), path(self.children[index as usize]))
				}
			}

			struct Place(Arc<tokio::sync::Semaphore>);

			#[interface(name = "org.a11y.atspi.Component")]
			impl Place {
				async fn get_extents(&self, coord_type: u32) -> (i32, i32, i32, i32) {
					assert_eq!(coord_type, CoordType::Screen as u32);
					let _asked = self.0.acquire().await.unwrap();
					(10, 20, 30, 40)
				}
			}

			struct Press {
				names: [&'static str; 1],
				asked: Arc<tokio::sync::Semaphore>,
			}

			#[interface(name = "org.a11y.atspi.Action")]
			impl Press {
				#[zbus(property)]
				fn n_actions(&self) -> i32 {
					self.names.len() as i32
				}

				fn get_name(&self, index: i32) -> &str {
					if self.asked.available_permits() == 0 {
						self.names[index as usize]
					} else {
						"late"
					}
				}
			}

			backend(HUNG_CALL_TIMEOUT, |mut server| {
				for (at, role, children) in [
					("/window", "frame", &["/row", "/save", "/quit"][..]),
					("/row", "table row", &["/cell"]),
					("/cell", "table cell", &[]),
					("/save", "push button", &[]),
					("/quit", "push button", &[]),
				] {
					let asked = (role == "push button").then(|| asked.clone());
					server = server.serve_at(at, Node { role, children, asked }).unwrap();
				}
				server
					.serve_at("/cell", Place(asked.clone()))
					.unwrap()
					.serve_at("/cell", Press { names: ["press"], asked: asked.clone() })
					.unwrap()
			})
		}

		fn overlapping_root() -> crate::desktop::ax::WindowRoot {
			crate::desktop::ax::WindowRoot {
				id:      "7".to_owned(),
				app:     "Shop".to_owned(),
				state:   crate::desktop::ax::RootState::Visible { focused: true },
				element: AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/window")),
			}
		}

		/// It asks once its last question about the first is out: an application
		/// that answers in order then spends none of that element's time on the
		/// next.
		#[test]
		fn a_walk_asks_about_the_next_element_while_one_still_answers() {
			let asked = Arc::new(tokio::sync::Semaphore::new(0));
			let (mut ax, _server) = overlapping_window(&asked);
			let found = crate::desktop::ax::query(
				&mut ax,
				&mut Default::default(),
				&overlapping_root(),
				&Default::default(),
			)
			.unwrap();
			let places: Vec<_> = found.nodes.iter().map(|node| node.x).collect();
			assert_eq!(places, [None, None, Some(10.0), None, None]);
			assert_eq!(found.nodes[2].actions.as_deref(), Some(&["press".to_owned()][..]));
		}

		/// The first of two elements answers for its place after the reply limit,
		/// the second answers its first questions meanwhile.
		#[test]
		fn an_answer_about_the_next_element_does_not_extend_the_wait_for_this_one() {
			let (mut ax, _server) = backend(HUNG_CALL_TIMEOUT, |mut server| {
				for (at, delay, children) in [
					("/window", Duration::ZERO, &["/late", "/next"][..]),
					("/late", Duration::ZERO, &[]),
					("/next", HUNG_CALL_TIMEOUT * 4 / 5, &[]),
				] {
					let children = children
						.iter()
						.map(|child| (PEER.to_owned(), path(child)))
						.collect();
					let element =
						Element { delay, name: at, role: Role::Panel, focused: false, children };
					server = server.serve_at(at, element).unwrap();
				}
				let place = Extents { x: 10, y: 20, delay: HUNG_CALL_TIMEOUT * 3 / 2 };
				server.serve_at("/late", place).unwrap()
			});
			let error = crate::desktop::ax::query(
				&mut ax,
				&mut Default::default(),
				&overlapping_root(),
				&Default::default(),
			)
			.map(|found| found.visited)
			.unwrap_err();
			assert_eq!(error.code, ErrorCode::Timeout);
		}

		/// Asking about an element can hang an application, so a walk asks
		/// only about those its budget reaches.
		#[test]
		fn a_walk_never_asks_about_an_element_past_its_budget() {
			let asked = Arc::new(tokio::sync::Semaphore::new(0));
			let (mut ax, _server) = overlapping_window(&asked);
			let options =
				crate::desktop::types::AxSnapshotOptions { max_nodes: Some(4), ..Default::default() };
			let read = crate::desktop::ax::snapshot(
				&mut ax,
				&mut Default::default(),
				&overlapping_root(),
				&options,
			)
			.unwrap();
			assert!(read.truncated);
			assert_eq!(asked.available_permits(), 1);
		}

		/// AccessKit's adapter has no `GetRoleName` and leaves the localized name
		/// empty unless the app describes the element itself. `/save` answers
		/// with an empty role name instead.
		#[test]
		fn an_accesskit_element_is_found_by_its_role() {
			struct Node {
				role:      Role,
				named:     Option<&'static str>,
				described: &'static str,
				children:  &'static [&'static str],
			}

			#[interface(name = "org.a11y.atspi.Accessible")]
			impl Node {
				#[zbus(property)]
				fn child_count(&self) -> i32 {
					self.children.len() as i32
				}

				fn get_role(&self) -> u32 {
					self.role as u32
				}

				fn get_role_name(&self) -> atspi::zbus::fdo::Result<&'static str> {
					let missing = || atspi::zbus::fdo::Error::UnknownMethod(String::new());
					self.named.ok_or_else(missing)
				}

				fn get_localized_role_name(&self) -> &str {
					self.described
				}

				fn get_child_at_index(&self, index: i32) -> (String, OwnedObjectPath) {
					(PEER.to_owned(), path(self.children[index as usize]))
				}
			}

			let (mut ax, _server) = backend(HUNG_CALL_TIMEOUT, |mut server| {
				for (at, role, named, described, children) in [
					("/window", Role::Frame, None, "", &["/save", "/hue"][..]),
					("/save", Role::Button, Some(""), "", &[]),
					("/hue", Role::Extended, None, "color picker", &[]),
				] {
					server = server
						.serve_at(at, Node { role, named, described, children })
						.unwrap();
				}
				server
			});
			let mut found = |role: &str| {
				let query =
					crate::desktop::types::AxQuery { role: Some(role.to_owned()), ..Default::default() };
				crate::desktop::ax::query(&mut ax, &mut Default::default(), &overlapping_root(), &query)
					.unwrap()
					.nodes
					.len()
			};
			assert_eq!([found("window"), found("button"), found("color picker")], [1, 1, 1]);
		}

		#[test]
		fn interrupted_masked_text_write_warns_if_the_field_may_be_empty() {
			use std::sync::{Arc, Mutex};

			struct Accessible([&'static str; 2]);
			#[interface(name = "org.a11y.atspi.Accessible")]
			impl Accessible {
				fn get_interfaces(&self) -> &[&str] {
					&self.0
				}
			}

			struct Text(Arc<Mutex<String>>);
			#[interface(name = "org.a11y.atspi.Text")]
			impl Text {
				#[zbus(property)]
				fn character_count(&self) -> i32 {
					self.0.lock().unwrap().chars().count() as i32
				}

				fn get_text(&self, start_offset: i32, end_offset: i32) -> String {
					std::iter::repeat_n('●', self.0.lock().unwrap().chars().count())
						.skip(start_offset as usize)
						.take((end_offset - start_offset) as usize)
						.collect()
				}
			}

			struct Editable {
				text:    Arc<Mutex<String>>,
				count:   Mutex<usize>,
				stop_at: usize,
				cancel:  Option<control::CancellationSource>,
			}
			#[interface(name = "org.a11y.atspi.EditableText")]
			impl Editable {
				async fn set_text_contents(&self, text: String) -> bool {
					let count = {
						let mut count = self.count.lock().unwrap();
						*count += 1;
						*count
					};
					if count == self.stop_at {
						if let Some(cancel) = &self.cancel {
							cancel.cancel();
						}
						return std::future::pending().await;
					}
					*self.text.lock().unwrap() = text;
					true
				}
			}

			// Before any clear, during the clear, and during the rewrite.
			for stop_at in 1..=3 {
				for cancelled in [false, true] {
					let source = control::CancellationSource::default();
					let text = Arc::new(Mutex::new("old secret".to_owned()));
					let (mut ax, _server) = backend(HUNG_CALL_TIMEOUT, |server| {
						server
							.serve_at(
								"/password",
								Accessible(["org.a11y.atspi.EditableText", "org.a11y.atspi.Text"]),
							)
							.unwrap()
							.serve_at("/password", Text(text.clone()))
							.unwrap()
							.serve_at("/password", Editable {
								text: text.clone(),
								count: Mutex::new(0),
								stop_at,
								cancel: cancelled.then(|| source.clone()),
							})
							.unwrap()
					});
					let element =
						AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/password"));
					let error = control::with_token_for_test(&source.token(), || {
						ax.set_value(&element, "new secret")
					})
					.unwrap_err();
					assert_eq!(
						error.code,
						if cancelled {
							ErrorCode::Cancelled
						} else {
							ErrorCode::Timeout
						}
					);
					assert_eq!(
						error.message.contains("may now be empty"),
						stop_at == 3,
						"stop_at={stop_at}, cancelled={cancelled}: {error:?}"
					);
					assert!(!error.message.contains("old secret"));
					assert!(!error.message.contains("new secret"));
					if stop_at == 3 {
						assert!(text.lock().unwrap().is_empty());
					}
				}
			}
		}

		/// A desktop of two applications: one that answers nothing on bus
		/// `:1.8`, listed first, and an editor whose document frame, at
		/// `(10, 20)` on screen, has the focus when `focused`. (A peer-to-peer
		/// connection ignores the destination, so this process serves both.)
		fn desktop(focused: bool) -> (AtSpiAx, Connection) {
			desktop_with_delay(focused, Duration::ZERO)
		}

		fn desktop_with_delay(focused: bool, delay: Duration) -> (AtSpiAx, Connection) {
			backend(HUNG_CALL_TIMEOUT, |server| {
				server
					.serve_at("/org/a11y/atspi/accessible/root", Element {
						delay:    Duration::ZERO,
						name:     "main",
						role:     Role::DesktopFrame,
						focused:  false,
						children: vec![
							(":1.8".to_owned(), path("/silent")),
							(PEER.to_owned(), path("/editor")),
						],
					})
					.unwrap()
					.serve_at("/silent", Silent { cancel: None })
					.unwrap()
					.serve_at("/editor", Element {
						delay:    Duration::ZERO,
						name:     "Editor",
						role:     Role::Application,
						focused:  false,
						children: vec![(PEER.to_owned(), path("/editor/frame"))],
					})
					.unwrap()
					.serve_at("/editor/frame", Element {
						delay: Duration::ZERO,
						name: "Document",
						role: Role::Frame,
						focused,
						children: Vec::new(),
					})
					.unwrap()
					.serve_at("/editor/frame", Extents { x: 10, y: 20, delay })
					.unwrap()
			})
		}

		fn slow_tree() -> (AtSpiAx, Connection, DesktopWindow) {
			let (ax, server) = backend(HUNG_CALL_TIMEOUT, |server| {
				server
					.serve_at("/org/a11y/atspi/accessible/root", Element {
						delay:    Duration::ZERO,
						name:     "main",
						role:     Role::DesktopFrame,
						focused:  false,
						children: vec![(PEER.to_owned(), path("/editor"))],
					})
					.unwrap()
					.serve_at("/editor", Element {
						delay:    Duration::ZERO,
						name:     "Editor",
						role:     Role::Application,
						focused:  false,
						children: vec![
							(PEER.to_owned(), path("/editor/frame")),
							(PEER.to_owned(), path("/editor/other")),
						],
					})
					.unwrap()
					.serve_at("/editor/frame", Element {
						delay:    Duration::from_millis(600),
						name:     "",
						role:     Role::Frame,
						focused:  false,
						children: vec![(PEER.to_owned(), path("/editor/frame/entry"))],
					})
					.unwrap()
					.serve_at("/editor/other", Element {
						delay:    Duration::from_millis(600),
						name:     "",
						role:     Role::Frame,
						focused:  false,
						children: Vec::new(),
					})
					.unwrap()
					.serve_at("/editor/frame/entry", Element {
						delay:    Duration::from_millis(600),
						name:     "",
						role:     Role::Entry,
						focused:  true,
						children: Vec::new(),
					})
					.unwrap()
			});
			let window = DesktopWindow {
				id:      format!("atspi:{PEER}:/editor/frame"),
				title:   String::new(),
				app:     "Editor".to_owned(),
				pid:     None,
				x:       0,
				y:       0,
				width:   300,
				height:  200,
				focused: true,
			};
			(ax, server, window)
		}

		#[test]
		fn focus_scan_keeps_a_responsive_tree_past_one_reply_limit() {
			let (ax, _server, window) = slow_tree();
			assert!(ax.holds_focus(&window));
		}

		#[test]
		fn window_root_keeps_a_responsive_frame_scan_past_one_reply_limit() {
			let (mut ax, _server, window) = slow_tree();
			let root = ax.window_root(&window).unwrap();
			assert_eq!(AtSpiAx::object(&root).path_as_str(), "/editor/frame");
		}

		#[test]
		fn windows_keep_an_application_whose_replies_together_exceed_the_limit() {
			let (ax, _server) = desktop_with_delay(true, Duration::from_millis(600));
			let listed = ax.windows().unwrap();
			assert_eq!(listed.windows.len(), 1);
			assert_eq!(listed.windows[0].window.title, "Document");
			assert_eq!(listed.unanswered, [":1.8"]);
		}

		/// An element of a GTK 3 app: its role, name, parent and children.
		struct Gtk3 {
			role:     Role,
			name:     &'static str,
			parent:   &'static str,
			children: Vec<&'static str>,
		}

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl Gtk3 {
			fn get_role(&self) -> u32 {
				self.role as u32
			}

			fn get_state(&self) -> Vec<u32> {
				let dialog = self.role == Role::Alert && self.parent == "/app";
				let bits = if dialog {
					StateSet::new(State::Focused).bits()
				} else {
					0
				};
				vec![bits as u32, (bits >> 32) as u32]
			}

			fn get_children(&self) -> Vec<(String, OwnedObjectPath)> {
				self
					.children
					.iter()
					.map(|child| (PEER.to_owned(), path(child)))
					.collect()
			}

			#[allow(clippy::unused_self, reason = "every element belongs to the one app")]
			fn get_application(&self) -> (String, OwnedObjectPath) {
				(PEER.to_owned(), path("/app"))
			}

			#[zbus(property)]
			fn name(&self) -> String {
				self.name.to_owned()
			}

			#[zbus(property)]
			fn parent(&self) -> (String, OwnedObjectPath) {
				(PEER.to_owned(), path(self.parent))
			}
		}

		/// The bus daemon's process lookup: the app is process 7.
		struct Bus;

		#[interface(name = "org.freedesktop.DBus")]
		impl Bus {
			#[zbus(name = "GetConnectionUnixProcessID")]
			#[allow(clippy::unused_self, reason = "one process")]
			fn pid(&self, name: String) -> u32 {
				assert_eq!(name, PEER);
				7
			}
		}

		/// A GTK 3 app with a window titled `main`, holding a banner (an alert
		/// inside the window), and a message dialog, which accessibility names
		/// "Question" when it has no title.
		fn app_with_message_dialog(main: &'static str) -> (AtSpiAx, Connection) {
			let node = |role, name, parent, children| Gtk3 { role, name, parent, children };
			let frame = || Extents { x: 10, y: 20, delay: Duration::ZERO };
			backend(HUNG_CALL_TIMEOUT, |server| {
				server
					.serve_at("/org/freedesktop/DBus", Bus)
					.unwrap()
					.serve_at(
						"/org/a11y/atspi/accessible/root",
						node(Role::DesktopFrame, "main", "/org/a11y/atspi/null", vec!["/app"]),
					)
					.unwrap()
					.serve_at(
						"/app",
						node(Role::Application, "tdlg", "/org/a11y/atspi/null", vec!["/main", "/alert"]),
					)
					.unwrap()
					.serve_at("/main", Gtk3 {
						role:     Role::Frame,
						name:     main,
						parent:   "/app",
						children: vec!["/banner"],
					})
					.unwrap()
					.serve_at("/banner", node(Role::Alert, "Saved", "/main", vec!["/dismiss"]))
					.unwrap()
					.serve_at("/dismiss", node(Role::Button, "Dismiss", "/banner", vec![]))
					.unwrap()
					.serve_at("/main", frame())
					.unwrap()
					.serve_at("/alert", node(Role::Alert, "Question", "/app", vec!["/yes"]))
					.unwrap()
					.serve_at("/alert", frame())
					.unwrap()
					.serve_at("/yes", node(Role::Button, "Yes", "/alert", vec![]))
					.unwrap()
			})
		}

		#[test]
		fn profile_suffix_requires_mutual_ownership() {
			let (ax, _server) = app_with_message_dialog("Doc - Review");
			let doc = window("1", "Doc", 0, 0);
			let review = window("2", "Doc - Review", 0, 0);
			let mut ax = ax.with_native_windows(Box::new(Native::new(&[
				("1", "Doc", 0, 0),
				("2", "Doc - Review", 0, 0),
			])));
			assert!(ax.window_root(&doc).is_err());
			let root = ax.window_root(&review).unwrap();
			assert_eq!(ax.window_id(&root, &[doc.clone(), review]).unwrap(), "2");
			let mut ax = ax.with_native_windows(Box::new(Native::new(&[("1", "Doc", 0, 0)])));
			let root = ax.window_root(&doc).unwrap();
			assert_eq!(ax.window_id(&root, &[doc]).unwrap(), "1");
		}

		#[test]
		fn wayland_lists_a_message_dialog_and_resolves_its_button() {
			let (ax, _server) = app_with_message_dialog("TDLG");
			let mut ax = ax.with_alert_windows();
			let listed: Vec<_> = ax
				.windows()
				.unwrap()
				.windows
				.into_iter()
				.map(|entry| entry.window)
				.collect();
			let titles: Vec<_> = listed.iter().map(|window| window.title.as_str()).collect();
			assert_eq!(titles, ["TDLG", "Question"]);
			let yes = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/yes"));
			assert_eq!(ax.window_id(&yes, &listed).unwrap(), listed[1].id);
			let AxHandle::AtSpi(root) = ax.window_root(&listed[1]).unwrap() else {
				panic!("expected AT-SPI root");
			};
			assert_eq!(root.path_as_str(), "/alert");
		}

		#[test]
		fn native_windows_leave_alert_ownership_as_on_main() {
			let (mut ax, _server) = app_with_message_dialog("Main");
			let windows = [window("1", "Question", 0, 0), window("2", "tdlg.py", 0, 0)];
			// Menu operations construct the default backend without a native
			// provider.
			assert!(ax.window_root(&windows[0]).is_err());
			let yes = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/yes"));
			assert!(ax.window_id(&yes, &windows).is_err());
			let mut ax = ax.with_native_windows(Box::new(Native::new(&[
				("1", "Question", 0, 0),
				("2", "tdlg.py", 0, 0),
			])));
			let listed = ax.windows().unwrap();
			let titles: Vec<_> = listed
				.windows
				.iter()
				.map(|entry| entry.window.title.as_str())
				.collect();
			assert_eq!(titles, ["Main"]);
			let element =
				|path| AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, path));
			assert!(ax.window_id(&element("/yes"), &windows).is_err());
			assert!(ax.window_root(&windows[0]).is_err());
			let main = window("1", "Main", 0, 0);
			assert_eq!(
				ax.window_id(&element("/dismiss"), std::slice::from_ref(&main))
					.unwrap(),
				"1"
			);
			let AxHandle::AtSpi(root) = ax.window_root(&main).unwrap() else {
				panic!("expected AT-SPI root");
			};
			assert_eq!(root.path_as_str(), "/main");
		}

		#[test]
		fn windows_and_focus_leave_out_an_application_that_never_answers() {
			let (mut ax, _server) = desktop(true);
			let listed = ax.windows().unwrap();
			assert_eq!(
				listed
					.windows
					.iter()
					.map(|listed| (listed.window.app.as_str(), listed.window.title.as_str()))
					.collect::<Vec<_>>(),
				[("Editor", "Document")]
			);
			assert_eq!(listed.unanswered, [":1.8"]);
			let Some(AxHandle::AtSpi(focused)) = ax.focused_element().unwrap() else {
				panic!("the answering application's focus must be found");
			};
			assert_eq!(focused.path_as_str(), "/editor/frame");
		}

		#[test]
		fn applications_that_never_answer_cost_the_listing_one_reply_limit_together() {
			let (ax, _server) = backend(HUNG_CALL_TIMEOUT, |server| {
				server
					.serve_at("/org/a11y/atspi/accessible/root", Element {
						delay:    Duration::ZERO,
						name:     "main",
						role:     Role::DesktopFrame,
						focused:  false,
						children: (0..3)
							.map(|index| (format!(":1.{}", 8 + index), path(&format!("/silent{index}"))))
							.collect(),
					})
					.unwrap()
					.serve_at("/silent0", Silent { cancel: None })
					.unwrap()
					.serve_at("/silent1", Silent { cancel: None })
					.unwrap()
					.serve_at("/silent2", Silent { cancel: None })
					.unwrap()
			});
			let started = std::time::Instant::now();
			let listed = ax.windows().unwrap();
			assert_eq!(listed.unanswered, [":1.8", ":1.9", ":1.10"]);
			assert!(started.elapsed() < HUNG_CALL_TIMEOUT * 2, "{:?}", started.elapsed());
		}

		#[test]
		fn focus_found_nowhere_else_may_be_in_an_application_that_never_answers() {
			let (mut ax, _server) = desktop(false);
			assert_eq!(ax.focused_element().err().map(|error| error.code), Some(ErrorCode::Timeout));
		}

		#[test]
		fn a_point_an_application_that_never_answers_may_own_is_not_resolved() {
			let (mut ax, _server) = desktop(true);
			assert_eq!(
				ax.element_at(50.0, 50.0).err().map(|error| error.code),
				Some(ErrorCode::Timeout)
			);
		}

		/// A menu bar that names its parent frame and then answers no method
		/// call.
		struct SilentMenuBar {
			parent: (String, OwnedObjectPath),
		}

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl SilentMenuBar {
			#[zbus(property)]
			fn parent(&self) -> (String, OwnedObjectPath) {
				self.parent.clone()
			}

			async fn get_role(&self) -> u32 {
				std::future::pending().await
			}
		}

		#[test]
		fn a_menu_read_fails_when_the_application_stops_answering_part_way() {
			let (mut ax, _server) = backend(HUNG_CALL_TIMEOUT, |server| {
				server
					.serve_at("/org/a11y/atspi/accessible/root", Element {
						delay:    Duration::ZERO,
						name:     "main",
						role:     Role::DesktopFrame,
						focused:  false,
						children: vec![(PEER.to_owned(), path("/editor"))],
					})
					.unwrap()
					.serve_at("/editor", Element {
						delay:    Duration::ZERO,
						name:     "Editor",
						role:     Role::Application,
						focused:  false,
						children: vec![(PEER.to_owned(), path("/editor/frame"))],
					})
					.unwrap()
					.serve_at("/editor/frame", Element {
						delay:    Duration::ZERO,
						name:     "Document",
						role:     Role::Frame,
						focused:  true,
						children: vec![(PEER.to_owned(), path("/editor/frame/menubar"))],
					})
					.unwrap()
					.serve_at("/editor/frame/menubar", SilentMenuBar {
						parent: (PEER.to_owned(), path("/editor/frame")),
					})
					.unwrap()
			});
			let window = DesktopWindow {
				id:      format!("atspi:{PEER}:/editor/frame"),
				title:   "Document".into(),
				app:     "Editor".into(),
				pid:     None,
				x:       0,
				y:       0,
				width:   300,
				height:  200,
				focused: true,
			};
			assert_eq!(
				ax.menu_items(&window, &[]).err().map(|error| error.code),
				Some(ErrorCode::Timeout)
			);
		}

		/// A menu element that names its parent, as `menu_children` checks.
		struct MenuNode {
			name:     &'static str,
			role:     Role,
			parent:   &'static str,
			children: &'static [&'static str],
		}

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl MenuNode {
			#[zbus(property)]
			fn name(&self) -> String {
				self.name.to_owned()
			}

			#[zbus(property)]
			fn parent(&self) -> (String, OwnedObjectPath) {
				(PEER.to_owned(), path(self.parent))
			}

			fn get_role(&self) -> u32 {
				self.role as u32
			}

			#[allow(clippy::unused_self, reason = "every fake menu element is enabled")]
			fn get_state(&self) -> Vec<u32> {
				let state = State::Enabled as u64 | State::Sensitive as u64;
				vec![state as u32, (state >> 32) as u32]
			}

			fn get_children(&self) -> Vec<(String, OwnedObjectPath)> {
				self
					.children
					.iter()
					.map(|child| (PEER.to_owned(), path(child)))
					.collect()
			}
		}

		/// Qt 5 and 6 publish a menu bar item's menu as a `PopupMenu` child of
		/// that item, where GTK publishes a `Menu`.
		#[test]
		fn a_qt_menu_bar_item_opens_its_popup_menu() {
			let (mut ax, _server) = backend(HUNG_CALL_TIMEOUT, |server| {
				let menu = |name, role, parent, children: &'static [&'static str]| MenuNode {
					name,
					role,
					parent,
					children,
				};
				server
					.serve_at("/org/a11y/atspi/accessible/root", Element {
						delay:    Duration::ZERO,
						name:     "main",
						role:     Role::DesktopFrame,
						focused:  false,
						children: vec![(PEER.to_owned(), path("/qt"))],
					})
					.unwrap()
					.serve_at("/qt", Element {
						delay:    Duration::ZERO,
						name:     "qtapp",
						role:     Role::Application,
						focused:  false,
						children: vec![(PEER.to_owned(), path("/qt/frame"))],
					})
					.unwrap()
					.serve_at("/qt/frame", Element {
						delay:    Duration::ZERO,
						name:     "Notes",
						role:     Role::Frame,
						focused:  true,
						children: vec![(PEER.to_owned(), path("/qt/bar"))],
					})
					.unwrap()
					.serve_at("/qt/bar", menu("", Role::MenuBar, "/qt/frame", &["/qt/file"]))
					.unwrap()
					.serve_at("/qt/file", menu("File", Role::MenuItem, "/qt/bar", &["/qt/popup"]))
					.unwrap()
					.serve_at(
						"/qt/popup",
						menu("", Role::PopupMenu, "/qt/file", &["/qt/mark", "/qt/other"]),
					)
					.unwrap()
					.serve_at("/qt/mark", menu("Mark", Role::MenuItem, "/qt/popup", &[]))
					.unwrap()
					.serve_at("/qt/other", menu("Other", Role::MenuItem, "/qt/popup", &[]))
					.unwrap()
			});
			let window = DesktopWindow {
				id:      format!("atspi:{PEER}:/qt/frame"),
				title:   "Notes".into(),
				app:     "qtapp".into(),
				pid:     None,
				x:       0,
				y:       0,
				width:   300,
				height:  200,
				focused: true,
			};
			let bar = ax.menu_items(&window, &[]).unwrap();
			assert_eq!(
				bar.iter()
					.map(|item| (item.title.as_str(), item.has_submenu))
					.collect::<Vec<_>>(),
				[("File", true)]
			);
			let file = ax.menu_items(&window, &["File".to_owned()]).unwrap();
			assert_eq!(
				file
					.iter()
					.map(|item| (item.path.join(" > "), item.has_submenu))
					.collect::<Vec<_>>(),
				[("File > Mark".to_owned(), false), ("File > Other".to_owned(), false)]
			);
		}

		/// Which option of a fake combo box is chosen, and the actions performed.
		#[derive(Clone, Default)]
		struct ComboLog {
			chosen:    Arc<Mutex<Option<&'static str>>>,
			performed: Arc<Mutex<Vec<&'static str>>>,
		}

		struct ComboElement {
			name:      &'static str,
			role:      Role,
			parent:    &'static str,
			children:  &'static [&'static str],
			selection: bool,
			enabled:   bool,
			name_gate: Mutex<Option<Arc<tokio::sync::Barrier>>>,
		}

		#[interface(name = "org.a11y.atspi.Accessible")]
		impl ComboElement {
			#[zbus(property)]
			async fn name(&self) -> String {
				let gate = self.name_gate.lock().unwrap().take();
				if let Some(gate) = gate {
					gate.wait().await;
				}
				self.name.to_owned()
			}

			#[zbus(property)]
			fn parent(&self) -> (String, OwnedObjectPath) {
				(PEER.to_owned(), path(self.parent))
			}

			fn get_role(&self) -> u32 {
				self.role as u32
			}

			fn get_interfaces(&self) -> Vec<&'static str> {
				let mut interfaces = vec!["org.a11y.atspi.Accessible", "org.a11y.atspi.Action"];
				if self.selection {
					interfaces.push("org.a11y.atspi.Selection");
				}
				interfaces
			}

			fn get_state(&self) -> Vec<u32> {
				let state = if self.enabled {
					State::Enabled as u64
						| State::Sensitive as u64
						| State::Visible as u64
						| State::Showing as u64
				} else {
					0
				};
				vec![state as u32, (state >> 32) as u32]
			}

			fn get_children(&self) -> Vec<(String, OwnedObjectPath)> {
				self
					.children
					.iter()
					.map(|child| (PEER.to_owned(), path(child)))
					.collect()
			}
		}

		/// An element's actions. Performing one records `title`, and chooses it
		/// when `applies`.
		struct ComboAction {
			names:   &'static [&'static str],
			title:   &'static str,
			applies: bool,
			log:     ComboLog,
		}

		#[interface(name = "org.a11y.atspi.Action")]
		impl ComboAction {
			#[zbus(property)]
			fn n_actions(&self) -> i32 {
				self.names.len() as i32
			}

			fn get_name(&self, index: i32) -> String {
				self.names[index as usize].to_owned()
			}

			fn do_action(&self, index: i32) -> bool {
				let exists = usize::try_from(index).is_ok_and(|index| index < self.names.len());
				if exists {
					self.log.performed.lock().unwrap().push(self.title);
				}
				if exists && self.applies {
					*self.log.chosen.lock().unwrap() = Some(self.title);
				}
				exists
			}
		}

		/// The `Selection` naming the chosen option.
		struct ComboSelection {
			log: ComboLog,
		}

		#[interface(name = "org.a11y.atspi.Selection")]
		impl ComboSelection {
			#[zbus(property)]
			fn n_selected_children(&self) -> i32 {
				i32::from(self.log.chosen.lock().unwrap().is_some())
			}

			fn get_selected_child(&self, index: i32) -> (String, OwnedObjectPath) {
				let chosen = self.log.chosen.lock().unwrap().filter(|_| index == 0);
				let at = chosen.map_or_else(
					|| "/org/a11y/atspi/null".to_owned(),
					|title| format!("/combo/list/{title}"),
				);
				(PEER.to_owned(), path(&at))
			}
		}

		#[derive(Clone, Copy)]
		enum Toolkit {
			/// GTK 3: the combo box publishes the choice, options take `click`.
			Gtk,
			/// The option names wait until all their reads are in flight.
			Concurrent,
			/// Chromium: the list publishes the choice, options take `select`,
			/// and the combo box's `open` takes no keyboard grab.
			Chromium,
			/// Qt: nothing publishes the choice, options take only `Toggle`.
			Qt,
			/// GTK 3, but the app ignores the option's action.
			Ignoring,
			/// GTK 3, greyed out.
			Disabled,
		}

		/// A combo box at `/combo` with options One, Two and Three.
		fn combo_box(toolkit: Toolkit) -> (AtSpiAx, Connection, ComboLog) {
			const OPTIONS: [&str; 3] = ["One", "Two", "Three"];
			const PATHS: [&str; 3] = ["/combo/list/One", "/combo/list/Two", "/combo/list/Three"];
			struct Shape {
				combo_selection: bool,
				list_selection:  bool,
				combo_actions:   &'static [&'static str],
				names:           &'static [&'static str],
				applies:         bool,
				enabled:         bool,
			}
			let log = ComboLog::default();
			let gtk = Shape {
				combo_selection: true,
				list_selection:  false,
				combo_actions:   &["press"],
				names:           &["click"],
				applies:         true,
				enabled:         true,
			};
			let Shape { combo_selection, list_selection, combo_actions, names, applies, enabled } =
				match toolkit {
					Toolkit::Gtk | Toolkit::Concurrent => gtk,
					Toolkit::Chromium => Shape {
						combo_selection: false,
						list_selection: true,
						combo_actions: &["open", "showContextMenu"],
						names: &["select", "showContextMenu"],
						..gtk
					},
					Toolkit::Qt => Shape {
						combo_selection: false,
						combo_actions: &["Show-Menu", "Press"],
						names: &["Toggle"],
						..gtk
					},
					Toolkit::Ignoring => Shape { applies: false, ..gtk },
					Toolkit::Disabled => Shape { enabled: false, ..gtk },
				};
			let name_gate = matches!(toolkit, Toolkit::Concurrent)
				.then(|| Arc::new(tokio::sync::Barrier::new(OPTIONS.len())));
			let served = log.clone();
			let (ax, server) = backend(HUNG_CALL_TIMEOUT, move |server| {
				let mut server = server
					.serve_at("/combo", ComboElement {
						name: "Choice",
						role: Role::ComboBox,
						parent: "/frame",
						children: &["/combo/list"],
						selection: combo_selection,
						enabled,
						name_gate: Mutex::new(None),
					})
					.unwrap()
					.serve_at("/combo", ComboAction {
						names:   combo_actions,
						title:   "the combo box",
						applies: false,
						log:     served.clone(),
					})
					.unwrap()
					.serve_at("/combo/list", ComboElement {
						name:      "",
						role:      Role::Menu,
						parent:    "/combo",
						children:  &PATHS,
						selection: list_selection,
						enabled:   true,
						name_gate: Mutex::new(None),
					})
					.unwrap();
				if combo_selection {
					server = server
						.serve_at("/combo", ComboSelection { log: served.clone() })
						.unwrap();
				}
				if list_selection {
					server = server
						.serve_at("/combo/list", ComboSelection { log: served.clone() })
						.unwrap();
				}
				for (title, at) in OPTIONS.into_iter().zip(PATHS) {
					server = server
						.serve_at(at, ComboElement {
							name:      title,
							role:      Role::MenuItem,
							parent:    "/combo/list",
							children:  &[],
							selection: false,
							enabled:   true,
							name_gate: Mutex::new(name_gate.clone()),
						})
						.unwrap()
						.serve_at(at, ComboAction { names, title, applies, log: served.clone() })
						.unwrap();
				}
				server
			});
			(ax, server, log)
		}

		#[test]
		fn a_combo_box_option_is_chosen_without_opening_its_list() {
			let combo = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/combo"));
			let option =
				AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/combo/list/One"));
			let performed = |log: &ComboLog| log.performed.lock().unwrap().clone();
			let error = |result: CoreResult<()>| result.unwrap_err();
			let message = |result: CoreResult<()>| error(result).message;

			// GTK 3: setValue performs the option's own action and reads it back.
			let (mut ax, _server, log) = combo_box(Toolkit::Gtk);
			ax.set_value(&combo, "Two").unwrap();
			assert_eq!(performed(&log), ["Two"]);
			// Already chosen: nothing is performed again.
			ax.set_value(&combo, "Two").unwrap();
			assert_eq!(performed(&log), ["Two"]);
			let missing = message(ax.set_value(&combo, "Four"));
			assert!(missing.contains("Options: \"One\", \"Two\", \"Three\""), "{missing}");
			// A press would open the list: refused, the combo box's own action
			// not performed.
			let press = message(ax.perform(&combo, "press"));
			assert!(press.contains("nothing was pressed"), "{press}");
			assert!(press.contains("setValue(option)"), "{press}");
			// A menu path names one option, and only a combo box's press takes
			// one.
			let two = error(ax.perform_menu(&combo, "press", &["One".to_owned(), "Two".to_owned()]));
			assert_eq!(two.code, ErrorCode::AxFailed, "{}", two.message);
			let item = error(ax.perform_menu(&option, "press", &["One".to_owned()]));
			assert_eq!(item.code, ErrorCode::Unsupported, "{}", item.message);
			assert_eq!(performed(&log), ["Two"]);
		}

		#[test]
		fn combo_option_names_are_read_concurrently_before_choosing() {
			let combo = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/combo"));
			let (mut ax, _server, log) = combo_box(Toolkit::Concurrent);
			ax.set_value(&combo, "Two").unwrap();
			assert_eq!(*log.performed.lock().unwrap(), ["Two"]);
		}

		#[test]
		fn chromium_combo_menu_chooses_and_plain_press_still_opens() {
			let combo = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/combo"));
			let performed = |log: &ComboLog| log.performed.lock().unwrap().clone();

			// Chromium: press with a menu path chooses through the list, and a
			// plain press opens it as on main.
			let (mut ax, _server, log) = combo_box(Toolkit::Chromium);
			ax.perform_menu(&combo, "press", &["Three".to_owned()])
				.unwrap();
			ax.perform(&combo, "press").unwrap();
			assert_eq!(performed(&log), ["Three", "the combo box"]);
		}

		#[test]
		fn qt_combo_refuses_to_open_or_choose_its_hidden_list() {
			let combo = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/combo"));
			let message = |result: CoreResult<()>| result.unwrap_err().message;
			let performed = |log: &ComboLog| log.performed.lock().unwrap().clone();

			// Qt: no action chooses an option, and both of the combo box's
			// actions open the list, so nothing is performed.
			let (mut ax, _server, log) = combo_box(Toolkit::Qt);
			let qt = message(ax.set_value(&combo, "Two"));
			assert!(qt.contains("needs the user's screen"), "{qt}");
			for action in ["press", "Show-Menu"] {
				let press = message(ax.perform(&combo, action));
				assert!(press.contains("nothing was pressed"), "{action}: {press}");
			}
			assert!(performed(&log).is_empty());
		}

		#[test]
		fn a_combo_option_action_that_does_not_choose_is_reported() {
			let combo = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/combo"));
			let message = |result: CoreResult<()>| result.unwrap_err().message;
			let performed = |log: &ComboLog| log.performed.lock().unwrap().clone();

			// An app that ignores the action: the choice is not confirmed.
			let (mut ax, _server, log) = combo_box(Toolkit::Ignoring);
			let ignored = message(ax.set_value(&combo, "Two"));
			assert!(ignored.contains("now shows no option"), "{ignored}");
			assert_eq!(performed(&log), ["Two"]);
		}

		#[test]
		fn a_disabled_combo_is_left_alone() {
			let combo = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/combo"));
			let message = |result: CoreResult<()>| result.unwrap_err().message;
			let performed = |log: &ComboLog| log.performed.lock().unwrap().clone();

			// A greyed-out combo box is left alone.
			let (mut ax, _server, log) = combo_box(Toolkit::Disabled);
			let disabled = message(ax.set_value(&combo, "Two"));
			assert!(disabled.contains("disabled"), "{disabled}");
			assert!(performed(&log).is_empty());
		}

		/// A slider reporting `states`, or never answering their read (`None`).
		struct Slider(Option<u64>);
		#[allow(clippy::unused_self, reason = "every fake slider has one role and interface set")]
		#[interface(name = "org.a11y.atspi.Accessible")]
		impl Slider {
			fn get_role(&self) -> u32 {
				Role::Slider as u32
			}

			fn get_interfaces(&self) -> Vec<&'static str> {
				vec!["org.a11y.atspi.Accessible", "org.a11y.atspi.Action", "org.a11y.atspi.Value"]
			}

			async fn get_state(&self) -> Vec<u32> {
				let Some(states) = self.0 else {
					return std::future::pending().await;
				};
				vec![states as u32, (states >> 32) as u32]
			}
		}

		struct SliderValue(Arc<Mutex<f64>>);
		#[interface(name = "org.a11y.atspi.Value")]
		impl SliderValue {
			#[zbus(property)]
			fn current_value(&self) -> f64 {
				*self.0.lock().unwrap()
			}

			#[zbus(property)]
			fn set_current_value(&self, value: f64) {
				*self.0.lock().unwrap() = value;
			}
		}

		#[test]
		fn only_an_enabled_control_a_person_could_see_is_pressed_or_written() {
			const ENABLED: u64 = State::Enabled as u64 | State::Sensitive as u64;
			let slider = AxHandle::AtSpi(ObjectRefOwned::from_static_str_unchecked(PEER, "/slider"));
			for (states, refusal) in [
				(Some(State::Visible as u64 | State::Showing as u64), Some("disabled")),
				(Some(ENABLED), Some("not shown")),
				(Some(ENABLED | State::Visible as u64), None),
				(None, None),
			] {
				let log = ComboLog::default();
				let served = log.clone();
				let value = Arc::new(Mutex::new(20.0));
				let stored = value.clone();
				let (mut ax, _server) = backend(Duration::from_secs(60), move |server| {
					server
						.serve_at("/slider", Slider(states))
						.unwrap()
						.serve_at("/slider", SliderValue(stored))
						.unwrap()
						.serve_at("/slider", ComboAction {
							names:   &["click"],
							title:   "Slide",
							applies: false,
							log:     served,
						})
						.unwrap()
				});
				let pressed = ax.perform(&slider, "press");
				let wrote = ax
					.set_value(&slider, "50")
					.map(|()| value.lock().unwrap().to_string());
				let Some(reason) = refusal else {
					pressed.unwrap();
					assert_eq!(*log.performed.lock().unwrap(), ["Slide"]);
					assert_eq!(wrote.unwrap(), "50");
					continue;
				};
				let error = pressed.unwrap_err();
				assert_eq!(error.code, ErrorCode::AxFailed, "{}", error.message);
				assert!(error.message.contains(reason), "{}", error.message);
				assert!(log.performed.lock().unwrap().is_empty());
				// A hidden control's value is written; a named action goes to both.
				if reason == "disabled" {
					let refused = wrote.unwrap_err();
					assert_eq!((refused.code, refused.message), (error.code, error.message));
					assert_eq!(value.lock().unwrap().to_string(), "20");
				} else {
					assert_eq!(wrote.unwrap(), "50");
				}
				ax.perform(&slider, "click").unwrap();
				assert_eq!(*log.performed.lock().unwrap(), ["Slide"]);
			}
		}
	}

	#[test]
	fn an_element_is_read_in_two_rounds_and_only_on_its_interfaces() {
		use std::sync::Mutex;

		use atspi::zbus::{
			Message, MessageStream,
			connection::Builder as ConnectionBuilder,
			message::Type,
			zvariant::{OwnedObjectPath, Value},
		};
		use futures::StreamExt;

		/// Answers like a Qt app: a Kate text view at `/text` that also has a
		/// `Value`, a selected button at `/button`, a slider at `/slider`, and
		/// at `/legacy` and `/bare` text views that cannot list their
		/// interfaces (`/bare` with no text), with `GetAll` refused as Qt refuses
		/// it. Each call must belong to the round under way, whose calls are held
		/// until all of them have come and then answered together; each answered
		/// round's `path member` list goes to `batches`. A signal means the
		/// reader is waiting on a reply, so it fails the test if it comes between
		/// a round's calls.
		async fn qt(
			server: atspi::zbus::Connection,
			rounds: &[Vec<String>],
			batches: &Mutex<Vec<Vec<String>>>,
		) {
			let mut stream = MessageStream::from(&server);
			// After the last round, any call is outside it.
			for round in rounds.iter().chain(std::iter::once(&Vec::new())) {
				let mut batch = Vec::new();
				let mut names = Vec::new();
				while names.len() < round.len() || round.is_empty() {
					let Some(Ok(message)) = stream.next().await else {
						return;
					};
					if message.message_type() == Type::Signal {
						assert!(
							names.is_empty(),
							"the read sent {names:?} of the round {round:?}, then waited on a reply"
						);
						continue;
					}
					if message.message_type() != Type::MethodCall {
						continue;
					}
					let header = message.header();
					let mut name = format!("{} {}", header.path().unwrap(), header.member().unwrap());
					if header.member().unwrap().as_str() == "Get" {
						let (_, property): (String, String) = message.body().deserialize().unwrap();
						name = format!("{name} {property}");
					}
					assert!(
						round.contains(&name) && !names.contains(&name),
						"{name} outside the round {round:?}"
					);
					names.push(name);
					batch.push(message);
				}
				for message in batch {
					let header = message.header();
					let path = header.path().unwrap().to_string();
					let text = !matches!(path.as_str(), "/button" | "/slider");
					match header.member().unwrap().as_str() {
						"Get" => {
							let (_, property): (String, String) = message.body().deserialize().unwrap();
							let value = match property.as_str() {
								"Name" => Value::from(if text { "notes.txt" } else { "New" }),
								"Description" => Value::from(""),
								"CharacterCount" => Value::from(if path == "/bare" { 0 } else { 5 }),
								"CurrentValue" => Value::from(37.5_f64),
								"NActions" => Value::from(1),
								"ChildCount" => Value::from(1),
								_ => Value::from(0),
							};
							server.reply(&header, &value).await.unwrap();
						},
						"GetAll" => server
							.reply_error(&header, "org.freedesktop.DBus.Error.UnknownInterface", &"")
							.await
							.unwrap(),
						"GetRoleName" => {
							server
								.reply(&header, &match path.as_str() {
									"/button" => "push button",
									"/slider" => "slider",
									_ => "text",
								})
								.await
								.unwrap();
						},
						"GetState" => {
							let state = match path.as_str() {
								"/button" => State::Selected as u64,
								"/text" => State::Selectable as u64,
								_ => 0,
							};
							server
								.reply(&header, &vec![state as u32, (state >> 32) as u32])
								.await
								.unwrap();
						},
						"GetInterfaces" if path != "/legacy" && path != "/bare" => {
							let interfaces: &[&str] = match path.as_str() {
								"/button" => &["org.a11y.atspi.Accessible", "org.a11y.atspi.Action"],
								"/slider" => &["org.a11y.atspi.Accessible", "org.a11y.atspi.Value"],
								_ => &[
									"org.a11y.atspi.Accessible",
									"org.a11y.atspi.Text",
									"org.a11y.atspi.Value",
								],
							};
							server.reply(&header, &interfaces).await.unwrap();
						},
						"GetChildAtIndex" => {
							let index: i32 = message.body().deserialize().unwrap();
							assert_eq!(index, 0);
							server
								.reply(&header, &(":1.999", OwnedObjectPath::try_from("/child").unwrap()))
								.await
								.unwrap();
						},
						"GetText" => {
							let (start, end): (i32, i32) = message.body().deserialize().unwrap();
							let text: String = "hello"
								.chars()
								.skip(start as usize)
								.take((end - start) as usize)
								.collect();
							server.reply(&header, &text).await.unwrap();
						},
						"GetName" => server.reply(&header, &"press").await.unwrap(),
						_ => server
							.reply_error(&header, "org.freedesktop.DBus.Error.UnknownMethod", &"")
							.await
							.unwrap(),
					}
				}
				names.sort();
				batches.lock().unwrap().push(names);
			}
		}

		let round = |path: &str, members: &[&str]| {
			let mut names: Vec<_> = members
				.iter()
				.map(|member| format!("{path} {member}"))
				.collect();
			names.sort();
			names
		};
		let own = ["Get Name", "Get Description", "GetRoleName", "GetState", "GetInterfaces"];
		let first = |path: &str, children: &str| {
			let mut members = own.to_vec();
			members.push(children);
			round(path, &members)
		};
		let expected = [
			first("/text", "Get ChildCount"),
			round("/text", &["Get CharacterCount", "GetChildAtIndex"]),
			round("/text", &["GetText"]),
			first("/button", "Get ChildCount"),
			round("/button", &["Get NActions", "GetChildAtIndex"]),
			round("/button", &["GetName"]),
			// Without its interfaces, every one is asked.
			first("/legacy", "Get ChildCount"),
			round("/legacy", &["Get CharacterCount", "Get NActions", "GetExtents", "GetChildAtIndex"]),
			round("/legacy", &["GetText", "GetName"]),
			// Without its children, only their count is.
			first("/button", "Get ChildCount"),
			round("/button", &["Get NActions"]),
			round("/button", &["GetName"]),
			// No text and unknown interfaces: no number is asked for.
			first("/bare", "Get ChildCount"),
			round("/bare", &["Get CharacterCount", "Get NActions", "GetExtents"]),
			round("/bare", &["GetText", "GetName"]),
			// No text but a `Value`: its number, in one more round.
			first("/slider", "Get ChildCount"),
			round("/slider", &["Get CurrentValue"]),
		];
		let batches = Mutex::new(Vec::new());

		let rt = Builder::new_current_thread().enable_all().build().unwrap();
		let reads = rt.block_on(async {
			let (client, server) = tokio::net::UnixStream::pair().unwrap();
			let server = ConnectionBuilder::unix_stream(server)
				.server(atspi::zbus::Guid::generate())
				.unwrap()
				.p2p()
				.build();
			let client = ConnectionBuilder::unix_stream(client).p2p().build();
			let (server, client) = tokio::try_join!(server, client).unwrap();
			let reads = async {
				let mut frames = FrameCache::default();
				let mut reads = Vec::new();
				for (path, children) in [
					("/text", true),
					("/button", true),
					("/legacy", true),
					("/button", false),
					("/bare", false),
					("/slider", false),
				] {
					let (props, _) = AtSpiAx::read_element(
						&client,
						&tokio::sync::Mutex::new(&mut frames),
						None,
						&object(path),
						WalkBounds::Read,
						children.then_some(1),
						None,
					)
					.await
					.unwrap();
					reads.push((props.role, props.title, props.value, props.actions, props.selected));
				}
				reads
			};
			// After every poll that leaves the reads waiting, a signal follows
			// the calls that poll sent, so a read that waits for one reply
			// before asking the round's next question fails at the server
			// instead of deadlocking against the held round.
			let (waiting, mut waits) = tokio::sync::mpsc::unbounded_channel();
			let mut reads = std::pin::pin!(reads);
			let reads = std::future::poll_fn(|cx| {
				let poll = reads.as_mut().poll(cx);
				if poll.is_pending() {
					waiting.send(()).unwrap();
				}
				poll
			});
			let signal = async {
				while waits.recv().await.is_some() {
					let wait = Message::signal("/reader", "test.Reader", "Waiting")
						.unwrap()
						.build(&())
						.unwrap();
					client.send(&wait).await.unwrap();
				}
			};
			tokio::select! {
				biased;
				reads = reads => reads,
				() = signal => unreachable!("the reads stopped"),
				() = qt(server, &expected, &batches) => unreachable!("the app stopped answering"),
			}
		});
		let read = |role: &str, title: &str, value: Option<&str>, actions: &[&str], selected| {
			let actions: Vec<_> = actions.iter().map(|action| (*action).to_owned()).collect();
			(role.to_owned(), Some(title.to_owned()), value.map(str::to_owned), actions, selected)
		};
		assert_eq!(reads, [
			read("textfield", "notes.txt", Some("hello"), &[], Some(false)),
			read("button", "New", None, &["press"], Some(true)),
			read("textfield", "notes.txt", Some("hello"), &["press"], None),
			read("button", "New", None, &["press"], Some(true)),
			read("textfield", "notes.txt", None, &["press"], None),
			read("slider", "New", Some("37.5"), &[], None),
		]);
		assert_eq!(batches.into_inner().unwrap(), expected);
	}
}
