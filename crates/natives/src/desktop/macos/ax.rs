pub(super) mod drag_control;
mod enablement;
pub(crate) mod menus;
pub(super) mod open_menu;
mod placement;
mod popup;
mod selection;
pub(super) mod settle;
pub(crate) mod type_ahead;

use std::{
	collections::VecDeque,
	ffi::c_void,
	fmt,
	hash::{DefaultHasher, Hash, Hasher},
	mem,
	ops::Range,
	ptr::{self, NonNull},
	sync::LazyLock,
	time::{Duration, Instant},
};

use objc2_app_kit::NSRunningApplication;
use objc2_application_services::{
	AXCopyMultipleAttributeOptions, AXError, AXIsProcessTrusted, AXUIElement, AXValue, AXValueType,
};
use objc2_core_foundation::{
	CFArray, CFBoolean, CFDate, CFIndex, CFNull, CFNumber, CFNumberType, CFRange, CFRetained,
	CFString, CFTimeZone, CFType, CFURL, CGPoint, CGRect, CGSize, Type,
};
use objc2_foundation::ns_string;
pub(super) use selection::select_dragged;

use super::{
	super::{
		ax::{
			AxBounds, AxHandle, AxProps, AxReadAs, UNKNOWN_UNREAD_CHILDREN, WalkBounds,
			bounded_number, confirm_read_as, decimal_value, normalize_role_macos, performable_names,
			plain_decimal, real_reached, require_read_as, text_readback, truncate_chars,
		},
		backend::{AxBackend, DeliveryMode, KeyboardFocus, is_raise_action, native_action_name},
		control,
		error::{CoreResult, DesktopError, ErrorCode},
		text_range::{TextSelectRequest, Utf16Range, utf16_byte_range, utf16_slice},
		types::{AxTextSelection, DesktopWindow},
	},
	capture, date, input, permission, process,
	release_guard::{self, Presses},
	skylight,
};

const AX_TIMEOUT_SECONDS: f32 = 2.0;
/// Messaging timeout for the focus and hit-test probes made around input
/// delivery, so a hung application cannot stall the action itself.
const PROBE_TIMEOUT_SECONDS: f32 = 0.5;
/// Bounded `AXParent` ascent when an element does not expose `AXWindow`.
const MAX_ANCESTRY_DEPTH: usize = 40;
/// The action that scrolls an element into its view.
const SCROLL_TO_VISIBLE: &str = "AXScrollToVisible";
/// Bounds the search for a sheet, popover, or open menu that `AXWindows` does
/// not list, matching the snapshot walk's own node and depth budget.
const MAX_ATTACHED_SEARCH_NODES: usize = 5_000;
const MAX_ATTACHED_SEARCH_DEPTH: usize = 24;

/// The attributes read of every element a tree walk or `props` visits, all in
/// one `AXUIElementCopyMultipleAttributeValues` round trip rather than one
/// message each. Ordered so every [`NodeRead`] is a contiguous range: a walk
/// that skips bounds drops the last two, and `props` drops `AXChildren`,
/// whose count `AXUIElementGetAttributeValueCount` reads without copying the
/// array.
const NODE_ATTRIBUTES: [&str; 18] = [
	"AXChildren",
	"AXRole",
	"AXTitle",
	"AXValue",
	"AXDescription",
	"AXEnabled",
	"AXFocused",
	"AXSelected",
	"AXSubrole",
	"AXRoleDescription",
	"AXValueDescription",
	"AXHelp",
	"AXIdentifier",
	"AXURL",
	"AXPlaceholderValue",
	"AXTitleUIElement",
	"AXPosition",
	"AXSize",
];
const CHILDREN: usize = 0;
const ROLE: usize = 1;
const TITLE: usize = 2;
const VALUE: usize = 3;
const DESCRIPTION: usize = 4;
const ENABLED: usize = 5;
const FOCUSED: usize = 6;
const SELECTED: usize = 7;
const SUBROLE: usize = 8;
const ROLE_DESCRIPTION: usize = 9;
const VALUE_DESCRIPTION: usize = 10;
const HELP: usize = 11;
const IDENTIFIER: usize = 12;
const URL: usize = 13;
const PLACEHOLDER: usize = 14;
const TITLE_ELEMENT: usize = 15;
const POSITION: usize = 16;
const SIZE: usize = 17;

/// The [`NODE_ATTRIBUTES`] read only to tell an element apart in its window
/// ([`read_identity`]), to name an element by its placeholder or linked
/// label, or to show where it leads (`AXURL`). A batch that fails as a whole
/// skips them, so a hung app costs no
/// more lone reads, each with its own timeout, than the element's role,
/// labels, state and children; the element then has no identity, and an
/// element without a label of its own no name.
const IDENTITY_ONLY: Range<usize> = SUBROLE..POSITION;

/// Which slice of [`NODE_ATTRIBUTES`] one element read requests.
#[derive(Clone, Copy)]
enum NodeRead {
	Walk,
	WalkWithBounds,
	Props,
}

impl NodeRead {
	const ALL: [Self; 3] = [Self::Walk, Self::WalkWithBounds, Self::Props];

	const fn attributes(self) -> Range<usize> {
		match self {
			Self::Walk => CHILDREN..POSITION,
			Self::WalkWithBounds => CHILDREN..NODE_ATTRIBUTES.len(),
			Self::Props => ROLE..NODE_ATTRIBUTES.len(),
		}
	}
}

thread_local! {
	/// Each [`NodeRead`]'s attribute names as the `CFArray` it sends, indexed by
	/// the read and built once per session thread.
	static NODE_REQUESTS: [CFRetained<CFArray<CFString>>; 3] = NodeRead::ALL.map(|read| {
		let names: Vec<_> = NODE_ATTRIBUTES[read.attributes()]
			.iter()
			.map(|name| CFString::from_static_str(name))
			.collect();
		CFArray::from_retained_objects(&names)
	});
}

/// One element's [`NODE_ATTRIBUTES`] from a single batched read.
struct NodeValues {
	values: NodeBatch,
	/// [`NODE_ATTRIBUTES`] index of the first value.
	first:  usize,
}

enum NodeBatch {
	/// The values in request order.
	Read(CFRetained<CFArray<CFType>>),
	/// One lone read per requested attribute, in request order.
	Lone(Vec<Result<Option<CFRetained<CFType>>, AXError>>),
	/// The element is gone, so every attribute fails with this error.
	Gone(AXError),
}

impl NodeValues {
	fn read(element: &AXUIElement, read: NodeRead) -> CoreResult<Self> {
		Self::recover(
			|| Self::batch(element, read),
			read,
			|index| copy_attribute_result(element, NODE_ATTRIBUTES[index]),
		)
	}

	/// After a timed-out batch, ask for the one attribute no node can do
	/// without. An app slow on just one field still yields a usable node;
	/// one that cannot answer even the role must not cost another timeout
	/// per field and then per sibling.
	fn recover(
		batch: impl FnMut() -> Result<CFRetained<CFArray<CFType>>, AXError>,
		read: NodeRead,
		mut lone: impl FnMut(usize) -> Result<Option<CFRetained<CFType>>, AXError>,
	) -> CoreResult<Self> {
		let batch = retry_busy_read(batch);
		if !matches!(batch, Err(AXError::CannotComplete)) {
			return Ok(Self::from_batch(batch, read.attributes(), lone));
		}
		control::check()?;
		let mut role = match lone(ROLE) {
			Err(AXError::CannotComplete) => {
				return Err(DesktopError::timeout(
					"the application did not answer the accessibility read or the AXRole probe",
				));
			},
			Err(error) => return Err(ax_error(error, "copying AXRole failed")),
			Ok(value) => value,
		};
		control::check()?;
		Ok(Self::from_batch(batch, read.attributes(), |index| {
			if index == ROLE {
				Ok(role.take())
			} else {
				lone(index)
			}
		}))
	}

	/// `read`'s attributes from `element` in one batched read.
	fn batch(element: &AXUIElement, read: NodeRead) -> Result<CFRetained<CFArray<CFType>>, AXError> {
		let mut output: *const CFArray = ptr::null();
		let error = NODE_REQUESTS.with(|requests| {
			// SAFETY: The request is a CFArray of CFString attribute names and
			// `output` is writable; a successful call stores a +1 CFArray there.
			unsafe {
				element.copy_multiple_attribute_values(
					requests[read as usize].as_opaque(),
					AXCopyMultipleAttributeOptions::empty(),
					NonNull::from(&mut output),
				)
			}
		});
		if error == AXError::Success {
			NonNull::new(output.cast_mut())
				.ok_or(AXError::Failure)
				.map(|pointer| {
					// SAFETY: The successful copy returned this array at +1; its
					// entries are attribute values or AXError-typed AXValues.
					let array: CFRetained<CFArray> = unsafe { CFRetained::from_raw(pointer) };
					// SAFETY: Every entry is a CF object.
					unsafe { CFRetained::cast_unchecked::<CFArray<CFType>>(array) }
				})
		} else {
			Err(error)
		}
	}

	/// The batch's values, or `lone` reads of each attribute outside
	/// [`IDENTITY_ONLY`] when the batch failed as a whole for a live element:
	/// a messaging timeout gives the batch one deadline for every attribute,
	/// and one slow attribute must not lose the element's role and children.
	fn from_batch(
		batch: Result<CFRetained<CFArray<CFType>>, AXError>,
		attributes: Range<usize>,
		mut lone: impl FnMut(usize) -> Result<Option<CFRetained<CFType>>, AXError>,
	) -> Self {
		let first = attributes.start;
		let values = match batch {
			Ok(values) => NodeBatch::Read(values),
			Err(error) if error == AXError::InvalidUIElement => NodeBatch::Gone(error),
			Err(_) => NodeBatch::Lone(
				attributes
					.map(|index| {
						if IDENTITY_ONLY.contains(&index) {
							Err(AXError::CannotComplete)
						} else {
							lone(index)
						}
					})
					.collect(),
			),
		};
		Self { values, first }
	}

	/// `NODE_ATTRIBUTES[index]` as a lone `AXUIElementCopyAttributeValue`
	/// reports it: the attribute's error, or `None` when it has no value.
	fn get(&self, index: usize) -> Result<Option<CFRetained<CFType>>, AXError> {
		let offset = index.checked_sub(self.first);
		let values = match &self.values {
			NodeBatch::Read(values) => values,
			NodeBatch::Lone(values) => {
				return offset
					.and_then(|offset| values.get(offset))
					.cloned()
					.unwrap_or(Err(AXError::Failure));
			},
			NodeBatch::Gone(error) => return Err(*error),
		};
		let value = offset
			.and_then(|offset| values.get(offset))
			.ok_or(AXError::Failure)?;
		if value.downcast_ref::<CFNull>().is_some() {
			return Ok(None);
		}
		if let Some(ax_value) = value.downcast_ref::<AXValue>()
			// SAFETY: Reading the type of a live AXValue has no preconditions.
			&& unsafe { ax_value.r#type() } == AXValueType::AXError
		{
			let mut error = AXError::Failure;
			// SAFETY: An AXError-typed AXValue holds exactly one AXError, which
			// `error` has room for.
			unsafe { ax_value.value(AXValueType::AXError, NonNull::from(&mut error).cast()) };
			return Err(error);
		}
		Ok(Some(value))
	}
}

type GetWindowIdFn = unsafe extern "C" fn(&AXUIElement, *mut u32) -> AXError;

static GET_WINDOW_ID: LazyLock<Option<GetWindowIdFn>> = LazyLock::new(|| {
	// SAFETY: The symbol name is a static NUL-terminated string for process-wide
	// lookup.
	let symbol = unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"_AXUIElementGetWindow".as_ptr()) };
	if symbol.is_null() {
		None
	} else {
		// SAFETY: `_AXUIElementGetWindow` has the exact AXUIElementRef,
		// CGWindowID* -> AXError ABI above.
		Some(unsafe { mem::transmute::<*mut c_void, GetWindowIdFn>(symbol) })
	}
});

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
	fn AXUIElementCreateApplication(pid: libc::pid_t) -> *mut AXUIElement;
}

pub(super) fn is_trusted() -> bool {
	// SAFETY: This non-prompting TCC query takes no arguments and only reads
	// current trust state.
	unsafe { AXIsProcessTrusted() }
}

#[derive(Default)]
pub(super) struct MacAx;

impl MacAx {
	pub(super) const fn new() -> Self {
		Self
	}

	pub(super) fn raise(&mut self, window: &DesktopWindow) -> CoreResult<()> {
		let root = Self::window_element(window)?;
		self.perform(&root, "AXRaise")
	}

	/// `window`'s element for an operation on the window itself, such as
	/// raising it or reading its menus: unlike
	/// [`AxBackend::window_root`], it never waits for web content, so the
	/// session's first read of the app still does.
	pub(super) fn window_element(window: &DesktopWindow) -> CoreResult<AxHandle> {
		let (_, _, element) = window_parts(window)?;
		set_timeout(&element)?;
		Ok(AxHandle::Mac(element))
	}
}

/// One accessibility top-level window of an application, mapped to its
/// `WindowServer` id.
pub(super) struct AxWindowRecord {
	/// `None` when `_AXUIElementGetWindow` cannot map the entry, as for
	/// Finder's desktop, which `AXWindows` lists as an `AXScrollArea`.
	pub(super) id:        Option<u32>,
	/// `AXMinimized`; `None` when the attribute could not be read.
	pub(super) minimized: Option<bool>,
}

/// The owner of the hit-testable surface at a global point.
pub(super) struct PointOwner {
	pub(super) pid:    libc::pid_t,
	/// `WindowServer` id of the surface's top-level window, when AX exposes it.
	pub(super) window: Option<u32>,
}

/// Whether AX identifies this as a document window, rather than a dialog.
/// `None` when AX cannot read the application, window, or subrole.
pub(in crate::desktop) fn is_standard_window(window: &DesktopWindow) -> Option<bool> {
	let app = window
		.pid
		.and_then(|pid| libc::pid_t::try_from(pid).ok())
		.and_then(probe_application)?;
	let element = find_window(&app, window).ok()?;
	standard_window_subrole(&element)
}

fn standard_window_subrole(element: &AXUIElement) -> Option<bool> {
	copy_string(element, "AXSubrole").map(|subrole| subrole == "AXStandardWindow")
}

/// `WindowServer` id of `pid`'s `AXFocusedWindow`.
pub(super) fn focused_window_id(pid: libc::pid_t) -> Option<u32> {
	let app = probe_application(pid)?;
	let window = copy_element(&app, "AXFocusedWindow")?;
	window_id(&window)
}

/// `WindowServer` id of `pid`'s `AXFocusedWindow` when it is a sheet
/// (`AXSheet`), such as an Open panel or Go to Folder on a document window;
/// `None` for any other window.
pub(super) fn focused_sheet_id(pid: libc::pid_t) -> Option<u32> {
	let app = probe_application(pid)?;
	let window = copy_element(&app, "AXFocusedWindow")?;
	if copy_string(&window, "AXRole").as_deref() != Some("AXSheet") {
		return None;
	}
	window_id(&window)
}

/// An application's `AXFocusedWindow`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) enum FocusedWindow {
	/// The application reports none.
	#[default]
	Unreported,
	/// `_AXUIElementGetWindow` cannot map the window it reports.
	Unmapped,
	/// The read failed, such as an application that did not answer in time,
	/// so nothing is known about its focused window.
	Unreadable,
	Id(u32),
}

/// Where an application sends keystrokes: its focused window and the element
/// holding keyboard focus.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(super) struct KeyFocus {
	pub(super) window:         FocusedWindow,
	/// The window holding `AXFocusedUIElement`: the first id
	/// `_AXUIElementGetWindow` maps on the element or its nearest ancestor, so
	/// a field in a sheet maps to the sheet, not to the window it is attached
	/// to.
	pub(super) element_window: Option<u32>,
	/// Whether that id is the focused element's own, not an ancestor's. The
	/// fields of an Open panel's Go to Folder sheet map to no window: another
	/// process draws them.
	pub(super) element_mapped: bool,
}

/// Where keystrokes posted for window `wid` would go now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum KeyDestination {
	/// Into `wid`, posted to this process.
	Target(libc::pid_t),
	/// Into another window the application reports as focused; `None` when
	/// that window cannot be mapped to an id.
	Other(Option<u32>),
	/// The application reports no focused window, and its focused element is
	/// not in `wid` or in a window attached to it.
	Unreported,
}

impl KeyFocus {
	/// Where keystrokes for window `wid` of process `pid` would go.
	///
	/// The focused window decides when the application reports one; a sheet
	/// or panel it reports is another window, even when attached to `wid`.
	/// When it reports `wid`'s parent while the focused element is in `wid`,
	/// as Reminders does for a field in its details popover, keys reach `wid`.
	/// When it reports none, as Finder does while its inline rename field (an
	/// overlay window of its own) has focus, the focused element's window
	/// decides: `wid` itself, or a window `parent_of` says is attached to it.
	pub(super) fn destination(
		&self,
		pid: libc::pid_t,
		wid: u32,
		parent_of: impl Fn(u32) -> Option<u32>,
	) -> KeyDestination {
		match self.window {
			FocusedWindow::Id(id) if id == wid => KeyDestination::Target(pid),
			FocusedWindow::Id(_) if self.holds_overlay_focus(wid, &parent_of) => {
				KeyDestination::Target(pid)
			},
			FocusedWindow::Id(id) => KeyDestination::Other(Some(id)),
			FocusedWindow::Unmapped | FocusedWindow::Unreadable => KeyDestination::Other(None),
			FocusedWindow::Unreported => match self.element_window {
				Some(id) if [Some(id), parent_of(id)].contains(&Some(wid)) => {
					KeyDestination::Target(pid)
				},
				_ => KeyDestination::Unreported,
			},
		}
	}

	/// Whether `wid` is an overlay attached to the reported focused window
	/// and the focused element is in it, such as a field in a popover.
	fn holds_overlay_focus(&self, wid: u32, parent_of: impl Fn(u32) -> Option<u32>) -> bool {
		let FocusedWindow::Id(focused) = self.window else {
			return false;
		};
		focused != wid && self.element_window == Some(wid) && parent_of(wid) == Some(focused)
	}

	/// Whether text inserted into the focused element lands in `wid`: the
	/// element is in `wid`, or keys for `wid` would reach it.
	pub(super) fn holds_text_for(
		&self,
		pid: libc::pid_t,
		wid: u32,
		parent_of: impl Fn(u32) -> Option<u32>,
	) -> bool {
		self.element_window == Some(wid)
			|| matches!(self.destination(pid, wid, parent_of), KeyDestination::Target(_))
	}

	/// Whether keyboard focus sits in an overlay window, such as Finder's
	/// inline rename field or a popover: one attached to `wid` while the
	/// application reports `wid`, or nothing, as its focused window, or `wid`
	/// itself while it reports the window `wid` is attached to, or nothing.
	pub(super) fn in_overlay_of(&self, wid: u32, parent_of: impl Fn(u32) -> Option<u32>) -> bool {
		if self.holds_overlay_focus(wid, &parent_of) {
			return true;
		}
		if self.window == FocusedWindow::Unreported && self.element_window == Some(wid) {
			return parent_of(wid).is_some();
		}
		let reported = match self.window {
			FocusedWindow::Unreported => true,
			FocusedWindow::Id(id) => id == wid,
			FocusedWindow::Unmapped | FocusedWindow::Unreadable => false,
		};
		let overlay = self.element_window.filter(|&id| id != wid);
		reported && overlay.is_some_and(|id| parent_of(id) == Some(wid))
	}

	/// Whether the focused element itself maps to window `wid`, which proves
	/// that `wid`'s own process holds the focus there.
	pub(super) fn element_maps_to(&self, wid: u32) -> bool {
		self.element_mapped && self.element_window == Some(wid)
	}
}

/// Reads where `pid` sends keystrokes; every part it cannot read is `None`,
/// and a focused window that cannot be read is [`FocusedWindow::Unreadable`].
pub(super) fn key_focus(pid: libc::pid_t) -> KeyFocus {
	let Some(app) = probe_application(pid) else {
		return KeyFocus { window: FocusedWindow::Unreadable, ..KeyFocus::default() };
	};
	read_key_focus(&app).0
}

fn read_focused_window(app: &AXUIElement) -> FocusedWindow {
	let read = copy_attribute_result(app, "AXFocusedWindow")
		.map(|window| window.and_then(|window| window.downcast::<AXUIElement>().ok()));
	focused_window(read, |window| window_id(window))
}

/// An `AXFocusedWindow` `read`, its element mapped through `id_of`. Only an
/// answer that there is no value says the application has no focused
/// window; any other failure leaves it unknown.
fn focused_window<E>(
	read: Result<Option<E>, AXError>,
	id_of: impl FnOnce(&E) -> Option<u32>,
) -> FocusedWindow {
	match read {
		Ok(Some(window)) => id_of(&window).map_or(FocusedWindow::Unmapped, FocusedWindow::Id),
		Ok(None) | Err(AXError::NoValue | AXError::AttributeUnsupported) => FocusedWindow::Unreported,
		Err(_) => FocusedWindow::Unreadable,
	}
}

fn read_key_focus(app: &AXUIElement) -> (KeyFocus, Option<CFRetained<AXUIElement>>) {
	let window = read_focused_window(app);
	let element = copy_element(app, "AXFocusedUIElement");
	let (element_window, element_mapped) = element
		.as_deref()
		.and_then(innermost_window_id)
		.map_or((None, false), |(id, own)| (Some(id), own));
	(KeyFocus { window, element_window, element_mapped }, element)
}

/// The first window id `_AXUIElementGetWindow` maps on `element` or, through
/// a bounded `AXParent` ascent, its nearest ancestor, and whether it is the
/// element's own.
pub(super) fn innermost_window_id(element: &AXUIElement) -> Option<(u32, bool)> {
	let mut current = element.retain();
	for depth in 0..MAX_ANCESTRY_DEPTH {
		if let Some(id) = window_id(&current) {
			return Some((id, depth == 0));
		}
		current = copy_element(&current, "AXParent")?;
	}
	None
}

/// Which process draws a window's content.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WindowContent {
	/// The window's own process, or nothing shows another one.
	Own,
	/// Another process: the window is a remote view of `window`, a window of
	/// process `pid` that `WindowServer` keeps off its window list. System
	/// Open and Save panels, and the sheets they open, are drawn this way by
	/// `openAndSavePanelService`.
	Remote { pid: libc::pid_t, window: u32 },
}

/// Who draws window `wid` of process `pid`, from the window ids its
/// accessibility children map to (`None` for a child that maps to none) and
/// `owner_of`, which reads a window's `WindowServer` owner.
///
/// A remote view's elements report the host's pid, but `_AXUIElementGetWindow`
/// maps them to the drawing process's own window. The content counts as
/// remote only while no child maps to a window of `pid`, so a window that
/// embeds a remote view among controls of its own stays the host's.
fn content_owner(
	pid: libc::pid_t,
	wid: u32,
	children: impl IntoIterator<Item = Option<u32>>,
	owner_of: impl Fn(u32) -> Option<libc::pid_t>,
) -> WindowContent {
	let mut remote = None;
	for id in children.into_iter().flatten() {
		if id == wid {
			return WindowContent::Own;
		}
		if matches!(remote, Some(WindowContent::Remote { window, .. }) if window == id) {
			continue;
		}
		match owner_of(id) {
			Some(owner) if owner != pid => {
				remote.get_or_insert(WindowContent::Remote { pid: owner, window: id });
			},
			_ => return WindowContent::Own,
		}
	}
	remote.unwrap_or(WindowContent::Own)
}

/// Who draws `window` of process `pid`, read from its accessibility window
/// whether or not it is the focused one, so that a system panel behind
/// another window of its application still shows its drawing process;
/// [`WindowContent::Own`] when that window cannot be found or read.
pub(super) fn window_content(pid: libc::pid_t, window: &DesktopWindow) -> WindowContent {
	let (Ok(wid), Some(app)) = (window.id.parse::<u32>(), probe_application(pid)) else {
		return WindowContent::Own;
	};
	let focused = copy_element(&app, "AXFocusedWindow");
	let Some(element) =
		target_window(wid, focused, |focused| window_id(focused), || find_window(&app, window).ok())
	else {
		return WindowContent::Own;
	};
	let children = copy_elements_optional(&element, "AXChildren").unwrap_or_default();
	content_owner(
		pid,
		wid,
		children.iter().map(|child| window_id(child)),
		skylight::window_owner_pid,
	)
}

/// Window `wid`'s accessibility element: the application's `focused` window
/// when that is `wid`, which spares the search through its windows and
/// sheets, else what `find` finds.
fn target_window<E>(
	wid: u32,
	focused: Option<E>,
	id_of: impl Fn(&E) -> Option<u32>,
	find: impl FnOnce() -> Option<E>,
) -> Option<E> {
	focused
		.filter(|focused| id_of(focused) == Some(wid))
		.or_else(find)
}

/// How an error names a window: its id, title and, for anything but a
/// standard window, its AX subrole or role (`AXDialog`, `AXSheet`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct WindowLabel {
	pub(super) id:    Option<u32>,
	pub(super) title: Option<String>,
	pub(super) kind:  Option<String>,
}

/// `pid`'s `AXFocusedWindow`, labelled for an error message.
pub(super) fn focused_window_label(pid: libc::pid_t) -> Option<WindowLabel> {
	let app = probe_application(pid)?;
	let window = copy_element(&app, "AXFocusedWindow")?;
	let kind = copy_string(&window, "AXSubrole")
		.filter(|subrole| subrole != "AXStandardWindow")
		.or_else(|| copy_string(&window, "AXRole").filter(|role| role != "AXWindow"));
	Some(WindowLabel {
		id: window_id(&window),
		title: nonempty(copy_string(&window, "AXTitle")),
		kind,
	})
}

/// The window that should regain key status when `pid` is handed keyboard
/// focus back: its focused window, else its main window.
pub(super) fn key_window_id(pid: libc::pid_t) -> Option<u32> {
	let app = probe_application(pid)?;
	["AXFocusedWindow", "AXMainWindow"]
		.into_iter()
		.find_map(|attribute| {
			let window = copy_element(&app, attribute)?;
			window_id(&window)
		})
}

/// The key window and outside-window focus from one application probe and
/// one `AXFocusedWindow` read. The main window still takes precedence over
/// an unmapped focused element, as it does in [`key_window_id`].
pub(super) fn restoration_window(pid: libc::pid_t) -> (Option<u32>, bool) {
	let Some(app) = probe_application(pid) else {
		return (None, false);
	};
	let focused = copy_element(&app, "AXFocusedWindow");
	let key = focused
		.as_ref()
		.and_then(|window| window_id(window))
		.or_else(|| copy_element(&app, "AXMainWindow").and_then(|window| window_id(&window)));
	if key.is_some() || GET_WINDOW_ID.is_none() {
		return (key, false);
	}
	let finder = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
		.and_then(|app| app.bundleIdentifier())
		.is_some_and(|bundle| bundle.isEqualToString(ns_string!("com.apple.finder")));
	let outside = focused.as_ref().is_some_and(|focused| {
		is_outside_windows(finder, false, copy_string(focused, "AXRole").as_deref())
	});
	(key, outside)
}

/// [`restoration_window`]'s desktop decision: a generic scroll area in any
/// other app proves nothing, even when its window id cannot be mapped.
fn is_outside_windows(finder: bool, mapped: bool, role: Option<&str>) -> bool {
	finder && !mapped && role == Some("AXScrollArea")
}

/// `AXFrontmost` as `pid`'s application reports it. `AppKit` answers from the
/// application's own active state, which an `AppKit`-defined activation event
/// sets while `WindowServer`'s front process stays the user's app.
pub(super) fn reports_active(pid: libc::pid_t) -> Option<bool> {
	let app = probe_application(pid)?;
	copy_bool(&app, "AXFrontmost")
}

/// Whether `pid` stopped answering: an accessibility request got no reply
/// within `timeout` seconds while the process still exists. Other AX errors,
/// such as missing trust, prove nothing about the application and do not count.
pub(super) fn stopped_answering(pid: libc::pid_t, timeout: f32) -> bool {
	let Ok(app) = create_application(pid) else {
		return false;
	};
	// SAFETY: The retained application element is valid for the timeout update.
	let _ = unsafe { app.set_messaging_timeout(timeout) };
	matches!(copy_attribute_result(&app, "AXFocusedWindow"), Err(AXError::CannotComplete))
		// SAFETY: Signal 0 only checks that the process exists.
		&& unsafe { libc::kill(pid, 0) } == 0
}

/// The application's `AXWindows`, mapped through `_AXUIElementGetWindow`.
///
/// Unlike `WindowServer`'s window list, this omits the extra layer-0
/// compositor surfaces Chromium, Electron, and `WebKit` hosts create per
/// native window, which can never independently become the key window.
/// `None` when the window-id SPI or the application's accessibility tree is
/// unavailable, so nothing can be proven about the process's windows.
pub(super) fn window_records(pid: libc::pid_t) -> Option<Vec<AxWindowRecord>> {
	(*GET_WINDOW_ID)?;
	let app = probe_application(pid)?;
	// As on every window lookup, the role query switches on Chromium's web
	// accessibility; only the first content read waits for it.
	enablement::activate(&app);
	let windows = copy_elements_optional(&app, "AXWindows")?;
	Some(window_records_of(&windows))
}

/// An entry `_AXUIElementGetWindow` cannot map is still a possible keyboard
/// destination, so it stays as a record with no id: dropping it would turn an
/// incomplete AX tree into false proof of exclusivity.
fn window_records_of(windows: &[CFRetained<AXUIElement>]) -> Vec<AxWindowRecord> {
	windows
		.iter()
		.map(|window| AxWindowRecord {
			id:        window_id(window),
			minimized: copy_bool(window, "AXMinimized"),
		})
		.collect()
}

/// Whether `pid` has a window, among its `AXWindows`, that is not minimized:
/// one that unhiding the application shows. `None` when nothing can be read.
pub(in crate::desktop) fn has_open_window(pid: libc::pid_t) -> Option<bool> {
	let records = window_records(pid)?;
	Some(
		records
			.iter()
			.any(|record| record.id.is_some() && record.minimized != Some(true)),
	)
}

/// The window ids of `pid`'s `AXWindows`: windows that can be key, without
/// the compositor surfaces Chromium, Electron and `WebKit` add to Quartz's
/// list. `None` when nothing can be read.
pub(in crate::desktop) fn ax_window_ids(pid: libc::pid_t) -> Option<Vec<u32>> {
	Some(
		window_records(pid)?
			.into_iter()
			.filter_map(|record| record.id)
			.collect(),
	)
}

/// Hit-tests the global point `(x, y)` the way the pointer would, returning
/// the surface and its owner together so refusal lookups use the same hit.
pub(super) fn point_owner(x: f64, y: f64) -> Option<(PointOwner, CFRetained<AXUIElement>)> {
	let (pid, element) = element_at_point(x, y)?;
	let window = element_window(&element);
	Some((PointOwner { pid, window: window.as_deref().and_then(window_id) }, element))
}

/// The frontmost element at the global point `(x, y)`, and its process.
fn element_at_point(x: f64, y: f64) -> Option<(libc::pid_t, CFRetained<AXUIElement>)> {
	if !x.is_finite() || !y.is_finite() {
		return None;
	}
	let system = create_system_wide();
	// SAFETY: The retained system-wide element is valid for the timeout update.
	let _ = unsafe { system.set_messaging_timeout(PROBE_TIMEOUT_SECONDS) };
	let mut output: *const AXUIElement = ptr::null();
	let slot = NonNull::from(&mut output);
	// SAFETY: `slot` is writable and the system-wide element remains retained
	// through the synchronous hit-test.
	if unsafe { system.copy_element_at_position(x as f32, y as f32, slot) } != AXError::Success {
		return None;
	}
	let element = retained_element(output).ok()?;
	let mut pid: libc::pid_t = 0;
	// SAFETY: `pid` is writable and the retained element outlives the call.
	if unsafe { element.pid(NonNull::from(&mut pid)) } != AXError::Success {
		return None;
	}
	Some((pid, element))
}

/// A retained window root can outlive its membership in `AXWindows`.
pub(super) fn retained_minimized_owner(root: &AxHandle, wid: u32) -> Option<libc::pid_t> {
	let element = mac_handle(root).ok()?;
	if window_id(element) != Some(wid) || copy_bool(element, "AXMinimized") != Some(true) {
		return None;
	}
	element_pid(element).ok()
}

/// Reads only the exact minimized AX window. A sibling can be key, have the
/// same title, or occupy the same frame; none of those identifies this root.
/// `None` unless the app lists that window and reports it minimized, so a
/// window hidden for another reason keeps its "not found" error.
pub(super) fn minimized_root(pid: libc::pid_t, wid: u32) -> CoreResult<Option<AxHandle>> {
	ensure_trusted()?;
	let Some(app) = probe_application(pid) else {
		return Ok(None);
	};
	let windows = copy_elements(&app, "AXWindows")?;
	let Some(element) = minimized_element(
		wid,
		windows,
		|element| window_id(element),
		|element| copy_bool(element, "AXMinimized"),
	) else {
		return Ok(None);
	};
	if element_pid(&element)? != pid {
		return Ok(None);
	}
	set_timeout(&element)?;
	Ok(Some(AxHandle::Mac(element)))
}

fn minimized_element<E>(
	wid: u32,
	windows: impl IntoIterator<Item = E>,
	id_of: impl Fn(&E) -> Option<u32>,
	minimized: impl FnOnce(&E) -> Option<bool>,
) -> Option<E> {
	let window = windows
		.into_iter()
		.find(|window| id_of(window) == Some(wid))?;
	(minimized(&window) == Some(true)).then_some(window)
}

/// Raises a known window for explicit takeover or restoration.
pub(super) fn raise_window_id(pid: libc::pid_t, wid: u32) -> CoreResult<()> {
	let window = window_by_id(pid, wid)?;
	MacAx::new().perform(&AxHandle::Mac(window), "AXRaise")
}

/// Window `wid` of process `pid`, looked up through accessibility, which can
/// block on a busy app; `WindowNotFound` when accessibility does not list it.
pub(super) fn window_by_id(pid: libc::pid_t, wid: u32) -> CoreResult<CFRetained<AXUIElement>> {
	let app = probe_application(pid).ok_or_else(|| {
		DesktopError::ax_failed(format!("cannot inspect process {pid} for AXRaise"))
	})?;
	let windows = copy_elements(&app, "AXWindows")?;
	windows
		.into_iter()
		.find(|window| window_id(window) == Some(wid))
		.ok_or_else(|| {
			DesktopError::window_not_found(format!("window {wid} is no longer available for AXRaise"))
		})
}

/// Sends `AXRaise` to a window from [`window_by_id`] and reads nothing first,
/// so a check made right before it still holds when the request goes out.
pub(super) fn raise(window: &AXUIElement) -> CoreResult<()> {
	perform_action(window, "AXRaise")
}

fn probe_application(pid: libc::pid_t) -> Option<CFRetained<AXUIElement>> {
	let app = create_application(pid).ok()?;
	// SAFETY: The retained application element is valid for the timeout update.
	let _ = unsafe { app.set_messaging_timeout(PROBE_TIMEOUT_SECONDS) };
	Some(app)
}

fn window_id(window: &AXUIElement) -> Option<u32> {
	let get_id = (*GET_WINDOW_ID)?;
	let mut id = 0u32;
	// SAFETY: `id` is writable and the retained window element outlives the
	// call.
	(unsafe { get_id(window, &mut id) } == AXError::Success && id != 0).then_some(id)
}

/// The top-level window containing `element`: its `AXWindow`, else the first
/// window found by a bounded `AXParent` ascent.
fn element_window(element: &AXUIElement) -> Option<CFRetained<AXUIElement>> {
	if let Some(window) = copy_element(element, "AXWindow") {
		return Some(window);
	}
	let mut current = element.retain();
	for _ in 0..MAX_ANCESTRY_DEPTH {
		match copy_string(&current, "AXRole").as_deref() {
			Some("AXWindow") => return Some(current),
			Some("AXApplication") | None => return None,
			Some(_) => current = copy_element(&current, "AXParent")?,
		}
	}
	None
}

/// The window id of the nearest of `element` and its ancestors that is one of
/// `pid`'s `AXWindows`, whatever its role. Finder's inline rename field
/// is such an element itself and stands for its own window. A suggestion list
/// that pops up under a text field is a window whose listed element is a
/// scroll area with the application as its parent, so its rows reach no
/// `AXWindow` and sit below that element. [`find_window`] resolves the same
/// window id to the same listed element, so an element is owned by the window
/// whose `ax()` shows it.
pub(super) fn listed_window_id(pid: libc::pid_t, element: &AXUIElement) -> Option<u32> {
	let app = probe_application(pid)?;
	let windows = copy_elements(&app, "AXWindows").ok()?;
	let listed = nearest_matching(
		element.retain(),
		|current| windows.iter().any(|window| **window == **current),
		|current| copy_element(current, "AXParent"),
	)?;
	window_id(&listed)
}

/// The first of `element` and its ancestors, read with `parent` for at most
/// [`MAX_ANCESTRY_DEPTH`] levels, that `is_match` accepts.
fn nearest_matching<E>(
	element: E,
	is_match: impl Fn(&E) -> bool,
	parent: impl Fn(&E) -> Option<E>,
) -> Option<E> {
	let mut current = element;
	for _ in 0..MAX_ANCESTRY_DEPTH {
		if is_match(&current) {
			return Some(current);
		}
		current = parent(&current)?;
	}
	None
}

/// An element that stands for its own `WindowServer` window but is absent
/// from `AXWindows`, with what can identify that window.
#[derive(Clone, Copy, Debug)]
enum AttachedCandidate {
	/// An `AXSheet` or `AXPopover`: `_AXUIElementGetWindow` reports its own
	/// window id.
	OwnWindow(Option<u32>),
	/// An open `AXMenu`: it reports no window id, or the id of the window it
	/// was opened from, so only its frame can identify it.
	Menu { frame_matches: bool },
}

/// Picks the candidate that represents native window `expected`: the sheet
/// or popover reporting that exact id, else the one menu whose frame matches.
///
/// A sheet or popover reporting another id is a different window and never
/// inherits the target by frame. Ambiguity refuses rather than guessing.
fn select_attached(candidates: &[AttachedCandidate], expected: u32) -> CoreResult<Option<usize>> {
	let unique = |is_match: &dyn Fn(&AttachedCandidate) -> bool, what: &str| {
		let mut matches = (0..candidates.len()).filter(|&index| is_match(&candidates[index]));
		match (matches.next(), matches.next()) {
			(None, _) => Ok(None),
			(Some(index), None) => Ok(Some(index)),
			(Some(_), Some(_)) => Err(DesktopError::ax_failed(format!(
				"native window {expected} matches more than one accessibility {what}"
			))),
		}
	};
	let exact = unique(
		&|candidate| matches!(candidate, AttachedCandidate::OwnWindow(Some(id)) if *id == expected),
		"sheet or popover",
	)?;
	if exact.is_some() {
		return Ok(exact);
	}
	unique(
		&|candidate| matches!(candidate, AttachedCandidate::Menu { frame_matches: true }),
		"menu frame",
	)
}

/// Outcome of the bounded search for an attached window.
enum AttachedSearch {
	Found(CFRetained<AXUIElement>),
	/// Nothing matched; `truncated` is set when the node or depth budget cut
	/// the walk short, so the window may still exist deeper in the tree.
	Missing {
		truncated: bool,
	},
}

/// The accessibility window of `app` that represents `win`: matched by native
/// window id, among `AXWindows` and then its sheets, popovers and open menus,
/// or, without the window-id SPI, by a unique title and frame.
fn find_window(app: &AXUIElement, win: &DesktopWindow) -> CoreResult<CFRetained<AXUIElement>> {
	let windows = copy_elements(app, "AXWindows")?;
	let expected_id = win.id.parse::<u32>().ok();
	if let (Some(get_id), Some(expected_id)) = (*GET_WINDOW_ID, expected_id) {
		for element in windows {
			let mut actual_id = 0u32;
			// SAFETY: `actual_id` is writable and this retained AX element
			// remains alive for the call.
			if unsafe { get_id(&element, &mut actual_id) } == AXError::Success
				&& actual_id == expected_id
			{
				return Ok(element);
			}
		}
		// Sheets, popovers, and open menus are separate native windows that
		// `AXWindows` omits.
		let truncated = match attached_window(app, expected_id, win)? {
			AttachedSearch::Found(element) => return Ok(element),
			AttachedSearch::Missing { truncated } => truncated,
		};
		let scope = if truncated {
			format!(
				"; the search stopped at its limit of {MAX_ATTACHED_SEARCH_NODES} nodes or depth \
				 {MAX_ATTACHED_SEARCH_DEPTH}, so the window may be nested deeper"
			)
		} else {
			String::new()
		};
		return Err(DesktopError::ax_failed(format!(
			"native window {expected_id} was not found in the application's accessibility windows, \
			 sheets, popovers, or open menus{scope}"
		)));
	}
	// Without the native id SPI, require a unique title AND frame match.
	// A same-title replacement window must never inherit a stale target.
	let mut matches = windows.into_iter().filter(|element| {
		copy_string(element, "AXTitle").as_deref() == Some(win.title.as_str())
			&& bounds(element).is_some_and(|bounds| bounds_matches_window(bounds, win))
	});
	let element = matches.next().ok_or_else(|| {
		DesktopError::ax_failed(format!(
			"accessibility window for native window {} ('{}') was not found",
			win.id, win.title,
		))
	})?;
	if matches.next().is_some() {
		return Err(DesktopError::ax_failed("accessibility window title/frame match is ambiguous"));
	}
	Ok(element)
}

/// Finds the sheet, popover, or open menu of `app` that represents `win`,
/// by a bounded breadth-first walk of the application's accessibility tree.
/// `AppKit` gives each its own `WindowServer` window but lists only standard
/// windows in `AXWindows`.
///
/// A sheet or popover reporting `expected` ends the walk at once: a window id
/// names one window, so no later candidate can compete with it. Only menus,
/// which match by frame, need the whole walk to prove uniqueness. The walk
/// stops with `Cancelled` once the current operation is cancelled.
fn attached_window(
	app: &AXUIElement,
	expected: u32,
	win: &DesktopWindow,
) -> CoreResult<AttachedSearch> {
	let mut queue: VecDeque<_> = copy_elements_optional(app, "AXChildren")
		.unwrap_or_default()
		.into_iter()
		.map(|element| (element, 1usize))
		.collect();
	let mut elements = Vec::new();
	let mut candidates = Vec::new();
	let mut visited = 0usize;
	let mut truncated = false;
	while let Some((element, depth)) = queue.pop_front() {
		control::check()?;
		visited += 1;
		if visited > MAX_ATTACHED_SEARCH_NODES {
			truncated = true;
			break;
		}
		let (candidate, descend) = match copy_string(&element, "AXRole").as_deref() {
			Some("AXSheet" | "AXPopover") => {
				let id = window_id(&element);
				if id == Some(expected) {
					return Ok(AttachedSearch::Found(element));
				}
				(Some(AttachedCandidate::OwnWindow(id)), true)
			},
			Some("AXMenu") => {
				// A closed menu keeps its items in the tree at zero size; only
				// an open menu can hold an open submenu.
				let frame = bounds(&element).filter(|b| b.width > 0.0 && b.height > 0.0);
				let frame_matches = frame.is_some_and(|b| bounds_matches_window(b, win));
				(Some(AttachedCandidate::Menu { frame_matches }), frame.is_some())
			},
			_ => (None, true),
		};
		if descend {
			let children = copy_elements_optional(&element, "AXChildren").unwrap_or_default();
			if depth < MAX_ATTACHED_SEARCH_DEPTH {
				queue.extend(children.into_iter().map(|child| (child, depth + 1)));
			} else if !children.is_empty() {
				truncated = true;
			}
		}
		if let Some(candidate) = candidate {
			candidates.push(candidate);
			elements.push(element);
		}
	}
	Ok(match select_attached(&candidates, expected)? {
		Some(index) => AttachedSearch::Found(elements.swap_remove(index)),
		None => AttachedSearch::Missing { truncated },
	})
}

/// `win`'s owning process, its application element (role queried, which
/// switches on Chromium's web accessibility) and its window element.
fn window_parts(
	win: &DesktopWindow,
) -> CoreResult<(libc::pid_t, CFRetained<AXUIElement>, CFRetained<AXUIElement>)> {
	ensure_trusted()?;
	let pid = win.pid.ok_or_else(|| {
		DesktopError::ax_failed(format!("window {} has no owning process id", win.id))
	})?;
	let pid = i32::try_from(pid).map_err(|_| {
		DesktopError::ax_failed(format!("window {} has an invalid process id", win.id))
	})?;
	let app = create_application(pid)?;
	set_timeout(&app)?;
	enablement::activate(&app);
	let element = find_window(&app, win)?;
	Ok((pid, app, element))
}

impl AxBackend for MacAx {
	/// For a read of the window's content: the session's first read of a
	/// Chromium-family app waits for its web content ([`enablement`]).
	fn window_root(&mut self, win: &DesktopWindow) -> CoreResult<AxHandle> {
		let (pid, app, element) = window_parts(win)?;
		enablement::before_first_read(pid, &app, &element)?;
		// The wait gives the window's requests shorter timeouts.
		set_timeout(&element)?;
		Ok(AxHandle::Mac(element))
	}

	fn window_id(&mut self, h: &AxHandle, windows: &[DesktopWindow]) -> CoreResult<String> {
		let element = mac_handle(h)?;
		let pid = element_pid(element)?;
		let wid = if let Some(window) = element_window(element) {
			window_id(&window).ok_or_else(|| {
				DesktopError::ax_failed("AX element's native window id is unavailable")
			})?
		} else if let Some(wid) = listed_window_id(pid, element) {
			wid
		} else {
			// A destroyed element has no window either: say so as the
			// `StaleRef` every element operation gives.
			copy_held_attribute(element, "AXRole")?;
			return Err(DesktopError::ax_failed("AX element has no identifiable owning window"));
		};
		windows
			.iter()
			.find(|candidate| {
				candidate.id.parse::<u32>() == Ok(wid)
					&& candidate.pid.and_then(|pid| i32::try_from(pid).ok()) == Some(pid)
			})
			.map(|candidate| candidate.id.clone())
			.ok_or_else(|| {
				DesktopError::window_not_found(format!(
					"AX element's window {wid} is not an available window of process {pid}"
				))
				.name_missing_window(&wid.to_string())
			})
	}

	fn props(&mut self, h: &AxHandle) -> CoreResult<AxProps> {
		let element = mac_handle(h)?;
		type_ahead::settle_read(element)?;
		let values = NodeValues::read(element, NodeRead::Props)?;
		let mut count: CFIndex = 0;
		// SAFETY: `count` is writable and the retained element outlives the
		// query.
		let counted = unsafe {
			element.attribute_value_count(
				&CFString::from_static_str("AXChildren"),
				NonNull::from(&mut count),
			)
		};
		let child_count = if counted == AXError::Success {
			usize::try_from(count).unwrap_or(0)
		} else {
			0
		};
		let mut props = element_props(&values, child_count, WalkBounds::Read)?;
		props.actions = copy_strings_from_action_names(element).unwrap_or_default();
		Ok(props)
	}

	fn click_point(
		&mut self,
		h: &AxHandle,
		bounds: AxBounds,
		mode: DeliveryMode,
	) -> CoreResult<(f64, f64)> {
		if !click_judges_placement(mode) {
			return Ok(bounds.center());
		}
		let element = mac_handle(h)?;
		let pid = element_pid(element)?;
		let Some(app) = probe_application(pid) else {
			return Ok(bounds.center());
		};
		placement::click_point(&AppPlacement { app, pid }, &Node(element.retain()), bounds)
	}

	fn walk_node(
		&mut self,
		h: &AxHandle,
		read_bounds: WalkBounds,
		max_children: u32,
	) -> CoreResult<(AxProps, Vec<AxHandle>)> {
		let element = mac_handle(h)?;
		type_ahead::settle_read(element)?;
		let read = match read_bounds {
			WalkBounds::Read => NodeRead::WalkWithBounds,
			WalkBounds::Skip => NodeRead::Walk,
		};
		// A timeout set on the application or window does not apply to
		// the child handles returned by AXChildren.
		set_timeout(element)?;
		let values = NodeValues::read(element, read)?;
		let mut props = element_props(&values, 0, read_bounds)?;
		let children = walk_children(&mut props, values.get(CHILDREN), max_children, |name| {
			copy_attribute_result(element, name)
		});
		Ok((props, children))
	}

	fn read_actions(&mut self, h: &AxHandle, props: &mut AxProps) -> CoreResult<()> {
		let element = mac_handle(h)?;
		set_timeout(element)?;
		props.actions = recover_actions(copy_action_names(element), || {
			copy_attribute_result(element, NODE_ATTRIBUTES[ROLE])
		})?;
		Ok(())
	}

	fn children(&mut self, h: &AxHandle) -> CoreResult<Vec<AxHandle>> {
		Ok(copy_held_attribute(mac_handle(h)?, "AXChildren")?
			.and_then(element_array)
			.unwrap_or_default()
			.into_iter()
			.map(AxHandle::Mac)
			.collect())
	}

	fn parent(&mut self, h: &AxHandle) -> CoreResult<Option<AxHandle>> {
		Ok(copy_held_attribute(mac_handle(h)?, "AXParent")?
			.and_then(|value| value.downcast::<AXUIElement>().ok())
			.map(AxHandle::Mac))
	}

	/// An action that may open a menu can post the press that makes its window
	/// key and the Escape that closes the menu; their release helper starts
	/// only then.
	fn perform(&mut self, h: &AxHandle, action: &str) -> CoreResult<()> {
		release_guard::scope(Presses::Nothing, || perform_choosing(mac_handle(h)?, action, None))
	}

	/// A menu path always waits for a menu, so the helper starts up front.
	fn perform_menu(&mut self, h: &AxHandle, action: &str, path: &[String]) -> CoreResult<()> {
		release_guard::scope(Presses::Process, || {
			perform_choosing(mac_handle(h)?, action, Some(path))
		})
	}

	fn drops_press(&mut self, h: &AxHandle) -> bool {
		mac_handle(h).is_ok_and(enablement::drops_press)
	}

	fn set_value(&mut self, h: &AxHandle, value: &str) -> CoreResult<()> {
		let element = mac_handle(h)?;
		let entry_front = input::EntryFront::now();
		let pid = element_pid(element)?;
		// Arm the front-app guard before any synchronous AX probe, including
		// the ref fingerprint: the user can pick this app while it blocks.
		let started_in_background = entry_front.known_behind(pid);
		skylight::with_background_guard(pid, || {
			require_element_read_as(element)?;
			let wid = element_window(element)
				.as_deref()
				.and_then(window_id)
				.unwrap_or_default();
			entry_front.require_behind(skylight::front_pid, pid, || wid)?;
			// A popup's value is chosen from its menu, not written. This runs
			// before the text-target refusals: nothing is typed or written, and
			// the verdict is the popup's own read-back after a real menu press.
			let role = copy_held_attribute(element, "AXRole")?
				.and_then(|value| value.downcast::<CFString>().ok());
			if role.is_some_and(|role| role.to_string() == "AXPopUpButton") {
				// Choosing opens the popup's menu, so the release helper starts
				// up front.
				return release_guard::scope(Presses::Process, || popup::choose(element, value));
			}
			// Web AXValue can echo a write without the renderer accepting it. The
			// API has no "unverified" outcome, so refuse before mutating that
			// surface.
			ensure_native_text_target(element)?;
			let current = value_kind(copy_attribute(element, "AXValue"));
			if !attribute_settable(element, "AXValue") {
				let number = match &current {
					ValueKind::Number(number) => Some(&**number),
					_ => None,
				};
				return Err(not_settable(
					number,
					&copy_strings_from_action_names(element).unwrap_or_default(),
				));
			}
			match current {
				ValueKind::Date(at) => return set_date_value(element, value, at),
				ValueKind::Number(number) => return set_number_value(element, value, &number),
				ValueKind::Text => {},
			}
			// Apps commit what reaches their field editor; several (Contacts,
			// Font Book, System Settings search) echo an AXValue write without
			// ever taking it, so replace the text the way `typeText` inserts it.
			if replace_native_text(element, pid, started_in_background, value)? {
				return Ok(());
			}
			let before = value_before_write(copy_attribute_result(element, "AXValue"));
			// The probes above can block; a run cancelled meanwhile, or an app
			// the user used meanwhile ([`control::intervention::check_press`]),
			// gets nothing written.
			control::check()?;
			control::intervention::check_press()?;
			set_string_value(element, "AXValue", value)?;
			verify_text_value(element, before.as_deref(), value, value)?;
			confirm_read_as("the text", Some(value), |holds| read_as(element, holds))
		})
	}

	fn focus(&mut self, h: &AxHandle) -> CoreResult<()> {
		let element = mac_handle(h)?;
		// The guard reads the user's front app before the element is read.
		skylight::with_background_guard(element_pid(element)?, || {
			require_element_read_as(element)?;
			control::check()?;
			control::intervention::check_press()?;
			set_focused(element)
		})
	}

	fn select_text(
		&mut self,
		h: &AxHandle,
		request: &TextSelectRequest,
	) -> CoreResult<AxTextSelection> {
		selection::select(mac_handle(h)?, request)
	}

	fn element_at(&mut self, x: f64, y: f64) -> CoreResult<Option<AxHandle>> {
		ensure_trusted()?;
		if !x.is_finite()
			|| !y.is_finite()
			|| x < f64::from(f32::MIN)
			|| x > f64::from(f32::MAX)
			|| y < f64::from(f32::MIN)
			|| y > f64::from(f32::MAX)
		{
			return Err(DesktopError::ax_failed(format!(
				"AX hit-test point ({x}, {y}) is outside the platform range"
			)));
		}
		let system = create_system_wide();
		set_timeout(&system)?;
		let mut output: *const AXUIElement = ptr::null();
		let slot = NonNull::from(&mut output);
		// SAFETY: `slot` is writable and the system-wide element remains retained
		// through the synchronous hit-test.
		let error = unsafe { system.copy_element_at_position(x as f32, y as f32, slot) };
		if error == AXError::NoValue {
			return Ok(None);
		}
		ax_result(error, format!("AX hit-test at ({x}, {y}) failed"))?;
		retained_element(output).map(|element| Some(AxHandle::Mac(element)))
	}

	fn focused_element(&mut self) -> CoreResult<Option<AxHandle>> {
		ensure_trusted()?;
		let system = create_system_wide();
		set_timeout(&system)?;
		Ok(copy_element(&system, "AXFocusedUIElement").map(AxHandle::Mac))
	}

	fn attributes(&mut self, h: &AxHandle) -> CoreResult<Vec<(String, String)>> {
		let element = mac_handle(h)?;
		type_ahead::settle_read(element)?;
		let names = copy_attribute_names(element)?;
		let mut result = Vec::with_capacity(names.len());
		for name in names {
			let Some(name) = name
				.downcast::<CFString>()
				.ok()
				.map(|name| name.to_string())
			else {
				continue;
			};
			let value = copy_attribute(element, &name)
				.map_or_else(|| "<no value>".to_string(), |value| stringify_value(&value));
			result.push((name, truncate_chars(value, 200)));
		}
		Ok(result)
	}

	/// The app answers `InvalidUIElement` only for an element it no longer
	/// has; a busy or slow app answers otherwise.
	fn destroyed(&mut self, h: &AxHandle) -> bool {
		mac_handle(h).is_ok_and(|element| {
			copy_attribute_result(element, "AXRole").err() == Some(AXError::InvalidUIElement)
		})
	}

	fn focused_within(&mut self, h: &AxHandle) -> Option<AxHandle> {
		let app = probe_application(element_pid(mac_handle(h).ok()?).ok()?)?;
		copy_element(&app, "AXFocusedUIElement").map(AxHandle::Mac)
	}

	fn value_settable(&mut self, h: &AxHandle) -> Option<bool> {
		attribute_settable_answer(mac_handle(h).ok()?, "AXValue")
	}

	fn pending(&mut self, h: &AxHandle) -> bool {
		mac_handle(h).is_ok_and(type_ahead::pending)
	}

	fn settle(&mut self, h: &AxHandle) -> CoreResult<()> {
		type_ahead::settle_read(mac_handle(h)?)
	}
}

fn element_props(
	values: &NodeValues,
	child_count: usize,
	read_bounds: WalkBounds,
) -> CoreResult<AxProps> {
	labelled_props(values, child_count, read_bounds, copy_attribute_result)
}

/// [`element_props`], reading a linked label with `read_label`.
fn labelled_props(
	values: &NodeValues,
	child_count: usize,
	read_bounds: WalkBounds,
	read_label: impl FnMut(&AXUIElement, &str) -> Result<Option<CFRetained<CFType>>, AXError>,
) -> CoreResult<AxProps> {
	let (mut props, has_own_label) = own_props(values, child_count, read_bounds)?;
	if has_own_label {
		return Ok(props);
	}
	let linked = values.get(TITLE_ELEMENT);
	// `AppKit` fails some attributes on every read; as `read_identity` counts
	// that as an answer, a failed link is no link, not an unanswered one.
	let label = if linked.as_ref().err() == Some(&AXError::Failure) {
		Ok(None)
	} else if answered(&linked) {
		linked_label(linked.ok().flatten().as_deref(), read_label)
	} else {
		Err(AXError::CannotComplete)
	};
	match label {
		Ok(Some(title)) => {
			props.read_as_fingerprint = Some(super::super::ax::fingerprint(&props));
			props.title = Some(title);
			props.description = None;
			props.role_name = None;
			props.identity = read_identity(values, &props.native_role, [
				&props.title,
				&props.value,
				&props.description,
			]);
		},
		Ok(None) => {},
		Err(_) => props.identity = None,
	}
	props.partial = props.identity.is_none();
	Ok(props)
}

struct ElementLabels {
	native_role:   String,
	title:         Option<String>,
	description:   Option<String>,
	role_name:     Option<String>,
	complete:      bool,
	has_own_label: bool,
}

/// Decodes only labels already in the batch. In particular, an `AXValue` can
/// itself be an AX element whose display value needs more synchronous reads.
fn element_labels(values: &NodeValues) -> CoreResult<ElementLabels> {
	let native_role = required_string(values.get(ROLE), "AXRole")?;
	let string = |index| {
		values
			.get(index)
			.ok()
			.flatten()
			.and_then(|value| value.downcast::<CFString>().ok())
			.map(|value| value.to_string())
	};
	let title = nonempty(string(TITLE));
	let description = nonempty(string(DESCRIPTION));
	let has_own_label = title.is_some() || description.is_some();
	let uses_placeholder = title.is_none() && description.is_none();
	let description = description.or_else(|| {
		if title.is_none() {
			nonempty(string(PLACEHOLDER))
		} else {
			None
		}
	});
	let complete = label_answered(values, TITLE)
		&& (title.is_some()
			|| (label_answered(values, DESCRIPTION)
				&& (!uses_placeholder || label_answered(values, PLACEHOLDER))
				&& (description.is_some()
					|| native_role != "AXButton"
					|| label_answered(values, SUBROLE))));
	let role_name =
		window_control_name(&native_role, [&title, &description], string(SUBROLE)).map(str::to_owned);
	Ok(ElementLabels { native_role, title, description, role_name, complete, has_own_label })
}

fn own_props(
	values: &NodeValues,
	child_count: usize,
	read_bounds: WalkBounds,
) -> CoreResult<(AxProps, bool)> {
	let ElementLabels {
		native_role,
		title,
		description,
		role_name,
		complete: label_complete,
		has_own_label,
	} = element_labels(values)?;
	let read = |index| values.get(index).ok().flatten();
	let boolean = |index| {
		read(index)
			.and_then(|value| value.downcast::<CFBoolean>().ok())
			.map(|value| value.as_bool())
	};
	let value = nonempty(read(VALUE).map(|value| stringify_value(&value)));
	let url = nonempty(read(URL).map(|url| stringify_value(&url))).and_then(location);
	let identity = read_identity(values, &native_role, [&title, &value, &description]);
	let selected = selected(values, &native_role);
	Ok((
		AxProps {
			read_as_fingerprint: None,
			role: normalize_role_macos(&native_role),
			native_role,
			title,
			value,
			description,
			url,
			enabled: boolean(ENABLED).unwrap_or(true),
			focused: boolean(FOCUSED).unwrap_or(false),
			bounds: match read_bounds {
				WalkBounds::Read => read(POSITION)
					.zip(read(SIZE))
					.and_then(|(position, size)| frame(&position, &size)),
				WalkBounds::Skip => None,
			},
			actions: Vec::new(),
			child_count: u32::try_from(child_count).unwrap_or(u32::MAX),
			partial: identity.is_none(),
			label_complete,
			identity,
			selected,
			role_name,
			unread_children: 0,
		},
		has_own_label,
	))
}

/// `AXURL` text as the place an element leads, or `None` for an inline
/// `data:` payload: an image's bytes, not a location, and unboundedly long.
fn location(url: String) -> Option<String> {
	(!url
		.get(..5)
		.is_some_and(|scheme| scheme.eq_ignore_ascii_case("data:")))
	.then_some(url)
}

/// An absent string is an answer; an error or a value of another type is
/// not. Only fields that can choose the displayed label use this verdict.
fn label_answered(values: &NodeValues, index: usize) -> bool {
	match values.get(index) {
		Ok(Some(value)) => value.downcast::<CFString>().is_ok(),
		Ok(None) | Err(AXError::NoValue | AXError::AttributeUnsupported) => true,
		Err(_) => false,
	}
}

/// The text of the element an `AXTitleUIElement` value links to, read with
/// `read`: its `AXValue`, as static text carries it, else its `AXTitle`.
/// `Err` is a read the app did not answer.
fn linked_label(
	linked: Option<&CFType>,
	mut read: impl FnMut(&AXUIElement, &str) -> Result<Option<CFRetained<CFType>>, AXError>,
) -> Result<Option<String>, AXError> {
	let Some(label) = linked.and_then(|linked| linked.downcast_ref::<AXUIElement>()) else {
		return Ok(None);
	};
	for attribute in ["AXValue", "AXTitle"] {
		let text = read(label, attribute);
		if !answered(&text) {
			return text.map(|_| None);
		}
		let text = text
			.ok()
			.flatten()
			.and_then(|text| text.downcast::<CFString>().ok())
			.map(|text| text.to_string());
		if let Some(text) = nonempty(text) {
			return Ok(Some(text));
		}
	}
	Ok(None)
}
/// Whether the element reports itself selected. Only list and table rows and
/// cells, buttons, and the file icons of Finder's icon view count: Finder's
/// icon list reports a section rather than the icons as its selected
/// children.
fn selected(values: &NodeValues, native_role: &str) -> Option<bool> {
	if !matches!(native_role, "AXRow" | "AXCell" | "AXButton" | "AXImage") {
		return None;
	}
	values
		.get(SELECTED)
		.ok()
		.flatten()
		.and_then(|value| value.downcast::<CFBoolean>().ok())
		.map(|value| value.as_bool())
}

/// The name a window's own button, which has no title or description, takes
/// from its subrole.
fn window_control_name(
	native_role: &str,
	labels: [&Option<String>; 2],
	subrole: Option<String>,
) -> Option<&'static str> {
	let unlabeled = labels
		.into_iter()
		.flatten()
		.all(|label| label.trim().is_empty());
	if !unlabeled || native_role != "AXButton" {
		return None;
	}
	match subrole?.as_str() {
		"AXCloseButton" => Some("close"),
		"AXMinimizeButton" => Some("minimize"),
		"AXZoomButton" => Some("zoom"),
		"AXFullScreenButton" => Some("full screen"),
		_ => None,
	}
}

/// The [`NODE_ATTRIBUTES`] that, with `AXRole`, tell an element apart in its
/// window.
const IDENTIFYING: [usize; 11] = [
	SUBROLE,
	ROLE_DESCRIPTION,
	TITLE,
	DESCRIPTION,
	VALUE,
	VALUE_DESCRIPTION,
	HELP,
	IDENTIFIER,
	URL,
	PLACEHOLDER,
	TITLE_ELEMENT,
];

/// The element's [`AxProps::identity`], hashed from its role and
/// [`IDENTIFYING`] attributes, its title, value and description as
/// [`element_props`] reads them. `None` when the app did not get to answer
/// one of them, as when it was too busy to reply: the walk that met it then
/// can't vouch for any identity. A read that fails outright counts as its own
/// value, since `AppKit` fails some attributes on every read, a checkbox's
/// `AXSubrole` among them.
fn read_identity(
	values: &NodeValues,
	native_role: &str,
	[title, value, description]: [&Option<String>; 3],
) -> Option<u64> {
	let mut hasher = DefaultHasher::new();
	native_role.hash(&mut hasher);
	for index in IDENTIFYING {
		let read = values.get(index);
		if read.as_ref().err() == Some(&AXError::Failure) {
			hasher.write_u8(0);
			continue;
		}
		if !answered(&read) {
			return None;
		}
		hasher.write_u8(1);
		match index {
			TITLE => title.hash(&mut hasher),
			VALUE => value.hash(&mut hasher),
			DESCRIPTION => description.hash(&mut hasher),
			URL => nonempty(read.ok().flatten().map(|url| stringify_value(&url))).hash(&mut hasher),
			_ => nonempty(
				read
					.ok()
					.flatten()
					.and_then(|value| value.downcast::<CFString>().ok())
					.map(|value| value.to_string()),
			)
			.hash(&mut hasher),
		}
	}
	Some(hasher.finish())
}

/// Whether an attribute read got the element's answer: a value, or the
/// element saying it has none. Any other error leaves the value unknown.
fn answered<T>(read: &Result<Option<T>, AXError>) -> bool {
	read
		.as_ref()
		.err()
		.is_none_or(|error| *error == AXError::NoValue || *error == AXError::AttributeUnsupported)
}

/// Performs `action` on `element`; with `path`, chooses that item path in the
/// menu the action opens.
fn perform_choosing(
	element: &AXUIElement,
	action: &str,
	path: Option<&[String]>,
) -> CoreResult<()> {
	// Read before any probe of the target, as for background input
	// ([`input::EntryFront`]).
	let entry_front = input::EntryFront::now();
	let raise = is_raise_action(action);
	if raise {
		// Raising explicitly changes the front window; only its ref's
		// identity, not the background-input boundary, constrains it.
		require_read_as(|| read_as(element, None))?;
	} else {
		require_element_read_as(element)?;
	}
	let actions = copy_strings_from_action_names(element)?;
	choose_action(
		&actions,
		action,
		|| copy_bool(element, "AXEnabled"),
		|native| {
			// AXRaise is an explicit request to change stacking, including the
			// takeover preparation path. Other semantic actions must stay
			// background.
			if raise {
				if path.is_some() {
					return Err(DesktopError::invalid_target(
						"AXRaise opens no menu to choose an item from",
					));
				}
				return element_action_result(native, send_action(element, native));
			}
			let pid = element_pid(element)?;
			let scroll = scroll_before_press(native, &actions, || process::is_uikit(pid));
			if judges_placement(native) {
				// A Mac Catalyst press scrolls its row into view first, so where
				// the row is now does not decide it.
				require_shown_in(pid, element, scroll.is_none())?;
			}
			let perform = || {
				entry_front.require_behind(skylight::front_pid, pid, || {
					window_id(element).unwrap_or_default()
				})?;
				press_into_view(native, scroll, |action| send_action(element, action))
			};
			// A menu that a background application opens takes the keyboard from
			// the user's app, so it is closed before the action returns; a
			// frontmost application's menu stays open for the next call unless an
			// item is asked for.
			let background = entry_front.behind(pid);
			let watch = path.is_some()
				|| (background && open_menu::may_open(native, || copy_string(element, "AXRole")));
			skylight::with_background_watch(pid, |visit| {
				// A popup in a system Open or Save panel opens its menu in the
				// process that draws the panel.
				let drawn = if watch {
					innermost_window_id(element).map(|(id, _)| id)
				} else {
					None
				};
				let menu_pid = open_menu::menu_process(pid, drawn, skylight::window_owner_pid);
				let before = if watch {
					let before = capture::menu_windows(menu_pid).ok_or_else(|| {
						DesktopError::ax_failed(format!(
							"cannot list the open menus of process {menu_pid}, so a menu that {native} \
							 opens could not be closed; nothing was performed"
						))
					})?;
					if background {
						activate_for_menu(element, pid, entry_front, visit)?;
					}
					Some(before)
				} else {
					None
				};
				open_menu::guard(
					open_menu::Press::Action(native),
					before.as_deref(),
					path,
					perform,
					|before, path| {
						// The user may have brought the target forward while its menu
						// appeared.
						let holds = || {
							input::recheck_background(
								background,
								pid,
								drawn.unwrap_or_default(),
								skylight::front_pid,
								|| visit.happened(),
								|| Ok(()),
							)
						};
						open_menu::settle(
							menu_pid,
							pid,
							before,
							path,
							open_menu::CONTROL_MENU_TIMEOUT,
							holds,
						)
					},
				)
			})
		},
	)
}

/// Chooses the element's spelling of `action` and dispatches it through
/// `perform`. A press of an element that reports itself disabled (`enabled`
/// reads its `AXEnabled`, `None` when it reports none) is refused before
/// anything is sent: a disabled `AppKit` button still lists `AXPress` and
/// answers it with success while its action never runs. Other actions, such as
/// a scroll into view or a raise, still act on a disabled element. A run
/// cancelled during the reads before, which a slow app can hold for its whole
/// AX timeout, performs nothing.
fn choose_action(
	actions: &[String],
	action: &str,
	enabled: impl FnOnce() -> Option<bool>,
	perform: impl FnOnce(&String) -> CoreResult<()>,
) -> CoreResult<()> {
	let Some(native) = supported_action(actions, action) else {
		return Err(unsupported_action(&native_action_name(action), actions));
	};
	if native.eq_ignore_ascii_case("AXPress") && enabled() == Some(false) {
		return Err(DesktopError::ax_failed(
			"the element reports itself disabled, so nothing was sent: wait for it to become \
			 enabled, or do what enables it first",
		));
	}
	control::check()?;
	perform(native)
}

/// The refusal of `native`, an action the element does not list among
/// `actions`; nothing was sent. The actions it does list are named as
/// `perform()` takes them, app-defined custom ones left out. A control
/// without a press action still takes its own click, `menu` path included,
/// and the refusal names that call: the element's `bounds()` are desktop
/// coordinates, which a window click, taking screenshot pixels, refuses
/// before any screenshot and misses after one.
fn unsupported_action(native: &str, actions: &[String]) -> DesktopError {
	let offered = performable_names(actions);
	let offered = if offered.is_empty() {
		"none".to_owned()
	} else {
		offered.join(", ")
	};
	let instead = if native == "AXPress" {
		". Nothing was sent. If this is the control you meant, call click() on this element itself \
		 (`await el.click()` on the handle you pressed, with the same `menu` option if you gave \
		 one): it aims at the element and needs no screenshot. Its bounds() are desktop coordinates, \
		 not pixels for a window click"
	} else {
		""
	};
	DesktopError::ax_failed(format!(
		"AX action '{native}' is not supported by this element; available actions: \
		 {offered}{instead}",
	))
}

/// Makes the window holding `element` key within its background
/// application, as a background click does, before an action that opens a
/// menu: `AppKit` validates a menu's items when it opens, and an inactive
/// Finder read every Action-menu command but three as disabled. An element
/// whose window cannot be resolved is acted on as it is. An element in a
/// sheet or popover is in that window ([`menu_window`]); on the focused
/// window it gets only the activation, as a background click into it does,
/// since the press that makes a window key would close a popover.
fn activate_for_menu(
	element: &AXUIElement,
	pid: libc::pid_t,
	entry_front: input::EntryFront,
	visit: skylight::TargetVisit<'_>,
) -> CoreResult<()> {
	let Some(attached_to) = element_window(element).as_deref().and_then(window_id) else {
		return Ok(());
	};
	let drawn = innermost_window_id(element).map(|(id, _)| id);
	let wid = menu_window(attached_to, drawn, skylight::window_parent);
	let Ok(window) = capture::window_by_id(&wid.to_string()) else {
		return Ok(());
	};
	let in_overlay = input::takes_overlay_focus(wid, key_focus(pid), skylight::window_parent);
	let prepared = input::make_key_in_background(
		&*input::source()?,
		pid,
		wid,
		&window,
		entry_front,
		in_overlay,
		input::KeyPurpose::Menu,
		visit,
	)?;
	// The press that makes the window key waits in the application's event
	// queue, while the action that follows is handled as soon as it arrives:
	// `AXShowMenu` sent right behind the press opened its menu first, and the
	// press, landing outside the menu, closed it again.
	if prepared && !in_overlay {
		control::wait(input::POINTER_SETTLE)?;
	}
	// A popover never becomes the focused window; the one it is on already is.
	if !in_overlay {
		input::await_key_window(pid, wid)?;
	}
	input::recheck_background(
		prepared,
		pid,
		wid,
		skylight::front_pid,
		|| visit.happened(),
		|| Ok(()),
	)
}

/// The window an element's menu action is aimed at: `drawn`, the window
/// `_AXUIElementGetWindow` maps the element to, when it is a sheet or popover
/// attached to `attached_to`, the element's `AXWindow`, which a sheet's or
/// popover's controls report; otherwise `attached_to`.
fn menu_window(
	attached_to: u32,
	drawn: Option<u32>,
	parent_of: impl Fn(u32) -> Option<u32>,
) -> u32 {
	drawn
		.filter(|&id| {
			id != attached_to && input::attached_under(id, parent_of, |parent| parent == attached_to)
		})
		.unwrap_or(attached_to)
}

/// Whether `native` stands for a click a person could make on the element,
/// which [`placement::require_shown`] judges: a scroll into view acts on the
/// view instead.
const fn judges_placement(native: &str) -> bool {
	!native.eq_ignore_ascii_case(SCROLL_TO_VISIBLE)
}

/// Whether a click in `mode` is judged by [`placement::require_shown`]
/// first: a takeover click brings the real pointer there before it clicks,
/// which shows a control drawn only while the pointer is over it, while a
/// background click reaches whatever the window shows at that moment.
const fn click_judges_placement(mode: DeliveryMode) -> bool {
	matches!(mode, DeliveryMode::Background)
}

fn require_shown_in(pid: libc::pid_t, element: &AXUIElement, hit_test: bool) -> CoreResult<()> {
	let Some(app) = probe_application(pid) else {
		return Ok(());
	};
	placement::require_shown(&AppPlacement { app, pid }, &Node(element.retain()), hit_test)
}

/// Brings `element`, about to take a background pointer click, into its
/// scroll view when its center is clipped there and no other point of it
/// takes the click ([`placement::scroll_into_view`]). Before anything is
/// sent, a click checked for opening a menu (`refuse_menu`) is refused on a
/// menu or popup button, whose final point could not be judged unscrolled.
/// Returns whether it scrolled; the caller then reads the element anew.
pub(super) fn scroll_clipped_for_click(
	element: &AXUIElement,
	mode: DeliveryMode,
	refuse_menu: bool,
) -> CoreResult<bool> {
	if !click_judges_placement(mode) {
		return Ok(false);
	}
	let pid = element_pid(element)?;
	let Some(app) = probe_application(pid) else {
		return Ok(false);
	};
	let node = Node(element.retain());
	let mut app = AppPlacement { app, pid };
	let Some(bounds) = placement::Placement::bounds(&app, &node) else {
		return Ok(false);
	};
	if !placement::needs_scroll(&app, &node, bounds)? {
		return Ok(false);
	}
	if refuse_menu && open_menu::may_open("AXPress", || open_menu::role_of(element)) {
		return Err(DesktopError::ax_failed(
			"the menu button is scrolled out of view, so nothing was clicked: a background click \
			 would open its menu. Scroll it into view (el.perform(\"scrolltovisible\") if \
			 el.actions() offers it), read the window again, then click it with takeover",
		));
	}
	Ok(placement::scroll_into_view(&mut app, &node)?.is_some())
}

/// What [`placement::Scroll`] holds across a scroll: role, title and
/// description, and window number.
#[derive(PartialEq)]
struct ScrollIdentity {
	role:        String,
	title:       Option<String>,
	description: Option<String>,
	window:      u32,
}

impl placement::Scroll for AppPlacement {
	type Identity = ScrollIdentity;

	fn identity(&self, element: &Node) -> Option<ScrollIdentity> {
		Some(ScrollIdentity {
			role:        copy_string(&element.0, "AXRole")?,
			title:       copy_string(&element.0, "AXTitle"),
			description: copy_string(&element.0, "AXDescription"),
			window:      element_window(&element.0).as_deref().and_then(window_id)?,
		})
	}

	fn scroll(&mut self, element: &Node, action: &str) -> CoreResult<()> {
		control::check()?;
		control::dispatching()?;
		let error = send_action(&element.0, action);
		ax_result(error, format!("AX action '{action}' answered {error:?}"))
	}

	fn intervention(&mut self) -> CoreResult<()> {
		control::check()?;
		control::intervention::check_press()
	}

	fn wait(&mut self, duration: Duration) -> CoreResult<()> {
		control::wait(duration)
	}
}

/// An element compared by `CFEqual`.
struct Node(CFRetained<AXUIElement>);

impl PartialEq for Node {
	fn eq(&self, other: &Self) -> bool {
		*self.0 == *other.0
	}
}

/// Children a parent may have for [`AppPlacement`] to read them all to see
/// whether it lists one; past it the child counts as listed.
const PLACEMENT_LIST_SCAN_MAX: CFIndex = 1_000;

/// [`placement::Placement`] read from a live application.
struct AppPlacement {
	app: CFRetained<AXUIElement>,
	pid: libc::pid_t,
}

impl placement::Placement for AppPlacement {
	type Element = Node;

	fn bounds(&self, element: &Node) -> Option<AxBounds> {
		bounds(&element.0)
	}

	fn parent(&self, element: &Node) -> Option<Node> {
		copy_element(&element.0, "AXParent").map(Node)
	}

	fn children(&self, element: &Node) -> Vec<Node> {
		copy_elements_optional(&element.0, "AXChildren")
			.map_or_else(Vec::new, |children| children.into_iter().map(Node).collect())
	}

	fn lists(&self, parent: &Node, child: &Node) -> bool {
		// A hidden `AppKit` view sits in a small container; a table's thousands
		// of rows are not copied on every press to find one of them.
		let mut count: CFIndex = 0;
		// SAFETY: `count` is writable and the retained element outlives the
		// query.
		let counted = unsafe {
			parent.0.attribute_value_count(
				&CFString::from_static_str("AXChildren"),
				NonNull::from(&mut count),
			)
		};
		if counted == AXError::Success && count > PLACEMENT_LIST_SCAN_MAX {
			return true;
		}
		self.children(parent).iter().any(|listed| listed == child)
	}

	fn role(&self, element: &Node) -> Option<String> {
		copy_string(&element.0, "AXRole")
	}

	fn subrole(&self, element: &Node) -> Option<String> {
		copy_string(&element.0, "AXSubrole")
	}

	fn window(&self, element: &Node) -> Option<Node> {
		element_window(&element.0).map(Node)
	}

	fn drawn_in(&self, element: &Node, window: &Node) -> bool {
		innermost_window_id(&element.0)
			.zip(window_id(&window.0))
			.is_some_and(|((drawn, _), own)| drawn == own)
	}

	fn hit(&self, x: f64, y: f64) -> Option<Node> {
		if !x.is_finite() || !y.is_finite() {
			return None;
		}
		let mut output: *const AXUIElement = ptr::null();
		let slot = NonNull::from(&mut output);
		// SAFETY: `slot` is writable and the application element remains
		// retained through the synchronous hit-test.
		if unsafe { self.app.copy_element_at_position(x as f32, y as f32, slot) } != AXError::Success
		{
			return None;
		}
		retained_element(output).ok().map(Node)
	}

	fn label(&self, element: &Node) -> Option<String> {
		["AXTitle", "AXDescription", "AXValue"]
			.into_iter()
			.find_map(|name| copy_string(&element.0, name).filter(|text| !text.trim().is_empty()))
			.map(|text| truncate_chars(text, 60))
	}

	fn web_content(&self, element: &Node) -> bool {
		self.chromium() || text_surface(&element.0) == TextSurface::Web
	}

	fn chromium(&self) -> bool {
		process::is_chromium(self.pid)
	}

	fn actions(&self, element: &Node) -> Vec<String> {
		copy_strings_from_action_names(&element.0).unwrap_or_default()
	}

	fn column_index(&self, element: &Node) -> Option<i64> {
		copy_attribute(&element.0, "AXIndex")?
			.downcast::<CFNumber>()
			.ok()?
			.as_i64()
	}

	fn column_span(&self, element: &Node) -> Option<(i64, i64)> {
		copy_range(&element.0, "AXColumnIndexRange")
			.map(|range| (range.location as i64, range.length as i64))
	}
}

fn element_pid(element: &AXUIElement) -> CoreResult<libc::pid_t> {
	let mut pid = 0;
	// SAFETY: `pid` is writable and the retained element outlives the query.
	ax_result(unsafe { element.pid(NonNull::from(&mut pid)) }, "reading AX element owner failed")?;
	if pid <= 0 {
		return Err(DesktopError::ax_failed("AX element has no application owner"));
	}
	Ok(pid)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum TextSurface {
	Native,
	Web,
	Unknown,
}

fn text_surface(element: &AXUIElement) -> TextSurface {
	let mut current = element.retain();
	for _ in 0..MAX_ANCESTRY_DEPTH {
		match copy_string(&current, "AXRole").as_deref() {
			Some("AXWebArea") => return TextSurface::Web,
			Some("AXWindow" | "AXApplication") => return TextSurface::Native,
			None => return TextSurface::Unknown,
			Some(_) => {},
		}
		let Some(parent) = copy_element(&current, "AXParent") else {
			return TextSurface::Unknown;
		};
		current = parent;
	}
	TextSurface::Unknown
}

/// Whether `pid` takes an AX text write into one of its native fields as the
/// field's input. A Chromium-family app does not: its own fields (Chrome's
/// address bar, find bar) show an `AXSelectedText` or `AXValue` write while the
/// browser keeps the text it had. The address bar then suggests for, and
/// Return opens, the page's own URL, so Return reloaded the page instead of
/// going to the written address. Keys reach those fields as typing.
fn takes_ax_text_writes(pid: libc::pid_t) -> bool {
	!process::is_chromium(pid)
}

fn ensure_native_text_target(element: &AXUIElement) -> CoreResult<()> {
	let pid = element_pid(element)?;
	if process::is_terminal(pid) {
		return Err(DesktopError::ax_failed(
			"terminal AX text represents its rendered grid, not terminal input; use win.type instead",
		));
	}
	if !takes_ax_text_writes(pid) {
		return Err(DesktopError::ax_failed(
			"a Chromium-based app shows an AX text write in its own fields, such as the address bar, \
			 without taking it, so Return would still act on the old text; nothing was written; use \
			 el.type(text) instead, which types into the field",
		));
	}
	if text_surface(element) != TextSurface::Native {
		return Err(DesktopError::ax_failed(
			"AX text writes cannot be verified in web content or an incomplete AX ancestry; use a \
			 pixel click followed by win.type instead",
		));
	}
	Ok(())
}

fn attribute_settable(element: &AXUIElement, name: &str) -> bool {
	attribute_settable_answer(element, name) == Some(true)
}

/// `AXUIElementIsAttributeSettable`'s answer; `None` when the query failed.
fn attribute_settable_answer(element: &AXUIElement, name: &str) -> Option<bool> {
	let attribute = CFString::from_str(name);
	let mut settable = 0;
	// SAFETY: The Boolean out parameter is writable and all CF objects outlive
	// the synchronous AX query.
	(unsafe { element.is_attribute_settable(&attribute, NonNull::from(&mut settable)) }
		== AXError::Success)
		.then_some(settable != 0)
}

fn set_string_value(element: &AXUIElement, name: &str, text: &str) -> CoreResult<()> {
	let attribute = CFString::from_str(name);
	let value = CFString::from_str(text);
	// SAFETY: The element, attribute and string remain retained for the setter.
	ax_result(
		unsafe { element.set_attribute_value(&attribute, &value) },
		format!("setting {name} failed; delivery may be partial, do not blindly repeat the text"),
	)
}

/// A field's value as read right before a write: a field that answers it has
/// none is empty, while a failed read says nothing.
fn value_before_write(read: Result<Option<CFRetained<CFType>>, AXError>) -> Option<String> {
	match read {
		Ok(Some(value)) => Some(value.downcast::<CFString>().ok()?.to_string()),
		Ok(None) | Err(AXError::NoValue) => Some(String::new()),
		Err(_) => None,
	}
}

fn verify_text_value(
	element: &AXUIElement,
	before: Option<&str>,
	sent: &str,
	expected: &str,
) -> CoreResult<()> {
	let actual = copy_string(element, "AXValue");
	let subrole = read_subrole(element);
	if shows_secure_mask(&subrole, before, actual.as_deref(), expected) {
		return Ok(());
	}
	text_readback(sent, expected, actual.as_deref(), secure_subrole(subrole))
}

/// Whether `actual`, read back from a field that answered `subrole`, masks
/// `expected`: a secure text field reads back one mask character per UTF-16
/// unit, and `AppKit`'s is U+F79A, which [`text_readback`] does not list. A
/// field that read the same `before` the write, or was not read, may have
/// ignored it, and an unreadable subrole proves nothing.
fn shows_secure_mask(
	subrole: &Result<Subrole, AXError>,
	before: Option<&str>,
	actual: Option<&str>,
	expected: &str,
) -> bool {
	matches!(subrole, Ok(Subrole::Named(name)) if name == "AXSecureTextField")
		&& before.is_some_and(|before| Some(before) != actual)
		&& actual.is_some_and(|actual| {
			let mut shown = actual.chars();
			shown
				.next()
				.is_some_and(|mask| shown.all(|char| char == mask))
				&& actual.chars().count() == expected.encode_utf16().count()
		})
}

/// Every pre-action fingerprint probe must preserve the front-app boundary,
/// even on paths whose longer-lived background guard starts after the probe.
pub(super) fn require_element_read_as(element: &AXUIElement) -> CoreResult<()> {
	require_read_as(|| {
		checked_ref_read(skylight::front_pid, || Ok((element_pid(element)?, read_as(element, None)?)))
	})
}

fn checked_ref_read(
	front: impl Fn() -> Option<libc::pid_t>,
	probe: impl FnOnce() -> CoreResult<(libc::pid_t, Option<AxReadAs>)>,
) -> CoreResult<Option<AxReadAs>> {
	let (entry, (pid, props)) = input::EntryFront::before(&front, probe)?;
	if entry.behind(pid) && front() == Some(pid) {
		return Err(DesktopError::user_intervened(
			"the element's application came to the front while its reference was checked, so nothing \
			 was sent",
		));
	}
	Ok(props)
}

/// What `element` reads as now, for [`require_read_as`]: its role and labels
/// from one batched read. A messaging failure gets a bounded retry, never
/// a pass on an unchecked target. Other missing fields can still leave the
/// identity unknown. There is no per-attribute fallback on this path. A
/// destroyed element is `StaleRef`, as from the action itself. After a write,
/// `holds` is compared with the element's value.
pub(super) fn read_as(element: &AXUIElement, holds: Option<&str>) -> CoreResult<Option<AxReadAs>> {
	let read = NodeRead::Props;
	let batch = retry_busy_read(|| NodeValues::batch(element, read));
	if matches!(batch, Err(AXError::CannotComplete)) {
		return Err(DesktopError::ax_failed(
			"the application did not answer the element identity check (CannotComplete); read the \
			 window again before acting",
		));
	}
	if batch
		.as_ref()
		.is_err_and(|error| *error != AXError::InvalidUIElement)
	{
		return Ok(None);
	}
	let values = NodeValues::from_batch(batch, read.attributes(), |_| Err(AXError::CannotComplete));
	read_as_values(&values, holds)
}

fn read_as_values(values: &NodeValues, holds: Option<&str>) -> CoreResult<Option<AxReadAs>> {
	match element_labels(values) {
		Ok(labels) => Ok(labels.complete.then(|| {
			AxReadAs::from_labels(
				normalize_role_macos(&labels.native_role),
				[labels.title, labels.description, labels.role_name],
				holds,
				|holds| {
					values
						.get(VALUE)
						.ok()
						.flatten()
						.and_then(|value| value.downcast::<CFString>().ok())
						.is_some_and(|value| *value == *CFString::from_str(holds))
				},
			)
		})),
		Err(error) if error.code == ErrorCode::StaleRef => Err(error),
		Err(_) => Ok(None),
	}
}

/// The nearest table row above an element, stopping at its window or the
/// bounded ancestry limit. Descendants may be deeper than a cell's text.
pub(super) fn aimed_row(
	element: &AXUIElement,
) -> CoreResult<Option<(CFRetained<AXUIElement>, libc::pid_t)>> {
	let row = ancestor_row(
		element.retain(),
		|current| {
			Ok(copy_held_attribute(current, "AXRole")?
				.and_then(|value| value.downcast::<CFString>().ok())
				.map(|role| role.to_string()))
		},
		|current| {
			Ok(copy_held_attribute(current, "AXParent")?
				.and_then(|value| value.downcast::<AXUIElement>().ok()))
		},
	)?;
	row.map(|row| element_pid(&row).map(|pid| (row, pid)))
		.transpose()
}

fn ancestor_row<E>(
	mut current: E,
	role: impl Fn(&E) -> CoreResult<Option<String>>,
	parent: impl Fn(&E) -> CoreResult<Option<E>>,
) -> CoreResult<Option<E>> {
	for _ in 0..MAX_ANCESTRY_DEPTH {
		match role(&current)?.as_deref() {
			Some("AXRow") => return Ok(Some(current)),
			Some("AXWindow" | "AXApplication") => return Ok(None),
			_ => {},
		}
		let Some(next) = parent(&current)? else {
			return Ok(None);
		};
		current = next;
	}
	Ok(None)
}

/// Whether a click whose point hit the first element of `ancestry` (then
/// its parents, each marked when it is a table row) lands in `row`: it does
/// unless another row comes first on the way up. A point outside any row
/// lands where it would without the check.
pub(super) fn lands_in_row<T: PartialEq>(
	row: &T,
	ancestry: impl IntoIterator<Item = (T, bool)>,
) -> bool {
	for (node, is_row) in ancestry {
		if node == *row {
			return true;
		}
		if is_row {
			return false;
		}
	}
	true
}

/// Whether a click at `(x, y)` lands in `row` of process `pid`, as that
/// process's own hit test answers right before the press: a background click
/// goes to the target app however its window is covered. An app that sorts
/// its rows as it refreshes, as Activity Monitor does, can move another row
/// into the place the clicked element's frame was read at. A hit test the app
/// does not answer passes.
pub(super) fn row_at(row: &AXUIElement, pid: libc::pid_t, x: f64, y: f64) -> bool {
	let Some(hit) = probe_application(pid).and_then(|app| open_menu::hit_test(&app, x, y)) else {
		return true;
	};
	let mut next = Some(hit);
	let ancestry = std::iter::from_fn(|| {
		let node = next.take()?;
		next = copy_element(&node, "AXParent");
		let is_row = copy_string(&node, "AXRole").as_deref() == Some("AXRow");
		Some((node, is_row))
	})
	.take(MAX_ANCESTRY_DEPTH);
	lands_in_row(&row.retain(), ancestry)
}

fn is_secure(element: &AXUIElement) -> bool {
	secure_subrole(read_subrole(element))
}

fn read_subrole(element: &AXUIElement) -> Result<Subrole, AXError> {
	copy_attribute_result(element, "AXSubrole").map(|value| match value {
		None => Subrole::Absent,
		Some(value) => value
			.downcast::<CFString>()
			.map_or(Subrole::Malformed, |value| Subrole::Named(value.to_string())),
	})
}

/// What an element answered for `AXSubrole`.
enum Subrole {
	Absent,
	Named(String),
	/// A value that is not a string.
	Malformed,
}

/// A subrole that could not be read, or was not a string, counts as secure, so
/// neither a timeout nor a malformed answer lets a password into an error; a
/// field without one is not secure.
fn secure_subrole(read: Result<Subrole, AXError>) -> bool {
	match read {
		Ok(Subrole::Absent) | Err(AXError::NoValue | AXError::AttributeUnsupported) => false,
		Ok(Subrole::Named(subrole)) => subrole == "AXSecureTextField",
		Ok(Subrole::Malformed) | Err(_) => true,
	}
}

/// The system time zone, re-read each call: CF caches it per process, and the
/// target app follows changes to it.
fn system_zone() -> Option<CFRetained<CFTimeZone>> {
	CFTimeZone::reset_system();
	CFTimeZone::system()
}

/// Date and time controls publish `AXValue` as a `CFDate` and refuse the same
/// date written as a `CFString`, so an ISO-8601 value is written as a `CFDate`
/// in the system time zone the control displays, then read back as one.
fn set_date_value(element: &AXUIElement, text: &str, current: f64) -> CoreResult<()> {
	let zone = system_zone()
		.ok_or_else(|| DesktopError::ax_failed("the system time zone is unavailable"))?;
	let offset_at = |at: f64| zone.seconds_from_gmt(at) as i64;
	let Some(request) = date::parse(text) else {
		return Err(DesktopError::ax_failed(format!(
			"AXValue is a date and {text:?} is not ISO-8601: write {}; it reads {} now; nothing was \
			 written",
			date::ACCEPTED_FORMS,
			date::format_local(current, offset_at),
		)));
	};
	let target = request
		.absolute_time(current, offset_at)
		.map_err(|reason| DesktopError::ax_failed(format!("{reason}; nothing was written")))?;
	let value = CFDate::new(None, target)
		.ok_or_else(|| DesktopError::ax_failed("creating the CFDate to write failed"))?;
	let attribute = CFString::from_str("AXValue");
	skylight::with_background_guard(element_pid(element)?, || {
		// The probes before can block; a run cancelled meanwhile writes nothing,
		// and an app the user used meanwhile is theirs.
		control::check()?;
		control::intervention::check_press()?;
		// SAFETY: The element, attribute and date remain retained for the setter.
		let error = unsafe { element.set_attribute_value(&attribute, &value) };
		ax_result(error, "setting AXValue to a date failed")?;
		match copy_date(element, "AXValue") {
			Some(actual) if (actual - target).abs() < 1e-3 => Ok(()),
			actual => Err(DesktopError::ax_failed(format!(
				"AX accepted the date write but the control reads {} instead of {}",
				actual.map_or_else(|| "no date".to_owned(), |at| date::format_local(at, offset_at)),
				date::format_local(target, offset_at),
			))),
		}
	})
}

/// The actions that step a value control (a slider) by its own step size.
const STEP_ACTIONS: [&str; 2] = ["AXIncrement", "AXDecrement"];

/// The refusal of a value write to an element whose `AXValue` is not
/// settable; nothing was sent. An element that offers step actions names
/// them, spelled as `actions()` lists them and `perform` takes them, and its
/// value when that is a number: a text value is never quoted here.
fn not_settable(value: Option<&CFNumber>, actions: &[String]) -> DesktopError {
	let offered: Vec<&str> = STEP_ACTIONS
		.into_iter()
		.filter(|step| {
			actions
				.iter()
				.any(|action| action.eq_ignore_ascii_case(step))
		})
		.collect();
	if offered.is_empty() {
		return DesktopError::ax_failed("AXValue is not settable; no typing fallback was attempted");
	}
	let reads =
		value.map_or_else(String::new, |value| format!(" it reads {} and", stringify_number(value)));
	let calls = offered
		.iter()
		.map(|step| format!("el.perform(\"{step}\")"))
		.collect::<Vec<_>>()
		.join(" or ");
	DesktopError::ax_failed(format!(
		"AXValue is not settable;{reads} it offers {}, which step it by the control's own step: \
		 {calls}; nothing was sent and no typing fallback was attempted",
		offered.join(" and "),
	))
}

/// How long a number write's read-back waits for the value to arrive, for an
/// app that applies the write a moment after answering it.
const NUMBER_SETTLE: Duration = Duration::from_millis(500);

/// The interval between a number write's read-backs.
const NUMBER_POLL: Duration = Duration::from_millis(25);

/// Number-valued controls (sliders, steppers, level indicators) publish
/// `AXValue` as a `CFNumber` and refuse the same value written as a
/// `CFString` (`IllegalArgument`), so the text is parsed and written as a
/// `CFNumber` of the kind the control holds, then read back: the app clamps
/// the value to its range or rounds it to its steps while answering the
/// write, so the call reports what the control holds.
fn set_number_value(element: &AXUIElement, text: &str, current: &CFNumber) -> CoreResult<()> {
	let target = parse_number(text, current)?;
	// The probes before can block; a run cancelled meanwhile, or an app the
	// user used meanwhile, gets nothing written.
	control::check()?;
	control::intervention::check_press()?;
	write_number(&mut LiveNumber { element }, target)
}

/// The AX steps of a number write, kept apart so its read-back can be tested
/// without a live app.
trait NumberField {
	fn write(&self, value: &CFNumber) -> AXError;
	/// `AXValue` as a number, `None` when it does not read as one, and an
	/// error when the element no longer exists.
	fn value(&self) -> CoreResult<Option<CFRetained<CFNumber>>>;
	/// `AXMinValue` or `AXMaxValue`.
	fn bound(&self, attribute: &str) -> Option<CFRetained<CFNumber>>;
	fn now(&self) -> Instant;
	/// Waits one read-back interval, [`NUMBER_POLL`].
	fn wait(&mut self);
	/// Whether the element still reads as the control the ref names.
	fn confirm(&self) -> CoreResult<()>;
}

struct LiveNumber<'a> {
	element: &'a AXUIElement,
}

impl NumberField for LiveNumber<'_> {
	fn write(&self, value: &CFNumber) -> AXError {
		// SAFETY: The element, attribute and number remain retained for the
		// setter.
		unsafe {
			self
				.element
				.set_attribute_value(&CFString::from_str("AXValue"), value)
		}
	}

	fn value(&self) -> CoreResult<Option<CFRetained<CFNumber>>> {
		Ok(copy_held_attribute(self.element, "AXValue")?
			.and_then(|value| value.downcast::<CFNumber>().ok()))
	}

	fn bound(&self, attribute: &str) -> Option<CFRetained<CFNumber>> {
		copy_number(self.element, attribute)
	}

	fn now(&self) -> Instant {
		Instant::now()
	}

	fn wait(&mut self) {
		control::settle(NUMBER_POLL);
	}

	fn confirm(&self) -> CoreResult<()> {
		confirm_read_as("the number", None, |holds| read_as(self.element, holds))
	}
}

/// Writes `target` and reads the value back until it arrives or the settle
/// time is over. A value that arrived is confirmed as the text paths confirm
/// theirs: an element the app handed to another control meanwhile may have
/// taken it in that control's place.
fn write_number<F: NumberField>(field: &mut F, target: NumberTarget) -> CoreResult<()> {
	// A setter the app did not answer in time may still apply, so its
	// read-back decides; any other error means the write was not taken.
	let unanswered = match field.write(&target.number()) {
		AXError::Success => false,
		AXError::CannotComplete => true,
		error => {
			return Err(ax_error(
				error,
				"setting AXValue to a number failed; inspect the target before writing again",
			));
		},
	};
	// The settle time starts once the setter has answered: a setter that took
	// the whole budget still leaves the app its interval to apply the value.
	let deadline = field.now() + NUMBER_SETTLE;
	loop {
		// An app that removes or rebuilds the control once its value changes
		// leaves the ref dead: no later read can answer, so this ends now.
		let Ok(actual) = field.value() else {
			return Err(DesktopError::stale_ref(format!(
				"the number {target} was sent, but the control no longer exists after the write: the \
				 app removed or rebuilt it. Re-run ax()/find() and read the control's value there \
				 before writing again"
			)));
		};
		if actual
			.as_deref()
			.is_some_and(|actual| target.reached(actual))
		{
			return field.confirm();
		}
		if field.now() >= deadline {
			// A value that did not answer leaves no reading for a range bound
			// to explain, so the bounds are not read.
			let (min, max) = match actual {
				Some(_) => (field.bound("AXMinValue"), field.bound("AXMaxValue")),
				None => (None, None),
			};
			let readback = number_readback(target, actual.as_deref(), min.as_deref(), max.as_deref());
			return Err(if unanswered {
				DesktopError::ax_unconfirmed(format!(
					"the app did not answer the number write in time (CannotComplete) and may still \
					 apply it; {readback}"
				))
			} else {
				DesktopError::ax_failed(readback)
			});
		}
		field.wait();
	}
}

/// The number a value write asks for, of the kind the control holds: whole
/// text to an integer-valued control stays an exact `i64`, which an `f64`
/// would round past 2^53; anything else is an `f64`.
#[derive(Clone, Copy, Debug, PartialEq)]
enum NumberTarget {
	Whole(i64),
	Real(f64),
}

impl NumberTarget {
	const fn as_f64(self) -> f64 {
		match self {
			Self::Whole(value) => value as f64,
			Self::Real(value) => value,
		}
	}

	fn number(self) -> CFRetained<CFNumber> {
		match self {
			Self::Whole(value) => CFNumber::new_i64(value),
			Self::Real(value) => CFNumber::new_f64(value),
		}
	}

	/// A whole target is held to exactly that integer, whether the control
	/// reads it back as an integer or a floating-point number; otherwise
	/// [`number_reached`].
	fn reached(self, actual: &CFNumber) -> bool {
		match self {
			Self::Whole(value) if actual.is_float_type() => {
				actual.as_f64().and_then(whole_f64) == Some(value)
			},
			Self::Whole(value) => exact_i64(actual) == Some(value),
			Self::Real(value) => number_reached(value, actual),
		}
	}

	/// The number in decimal, every digit it holds: an `f64` as its shortest
	/// text that reads back as it, which Rust never prints with an exponent.
	fn spelled(self) -> String {
		match self {
			Self::Whole(value) => value.to_string(),
			Self::Real(value) => value.to_string(),
		}
	}
}

impl std::fmt::Display for NumberTarget {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.write_str(&match self {
			Self::Whole(value) => bounded_number(*value),
			Self::Real(value) => bounded_number(*value),
		})
	}
}

/// The number `text` names, as [`NumberTarget`] by the kind `current` is, or
/// the refusal naming what the control reads; the text is never quoted. The
/// number written must spell the text back, so no digit is lost to the
/// parse: an `f64` keeps any decimal of at most 15 significant digits, and
/// spells some longer ones back (0.30000000000000004) but not all.
fn parse_number(text: &str, current: &CFNumber) -> CoreResult<NumberTarget> {
	let refusal = |reason: &str| {
		DesktopError::ax_failed(format!(
			"{reason}; it reads {} now; nothing was written",
			stringify_number(current)
		))
	};
	let not_one = || {
		refusal(
			"AXValue is a number and the text given is not one: write digits such as \"75\" or \
			 \"0.5\", at most 32 characters",
		)
	};
	let whole = plain_decimal(text).ok_or_else(not_one)?;
	let target = if whole && !current.is_float_type() {
		let integer = text.split_once('.').map_or(text, |(integer, _)| integer);
		integer.parse().map(NumberTarget::Whole).map_err(|_| {
			refusal("AXValue is a whole number and the number given is past the 64-bit integer range")
		})?
	} else {
		text
			.parse()
			.map(NumberTarget::Real)
			.map_err(|_| not_one())?
	};
	if decimal_value(text) != decimal_value(&target.spelled()) {
		return Err(refusal(
			"AXValue is a number and the text given has more digits than it holds: write at most 15 \
			 significant digits",
		));
	}
	Ok(target)
}

/// Whether `actual` holds `target`. An integer read-back must be `target`
/// exactly, compared as an integer so that one past 2^53 does not round onto
/// it; a floating-point one as [`real_reached`] says.
fn number_reached(target: f64, actual: &CFNumber) -> bool {
	if !actual.is_float_type() {
		return exact_i64(actual).is_some_and(|read| whole_f64(target) == Some(read));
	}
	actual
		.as_f64()
		.is_some_and(|read| real_reached(target, read))
}

/// What a read-back that is not the written number says: the value the
/// control reached, and its range bound where that explains it.
fn number_readback(
	target: NumberTarget,
	actual: Option<&CFNumber>,
	min: Option<&CFNumber>,
	max: Option<&CFNumber>,
) -> String {
	let Some(actual) = actual else {
		return format!(
			"wrote {target}, but the control's value could not be read back as a number; inspect the \
			 target before writing again"
		);
	};
	let wanted = target.as_f64();
	let bound = |bound: Option<&CFNumber>, past: fn(f64, f64) -> bool, name: &str| {
		bound
			.filter(|bound| past(wanted, approximate_f64(bound)))
			.map(|bound| format!(" (its {name} is {})", stringify_number(bound)))
	};
	let range = bound(min, |target, min| target < min, "minimum")
		.or_else(|| bound(max, |target, max| target > max, "maximum"))
		.unwrap_or_default();
	format!(
		"wrote {target}; the control now reads {}{range}. The app may have clamped, rounded or not \
		 taken it: inspect the target before writing again",
		stringify_number(actual),
	)
}

/// `number` as the nearest `f64`, also for an integer an `f64` cannot hold
/// exactly (`i64::MAX`, or an unsigned value past it): for messages and range
/// notes, never for a match.
fn approximate_f64(number: &CFNumber) -> f64 {
	let mut value = 0.0_f64;
	// SAFETY: `value` is a writable `f64`, the type asked for; a lossy
	// conversion still stores the nearest value and only reports `false`.
	let _ = unsafe { number.value(CFNumberType::Float64Type, (&raw mut value).cast()) };
	value
}

/// The `i64` an integer `CFNumber` holds, when it holds one. CF keeps an
/// unsigned value past `i64::MAX` in 128 bits and hands it to `as_i64`
/// truncated without a lossy flag (`u64::MAX` as -1), so a value whose `f64`
/// rounding disagrees is not taken for that `i64`.
fn exact_i64(number: &CFNumber) -> Option<i64> {
	number
		.as_i64()
		.filter(|value| *value as f64 == approximate_f64(number))
}

/// The `i64` that `value` is exactly, when it is one: -2^63 is, and 2^63,
/// which a cast would saturate to `i64::MAX`, is not.
fn whole_f64(value: f64) -> Option<i64> {
	(value.fract() == 0.0 && (-(2f64.powi(63))..2f64.powi(63)).contains(&value))
		.then_some(value as i64)
}

/// Sets `AXFocused` on `element`; the caller holds the background guard.
pub(super) fn set_focused(element: &AXUIElement) -> CoreResult<()> {
	ax_result(focus_element(element), "setting AXFocused=true failed")
}

/// Whether `pid` reports `element` as its `AXFocusedUIElement`, waiting at
/// most `within` for the application's reply.
pub(super) fn holds_keyboard_focus(
	pid: libc::pid_t,
	element: &AXUIElement,
	within: Duration,
) -> bool {
	let Ok(app) = create_application(pid) else {
		return false;
	};
	// A zero timeout restores the system default, so the bound stays positive.
	let timeout = within.as_secs_f32().clamp(0.001, PROBE_TIMEOUT_SECONDS);
	// SAFETY: The retained application element is valid for the timeout update.
	let _ = unsafe { app.set_messaging_timeout(timeout) };
	copy_element(&app, "AXFocusedUIElement").is_some_and(|focused| *focused == *element)
}

/// Where `pid` has keyboard focus now: its focused window, else the window
/// its focused element maps to, and that element.
pub(super) fn keyboard_focus(pid: libc::pid_t) -> KeyboardFocus {
	let Some(app) = probe_application(pid) else {
		return KeyboardFocus::default();
	};
	let (focus, element) = read_key_focus(&app);
	let window = match focus.window {
		FocusedWindow::Id(id) => Some(id),
		FocusedWindow::Unreported | FocusedWindow::Unmapped | FocusedWindow::Unreadable => {
			focus.element_window
		},
	};
	KeyboardFocus { window: window.map(|id| id.to_string()), element: element.map(AxHandle::Mac) }
}

/// Inserts into a native field only when its focused element belongs to this
/// exact window: a field in a sheet belongs to the sheet, not to the window
/// the sheet is attached to. `false` means no write was attempted; an
/// attempted write never falls through to keystrokes, including timeouts or
/// partial delivery. `behind_user` runs after the probes, right before the
/// write: the user may have brought the application forward while a probe
/// blocked, and the write would then land in the field they just took over.
/// Nor is anything written once the user has pressed a key or clicked in the
/// application since the call was admitted
/// ([`control::intervention::check_press`]).
pub(super) fn insert_native_text(
	pid: libc::pid_t,
	wid: u32,
	text: &str,
	behind_user: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<bool> {
	let Some(app) = probe_application(pid) else {
		return Ok(false);
	};
	let (focus, Some(element)) = read_key_focus(&app) else {
		return Ok(false);
	};
	if !focus.holds_text_for(pid, wid, skylight::window_parent) {
		return Ok(false);
	}
	insert_selected_text(pid, &element, text, behind_user)
}

/// Inserts at `element`'s own selection, whichever element holds keyboard
/// focus; `false` means no write was attempted, and `behind_user` runs right
/// before the write, as for [`insert_native_text`].
pub(super) fn insert_into_element(
	element: &AXUIElement,
	text: &str,
	behind_user: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<bool> {
	insert_selected_text(element_pid(element)?, element, text, behind_user)
}

fn insert_selected_text(
	pid: libc::pid_t,
	element: &AXUIElement,
	text: &str,
	behind_user: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<bool> {
	if !takes_ax_text_writes(pid) {
		return Ok(false);
	}
	if !takes_inserted_text(
		|| text_surface(element),
		copy_string(element, "AXRole").as_deref(),
		|| attribute_settable(element, "AXSelectedText"),
	) {
		return Ok(false);
	}
	let Some(before) = copy_string(element, "AXValue") else {
		return Ok(false);
	};
	let Some(range) = copy_range(element, "AXSelectedTextRange") else {
		return Ok(false);
	};
	let Some(expected) = replace_utf16_selection(&before, range.location, range.length, text) else {
		return Ok(false);
	};
	behind_user()?;
	skylight::with_background_guard(pid, || {
		control::check()?;
		control::intervention::check_press()?;
		set_string_value(element, "AXSelectedText", text)?;
		verify_text_value(element, Some(&before), text, &expected)?;
		confirm_read_as("the text", Some(&expected), |holds| read_as(element, holds))
	})?;
	Ok(true)
}

/// Replaces a native text field's whole value through `AXSelectedText`, the
/// path `typeText` uses, after focusing the field and selecting all of it.
/// `false` means nothing was written and the caller may write `AXValue`.
fn replace_native_text(
	element: &AXUIElement,
	pid: libc::pid_t,
	may_borrow: bool,
	text: &str,
) -> CoreResult<bool> {
	if !matches!(
		copy_string(element, "AXRole").as_deref(),
		Some("AXTextField" | "AXTextArea" | "AXComboBox")
	) || is_secure(element)
	{
		return Ok(false);
	}
	replace_whole_value(&LiveField { element, pid, may_borrow }, text)
}

/// The AX steps of a whole-value replacement, kept apart so the order of its
/// foreground checks can be tested without a live app.
trait TextField {
	type Element;
	/// Whether the field holds its app's focus, which is app-local.
	fn focused(&self) -> Option<bool>;
	/// The element that holds the app's focus.
	fn focus_owner(&self) -> Option<Self::Element>;
	/// Whether another app is frontmost (`may_borrow_focus`).
	fn in_background(&self) -> bool;
	/// Whether an app that was in the background as the call started has since
	/// come to the front, which means the user is working in it.
	fn brought_forward(&self) -> bool;
	fn focus(&self) -> AXError;
	fn hand_focus_to(&self, owner: &Self::Element) -> AXError;
	/// The whole value's UTF-16 length, when its selection is settable.
	fn selectable_length(&self) -> Option<isize>;
	fn select(&self, length: isize) -> AXError;
	fn insert(&self, text: &str) -> CoreResult<()>;
}

fn replace_whole_value<F: TextField>(field: &F, text: &str) -> CoreResult<bool> {
	// A setter the app did not answer may still apply, like `set_string_value`'s
	// partial delivery: the `AXValue` fallback is skipped rather than written
	// over a focus or selection that may have moved.
	let mut unanswered = None;
	// An unfocused Cocoa field has no field editor, so it publishes no
	// settable selection until it is focused. Focus is borrowed only when the
	// element that holds it is known, so it can be handed back.
	let previous = if field.focused() == Some(true) {
		None
	} else {
		let Some(owner) = field.focus_owner() else {
			return Ok(false);
		};
		// Checked after the probes, which can block, and right before focusing.
		if !field.in_background() {
			return Ok(false);
		}
		// A run cancelled, or an app the user used, while the probes blocked
		// changes nothing.
		control::check()?;
		control::intervention::check_press()?;
		match field.focus() {
			AXError::Success => {},
			AXError::CannotComplete => unanswered = Some("AXFocused"),
			_ => return Ok(false),
		}
		Some(owner)
	};
	// Focusing can swap in the field editor, so the length is read afterward.
	// The user may bring the app forward while those reads or the selection
	// write block: a borrowed caret is theirs again, and a field the app had
	// focused is theirs to type in, so neither is selected or typed over. Nor
	// does a run cancelled meanwhile go on to write, nor one whose app the user
	// pressed a key or clicked in.
	let still_borrowed = || {
		(if previous.is_none() {
			!field.brought_forward()
		} else {
			field.in_background()
		}) && control::check().is_ok()
			&& control::intervention::check_press().is_ok()
	};
	let selected = unanswered.is_none()
		&& field.selectable_length().is_some_and(|length| {
			still_borrowed()
				&& match field.select(length) {
					AXError::Success => still_borrowed(),
					AXError::CannotComplete => {
						unanswered = Some("AXSelectedTextRange");
						false
					},
					_ => false,
				}
		});
	if !selected {
		// Nothing was written: hand focus back before the `AXValue` fallback,
		// unless the user has since moved it off the borrowed field.
		if let Some(previous) = previous
			&& field.focused() == Some(true)
		{
			let error = field.hand_focus_to(&previous);
			if error != AXError::Success {
				return Err(DesktopError::ax_failed(format!(
					"focused the field to replace its text, then could not hand focus back \
					 ({error:?}); nothing was written"
				)));
			}
		}
		control::check()?;
		control::intervention::check_press()?;
		if let Some(attribute) = unanswered {
			return Err(DesktopError::ax_unconfirmed(format!(
				"setting {attribute} to replace the field's text got no reply in time \
				 (CannotComplete) and may still apply, so nothing was written: observe the window \
				 before retrying"
			)));
		}
		return Ok(false);
	}
	field.insert(text)?;
	Ok(true)
}

struct LiveField<'a> {
	element:    &'a AXUIElement,
	pid:        libc::pid_t,
	/// The app was in the background as the call started; see
	/// `MacAx::set_value`.
	may_borrow: bool,
}

impl TextField for LiveField<'_> {
	type Element = CFRetained<AXUIElement>;

	fn focused(&self) -> Option<bool> {
		copy_bool(self.element, "AXFocused")
	}

	fn focus_owner(&self) -> Option<Self::Element> {
		probe_application(self.pid).and_then(|app| copy_element(&app, "AXFocusedUIElement"))
	}

	fn in_background(&self) -> bool {
		self.may_borrow && may_borrow_focus(skylight::front_pid(), self.pid)
	}

	fn brought_forward(&self) -> bool {
		self.may_borrow && !may_borrow_focus(skylight::front_pid(), self.pid)
	}

	fn focus(&self) -> AXError {
		focus_element(self.element)
	}

	fn hand_focus_to(&self, owner: &Self::Element) -> AXError {
		focus_element(owner)
	}

	fn selectable_length(&self) -> Option<isize> {
		if !attribute_settable(self.element, "AXSelectedText")
			|| !attribute_settable(self.element, "AXSelectedTextRange")
		{
			return None;
		}
		Some(copy_string(self.element, "AXValue")?.encode_utf16().count() as isize)
	}

	fn select(&self, length: isize) -> AXError {
		let mut all = CFRange { location: 0, length };
		// SAFETY: `all` is a live CFRange matching the requested AXValue type.
		let Some(range) =
			(unsafe { AXValue::new(AXValueType::CFRange, NonNull::from(&mut all).cast()) })
		else {
			return AXError::Failure;
		};
		let attribute = CFString::from_str("AXSelectedTextRange");
		// SAFETY: The element, attribute and range remain retained for the
		// setter.
		unsafe { self.element.set_attribute_value(&attribute, &range) }
	}

	fn insert(&self, text: &str) -> CoreResult<()> {
		set_string_value(self.element, "AXSelectedText", text)?;
		verify_text_value(self.element, None, text, text)?;
		confirm_read_as("the text", Some(text), |holds| read_as(self.element, holds))
	}
}

/// Focus moves only inside a background app: in the front app it would move
/// the user's caret, and an unknown front process counts as the target's.
fn may_borrow_focus(front: Option<libc::pid_t>, target: libc::pid_t) -> bool {
	front.is_some_and(|front| front != target)
}

fn focus_element(element: &AXUIElement) -> AXError {
	let attribute = CFString::from_str("AXFocused");
	// SAFETY: The singleton CFBoolean and retained element remain valid for the
	// synchronous setter call.
	unsafe { element.set_attribute_value(&attribute, CFBoolean::new(true)) }
}

/// Whether text goes in by writing `AXSelectedText`: a native text field,
/// text area or combo box whose selection is settable. Web content can echo
/// a write its renderer never accepted, so it takes keystrokes instead.
fn takes_inserted_text(
	surface: impl FnOnce() -> TextSurface,
	role: Option<&str>,
	selection_settable: impl FnOnce() -> bool,
) -> bool {
	matches!(role, Some("AXTextField" | "AXTextArea" | "AXComboBox"))
		&& surface() == TextSurface::Native
		&& selection_settable()
}

/// AX text ranges use UTF-16 offsets, not UTF-8 byte or Unicode scalar indices.
fn replace_utf16_selection(
	before: &str,
	location: isize,
	length: isize,
	text: &str,
) -> Option<String> {
	let range =
		Utf16Range { start: usize::try_from(location).ok()?, length: usize::try_from(length).ok()? };
	let bytes = utf16_byte_range(before, range)?;
	let mut result = String::with_capacity(before.len() - bytes.len() + text.len());
	result.push_str(&before[..bytes.start]);
	result.push_str(text);
	result.push_str(&before[bytes.end..]);
	Some(result)
}

/// In a Mac Catalyst (`UIKit`) app, pressing a row scrolled out of its view
/// reports success and does nothing. Scrolling it into view first lets the
/// press land; for an element already in view the scroll changes nothing.
/// The element's own spelling of [`SCROLL_TO_VISIBLE`] when `native`, its
/// own spelling of the action to perform, is a press that scrolls first.
fn scroll_before_press<'a>(
	native: &str,
	actions: &'a [String],
	uikit: impl FnOnce() -> bool,
) -> Option<&'a str> {
	if !native.eq_ignore_ascii_case("AXPress") {
		return None;
	}
	let scroll = actions
		.iter()
		.find(|action| action.eq_ignore_ascii_case(SCROLL_TO_VISIBLE))?;
	uikit().then_some(scroll.as_str())
}

/// Sends `native`, after `scroll` when given. A failed scroll leaves the
/// action to report its own outcome. A run cancelled before either sends
/// nothing more, and nothing is sent once the user has pressed a key or
/// clicked in the app since the call was admitted
/// ([`control::intervention::check_press`]).
fn press_into_view(
	native: &str,
	scroll: Option<&str>,
	mut send: impl FnMut(&str) -> AXError,
) -> CoreResult<()> {
	control::check()?;
	control::intervention::check_press()?;
	if let Some(scroll) = scroll {
		let _ = send(scroll);
		control::check()?;
		control::intervention::check_press()?;
	}
	element_action_result(native, send(native))
}

fn perform_action(element: &AXUIElement, action: &str) -> CoreResult<()> {
	ax_result(send_action(element, action), format!("AX action '{action}' failed"))
}

fn send_action(element: &AXUIElement, action: &str) -> AXError {
	let name = CFString::from_str(action);
	// SAFETY: The retained element and action CFString remain valid for the
	// synchronous AX request.
	unsafe { element.perform_action(&name) }
}

/// What an app's reply to an action says about it. Success is taken as is.
/// `CannotComplete` is no reply at all, e.g. while the action runs a modal
/// dialog. Any other error can be the last accessibility error or exception
/// raised while the action ran, which `AppKit` replies with whether or not the
/// action took effect: Contacts answers `Failure` after checking a card's
/// Company box, and Finder `AttributeUnsupported` after an icon's `AXOpen`.
/// `InvalidUIElement`, `APIDisabled` and `NotImplemented` normally mean the
/// request reached no handler, so they stay failures.
fn element_action_result(action: &str, error: AXError) -> CoreResult<()> {
	let cause = match error {
		AXError::Success
		| AXError::InvalidUIElement
		| AXError::APIDisabled
		| AXError::NotImplemented => {
			return ax_result(error, format!("AX action '{action}' failed"));
		},
		AXError::CannotComplete => {
			"the app did not reply in time or messaging failed, for example because the action opened \
			 a modal dialog"
		},
		_ => "the app answered with an error, which it can do even after carrying the action out",
	};
	Err(DesktopError::ax_unconfirmed(format!(
		"AX action '{action}' was requested, but its outcome could not be confirmed: {cause} \
		 ({error:?}). It may already have taken effect: observe the window before retrying"
	)))
}

fn ensure_trusted() -> CoreResult<()> {
	is_trusted().ok_or_else(|| permission::denied("Accessibility"))
}

fn create_application(pid: libc::pid_t) -> CoreResult<CFRetained<AXUIElement>> {
	// SAFETY: AXUIElementCreateApplication accepts any process id and returns a
	// +1 retained CF object.
	let raw = unsafe { AXUIElementCreateApplication(pid) };
	let pointer = NonNull::new(raw).ok_or_else(|| {
		DesktopError::ax_failed(format!("AXUIElementCreateApplication({pid}) returned null"))
	})?;
	// SAFETY: Create-rule ownership transfers the +1 AXUIElement reference into
	// CFRetained.
	Ok(unsafe { CFRetained::from_raw(pointer) })
}

/// Process `pid`'s application element, for tests that need an element a real
/// process owns.
#[cfg(test)]
pub(in crate::desktop) fn application_handle(pid: libc::pid_t) -> CoreResult<AxHandle> {
	create_application(pid).map(AxHandle::Mac)
}

fn create_system_wide() -> CFRetained<AXUIElement> {
	// SAFETY: The framework constructor returns a valid create-rule retained
	// system-wide element.
	unsafe { AXUIElement::new_system_wide() }
}

fn set_timeout(element: &AXUIElement) -> CoreResult<()> {
	let timeout = budgeted_timeout(AX_TIMEOUT_SECONDS, control::time_left()).ok_or_else(|| {
		DesktopError::timeout(
			"the desktop operation ran out of time while reading accessibility; read the window again",
		)
	})?;
	// SAFETY: The retained AX element remains valid for the synchronous timeout
	// update.
	let error = unsafe { element.set_messaging_timeout(timeout) };
	ax_result(error, "AXUIElementSetMessagingTimeout failed")
}

/// Shortest messaging timeout worth setting: zero would restore the system
/// default, far longer than any remaining budget.
const MIN_TIMEOUT_SECONDS: f32 = 0.001;

/// `normal` capped by the operation's remaining reply budget; `None` when
/// that budget cannot fund a positive timeout, so the read must not start.
fn budgeted_timeout(normal: f32, left: Option<Duration>) -> Option<f32> {
	let Some(left) = left else {
		return Some(normal);
	};
	let left = left.as_secs_f32();
	(left >= MIN_TIMEOUT_SECONDS).then(|| normal.min(left))
}

/// Whether a read that failed after `took` may be retried: only a short
/// failure, and only while the remaining budget covers another as long.
fn may_retry_busy_read(took: Duration, left: Option<Duration>) -> bool {
	took.as_secs_f32() < PROBE_TIMEOUT_SECONDS && left.is_none_or(|left| left > took)
}

#[cfg(test)]
thread_local! {
	// Includes failed lone AX calls, so the projection regression does not
	// depend on the test process having Accessibility permission.
	static SINGLE_ATTRIBUTE_READS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// Retry a transient messaging failure once on the same object. Never
/// reissue a mutation or spend a second full timeout on a stalled app.
fn retry_busy_read<T>(mut read: impl FnMut() -> Result<T, AXError>) -> Result<T, AXError> {
	let started = Instant::now();
	match read() {
		Err(AXError::CannotComplete)
			if may_retry_busy_read(started.elapsed(), control::time_left())
				&& control::check().is_ok() =>
		{
			read()
		},
		result => result,
	}
}

fn copy_attribute_result(
	element: &AXUIElement,
	attribute: &str,
) -> Result<Option<CFRetained<CFType>>, AXError> {
	#[cfg(test)]
	SINGLE_ATTRIBUTE_READS.with(|reads| reads.set(reads.get() + 1));
	let attribute = CFString::from_str(attribute);
	let mut output: *const CFType = ptr::null();
	let slot = NonNull::from(&mut output);
	// SAFETY: `slot` is writable and receives a create-rule retained CF object
	// on success.
	let error = unsafe { element.copy_attribute_value(&attribute, slot) };
	if error != AXError::Success {
		return Err(error);
	}
	let Some(pointer) = NonNull::new(output.cast_mut()) else {
		return Ok(None);
	};
	// SAFETY: AXUIElementCopyAttributeValue returns a +1 object on success.
	Ok(Some(unsafe { CFRetained::from_raw(pointer) }))
}

fn copy_attribute(element: &AXUIElement, attribute: &str) -> Option<CFRetained<CFType>> {
	copy_attribute_result(element, attribute).ok().flatten()
}

/// Reads parameterized `attribute` of `element` for `parameter`, or `None`
/// when the element does not answer it.
fn copy_parameterized(
	element: &AXUIElement,
	attribute: &str,
	parameter: &CFType,
) -> Option<CFRetained<CFType>> {
	let attribute = CFString::from_str(attribute);
	let mut output: *const CFType = ptr::null();
	// SAFETY: `output` is writable and receives a create-rule retained CF
	// object on success; the element, attribute and parameter outlive the call.
	let error = unsafe {
		element.copy_parameterized_attribute_value(&attribute, parameter, NonNull::from(&mut output))
	};
	if error != AXError::Success {
		return None;
	}
	// SAFETY: AXUIElementCopyParameterizedAttributeValue returns a +1 object
	// on success.
	NonNull::new(output.cast_mut()).map(|pointer| unsafe { CFRetained::from_raw(pointer) })
}

/// Reads an optional attribute of an element a ref names: a destroyed element
/// is a stale ref, any other failure reads as no value.
fn copy_held_attribute(
	element: &AXUIElement,
	attribute: &str,
) -> CoreResult<Option<CFRetained<CFType>>> {
	match copy_attribute_result(element, attribute) {
		Err(AXError::InvalidUIElement) => Err(element_gone()),
		result => Ok(result.ok().flatten()),
	}
}

/// The attribute's value as a `CFAbsoluteTime`, when it is a `CFDate`.
fn copy_date(element: &AXUIElement, attribute: &str) -> Option<f64> {
	let value = copy_attribute(element, attribute)?
		.downcast::<CFDate>()
		.ok()?;
	Some(value.absolute_time())
}

/// What a value write is written as: the type the element's `AXValue` has
/// now. A `CFBoolean` is not a number.
enum ValueKind {
	Date(f64),
	Number(CFRetained<CFNumber>),
	Text,
}

fn value_kind(value: Option<CFRetained<CFType>>) -> ValueKind {
	let Some(value) = value else {
		return ValueKind::Text;
	};
	match value.downcast::<CFDate>() {
		Ok(date) => ValueKind::Date(date.absolute_time()),
		Err(value) => value
			.downcast::<CFNumber>()
			.map_or(ValueKind::Text, ValueKind::Number),
	}
}

/// The attribute's value when it is a `CFNumber`; a `CFBoolean` is not one.
fn copy_number(element: &AXUIElement, attribute: &str) -> Option<CFRetained<CFNumber>> {
	copy_attribute(element, attribute)?
		.downcast::<CFNumber>()
		.ok()
}

fn copy_string(element: &AXUIElement, attribute: &str) -> Option<String> {
	let value = copy_attribute(element, attribute)?;
	if let Ok(value) = value.downcast::<CFString>() {
		Some(value.to_string())
	} else {
		None
	}
}
fn copy_required_string(element: &AXUIElement, attribute: &str) -> CoreResult<String> {
	required_string(copy_attribute_result(element, attribute), attribute)
}

/// A read of `attribute` that must be a string.
fn required_string(
	value: Result<Option<CFRetained<CFType>>, AXError>,
	attribute: &str,
) -> CoreResult<String> {
	value
		.map_err(|error| ax_error(error, format!("copying {attribute} failed")))?
		.ok_or_else(|| DesktopError::ax_failed(format!("copying {attribute} returned no value")))?
		.downcast::<CFString>()
		.map(|value| value.to_string())
		.map_err(|_| DesktopError::ax_failed(format!("{attribute} was not a string")))
}

fn copy_bool(element: &AXUIElement, attribute: &str) -> Option<bool> {
	copy_attribute(element, attribute)?
		.downcast::<CFBoolean>()
		.ok()
		.map(|value| value.as_bool())
}

fn copy_range(element: &AXUIElement, attribute: &str) -> Option<CFRange> {
	let value = copy_attribute(element, attribute)?
		.downcast::<AXValue>()
		.ok()?;
	let mut range = CFRange { location: 0, length: 0 };
	// SAFETY: The output is a live CFRange and the AXValue accessor validates
	// the requested type before writing it.
	unsafe { value.value(AXValueType::CFRange, NonNull::from(&mut range).cast()) }.then_some(range)
}

fn copy_element(element: &AXUIElement, attribute: &str) -> Option<CFRetained<AXUIElement>> {
	copy_attribute(element, attribute)?
		.downcast::<AXUIElement>()
		.ok()
}

fn copy_elements(
	element: &AXUIElement,
	attribute: &str,
) -> CoreResult<Vec<CFRetained<AXUIElement>>> {
	retry_busy_read(|| copy_attribute_result(element, attribute))
		.map_err(|error| ax_error(error, format!("copying {attribute} failed")))?
		.and_then(element_array)
		.ok_or_else(|| DesktopError::ax_failed(format!("copying {attribute} returned no elements")))
}

fn copy_elements_optional(
	element: &AXUIElement,
	attribute: &str,
) -> Option<Vec<CFRetained<AXUIElement>>> {
	element_array(copy_attribute(element, attribute)?)
}

fn element_list(value: CFRetained<CFType>) -> Option<CFRetained<CFArray<CFType>>> {
	let array = value.downcast::<CFArray>().ok()?;
	// SAFETY: AXWindows, AXChildren and visible subsets contain CF objects.
	Some(unsafe { CFRetained::cast_unchecked::<CFArray<CFType>>(array) })
}

fn element_array(value: CFRetained<CFType>) -> Option<Vec<CFRetained<AXUIElement>>> {
	Some(
		element_list(value)?
			.iter()
			.filter_map(|value| value.downcast::<AXUIElement>().ok())
			.collect(),
	)
}

/// Keep the provider's visible portion when a full child list cannot fit
/// in this walk. A subset never proves uniqueness or removal. The array
/// from the batch stays borrowed until the chosen handles are retained.
fn walk_children(
	props: &mut AxProps,
	mut children: Result<Option<CFRetained<CFType>>, AXError>,
	limit: u32,
	mut read: impl FnMut(&str) -> Result<Option<CFRetained<CFType>>, AXError>,
) -> Vec<AxHandle> {
	if matches!(children, Err(AXError::CannotComplete)) && limit > 0 && control::check().is_ok() {
		children = read("AXChildren");
	}
	props.partial |= !answered(&children);
	if matches!(children, Err(AXError::CannotComplete)) {
		props.unread_children = UNKNOWN_UNREAD_CHILDREN;
	}
	let Ok(Some(value)) = children else {
		return Vec::new();
	};
	let Some(all) = element_list(value) else {
		props.partial = true;
		props.unread_children = UNKNOWN_UNREAD_CHILDREN;
		return Vec::new();
	};
	props.child_count = u32::try_from(all.len()).unwrap_or(u32::MAX);
	if limit == 0 {
		props.unread_children = props.child_count;
		return Vec::new();
	}
	let mut visible = |attribute| {
		read(attribute)
			.ok()
			.flatten()
			.and_then(element_list)
			.filter(|list| !list.is_empty())
	};
	let subset = if props.child_count > limit {
		visible("AXVisibleChildren").or_else(|| match props.native_role.as_str() {
			"AXTable" | "AXOutline" => visible("AXVisibleRows"),
			_ => None,
		})
	} else {
		None
	};
	let handles: Vec<_> = subset
		.as_deref()
		.unwrap_or(&all)
		.iter()
		.take(limit as usize)
		.filter_map(|value| value.downcast::<AXUIElement>().ok().map(AxHandle::Mac))
		.collect();
	// The number collected is bounded by the caller's u32 limit.
	props.unread_children =
		props.child_count - u32::try_from(handles.len()).expect("bounded child count");
	handles
}

fn copy_attribute_names(element: &AXUIElement) -> CoreResult<Vec<CFRetained<CFType>>> {
	let mut output: *const CFArray = ptr::null();
	let slot = NonNull::from(&mut output);
	// SAFETY: `slot` is writable and receives a create-rule retained CFArray on
	// success.
	let error = unsafe { element.copy_attribute_names(slot) };
	ax_result(error, "AXUIElementCopyAttributeNames failed")?;
	let pointer = NonNull::new(output.cast_mut())
		.ok_or_else(|| DesktopError::ax_failed("AX attribute names returned null"))?;
	// SAFETY: The successful copy call returned this array at +1 retain count.
	let array: CFRetained<CFArray> = unsafe { CFRetained::from_raw(pointer) };
	// SAFETY: AXUIElementCopyAttributeNames returns a CFArray of CFString
	// CFTypes.
	let array = unsafe { CFRetained::cast_unchecked::<CFArray<CFType>>(array) };
	Ok(array.iter().collect())
}

/// The actions a walk read, none when the element would not say. After a
/// timeout, `role` tells a slow element from an app that stopped answering,
/// which every element left would wait out.
fn recover_actions(
	actions: Result<Vec<String>, AXError>,
	role: impl FnOnce() -> Result<Option<CFRetained<CFType>>, AXError>,
) -> CoreResult<Vec<String>> {
	if matches!(actions, Err(AXError::CannotComplete)) {
		control::check()?;
		if matches!(role(), Err(AXError::CannotComplete)) {
			return Err(DesktopError::timeout(
				"the application did not answer the accessibility action read or the AXRole probe",
			));
		}
	}
	Ok(actions.unwrap_or_default())
}

fn copy_strings_from_action_names(element: &AXUIElement) -> CoreResult<Vec<String>> {
	copy_action_names(element).map_err(|error| ax_error(error, "reading AX action names failed"))
}

fn copy_action_names(element: &AXUIElement) -> Result<Vec<String>, AXError> {
	let mut output: *const CFArray = ptr::null();
	let slot = NonNull::from(&mut output);
	// SAFETY: `slot` is writable and receives a create-rule retained CFArray on
	// success.
	let error = unsafe { element.copy_action_names(slot) };
	if error != AXError::Success {
		return Err(error);
	}
	let pointer = NonNull::new(output.cast_mut()).ok_or(AXError::Failure)?;
	// SAFETY: The successful copy call returned this array at +1 retain count.
	let array: CFRetained<CFArray> = unsafe { CFRetained::from_raw(pointer) };
	// SAFETY: AXUIElementCopyActionNames returns a CFArray of CFString CFTypes.
	let array = unsafe { CFRetained::cast_unchecked::<CFArray<CFType>>(array) };
	Ok(array
		.iter()
		.filter_map(|value| {
			value
				.downcast::<CFString>()
				.ok()
				.map(|value| value.to_string())
		})
		.collect())
}

fn bounds(element: &AXUIElement) -> Option<AxBounds> {
	let position = copy_attribute(element, "AXPosition")?;
	let size = copy_attribute(element, "AXSize")?;
	frame(&position, &size)
}

/// The bounds an `AXPosition` and `AXSize` value pair describe.
fn frame(position: &CFType, size: &CFType) -> Option<AxBounds> {
	let position = position.downcast_ref::<AXValue>()?;
	let size = size.downcast_ref::<AXValue>()?;
	let mut point = CGPoint { x: 0.0, y: 0.0 };
	let mut dimensions = CGSize { width: 0.0, height: 0.0 };
	// SAFETY: The output pointer targets a live CGPoint and the requested type
	// matches AXPosition.
	let got_point =
		unsafe { position.value(AXValueType::CGPoint, NonNull::from(&mut point).cast()) };
	// SAFETY: The output pointer targets a live CGSize and the requested type
	// matches AXSize.
	let got_size = unsafe { size.value(AXValueType::CGSize, NonNull::from(&mut dimensions).cast()) };
	if !got_point || !got_size {
		return None;
	}
	Some(AxBounds {
		x:      point.x,
		y:      point.y,
		width:  dimensions.width,
		height: dimensions.height,
	})
}

fn retained_element(pointer: *const AXUIElement) -> CoreResult<CFRetained<AXUIElement>> {
	let pointer = NonNull::new(pointer.cast_mut())
		.ok_or_else(|| DesktopError::ax_failed("AX operation returned a null element"))?;
	// SAFETY: Successful AX copy operations return their output element at +1
	// retain count.
	Ok(unsafe { CFRetained::from_raw(pointer) })
}

pub(in crate::desktop) fn viewer_subrole(handle: &AxHandle) -> Option<String> {
	copy_string(mac_handle(handle).ok()?, "AXSubrole")
}

// The test-only handle variants make this fallible under `cfg(test)`; keep one
// call contract.
#[cfg_attr(
	not(test),
	allow(clippy::unnecessary_wraps, reason = "the test-only handle variants are fallible")
)]
pub(super) fn mac_handle(handle: &AxHandle) -> CoreResult<&AXUIElement> {
	match handle {
		AxHandle::Mac(element) => Ok(element),
		#[cfg(test)]
		_ => Err(DesktopError::ax_failed("non-macOS AX handle passed to MacAx")),
	}
}

/// The process owning the element `h` names.
pub(super) fn handle_pid(h: &AxHandle) -> CoreResult<libc::pid_t> {
	element_pid(mac_handle(h)?)
}

fn bounds_matches_window(bounds: AxBounds, window: &DesktopWindow) -> bool {
	(bounds.x - f64::from(window.x)).abs() <= 2.0
		&& (bounds.y - f64::from(window.y)).abs() <= 2.0
		&& (bounds.width - f64::from(window.width)).abs() <= 2.0
		&& (bounds.height - f64::from(window.height)).abs() <= 2.0
}

/// The element's own name for `action`, matched regardless of case: `ax()`
/// lists actions in lowercase.
fn supported_action<'a>(available: &'a [String], action: &str) -> Option<&'a String> {
	let requested = native_action_name(action);
	available
		.iter()
		.find(|name| name.eq_ignore_ascii_case(&requested))
}

/// Renders an AX attribute value as stable, agent-readable text for
/// [`AxProps::value`] and `attributes()`.
///
/// Numbers print as numbers, dates as the local ISO-8601 time that `setValue`
/// takes back, and element references as titles or descriptions. Boxed
/// `AXValue` ranges, geometry and error codes are JSON objects encoded as text.
fn stringify_value(value: &CFType) -> String {
	if let Some(string) = value.downcast_ref::<CFString>() {
		return string.to_string();
	}
	if let Some(boolean) = value.downcast_ref::<CFBoolean>() {
		return boolean.as_bool().to_string();
	}
	if let Some(number) = value.downcast_ref::<CFNumber>() {
		return stringify_number(number);
	}
	if let Some(date) = value.downcast_ref::<CFDate>() {
		// Without the zone a read still names the right instant, in UTC.
		let zone = system_zone();
		return date::format_local(date.absolute_time(), |at| {
			zone
				.as_ref()
				.map_or(0, |zone| zone.seconds_from_gmt(at) as i64)
		});
	}
	if let Some(element) = value.downcast_ref::<AXUIElement>() {
		return nonempty(copy_string(element, "AXTitle"))
			.or_else(|| nonempty(copy_string(element, "AXDescription")))
			.unwrap_or_default();
	}
	// A URL's description carries its object's address, so two reads of one
	// link would never compare equal.
	if let Some(url) = value.downcast_ref::<CFURL>() {
		return url.string().to_string();
	}
	if let Some(value) = value.downcast_ref::<AXValue>() {
		return stringify_ax_value(value).unwrap_or_else(|| "<unreadable AXValue>".to_string());
	}
	format!("{value:?}")
}

fn stringify_ax_value(value: &AXValue) -> Option<String> {
	// SAFETY: Reading the type of a live AXValue has no preconditions.
	let kind = unsafe { value.r#type() };
	match kind {
		AXValueType::CFRange => {
			let mut range = CFRange { location: 0, length: 0 };
			// SAFETY: The output points to a live CFRange matching `kind`.
			unsafe { value.value(kind, NonNull::from(&mut range).cast()) }
				.then(|| format!(r#"{{"location":{},"length":{}}}"#, range.location, range.length))
		},
		AXValueType::CGPoint => {
			let mut point = CGPoint::ZERO;
			// SAFETY: The output points to a live CGPoint matching `kind`.
			unsafe { value.value(kind, NonNull::from(&mut point).cast()) }.then(|| {
				format!(r#"{{"x":{},"y":{}}}"#, json_coordinate(point.x), json_coordinate(point.y))
			})
		},
		AXValueType::CGSize => {
			let mut size = CGSize::ZERO;
			// SAFETY: The output points to a live CGSize matching `kind`.
			unsafe { value.value(kind, NonNull::from(&mut size).cast()) }.then(|| {
				format!(
					r#"{{"width":{},"height":{}}}"#,
					json_coordinate(size.width),
					json_coordinate(size.height)
				)
			})
		},
		AXValueType::CGRect => {
			let mut rect = CGRect::ZERO;
			// SAFETY: The output points to a live CGRect matching `kind`.
			unsafe { value.value(kind, NonNull::from(&mut rect).cast()) }.then(|| {
				format!(
					r#"{{"x":{},"y":{},"width":{},"height":{}}}"#,
					json_coordinate(rect.origin.x),
					json_coordinate(rect.origin.y),
					json_coordinate(rect.size.width),
					json_coordinate(rect.size.height)
				)
			})
		},
		AXValueType::AXError => {
			let mut error = AXError::Failure;
			// SAFETY: The output points to a live AXError matching `kind`.
			unsafe { value.value(kind, NonNull::from(&mut error).cast()) }
				.then(|| format!(r#"{{"error":{}}}"#, error.0))
		},
		_ => None,
	}
}

/// JSON has no non-finite numbers. Use float debug formatting for finite
/// coordinates to keep scientific notation for large and small magnitudes.
fn json_coordinate(number: f64) -> impl fmt::Display {
	fmt::from_fn(move |f| {
		if number.is_finite() {
			fmt::Debug::fmt(&number, f)
		} else {
			f.write_str("null")
		}
	})
}

/// Formats a `CFNumber` at its stored precision: `Float32` values read back
/// as `f32` so `0.185` does not widen to `0.18500000238418579`. An integer
/// past `i64` (an unsigned value CF keeps in 128 bits) shows as its nearest
/// `f64` in scientific notation, which does not pass for its exact digits.
fn stringify_number(number: &CFNumber) -> String {
	let text = if !number.is_float_type() {
		Some(
			exact_i64(number).map_or_else(|| format!("{:e}", approximate_f64(number)), bounded_number),
		)
	} else if number.byte_size() <= 4 {
		number.as_f32().map(bounded_number)
	} else {
		number.as_f64().map(bounded_number)
	};
	text.unwrap_or_default()
}

fn nonempty(value: Option<String>) -> Option<String> {
	value.filter(|value| !value.is_empty())
}

fn ax_result(error: AXError, context: impl Into<String>) -> CoreResult<()> {
	(error == AXError::Success).ok_or_else(|| ax_error(error, context))
}

/// `InvalidUIElement` means the element itself is gone (its view was removed
/// or its window closed), so the ref that named it is stale.
fn ax_error(error: AXError, context: impl Into<String>) -> DesktopError {
	if error == AXError::InvalidUIElement {
		element_gone()
	} else {
		DesktopError::ax_failed(format!("{} ({error:?})", context.into()))
	}
}

fn element_gone() -> DesktopError {
	DesktopError::stale_ref("the element no longer exists; re-run ax()/find()")
}

#[cfg(test)]
mod tests {
	use std::{
		cell::{Cell, RefCell},
		ptr::NonNull,
		time::{Duration, Instant},
	};

	use objc2_application_services::{AXError, AXUIElement, AXValue, AXValueType};
	use objc2_core_foundation::{
		CFArray, CFNumber, CFRange, CFRetained, CFString, CFType, CFURL, CGPoint, CGRect, CGSize,
		Type, kCFNull,
	};
	use serde_json::{Value, json};

	use super::{
		AX_TIMEOUT_SECONDS, AttachedCandidate, AxWindowRecord, CHILDREN, DESCRIPTION, ENABLED,
		FocusedWindow, KeyDestination, KeyFocus, NUMBER_POLL, NUMBER_SETTLE, NodeRead, NodeValues,
		NumberField, NumberTarget, ROLE, TITLE, TextField, TextSurface, VALUE, ValueKind,
		WindowContent, ax_result, content_owner, create_system_wide, element_action_result,
		focused_window, is_outside_windows, may_borrow_focus, menu_window, not_settable,
		number_reached, number_readback, parse_number, perform_choosing, replace_utf16_selection,
		replace_whole_value, required_string, secure_subrole, select_attached, shows_secure_mask,
		standard_window_subrole, stringify_number, stringify_value, takes_inserted_text,
		target_window, value_before_write, value_kind, window_records_of, write_number,
	};
	use crate::desktop::error::{CoreResult, DesktopError, ErrorCode};

	#[test]
	fn a_minimized_root_requires_the_requested_id_not_its_visible_sibling() {
		let windows = [(17, Some(false)), (42, Some(true)), (51, None)];
		let root = |wid| {
			super::minimized_element(wid, windows, |(id, _)| Some(*id), |(_, minimized)| *minimized)
		};
		assert_eq!(root(42), Some((42, Some(true))));
		assert_eq!(root(17), None);
		assert_eq!(root(51), None);
		assert_eq!(root(99), None);
	}

	#[test]
	fn an_unreadable_window_subrole_is_unknown_not_a_dialog() {
		// The real system-wide AX element has no window subrole: an unsupported
		// attribute, like a failed window read, cannot classify a dialog.
		assert_eq!(standard_window_subrole(&create_system_wide()), None);
	}

	#[test]
	fn batched_values_read_like_lone_reads() {
		let mut no_value = AXError::NoValue;
		// SAFETY: An AXError-typed AXValue copies the one AXError it points at.
		let error =
			unsafe { AXValue::new(AXValueType::AXError, NonNull::from(&mut no_value).cast()) }
				.unwrap();
		let title = CFString::from_static_str("Save");
		// SAFETY: kCFNull is a process-lifetime constant.
		let null = unsafe { kCFNull }.unwrap();
		let entries: [&CFType; 3] = [&title, &error, null];
		let values =
			NodeValues::from_batch(Ok(CFArray::from_objects(&entries)), TITLE..ENABLED, |_| {
				unreachable!("an answered batch needs no lone reads")
			});
		let title = values
			.get(TITLE)
			.unwrap()
			.unwrap()
			.downcast::<CFString>()
			.unwrap();
		assert_eq!(title.to_string(), "Save");
		assert_eq!(values.get(VALUE).unwrap_err(), AXError::NoValue);
		assert!(values.get(DESCRIPTION).unwrap().is_none());
		assert_eq!(values.get(CHILDREN).unwrap_err(), AXError::Failure);

		let gone = NodeValues::from_batch(
			Err(AXError::InvalidUIElement),
			NodeRead::Walk.attributes(),
			|_| unreachable!("a destroyed element needs no lone reads"),
		);
		assert_eq!(gone.get(TITLE).unwrap_err(), AXError::InvalidUIElement);
		let role = required_string(gone.get(ROLE), "AXRole").unwrap_err();
		assert_eq!(role.code, ErrorCode::StaleRef);
	}

	#[test]
	fn unanswered_batch_falls_back_to_lone_reads() {
		let role = CFString::from_static_str("AXTextArea");
		let role: &CFType = &role;
		let mut asked = Vec::new();
		let values = NodeValues::from_batch(
			Err(AXError::CannotComplete),
			NodeRead::Walk.attributes(),
			|index| {
				asked.push(index);
				match index {
					ROLE => Ok(Some(role.retain())),
					VALUE => Err(AXError::CannotComplete),
					_ => Ok(None),
				}
			},
		);
		let mut expected: Vec<_> = NodeRead::Walk.attributes().collect();
		expected.retain(|index| !super::IDENTITY_ONLY.contains(index));
		assert_eq!(asked, expected);
		assert_eq!(asked.len(), 8);
		assert_eq!(required_string(values.get(ROLE), "AXRole").unwrap(), "AXTextArea");
		assert_eq!(values.get(VALUE).unwrap_err(), AXError::CannotComplete);
		assert!(values.get(TITLE).unwrap().is_none());
	}

	#[test]
	fn a_transient_batch_failure_recovers_the_whole_identity_but_a_gone_element_stays_stale() {
		let role = CFString::from_static_str("AXButton");
		let title = CFString::from_static_str("Save");
		// SAFETY: kCFNull is a process-lifetime constant.
		let null: &CFType = unsafe { kCFNull }.unwrap();
		let mut entries = [null; NodeRead::Walk.attributes().end];
		entries[ROLE] = &role;
		entries[TITLE] = &title;
		let read = |error| {
			let mut replies = [Err(error), Ok(CFArray::from_objects(&entries))].into_iter();
			let node = NodeValues::recover(
				|| replies.next().unwrap(),
				NodeRead::Walk,
				|_| unreachable!("no lossy per-field reads needed"),
			)?;
			super::element_props(&node, 0, super::WalkBounds::Skip)
		};
		let button = read(AXError::CannotComplete).unwrap();
		assert_eq!(button.title.as_deref(), Some("Save"));
		assert!(button.identity.is_some());
		assert_eq!(read(AXError::InvalidUIElement).unwrap_err().code, ErrorCode::StaleRef);
	}

	#[test]
	fn a_silent_batch_and_role_stop_the_walk_instead_of_timing_out_on_every_field() {
		let result = NodeValues::recover(
			|| Err(AXError::CannotComplete),
			NodeRead::Walk,
			|index| {
				assert_eq!(index, ROLE, "a silent app should not be asked for optional fields");
				Err(AXError::CannotComplete)
			},
		);
		assert_eq!(result.err().map(|error| error.code), Some(ErrorCode::Timeout));
	}

	#[test]
	fn only_an_app_that_stopped_answering_fails_an_action_read() {
		use crate::desktop::control::{CancellationSource, with_token_for_test};
		let silent =
			|| super::recover_actions(Err(AXError::CannotComplete), || Err(AXError::CannotComplete));
		assert_eq!(silent().unwrap_err().code, ErrorCode::Timeout);
		assert!(
			super::recover_actions(Err(AXError::CannotComplete), || Ok(None))
				.unwrap()
				.is_empty()
		);
		let refused =
			super::recover_actions(Err(AXError::Failure), || unreachable!("the app answered"));
		assert!(refused.unwrap().is_empty());
		let source = CancellationSource::default();
		let token = source.token();
		source.cancel();
		assert_eq!(with_token_for_test(&token, silent).unwrap_err().code, ErrorCode::Cancelled);
	}

	fn table_props() -> super::AxProps {
		let role = CFString::from_static_str("AXTable");
		// SAFETY: kCFNull is a process-lifetime constant.
		let null: &CFType = unsafe { kCFNull }.unwrap();
		let mut entries = [null; NodeRead::Walk.attributes().end];
		entries[ROLE] = &role;
		let values = NodeValues::from_batch(
			Ok(CFArray::from_objects(&entries)),
			NodeRead::Walk.attributes(),
			|_| unreachable!(),
		);
		super::element_props(&values, 0, super::WalkBounds::Skip).unwrap()
	}

	fn child_list(children: &[&AXUIElement]) -> CFRetained<CFType> {
		let list = CFArray::from_objects(children);
		let value: &CFType = list.as_opaque();
		value.retain()
	}

	#[test]
	fn an_oversized_table_yields_the_visible_rows_but_never_a_complete_tree() {
		let first = create_system_wide();
		let visible = super::create_application(std::process::id().cast_signed()).unwrap();
		let mut props = table_props();
		let all = child_list(&[&first, &visible]);
		let children = super::walk_children(&mut props, Ok(Some(all)), 1, |name| match name {
			"AXVisibleChildren" => Err(AXError::AttributeUnsupported),
			"AXVisibleRows" => Ok(Some(child_list(&[&visible]))),
			_ => unreachable!(),
		});
		assert!(children == [super::AxHandle::Mac(visible)]);
		assert_eq!((props.child_count, props.unread_children), (2, 1));
	}

	#[test]
	fn a_busy_children_reply_is_retried_and_a_persistent_failure_is_not_an_empty_tree() {
		let child = create_system_wide();
		let mut props = table_props();
		let children = super::walk_children(&mut props, Err(AXError::CannotComplete), 1, |name| {
			assert_eq!(name, "AXChildren");
			Ok(Some(child_list(&[&child])))
		});
		assert!(children == [super::AxHandle::Mac(child)]);
		assert_eq!(props.unread_children, 0);
		let mut props = table_props();
		let children = super::walk_children(&mut props, Err(AXError::CannotComplete), 1, |_| {
			Err(AXError::CannotComplete)
		});
		assert!(children.is_empty() && props.partial);
		assert_eq!(props.unread_children, super::UNKNOWN_UNREAD_CHILDREN);
	}

	#[test]
	fn fingerprint_decoding_does_not_query_an_ax_element_value() {
		use super::{SINGLE_ATTRIBUTE_READS, read_as_values};
		let role = CFString::from_static_str("AXRadioGroup");
		let title = CFString::from_static_str("Choice");
		let child = create_system_wide();
		// SAFETY: kCFNull is a process-lifetime constant.
		let null = unsafe { kCFNull }.unwrap();
		let entries: Vec<&CFType> = NodeRead::Props
			.attributes()
			.map(|index| -> &CFType {
				match index {
					ROLE => &role,
					TITLE => &title,
					VALUE => &child,
					_ => null,
				}
			})
			.collect();
		let values = NodeValues::from_batch(
			Ok(CFArray::from_objects(&entries)),
			NodeRead::Props.attributes(),
			|_| unreachable!("an answered batch needs no lone reads"),
		);
		SINGLE_ATTRIBUTE_READS.with(|reads| reads.set(0));
		assert!(read_as_values(&values, None).unwrap().is_some());
		assert_eq!(SINGLE_ATTRIBUTE_READS.with(|reads| reads.get()), 0);
	}

	#[test]
	fn a_field_named_by_its_text_confirms_a_write_only_when_its_value_reads_it() {
		use super::{
			MacAx, SINGLE_ATTRIBUTE_READS, WalkBounds, element_props, read_as_values, require_read_as,
		};
		use crate::desktop::ax::{AxHandle, AxRegistry, Uniqueness, confirm_read_as};
		let role = CFString::from_static_str("AXTextField");
		let before = CFString::from_static_str("A1");
		let written = CFString::from_static_str("E1");
		let other = CFString::from_static_str("E2");
		let batch = |title: &CFType, value: &CFType| {
			// SAFETY: kCFNull is a process-lifetime constant.
			let null = unsafe { kCFNull }.unwrap();
			let entries: Vec<&CFType> = NodeRead::Props
				.attributes()
				.map(|index| match index {
					ROLE => &role,
					TITLE => title,
					VALUE => value,
					_ => null,
				})
				.collect();
			NodeValues::from_batch(
				Ok(CFArray::from_objects(&entries)),
				NodeRead::Props.attributes(),
				|_| unreachable!("an answered batch needs no lone reads"),
			)
		};
		let read = batch(&before, &before);
		let registered = element_props(&read, 0, WalkBounds::Skip).unwrap();
		for (value, confirmed) in [(&written, true), (&other, false)] {
			let mut registry = AxRegistry::default();
			let reference = registry.register(
				&mut MacAx,
				"fixture",
				1,
				AxHandle::Test(1),
				&registered,
				Uniqueness::Unknown,
			);
			let _scope = registry.expect_read_as(&reference).unwrap();
			require_read_as(|| read_as_values(&read, None)).unwrap();
			let after = batch(&written, value);
			SINGLE_ATTRIBUTE_READS.with(|reads| reads.set(0));
			let result =
				confirm_read_as("the text", Some("E1"), |holds| read_as_values(&after, holds));
			assert_eq!(result.is_ok(), confirmed, "{result:?}");
			assert_eq!(SINGLE_ATTRIBUTE_READS.with(|reads| reads.get()), 0);
		}
	}

	#[test]
	fn a_control_without_a_label_of_its_own_is_named_by_its_linked_label() {
		use super::linked_label;

		let link = create_system_wide();
		let link: &CFType = &link;
		let text =
			|text: &'static str| -> CFRetained<CFType> { CFString::from_static_str(text).into() };
		let mut reads = Vec::new();
		let mut label = |value: Result<Option<&'static str>, AXError>, title| {
			reads.clear();
			linked_label(Some(link), |_, attribute| {
				reads.push(attribute.to_owned());
				match attribute {
					"AXValue" => value.map(|value| value.map(text)),
					_ => Ok(Some(text(title))),
				}
			})
		};
		// SwiftUI's toggle label is static text, named by its value.
		assert_eq!(label(Ok(Some("Launch at login")), "x"), Ok(Some("Launch at login".into())));
		// An empty or missing value falls back to the label's title.
		assert_eq!(label(Ok(Some("")), "Mode"), Ok(Some("Mode".into())));
		assert_eq!(label(Err(AXError::NoValue), "Mode"), Ok(Some("Mode".into())));
		// A read the app did not answer is no name, and says so.
		assert_eq!(label(Err(AXError::CannotComplete), "Mode"), Err(AXError::CannotComplete));
		assert_eq!(reads, ["AXValue"]);
		// No link, or a link that is not an element, reads nothing.
		let unread = |_: &AXUIElement, _: &str| -> Result<Option<CFRetained<CFType>>, AXError> {
			unreachable!("no label to read")
		};
		assert_eq!(linked_label(None, unread), Ok(None));
		assert_eq!(linked_label(Some(&*text("Mode")), unread), Ok(None));
	}

	#[test]
	fn only_an_element_whose_app_answered_every_identifying_attribute_has_an_identity() {
		use super::{
			HELP, MacAx, WalkBounds, answered, element_props, read_as_values, read_identity,
			require_read_as,
		};
		use crate::desktop::ax::{AxHandle, AxRegistry, Uniqueness};

		let error = |mut code: AXError| {
			// SAFETY: An AXError-typed AXValue copies the one AXError it points
			// at.
			unsafe { AXValue::new(AXValueType::AXError, NonNull::from(&mut code).cast()) }.unwrap()
		};
		let role = CFString::from_static_str("AXButton");
		let title = CFString::from_static_str("Go");
		let no_value = error(AXError::NoValue);
		let unsupported = error(AXError::AttributeUnsupported);
		let busy = error(AXError::CannotComplete);
		let failed = error(AXError::Failure);
		// SAFETY: kCFNull is a process-lifetime constant.
		let null = unsafe { kCFNull }.unwrap();
		// One walk read, in `NODE_ATTRIBUTES` order, with `help` as its `AXHelp`.
		let walk_as = |title: &CFType, help: &CFType| {
			let entries: [&CFType; 16] = [
				null,
				&role,
				title,
				&no_value,
				null,
				null,
				null,
				null,
				&unsupported,
				null,
				null,
				help,
				null,
				null,
				null,
				null,
			];
			NodeValues::from_batch(
				Ok(CFArray::from_objects(&entries)),
				NodeRead::Walk.attributes(),
				|_| unreachable!("an answered batch needs no lone reads"),
			)
		};
		let walk = |help: &CFType| walk_as(&title, help);
		let go = Some("Go".to_string());
		let identity = |values: &NodeValues| read_identity(values, "AXButton", [&go, &None, &None]);
		// Missing and unsupported attributes are the same answer.
		let answered_none = identity(&walk(&no_value)).unwrap();
		assert_eq!(identity(&walk(&unsupported)), Some(answered_none));
		assert!(answered(&walk(&no_value).get(CHILDREN)));
		// A read that failed outright is an answer of its own, the same on
		// every read.
		let failing = identity(&walk(&failed)).unwrap();
		assert_ne!(failing, answered_none);
		assert_eq!(identity(&walk(&failed)), Some(failing));
		// One the app was too busy to answer leaves no identity.
		assert!(identity(&walk(&busy)).is_none());

		// HELP can be unanswered while the role and chosen title are known.
		// Both the original ref and the action-time check use those labels,
		// not the broader identity's completeness.
		let stop = CFString::from_static_str("Stop");
		for help in [&no_value, &busy] {
			let registered = element_props(&walk(help), 0, WalkBounds::Skip).unwrap();
			assert!(registered.label_complete);
			let changed_values = walk_as(&stop, &busy);
			let changed = element_props(&changed_values, 0, WalkBounds::Skip).unwrap();
			assert!(changed.partial);
			assert!(changed.label_complete);
			let mut registry = AxRegistry::default();
			let reference = registry.register(
				&mut MacAx,
				"fixture",
				1,
				AxHandle::Test(1),
				&registered,
				Uniqueness::Unknown,
			);
			let scope = registry.expect_read_as(&reference).unwrap();
			let error = require_read_as(|| read_as_values(&changed_values, None)).unwrap_err();
			assert_eq!(error.code, crate::desktop::error::ErrorCode::StaleRef);
			assert!(scope.finish());
		}
		// An unanswered higher-priority title really can hide the label.
		assert!(
			!element_props(&walk_as(&busy, &no_value), 0, WalkBounds::Skip)
				.unwrap()
				.label_complete
		);

		// A batch that fails as a whole falls back to lone reads without the
		// identity-only attributes, so the element has no identity.
		let role: &CFType = &role;
		let lone = NodeValues::from_batch(
			Err(AXError::CannotComplete),
			NodeRead::Walk.attributes(),
			|index| match index {
				ROLE => Ok(Some(role.retain())),
				HELP => unreachable!("the fallback skips identity-only attributes"),
				CHILDREN => Err(AXError::Failure),
				_ => Err(AXError::NoValue),
			},
		);
		assert!(identity(&lone).is_none());
		assert!(!answered(&lone.get(CHILDREN)));
	}

	#[test]
	fn a_ref_probe_refuses_when_the_user_picks_its_app_while_it_blocks() {
		use super::checked_ref_read;
		use crate::desktop::error::ErrorCode;

		let front = std::cell::Cell::new(Some(9));
		let result = checked_ref_read(
			|| front.get(),
			|| {
				front.set(Some(7));
				Ok((7, None))
			},
		);
		assert_eq!(result.unwrap_err().code, ErrorCode::UserIntervened);
		// A target already in front, or one that stays behind, still passes
		// the check even when its fingerprint was unanswered.
		assert!(checked_ref_read(|| Some(7), || Ok((7, None))).is_ok());
		assert!(checked_ref_read(|| Some(9), || Ok((7, None))).is_ok());
	}

	#[test]
	fn a_field_without_a_label_is_named_by_its_placeholder() {
		use super::{PLACEHOLDER, TITLE_ELEMENT, WalkBounds, labelled_props};

		let role = CFString::from_static_str("AXTextField");
		let role: &CFType = &role;
		let due = CFString::from_static_str("Due");
		let due: &CFType = &due;
		let add_date = CFString::from_static_str("Add Date");
		let add_date: &CFType = &add_date;
		let mut busy = AXError::CannotComplete;
		// SAFETY: An AXError-typed AXValue copies the one AXError it points at.
		let busy =
			unsafe { AXValue::new(AXValueType::AXError, NonNull::from(&mut busy).cast()) }.unwrap();
		let mut failure = AXError::Failure;
		// SAFETY: as for `busy`.
		let failure =
			unsafe { AXValue::new(AXValueType::AXError, NonNull::from(&mut failure).cast()) }.unwrap();
		// SAFETY: kCFNull is a process-lifetime constant.
		let null: &CFType = unsafe { kCFNull }.unwrap();
		let link = create_system_wide();
		let link: &CFType = &link;
		// One walk read of a Reminders date field, with `title` and
		// `description` as its own labels and `link` as its `AXTitleUIElement`,
		// whose text `label` answers.
		let read = |title: &CFType,
		            description: &CFType,
		            placeholder: &CFType,
		            link: &CFType,
		            label: Result<Option<&'static str>, AXError>| {
			let mut entries = [null; NodeRead::Walk.attributes().end];
			entries[ROLE] = role;
			entries[TITLE] = title;
			entries[DESCRIPTION] = description;
			entries[PLACEHOLDER] = placeholder;
			entries[TITLE_ELEMENT] = link;
			let values = NodeValues::from_batch(
				Ok(CFArray::from_objects(&entries)),
				NodeRead::Walk.attributes(),
				|_| unreachable!("an answered batch needs no lone reads"),
			);
			let text =
				|text: &'static str| -> CFRetained<CFType> { CFString::from_static_str(text).into() };
			labelled_props(&values, 0, WalkBounds::Skip, |_, attribute| match attribute {
				"AXValue" => label.map(|label| label.map(text)),
				_ => Ok(None),
			})
			.unwrap()
		};
		let field = |title: &CFType, description: &CFType, placeholder: &CFType| {
			read(title, description, placeholder, null, Ok(None))
		};
		let unlabeled = field(null, null, add_date);
		assert_eq!(unlabeled.description.as_deref(), Some("Add Date"));
		assert!(!unlabeled.partial);
		// A label of its own wins.
		assert_eq!(field(null, due, add_date).description.as_deref(), Some("Due"));
		let titled = field(due, null, add_date);
		assert_eq!(titled.title.as_deref(), Some("Due"));
		assert_eq!(titled.description, None);
		// A linked label names an unlabelled field and outranks its
		// placeholder, but not a description of its own.
		let linked = read(null, null, add_date, link, Ok(Some("Mode")));
		assert_eq!((linked.title.as_deref(), linked.description), (Some("Mode"), None));
		assert!(!linked.partial);
		let described = read(null, due, null, link, Ok(Some("Mode")));
		assert_eq!((described.title, described.description.as_deref()), (None, Some("Due")));
		// A placeholder or linked label the app was too busy to answer leaves
		// the field unnamed by it and without an identity, so no ref is
		// matched by its name.
		let unanswered = field(null, null, &busy);
		assert_eq!(unanswered.description, None);
		assert!(unanswered.partial);
		let unread = read(null, null, null, link, Err(AXError::CannotComplete));
		assert_eq!(unread.title, None);
		assert!(unread.partial);
		assert!(unread.label_complete);
		let unread = read(null, null, add_date, &busy, Ok(Some("Mode")));
		assert!(unread.partial);
		assert!(unread.label_complete);
		// A link `AppKit` fails on every read is no link: the field keeps its
		// placeholder name and its identity.
		let failed = read(null, null, add_date, &failure, Ok(Some("Mode")));
		assert_eq!((failed.title, failed.description.as_deref()), (None, Some("Add Date")));
		assert!(!failed.partial);
	}

	fn linked_field(
		title: Option<&'static str>,
		label: Result<Option<&'static str>, AXError>,
	) -> (crate::desktop::ax::AxProps, super::AxReadAs) {
		let role = CFString::from_static_str("AXTextField");
		let title = title.map(CFString::from_static_str);
		let link = create_system_wide();
		// SAFETY: kCFNull is a process-lifetime constant.
		let null: &CFType = unsafe { kCFNull }.unwrap();
		let mut entries = [null; NodeRead::Walk.attributes().end];
		entries[ROLE] = &role;
		entries[TITLE] = title.as_deref().map_or(null, |title| title);
		entries[super::TITLE_ELEMENT] = &link;
		let values = NodeValues::from_batch(
			Ok(CFArray::from_objects(&entries)),
			NodeRead::Walk.attributes(),
			|_| unreachable!("an answered batch needs no lone reads"),
		);
		let props = super::labelled_props(&values, 0, super::WalkBounds::Skip, |_, attribute| {
			if attribute == "AXValue" {
				label.map(|label| label.map(|label| CFString::from_static_str(label).into()))
			} else {
				Ok(None)
			}
		})
		.unwrap();
		(props, super::read_as_values(&values, None).unwrap().unwrap())
	}

	fn check_linked_field(
		before: &crate::desktop::ax::AxProps,
		after: super::AxReadAs,
	) -> crate::desktop::error::CoreResult<()> {
		use crate::desktop::ax::{AxHandle, AxRegistry, Uniqueness};
		let mut registry = AxRegistry::default();
		let reference = registry.register(
			&mut super::MacAx,
			"fixture",
			1,
			AxHandle::Test(1),
			before,
			Uniqueness::Unknown,
		);
		let _scope = registry.expect_read_as(&reference).unwrap();
		super::require_read_as(|| Ok(Some(after)))
	}

	#[test]
	fn an_own_label_disappearing_is_refused_even_when_the_link_is_unread() {
		let (before, _) = linked_field(Some("City"), Ok(None));
		let (_, after) = linked_field(None, Err(AXError::CannotComplete));
		assert_eq!(check_linked_field(&before, after).unwrap_err().code, ErrorCode::StaleRef);
	}

	#[test]
	fn a_changed_linked_label_alone_is_not_an_action_guard() {
		let (before, _) = linked_field(None, Ok(Some("City")));
		let (_, after) = linked_field(None, Ok(Some("Street")));
		assert!(check_linked_field(&before, after).is_ok());
	}

	#[test]
	fn an_unchanged_linked_label_does_not_refuse_its_control() {
		let (before, after) = linked_field(None, Ok(Some("City")));
		assert!(check_linked_field(&before, after).is_ok());
	}

	#[test]
	fn destroyed_element_is_a_stale_ref() {
		let code = |error| {
			ax_result(error, "AX action 'AXPress' failed")
				.unwrap_err()
				.code
		};
		assert_eq!(code(AXError::InvalidUIElement), ErrorCode::StaleRef);
		assert_eq!(code(AXError::CannotComplete), ErrorCode::AxFailed);
		assert_eq!(code(AXError::ActionUnsupported), ErrorCode::AxFailed);
	}

	#[test]
	fn an_error_that_can_follow_a_performed_action_is_unconfirmed() {
		let code = |error| {
			element_action_result("AXPress", error)
				.err()
				.map(|error| error.code)
		};
		assert_eq!(code(AXError::Success), None);
		assert_eq!(code(AXError::InvalidUIElement), Some(ErrorCode::StaleRef));
		assert_eq!(code(AXError::APIDisabled), Some(ErrorCode::AxFailed));
		assert_eq!(code(AXError::NotImplemented), Some(ErrorCode::AxFailed));
		for error in [
			AXError::CannotComplete,
			AXError::Failure,
			AXError::AttributeUnsupported,
			AXError::ActionUnsupported,
		] {
			assert_eq!(code(error), Some(ErrorCode::AxUnconfirmed), "{error:?}");
		}
	}

	#[test]
	fn a_press_of_a_disabled_element_is_refused_before_anything_is_sent() {
		let actions = ["AXPress", "AXScrollToVisible", "AXShowMenu"].map(String::from);
		let mut sent = Vec::new();
		let mut perform = |action, enabled| {
			let result = super::choose_action(
				&actions,
				action,
				|| enabled,
				|native| {
					sent.push(native.clone());
					Ok(())
				},
			);
			(result.map_err(|error| (error.code, error.message)), std::mem::take(&mut sent))
		};
		let (result, sent) = perform("press", Some(false));
		let refused = result.unwrap_err();
		assert_eq!(refused.0, ErrorCode::AxFailed);
		assert!(refused.1.contains("disabled"), "{}", refused.1);
		assert!(sent.is_empty(), "{sent:?}");
		// Enabled, or silent about it: the press is dispatched.
		assert_eq!(perform("press", Some(true)), (Ok(()), vec!["AXPress".to_owned()]));
		assert_eq!(perform("press", None), (Ok(()), vec!["AXPress".to_owned()]));
		// Other actions still dispatch on a disabled element.
		assert_eq!(
			perform("AXScrollToVisible", Some(false)),
			(Ok(()), vec!["AXScrollToVisible".to_owned()])
		);
		assert_eq!(perform("showMenu", Some(false)), (Ok(()), vec!["AXShowMenu".to_owned()]));
		// An action the element lacks is refused as unsupported, with no send.
		let (result, sent) = perform("AXRaise", Some(false));
		assert!(!result.unwrap_err().1.contains("disabled"));
		assert!(sent.is_empty(), "{sent:?}");
	}

	#[test]
	fn placement_judges_every_action_but_a_scroll_and_only_background_clicks() {
		use crate::desktop::backend::DeliveryMode;
		for native in ["AXPress", "AXShowMenu", "AXOpen", "AXPick", "AXIncrement"] {
			assert!(super::judges_placement(native), "{native}");
		}
		assert!(!super::judges_placement("AXScrollToVisible"));
		assert!(!super::judges_placement("axscrolltovisible"));
		assert!(super::click_judges_placement(DeliveryMode::Background));
		assert!(!super::click_judges_placement(DeliveryMode::Foreground));
		assert!(!super::click_judges_placement(DeliveryMode::ForegroundReturnFocus));
	}

	#[test]
	fn listed_actions_perform_whatever_their_case() {
		let available = ["AXOpen", "AXShowMenu", "AXPressAction", "AXRaise"].map(String::from);
		let native = |action| super::supported_action(&available, action).map(String::as_str);
		assert_eq!(native("open"), Some("AXOpen"));
		assert_eq!(native("pressaction"), Some("AXPressAction"));
		assert_eq!(native("showmenu"), Some("AXShowMenu"));
		assert_eq!(native("AXOpen"), Some("AXOpen"));
		assert_eq!(native("press"), None);
		assert_eq!(native("axopen"), Some("AXOpen"));
		assert_eq!(native("axOpen"), Some("AXOpen"));
		assert_eq!(native(" open "), Some("AXOpen"));
		assert_eq!(native("AxShowMenu"), Some("AXShowMenu"));
		// A raise by any spelling is the raise the Escape stop arms for.
		for raise in ["axraise", "AxRaise", " Raise "] {
			assert_eq!(native(raise), Some("AXRaise"));
			assert!(super::is_raise_action(raise), "{raise}");
		}
		// Unicode White_Space trims (U+0085 does, U+FEFF does not), and only
		// ASCII letters fold; the tool's refusals name actions by the same rule.
		assert_eq!(native("\u{85}open"), Some("AXOpen"));
		assert_eq!(native("open\u{85}"), Some("AXOpen"));
		assert_eq!(native("\u{feff}open"), None);
		assert_eq!(native("open\u{feff}"), None);
		let custom = ["AXÖffnen".to_owned()];
		assert_eq!(
			super::supported_action(&custom, "axÖffnen").map(String::as_str),
			Some("AXÖffnen")
		);
		assert_eq!(super::supported_action(&custom, "axöffnen"), None);
		// An element advertising another case is answered with its own spelling.
		let lower = ["axshowmenu", "axpress", "axopen"].map(String::from);
		let native = |action| super::supported_action(&lower, action).map(String::as_str);
		assert_eq!(native("showmenu"), Some("axshowmenu"));
		assert_eq!(native("press"), Some("axpress"));
		assert_eq!(native("AXOpen"), Some("axopen"));
		// `ax()` lists only `open` for a button that also presses; the press
		// runs.
		let both = ["AXPress", "AXOpen"].map(String::from);
		assert_eq!(super::supported_action(&both, "press").map(String::as_str), Some("AXPress"));
	}

	#[test]
	fn rows_cells_buttons_and_icons_report_their_selection() {
		use super::{SELECTED, selected};

		// SAFETY: kCFNull is a process-lifetime constant.
		let null: &CFType = unsafe { kCFNull }.unwrap();
		let yes: &CFType = objc2_core_foundation::CFBoolean::new(true);
		let walk = |slot: &CFType| {
			let mut entries = [null; NodeRead::Walk.attributes().end];
			entries[SELECTED] = slot;
			NodeValues::from_batch(
				Ok(CFArray::from_objects(&entries)),
				NodeRead::Walk.attributes(),
				|_| unreachable!("an answered batch needs no lone reads"),
			)
		};
		let marked = walk(yes);
		for role in ["AXRow", "AXCell", "AXButton", "AXImage"] {
			assert_eq!(selected(&marked, role), Some(true), "{role}");
		}
		assert_eq!(selected(&marked, "AXStaticText"), None);
		assert_eq!(selected(&walk(null), "AXRow"), None);
		assert_eq!(
			selected(&walk(objc2_core_foundation::CFBoolean::new(false)), "AXRow"),
			Some(false)
		);
	}

	#[test]
	fn only_an_unlabeled_window_button_takes_its_subrole_name() {
		use super::window_control_name;

		let name = |role, title: Option<&str>, subrole: &str| {
			window_control_name(role, [&title.map(str::to_owned), &None], Some(subrole.to_owned()))
		};
		assert_eq!(name("AXButton", None, "AXCloseButton"), Some("close"));
		assert_eq!(name("AXButton", None, "AXMinimizeButton"), Some("minimize"));
		assert_eq!(name("AXButton", None, "AXZoomButton"), Some("zoom"));
		assert_eq!(name("AXButton", None, "AXFullScreenButton"), Some("full screen"));
		assert_eq!(name("AXButton", Some(" "), "AXCloseButton"), Some("close"));
		assert_eq!(name("AXButton", Some("Close tab"), "AXCloseButton"), None);
		assert_eq!(name("AXButton", None, "AXSortButton"), None);
		assert_eq!(name("AXCheckBox", None, "AXCloseButton"), None);
	}

	#[test]
	fn a_menu_action_in_a_popover_or_sheet_is_aimed_at_that_window() {
		// Calendar's Repeat popup reports window 25567 as its AXWindow and maps
		// to its event popover 25579; a field in Automator's Save sheet 25670
		// maps to the sheet, attached to window 25656.
		let parents = |id| match id {
			25579 => Some(25567),
			25670 => Some(25656),
			_ => None,
		};
		assert_eq!(menu_window(25567, Some(25579), parents), 25579);
		assert_eq!(menu_window(25656, Some(25670), parents), 25670);
		// The window itself, an unmapped element, and a window that is not
		// attached to the element's AXWindow, such as the one
		// openAndSavePanelService draws a panel's controls in, keep AXWindow.
		assert_eq!(menu_window(25567, Some(25567), parents), 25567);
		assert_eq!(menu_window(25567, None, parents), 25567);
		assert_eq!(menu_window(25656, Some(25579), parents), 25656);
		assert_eq!(menu_window(25656, Some(31000), parents), 25656);
	}

	#[test]
	fn numeric_values_render_as_numbers_at_stored_precision() {
		assert_eq!(stringify_value(&CFNumber::new_i32(1)), "1");
		assert_eq!(stringify_value(&CFNumber::new_i64(-3)), "-3");
		assert_eq!(stringify_value(&CFNumber::new_f64(0.185)), "0.185");
		assert_eq!(stringify_value(&CFNumber::new_f32(0.185)), "0.185");
		assert_eq!(stringify_value(&CFNumber::new_i64(i64::MIN)), "-9223372036854775808");
		// An extreme value stays short: scientific notation past 24 characters.
		assert_eq!(stringify_value(&CFNumber::new_f64(f64::MAX)), "1.7976931348623157e308");
		assert_eq!(
			stringify_value(&CFNumber::new_f64(-f64::MIN_POSITIVE)),
			"-2.2250738585072014e-308"
		);
		assert_eq!(stringify_value(&CFNumber::new_f32(f32::MAX)), "3.4028235e38");
		assert_eq!(stringify_value(&CFNumber::new_f64(1e-7)), "0.0000001");
	}

	#[test]
	fn number_text_parses_by_the_kind_the_control_holds_or_names_what_it_reads() {
		let real = CFNumber::new_f64(12.5);
		assert_eq!(parse_number("75", &real).unwrap(), NumberTarget::Real(75.0));
		assert_eq!(parse_number("-2.5", &real).unwrap(), NumberTarget::Real(-2.5));
		assert_eq!(parse_number("+0.30", &real).unwrap(), NumberTarget::Real(0.3));
		// Whole text an integer control holds as the integer; a float control
		// holds only text that its double spells back.
		let whole = CFNumber::new_i64(3);
		assert_eq!(
			parse_number("9007199254740993", &whole).unwrap(),
			NumberTarget::Whole(9_007_199_254_740_993)
		);
		// A fraction of zeros is whole, and stays exact.
		assert_eq!(
			parse_number("9007199254740993.0", &whole).unwrap(),
			NumberTarget::Whole(9_007_199_254_740_993)
		);
		assert_eq!(parse_number("-0.000", &whole).unwrap(), NumberTarget::Whole(0));
		assert_eq!(parse_number("-7", &whole).unwrap(), NumberTarget::Whole(-7));
		assert_eq!(parse_number("42.5", &whole).unwrap(), NumberTarget::Real(42.5));
		// The longest text a control takes, as small as it gets.
		let smallest = format!("0.{}1", "0".repeat(29));
		assert_eq!(parse_number(&smallest, &real).unwrap(), NumberTarget::Real(1e-30));
		let largest = "9".repeat(32);
		// What it spells is written: leading and trailing zeros, a sign and -0
		// change no digit.
		for (text, number) in [
			("075", 75.0),
			("75.0", 75.0),
			("0.50", 0.5),
			("0.3", 0.3),
			("-0", 0.0),
			("-0.0", 0.0),
			("100.000001", 100.000_001),
			("0.30000000000000004", 0.300_000_000_000_000_04),
			("123456789.012345", 123_456_789.012_345),
			("9007199254740992", 9_007_199_254_740_992.0),
		] {
			assert_eq!(parse_number(text, &real).unwrap(), NumberTarget::Real(number), "{text}");
		}
		assert_eq!(parse_number("075", &whole).unwrap(), NumberTarget::Whole(75));
		// A digit the written number would drop is refused, whatever the control.
		for (text, current) in [
			("1.0000000000000001", &real),
			("1.0000000000000001", &whole),
			("9007199254740993.5", &whole),
			("9007199254740993", &real),
			("9007199254740993.0", &real),
			(largest.as_str(), &real),
			("0.10000000000000000555", &real),
		] {
			let error = parse_number(text, current).unwrap_err();
			assert_eq!(
				error.message,
				format!(
					"AXValue is a number and the text given has more digits than it holds: write at \
					 most 15 significant digits; it reads {} now; nothing was written",
					stringify_number(current)
				),
				"{text}"
			);
		}
		let past_i64 = parse_number(&largest, &whole).unwrap_err();
		assert_eq!(
			past_i64.message,
			"AXValue is a whole number and the number given is past the 64-bit integer range; it \
			 reads 3 now; nothing was written"
		);
		let too_long = format!("0.{}", "1".repeat(31));
		for text in [
			"seventy-five",
			"",
			"75%",
			"NaN",
			"inf",
			"infinity",
			"hunter2 secret",
			"1e3",
			"1E3",
			"9007199254740993e0",
			"0x10",
			"1_000",
			"1,000",
			" 75",
			".5",
			"5.",
			"-",
			"+-5",
			"٣",
			&too_long,
		] {
			for current in [&real, &whole] {
				let error = parse_number(text, current).unwrap_err();
				assert_eq!(
					error.message,
					format!(
						"AXValue is a number and the text given is not one: write digits such as \"75\" \
						 or \"0.5\", at most 32 characters; it reads {} now; nothing was written",
						stringify_number(current)
					),
					"{text}"
				);
			}
		}
	}

	#[test]
	fn a_number_read_back_matches_the_target_or_its_f32_rounding() {
		assert!(number_reached(0.3, &CFNumber::new_f64(0.3)));
		assert!(number_reached(75.0, &CFNumber::new_i64(75)));
		assert!(number_reached(42.5, &CFNumber::new_f64(42.5)));
		// A control that keeps a `Float` reads 0.3 back rounded to f32, as a
		// float or as a double.
		assert!(number_reached(0.3, &CFNumber::new_f32(0.3)));
		assert!(number_reached(0.3, &CFNumber::new_f64(f64::from(0.3_f32))));
		assert!(!number_reached(0.3, &CFNumber::new_f64(0.300_000_1)));
		// An integer control reads what it rounded to.
		assert!(!number_reached(42.5, &CFNumber::new_i64(42)));
		assert!(!number_reached(1_000_000_001.0, &CFNumber::new_i64(1_000_000_000)));
		assert!(!number_reached(150.0, &CFNumber::new_f64(100.0)));
		// A small value the control left unchanged, and a large one it missed.
		assert!(!number_reached(5e-8, &CFNumber::new_f64(0.0)));
		assert!(!number_reached(5e-8, &CFNumber::new_i64(0)));
		assert!(!number_reached(1e9, &CFNumber::new_f64(1e9 + 100.0)));
		assert!(number_reached(0.0, &CFNumber::new_i64(0)));
		// An integer read-back past 2^53 is compared as an integer, not
		// rounded onto the target.
		assert!(!number_reached(9_007_199_254_740_992.0, &CFNumber::new_i64(9_007_199_254_740_993)));
		assert!(number_reached(9_007_199_254_740_992.0, &CFNumber::new_i64(9_007_199_254_740_992)));
		assert!(!number_reached(2f64.powi(63), &CFNumber::new_i64(i64::MAX)));
		assert!(!number_reached(0.0, &CFNumber::new_f64(1e-300)));
		// f32 rounding counts only where f32 can hold the target: a float
		// control left at 0 for 1e-50 missed, and 1e39 rounds to infinity.
		assert!(!number_reached(1e-50, &CFNumber::new_f64(0.0)));
		assert!(!number_reached(1e-50, &CFNumber::new_f32(0.0)));
		for read in [f64::INFINITY, f64::from(f32::MAX), 0.0] {
			assert!(!number_reached(1e39, &CFNumber::new_f64(read)));
		}
		assert!(!number_reached(1e39, &CFNumber::new_f32(f32::INFINITY)));
		assert!(!number_reached(1e39, &CFNumber::new_f32(f32::MAX)));
	}

	#[test]
	fn a_clamp_or_step_near_the_target_never_passes_for_it() {
		// f32 rounding passes only where the f32 still reads as the target, so
		// a double control that clamped or stepped onto a coarser f32 fails.
		assert!(number_reached(0.123, &CFNumber::new_f32(0.123)));
		assert!(!number_reached(100.000_001, &CFNumber::new_f64(100.0)));
		assert!(!number_reached(0.500_000_01, &CFNumber::new_f64(0.5)));
		assert!(!number_reached(16_777_217.0, &CFNumber::new_f64(16_777_216.0)));
		assert!(!number_reached(16_777_217.0, &CFNumber::new_f32(16_777_216.0)));
		// The ulp allowance never spans a whole number, and an integer read-back
		// is exact.
		assert!(!number_reached(
			4_503_599_627_370_500.0,
			&CFNumber::new_f64(4_503_599_627_370_496.0)
		));
		assert!(!number_reached(1_125_899_906_842_624.5, &CFNumber::new_i64(1_125_899_906_842_624)));
		assert!(number_reached(75.0, &CFNumber::new_f64(75.000_000_000_000_01)));
		// A whole target read back as a floating-point number is that integer
		// exactly.
		let whole = NumberTarget::Whole(9_007_199_254_740_993);
		assert!(!whole.reached(&CFNumber::new_f64(9_007_199_254_740_992.0)));
		assert!(!NumberTarget::Whole(16_777_217).reached(&CFNumber::new_f32(16_777_216.0)));
		assert!(NumberTarget::Whole(75).reached(&CFNumber::new_f64(75.0)));
		assert!(NumberTarget::Whole(-3).reached(&CFNumber::new_f32(-3.0)));
		assert!(!NumberTarget::Whole(i64::MAX).reached(&CFNumber::new_f64(f64::INFINITY)));
		// -2^63 is an i64 and +2^63 is not.
		assert!(NumberTarget::Whole(i64::MIN).reached(&CFNumber::new_f64(-(2f64.powi(63)))));
		assert!(!NumberTarget::Whole(i64::MAX).reached(&CFNumber::new_f64(2f64.powi(63))));
	}

	#[test]
	fn a_value_write_takes_the_type_the_value_has_now() {
		let kind = |value: &CFType| value_kind(Some(CFRetained::from(value)));
		assert!(matches!(kind(&CFNumber::new_f64(0.0)), ValueKind::Number(_)));
		assert!(matches!(kind(&CFNumber::new_i32(1)), ValueKind::Number(_)));
		let at = objc2_core_foundation::CFDate::new(None, 0.0).unwrap();
		assert!(matches!(kind(&at), ValueKind::Date(_)));
		// A checkbox that publishes a boolean, and text, take the text path.
		assert!(matches!(kind(objc2_core_foundation::CFBoolean::new(true)), ValueKind::Text));
		assert!(matches!(kind(&CFString::from_str("75")), ValueKind::Text));
		assert!(matches!(value_kind(None), ValueKind::Text));
	}

	/// A number control that reads back `reads` in turn (the last one from
	/// then on) and is destroyed from read `gone_from` on, on a clock that
	/// each wait moves by [`NUMBER_POLL`], the write by `write_takes` and a
	/// read that does not answer by `unread_takes`.
	struct FakeNumber {
		write_error:  AXError,
		write_takes:  Duration,
		unread_takes: Duration,
		written:      RefCell<Vec<String>>,
		reads:        Vec<Option<CFRetained<CFNumber>>>,
		gone_from:    Option<usize>,
		read:         Cell<usize>,
		bounds_read:  Cell<usize>,
		clock:        Cell<Instant>,
		confirm:      Option<&'static str>,
		confirmed:    Cell<usize>,
	}

	impl FakeNumber {
		fn reading(reads: Vec<Option<CFRetained<CFNumber>>>) -> Self {
			Self {
				write_error: AXError::Success,
				write_takes: Duration::ZERO,
				unread_takes: Duration::ZERO,
				written: RefCell::default(),
				reads,
				gone_from: None,
				read: Cell::new(0),
				bounds_read: Cell::new(0),
				clock: Cell::new(Instant::now()),
				confirm: None,
				confirmed: Cell::new(0),
			}
		}
	}

	impl NumberField for FakeNumber {
		fn write(&self, value: &CFNumber) -> AXError {
			self.written.borrow_mut().push(stringify_number(value));
			self.clock.set(self.clock.get() + self.write_takes);
			self.write_error
		}

		fn value(&self) -> CoreResult<Option<CFRetained<CFNumber>>> {
			let at = self.read.get();
			self.read.set(at + 1);
			if self.gone_from.is_some_and(|gone| at >= gone) {
				return Err(DesktopError::stale_ref("the element no longer exists"));
			}
			let read = self.reads[at.min(self.reads.len() - 1)].clone();
			if read.is_none() {
				self.clock.set(self.clock.get() + self.unread_takes);
			}
			Ok(read)
		}

		fn bound(&self, attribute: &str) -> Option<CFRetained<CFNumber>> {
			self.bounds_read.set(self.bounds_read.get() + 1);
			Some(CFNumber::new_f64(if attribute == "AXMinValue" {
				0.0
			} else {
				100.0
			}))
		}

		fn now(&self) -> Instant {
			self.clock.get()
		}

		fn wait(&mut self) {
			self.clock.set(self.clock.get() + NUMBER_POLL);
		}

		fn confirm(&self) -> CoreResult<()> {
			self.confirmed.set(self.confirmed.get() + 1);
			self
				.confirm
				.map_or(Ok(()), |message| Err(DesktopError::new(ErrorCode::AxUnconfirmed, message)))
		}
	}

	/// The read-backs of a write the control never takes: one right after the
	/// write, then one per interval until the settle time is over.
	const SETTLE_READS: usize = 1 + (NUMBER_SETTLE.as_millis() / NUMBER_POLL.as_millis()) as usize;

	/// Read-backs of these values, in turn.
	fn numbers(values: &[f64]) -> Vec<Option<CFRetained<CFNumber>>> {
		values
			.iter()
			.map(|value| Some(CFNumber::new_f64(*value)))
			.collect()
	}

	#[test]
	fn a_number_write_reads_back_until_the_value_arrives_then_confirms_the_ref() {
		let mut field = FakeNumber::reading(numbers(&[0.0, 0.0, 75.0]));
		write_number(&mut field, NumberTarget::Real(75.0)).unwrap();
		assert_eq!(*field.written.borrow(), ["75"]);
		assert_eq!((field.read.get(), field.confirmed.get()), (3, 1));
		// An element that reads as another control after the write is
		// unconfirmed.
		let mut moved = FakeNumber::reading(numbers(&[75.0]));
		moved.confirm = Some("the number was written, but e7 now reads as slider \"Pan\"");
		let error = write_number(&mut moved, NumberTarget::Real(75.0)).unwrap_err();
		assert_eq!(error.code, ErrorCode::AxUnconfirmed);
		// A refused write reads nothing back.
		let mut refused = FakeNumber::reading(numbers(&[0.0]));
		refused.write_error = AXError::IllegalArgument;
		let error = write_number(&mut refused, NumberTarget::Real(75.0)).unwrap_err();
		assert!(
			error
				.message
				.starts_with("setting AXValue to a number failed"),
			"{}",
			error.message
		);
		assert_eq!(refused.read.get(), 0);
	}

	#[test]
	fn a_setter_that_takes_the_whole_settle_time_still_leaves_the_app_its_read_backs() {
		let mut slow = FakeNumber::reading(numbers(&[0.0, 0.0, 75.0]));
		slow.write_takes = NUMBER_SETTLE + NUMBER_SETTLE;
		write_number(&mut slow, NumberTarget::Real(75.0)).unwrap();
		assert_eq!((slow.read.get(), slow.confirmed.get()), (3, 1));
		let mut missed = FakeNumber::reading(numbers(&[0.0]));
		missed.write_takes = NUMBER_SETTLE + NUMBER_SETTLE;
		write_number(&mut missed, NumberTarget::Real(75.0)).unwrap_err();
		assert_eq!(missed.read.get(), SETTLE_READS);
	}

	#[test]
	fn a_write_the_app_did_not_answer_is_decided_by_its_read_back() {
		let mut late = FakeNumber::reading(numbers(&[0.0, 75.0]));
		late.write_error = AXError::CannotComplete;
		write_number(&mut late, NumberTarget::Real(75.0)).unwrap();
		assert_eq!((late.read.get(), late.confirmed.get()), (2, 1));
		let mut silent = FakeNumber::reading(numbers(&[0.0]));
		silent.write_error = AXError::CannotComplete;
		let error = write_number(&mut silent, NumberTarget::Real(75.0)).unwrap_err();
		assert_eq!(error.code, ErrorCode::AxUnconfirmed);
		assert_eq!(
			error.message,
			"the app did not answer the number write in time (CannotComplete) and may still apply \
			 it; wrote 75; the control now reads 0. The app may have clamped, rounded or not taken \
			 it: inspect the target before writing again"
		);
	}

	#[test]
	fn messaging_timeouts_and_busy_retries_fit_the_remaining_reply_budget() {
		use super::{budgeted_timeout, may_retry_busy_read};
		let ms = Duration::from_millis;
		let near = |got: Option<f32>, want: f32| got.is_some_and(|got| (got - want).abs() < 1e-6);
		assert!(near(budgeted_timeout(2.0, None), 2.0));
		assert!(near(budgeted_timeout(2.0, Some(ms(5_000))), 2.0));
		assert!(near(budgeted_timeout(2.0, Some(ms(300))), 0.3));
		// Zero would restore the system default, so no timeout is set at all.
		assert_eq!(budgeted_timeout(2.0, Some(Duration::ZERO)), None);
		assert!(may_retry_busy_read(ms(100), None));
		assert!(may_retry_busy_read(ms(100), Some(ms(150))));
		assert!(!may_retry_busy_read(ms(100), Some(ms(80))));
		assert!(!may_retry_busy_read(ms(600), None));
	}

	#[test]
	fn a_value_that_did_not_answer_reads_no_range_bound() {
		// An app that stops answering after the setter: the setter and the
		// first read-back each take the whole messaging timeout, and the call
		// ends there, without reading the bounds.
		let timeout = Duration::from_secs_f32(AX_TIMEOUT_SECONDS);
		let mut hung = FakeNumber::reading(vec![None]);
		hung.write_error = AXError::CannotComplete;
		hung.write_takes = timeout;
		hung.unread_takes = timeout;
		let started = hung.now();
		let error = write_number(&mut hung, NumberTarget::Real(75.0)).unwrap_err();
		assert_eq!(error.code, ErrorCode::AxUnconfirmed);
		assert!(error.message.contains("could not be read back"), "{}", error.message);
		assert_eq!((hung.read.get(), hung.bounds_read.get(), hung.confirmed.get()), (1, 0, 0));
		assert_eq!(hung.now() - started, timeout * 2);
		// A value that answered is explained by the bounds, read once each.
		let mut missed = FakeNumber::reading(numbers(&[150.0]));
		write_number(&mut missed, NumberTarget::Real(75.0)).unwrap_err();
		assert_eq!(missed.bounds_read.get(), 2);
	}

	#[test]
	fn a_control_the_app_removed_after_the_write_is_a_stale_ref_at_once() {
		let gone = |reads, gone_from| {
			let mut field = FakeNumber::reading(reads);
			field.gone_from = Some(gone_from);
			let started = field.now();
			let error = write_number(&mut field, NumberTarget::Real(75.0)).unwrap_err();
			assert_eq!(error.code, ErrorCode::StaleRef);
			assert_eq!(
				error.message,
				"the number 75 was sent, but the control no longer exists after the write: the app \
				 removed or rebuilt it. Re-run ax()/find() and read the control's value there before \
				 writing again"
			);
			// It ends at the read that found the element gone, reading no bound.
			assert_eq!(
				(field.read.get(), field.bounds_read.get(), field.confirmed.get()),
				(gone_from + 1, 0, 0)
			);
			field.now() - started
		};
		// Gone on the first read-back: no settle time spent.
		assert_eq!(gone(numbers(&[0.0]), 0), Duration::ZERO);
		// Gone after one unchanged read: one interval.
		assert_eq!(gone(numbers(&[0.0]), 1), NUMBER_POLL);
		// An element that is alive but does not read as a number still polls
		// out the settle time and fails.
		let mut unread = FakeNumber::reading(vec![None]);
		let error = write_number(&mut unread, NumberTarget::Real(75.0)).unwrap_err();
		assert_eq!((error.code, unread.read.get()), (ErrorCode::AxFailed, SETTLE_READS));
	}

	#[test]
	fn a_number_write_the_control_did_not_keep_names_the_value_reached_and_the_bound() {
		let missed = |target, reads| {
			let mut field = FakeNumber::reading(reads);
			let error = write_number(&mut field, target).unwrap_err();
			// It read on until the settle time was over, and confirmed nothing.
			assert_eq!((field.read.get(), field.confirmed.get()), (SETTLE_READS, 0));
			error.message
		};
		assert_eq!(
			missed(NumberTarget::Real(150.0), numbers(&[100.0])),
			"wrote 150; the control now reads 100 (its maximum is 100). The app may have clamped, \
			 rounded or not taken it: inspect the target before writing again"
		);
		let low = missed(NumberTarget::Real(-5.0), numbers(&[0.0]));
		assert!(low.contains("now reads 0 (its minimum is 0)."), "{low}");
		let rounded = missed(NumberTarget::Real(42.5), numbers(&[40.0]));
		assert!(rounded.starts_with("wrote 42.5; the control now reads 40."), "{rounded}");
		let ignored = missed(NumberTarget::Real(75.0), numbers(&[0.0]));
		assert!(ignored.starts_with("wrote 75; the control now reads 0."), "{ignored}");
		let unread = missed(NumberTarget::Real(75.0), vec![None]);
		assert!(unread.contains("could not be read back"), "{unread}");
	}

	#[test]
	fn a_number_message_stays_short_whatever_the_app_publishes() {
		let extreme = CFNumber::new_f64(-f64::MAX);
		let tiny = CFNumber::new_f64(f64::MIN_POSITIVE);
		let message =
			number_readback(NumberTarget::Real(-1e31), Some(&extreme), Some(&tiny), Some(&extreme));
		assert_eq!(
			message,
			"wrote -1e31; the control now reads -1.7976931348623157e308 (its minimum is \
			 2.2250738585072014e-308). The app may have clamped, rounded or not taken it: inspect \
			 the target before writing again"
		);
		let refusal = parse_number("1e3", &extreme).unwrap_err().message;
		assert!(refusal.contains("it reads -1.7976931348623157e308 now"), "{refusal}");
		let steps = not_settable(Some(&tiny), &["AXIncrement".to_owned()]).message;
		assert!(steps.contains("it reads 2.2250738585072014e-308 and"), "{steps}");
		// An integer an f64 cannot hold still shows, and still explains a
		// clamp: an unsigned value past i64, and i64::MAX as a bound.
		let unsigned = objc2_foundation::NSNumber::new_u64(u64::MAX);
		// SAFETY: NSNumber is toll-free bridged to CFNumber.
		let unsigned = unsafe { &*objc2::rc::Retained::as_ptr(&unsigned).cast::<CFNumber>() };
		assert_eq!(stringify_number(unsigned), "1.8446744073709552e19");
		// CF hands that value to `as_i64` as -1; a control that wrapped -1 to
		// it has not reached -1.
		assert!(!NumberTarget::Whole(-1).reached(unsigned));
		let max = CFNumber::new_i64(i64::MAX);
		let clamped = number_readback(NumberTarget::Real(1e19), Some(&max), None, Some(&max));
		assert!(
			clamped.starts_with(
				"wrote 10000000000000000000; the control now reads 9223372036854775807 (its maximum \
				 is 9223372036854775807)."
			),
			"{clamped}"
		);
	}

	#[test]
	fn a_whole_number_goes_to_an_integer_control_exactly() {
		let whole = |value: i64| Some(CFNumber::new_i64(value));
		let target = NumberTarget::Whole(9_007_199_254_740_993);
		let mut field = FakeNumber::reading(vec![whole(9_007_199_254_740_993)]);
		write_number(&mut field, target).unwrap();
		assert_eq!(*field.written.borrow(), ["9007199254740993"]);
		let mut rounded = FakeNumber::reading(vec![whole(9_007_199_254_740_992)]);
		let error = write_number(&mut rounded, target).unwrap_err();
		assert!(
			error
				.message
				.starts_with("wrote 9007199254740993; the control now reads 9007199254740992 "),
			"{}",
			error.message
		);
		// Fractional text to an integer control is reported as what it reads.
		let mut fraction = FakeNumber::reading(vec![whole(42)]);
		let error = write_number(&mut fraction, NumberTarget::Real(42.5)).unwrap_err();
		assert!(
			error
				.message
				.starts_with("wrote 42.5; the control now reads 42."),
			"{}",
			error.message
		);
		// A setter that stored the integer as a double kept only its nearest.
		let mut widened = FakeNumber::reading(numbers(&[9_007_199_254_740_992.0]));
		let error = write_number(&mut widened, target).unwrap_err();
		assert!(
			error
				.message
				.starts_with("wrote 9007199254740993; the control now reads 9007199254740992 "),
			"{}",
			error.message
		);
	}

	#[test]
	fn a_value_that_is_not_settable_names_the_step_actions_the_element_offers() {
		let actions = |names: &[&str]| {
			names
				.iter()
				.map(|name| (*name).to_owned())
				.collect::<Vec<_>>()
		};
		// SwiftUI's Slider lists each step action twice.
		let slider = not_settable(
			Some(&CFNumber::new_f64(0.0)),
			&actions(&["AXIncrement", "AXDecrement", "AXIncrement", "AXDecrement"]),
		);
		assert_eq!(
			slider.message,
			"AXValue is not settable; it reads 0 and it offers AXIncrement and AXDecrement, which \
			 step it by the control's own step: el.perform(\"AXIncrement\") or \
			 el.perform(\"AXDecrement\"); nothing was sent and no typing fallback was attempted"
		);
		// A value that is not a number is never quoted.
		let unread = not_settable(None, &actions(&["AXPress", "AXIncrement"]));
		assert!(
			unread
				.message
				.starts_with("AXValue is not settable; it offers AXIncrement, which step it"),
			"{}",
			unread.message
		);
		assert!(
			unread
				.message
				.contains("el.perform(\"AXIncrement\"); nothing"),
			"{}",
			unread.message
		);
		// Without step actions the refusal is unchanged.
		assert_eq!(
			not_settable(Some(&CFNumber::new_i32(1)), &actions(&["AXPress"])).message,
			"AXValue is not settable; no typing fallback was attempted"
		);
	}

	#[test]
	fn boxed_ax_attributes_render_as_json() {
		let mut range = CFRange { location: 2, length: 34 };
		let mut point = CGPoint::new(-12.5, 0.25);
		let mut size = CGSize::new(4.5, 21.25);
		let mut rect = CGRect::new(CGPoint::new(-1.5, 2.25), CGSize::new(8.5, 9.75));
		let mut non_finite = CGPoint::new(f64::INFINITY, f64::NAN);
		let mut error = AXError::NoValue;
		let cases = [
			(
				AXValueType::CFRange,
				NonNull::from(&mut range).cast(),
				json!({ "location": 2, "length": 34 }),
			),
			(AXValueType::CGPoint, NonNull::from(&mut point).cast(), json!({ "x": -12.5, "y": 0.25 })),
			(
				AXValueType::CGSize,
				NonNull::from(&mut size).cast(),
				json!({ "width": 4.5, "height": 21.25 }),
			),
			(
				AXValueType::CGRect,
				NonNull::from(&mut rect).cast(),
				json!({ "x": -1.5, "y": 2.25, "width": 8.5, "height": 9.75 }),
			),
			(
				AXValueType::CGPoint,
				NonNull::from(&mut non_finite).cast(),
				json!({ "x": null, "y": null }),
			),
			(
				AXValueType::AXError,
				NonNull::from(&mut error).cast(),
				json!({ "error": AXError::NoValue.0 }),
			),
		];
		for (kind, payload, expected) in cases {
			// SAFETY: Each row's pointer targets a live value matching its kind.
			let value = unsafe { AXValue::new(kind, payload) }.unwrap();
			let rendered = stringify_value(&value);
			let decoded = serde_json::from_str::<Value>(&rendered).unwrap_or_else(|error| {
				panic!("{kind:?} rendered as invalid JSON {rendered:?}: {error}")
			});
			assert_eq!(decoded, expected, "{kind:?}");
		}
	}

	#[test]
	fn a_url_value_reads_as_its_text_on_every_read() {
		let url =
			|| CFURL::from_string(None, &CFString::from_str("https://example.com/a"), None).unwrap();
		let (first, second) = (url(), url());
		assert_eq!(stringify_value(&first), "https://example.com/a");
		assert_eq!(stringify_value(&first), stringify_value(&second));
	}

	#[test]
	fn inline_data_is_not_shown_as_where_an_element_leads() {
		use super::location;
		assert_eq!(
			location("https://example.com/a".into()).as_deref(),
			Some("https://example.com/a")
		);
		assert_eq!(location("file:///tmp/a.pdf".into()).as_deref(), Some("file:///tmp/a.pdf"));
		assert_eq!(location("DATA:image/png;base64,iVBOR".into()), None);
		assert_eq!(location("data:".into()), None);
	}

	#[test]
	fn dates_render_as_the_local_time_set_value_takes_back() {
		let at = 813_499_200.0;
		let text = stringify_value(&objc2_core_foundation::CFDate::new(None, at).unwrap());
		assert_eq!(&text[10..11], "T", "{text}");
		assert_eq!(super::date::parse(&text), Some(super::date::DateRequest::Instant(at)), "{text}");
	}

	#[test]
	fn selected_text_replaces_utf16_selection_without_losing_surrounding_text() {
		assert_eq!(replace_utf16_selection("a😀bc", 1, 2, "é").as_deref(), Some("aébc"));
		assert_eq!(replace_utf16_selection("a😀bc", 3, 0, "X").as_deref(), Some("a😀Xbc"));
		assert_eq!(replace_utf16_selection("a😀bc", 0, 5, "").as_deref(), Some(""));
		assert_eq!(replace_utf16_selection("", 0, 0, "hi").as_deref(), Some("hi"));
	}

	#[test]
	fn invalid_or_surrogate_splitting_selections_never_become_writes() {
		for (start, length) in [(-1, 0), (0, -1), (2, 0), (1, 1), (4, 9), (6, 0)] {
			assert_eq!(replace_utf16_selection("a😀bc", start, length, "X"), None);
		}
	}

	#[test]
	fn an_element_without_a_press_action_is_pointed_at_click() {
		// The system-wide element lists no actions, as a Chrome page's button
		// lists no AXPress.
		let element = create_system_wide();
		let press = perform_choosing(&element, "press", None).unwrap_err();
		assert_eq!(press.code, ErrorCode::AxFailed);
		assert!(press.message.contains("'AXPress' is not supported"), "{}", press.message);
		assert!(press.message.contains("available actions: none"), "{}", press.message);
		// The element's own click, not a window click fed its bounds.
		assert!(press.message.contains("`await el.click()`"), "{}", press.message);
		assert!(press.message.contains("bounds() are desktop coordinates"), "{}", press.message);
		let other = perform_choosing(&element, "AXIncrement", None).unwrap_err();
		assert!(other.message.contains("'AXIncrement' is not supported"), "{}", other.message);
		assert!(!other.message.contains("click()"), "{}", other.message);
		// Contacts and Reminders rows add custom actions perform() cannot take,
		// whose names run over several lines; they stay out, and each name is
		// listed once, as perform() takes it.
		let actions = [
			"AXShowMenu",
			"Name:Customize info and appearance\nTarget:0x0\nSelector:(null)",
			"AXScrollToVisible",
			"AXShowMenu",
		]
		.map(String::from);
		let listed = super::unsupported_action("AXPress", &actions).message;
		assert!(listed.contains("available actions: showmenu, scrolltovisible"), "{listed}");
		assert!(!listed.contains('\n') && !listed.contains("Customize"), "{listed}");
	}

	#[test]
	fn an_unreadable_or_malformed_subrole_counts_as_secure() {
		use super::Subrole;

		assert!(secure_subrole(Ok(Subrole::Named("AXSecureTextField".to_owned()))));
		assert!(!secure_subrole(Ok(Subrole::Named("AXSearchField".to_owned()))));
		assert!(secure_subrole(Ok(Subrole::Malformed)));
		assert!(!secure_subrole(Ok(Subrole::Absent)));
		assert!(!secure_subrole(Err(AXError::NoValue)));
		assert!(!secure_subrole(Err(AXError::AttributeUnsupported)));
		assert!(secure_subrole(Err(AXError::CannotComplete)));
	}

	#[test]
	fn a_secure_text_field_s_own_mask_confirms_the_write() {
		use super::Subrole;

		// AppKit's secure text fields read back one U+F79A per UTF-16 unit.
		let appkit = |count: usize| "\u{F79A}".repeat(count);
		let secure = Ok(Subrole::Named("AXSecureTextField".to_owned()));
		assert!(shows_secure_mask(&secure, Some(""), Some(&appkit(8)), "fakepw12"));
		assert!(shows_secure_mask(&secure, Some(""), Some(&appkit(11)), "pässwörd-🔑"));
		assert!(!shows_secure_mask(&secure, Some(""), Some(&appkit(7)), "fakepw12"));
		assert!(!shows_secure_mask(&secure, Some(""), Some("otherpw1"), "fakepw12"));
		// A mask that was or may have been there already does not show the write
		// landed.
		for before in [Some(appkit(8)), value_before_write(Err(AXError::CannotComplete))] {
			assert!(!shows_secure_mask(&secure, before.as_deref(), Some(&appkit(8)), "fakepw12"));
		}
		// An empty field may answer that it has no value.
		let empty = value_before_write(Err(AXError::NoValue));
		assert!(shows_secure_mask(&secure, empty.as_deref(), Some(&appkit(8)), "fakepw12"));
		// An unreadable subrole still hides the read-back but confirms nothing,
		// and a plain field has to read back the text itself.
		for subrole in [Err(AXError::CannotComplete), Ok(Subrole::Malformed), Ok(Subrole::Absent)] {
			assert!(!shows_secure_mask(&subrole, Some(""), Some("000"), "123"));
		}
	}

	#[test]
	fn focus_is_borrowed_only_from_a_known_background_app() {
		assert!(may_borrow_focus(Some(10), 20));
		assert!(!may_borrow_focus(Some(20), 20));
		assert!(!may_borrow_focus(None, 20));
	}

	/// A background field whose user, while the selection probes block, brings
	/// its app forward and, with `takes_focus`, clicks another control in it.
	struct ScriptedField {
		focused:            Cell<bool>,
		switches:           bool,
		switches_on_select: bool,
		takes_focus:        bool,
		switched:           Cell<bool>,
		/// What the focus and selection setters answer after applying.
		focus_reply:        AXError,
		select_reply:       AXError,
		calls:              RefCell<Vec<&'static str>>,
		/// Cancelled while the selection write blocks, as a run stopped then
		/// would be.
		cancel_on_select:   Option<crate::desktop::control::CancellationSource>,
		/// The user types into the field's app (process 7) while the selection
		/// write blocks.
		types_on_select:    Option<crate::desktop::control::intervention::Listener>,
	}

	impl ScriptedField {
		fn new(switches: bool, takes_focus: bool) -> Self {
			Self {
				focused: Cell::new(false),
				switches,
				switches_on_select: false,
				takes_focus,
				switched: Cell::new(false),
				focus_reply: AXError::Success,
				select_reply: AXError::Success,
				calls: RefCell::default(),
				cancel_on_select: None,
				types_on_select: None,
			}
		}

		fn calls(&self) -> Vec<&'static str> {
			self.calls.borrow().clone()
		}
	}

	impl TextField for ScriptedField {
		type Element = ();

		fn focused(&self) -> Option<bool> {
			Some(self.focused.get())
		}

		fn focus_owner(&self) -> Option<()> {
			Some(())
		}

		fn in_background(&self) -> bool {
			!self.switched.get()
		}

		fn brought_forward(&self) -> bool {
			self.switched.get()
		}

		fn focus(&self) -> AXError {
			self.calls.borrow_mut().push("focus");
			self.focused.set(true);
			self.focus_reply
		}

		fn hand_focus_to(&self, (): &()) -> AXError {
			self.calls.borrow_mut().push("hand back");
			self.focused.set(false);
			AXError::Success
		}

		fn selectable_length(&self) -> Option<isize> {
			if self.switches {
				self.switched.set(true);
				if self.takes_focus {
					self.focused.set(false);
				}
			}
			Some(3)
		}

		fn select(&self, _: isize) -> AXError {
			self.calls.borrow_mut().push("select");
			if self.switches_on_select {
				self.switched.set(true);
			}
			if let Some(source) = &self.cancel_on_select {
				source.cancel();
			}
			if let Some(listener) = &self.types_on_select {
				listener.record_for_test(7, std::time::Instant::now());
			}
			self.select_reply
		}

		fn insert(&self, _: &str) -> CoreResult<()> {
			self.calls.borrow_mut().push("insert");
			Ok(())
		}
	}

	#[test]
	fn a_background_field_is_focused_selected_and_replaced() {
		let field = ScriptedField::new(false, false);
		assert!(replace_whole_value(&field, "abc").unwrap());
		assert_eq!(field.calls(), ["focus", "select", "insert"]);
	}

	#[test]
	fn a_focused_field_whose_app_comes_forward_during_the_probes_is_not_typed_over() {
		let field = ScriptedField { focused: Cell::new(true), ..ScriptedField::new(true, false) };
		assert!(!replace_whole_value(&field, "abc").unwrap());
		assert!(field.calls().is_empty(), "{:?}", field.calls());
	}

	#[test]
	fn bringing_the_app_forward_during_the_probes_leaves_its_selection_alone() {
		let field = ScriptedField::new(true, false);
		assert!(!replace_whole_value(&field, "abc").unwrap());
		assert_eq!(field.calls(), ["focus", "hand back"]);
	}

	#[test]
	fn focus_the_user_moved_during_the_probes_is_not_taken_back() {
		let field = ScriptedField::new(true, true);
		assert!(!replace_whole_value(&field, "abc").unwrap());
		assert_eq!(field.calls(), ["focus"]);
	}

	#[test]
	fn bringing_the_app_forward_during_the_selection_write_is_not_typed_over() {
		let field = ScriptedField { switches_on_select: true, ..ScriptedField::new(false, false) };
		assert!(!replace_whole_value(&field, "abc").unwrap());
		assert_eq!(field.calls(), ["focus", "select", "hand back"]);
	}

	#[test]
	fn an_unanswered_focus_that_applied_is_handed_back_and_nothing_is_written() {
		let field =
			ScriptedField { focus_reply: AXError::CannotComplete, ..ScriptedField::new(false, false) };
		let error = replace_whole_value(&field, "abc").unwrap_err();
		assert_eq!(error.code, ErrorCode::AxUnconfirmed);
		assert_eq!(field.calls(), ["focus", "hand back"]);
		assert!(!field.focused.get());
	}

	#[test]
	fn an_unanswered_selection_hands_focus_back_and_skips_the_value_write() {
		let field = ScriptedField {
			select_reply: AXError::CannotComplete,
			..ScriptedField::new(false, false)
		};
		let error = replace_whole_value(&field, "abc").unwrap_err();
		assert_eq!(error.code, ErrorCode::AxUnconfirmed);
		assert_eq!(field.calls(), ["focus", "select", "hand back"]);
	}

	#[test]
	fn a_run_cancelled_during_the_selection_write_hands_focus_back_and_writes_nothing() {
		use crate::desktop::control::{self, CancellationSource};

		let source = CancellationSource::default();
		let field = ScriptedField {
			cancel_on_select: Some(source.clone()),
			..ScriptedField::new(false, false)
		};
		let result =
			control::with_token_for_test(&source.token(), || replace_whole_value(&field, "abc"));
		assert_eq!(result.map_err(|error| error.code), Err(ErrorCode::Cancelled));
		assert_eq!(field.calls(), ["focus", "select", "hand back"]);
	}

	#[test]
	fn a_refused_selection_still_falls_back_to_the_value_write() {
		let field = ScriptedField {
			select_reply: AXError::AttributeUnsupported,
			..ScriptedField::new(false, false)
		};
		assert!(!replace_whole_value(&field, "abc").unwrap());
		assert_eq!(field.calls(), ["focus", "select", "hand back"]);
	}

	#[test]
	fn a_user_typing_during_the_selection_write_gets_the_field_handed_back_and_nothing_written() {
		use crate::desktop::control::{CancellationSource, intervention::Listener};

		let field = ScriptedField {
			types_on_select: Some(Listener::simulated()),
			..ScriptedField::new(false, false)
		};
		let listener = field.types_on_select.as_ref().unwrap();
		listener.touch(7, Some(1), || "Contacts".to_string());
		let _watch = listener
			.admit(7, &CancellationSource::default().token())
			.unwrap();
		let result = replace_whole_value(&field, "abc");
		assert_eq!(result.map_err(|error| error.code), Err(ErrorCode::UserIntervened));
		assert_eq!(field.calls(), ["focus", "select", "hand back"]);
	}

	#[test]
	fn only_a_settable_native_text_field_takes_inserted_text() {
		let settable = || true;
		for role in ["AXTextField", "AXTextArea", "AXComboBox"] {
			assert!(takes_inserted_text(|| TextSurface::Native, Some(role), settable), "{role}");
		}
		// A web field can echo a write its renderer never accepted.
		assert!(!takes_inserted_text(|| TextSurface::Web, Some("AXTextField"), settable));
		assert!(!takes_inserted_text(|| TextSurface::Unknown, Some("AXTextArea"), settable));
		assert!(!takes_inserted_text(|| TextSurface::Native, Some("AXTextField"), || false));
		assert!(!takes_inserted_text(|| TextSurface::Native, Some("AXButton"), settable));
		assert!(!takes_inserted_text(|| TextSurface::Native, None, settable));
	}

	#[test]
	fn sheet_or_popover_window_id_beats_a_menu_at_the_same_frame() {
		let candidates =
			[AttachedCandidate::Menu { frame_matches: true }, AttachedCandidate::OwnWindow(Some(51))];
		assert_eq!(select_attached(&candidates, 51).unwrap(), Some(1));
	}

	#[test]
	fn open_menu_resolves_by_its_unique_matching_frame() {
		let candidates = [
			AttachedCandidate::OwnWindow(Some(69)),
			AttachedCandidate::Menu { frame_matches: false },
			AttachedCandidate::Menu { frame_matches: true },
		];
		assert_eq!(select_attached(&candidates, 57).unwrap(), Some(2));
	}

	#[test]
	fn sheet_reporting_another_window_id_never_inherits_the_target() {
		let candidates = [AttachedCandidate::OwnWindow(Some(60)), AttachedCandidate::OwnWindow(None)];
		assert_eq!(select_attached(&candidates, 51).unwrap(), None);
	}

	#[test]
	fn ambiguous_menu_frames_are_refused() {
		let candidates = [AttachedCandidate::Menu { frame_matches: true }, AttachedCandidate::Menu {
			frame_matches: true,
		}];
		assert!(select_attached(&candidates, 57).is_err());
	}

	#[test]
	fn an_element_belongs_to_the_nearest_listed_window_above_it() {
		use super::nearest_matching;

		// A suggestion list's text: statictext 5 > cell 4 > row 3 > table 2 >
		// scroll area 1, listed in `AXWindows` > application 0.
		let parent = |element: &u32| element.checked_sub(1);
		let listed = |element: &u32| *element == 1;
		assert_eq!(nearest_matching(5, listed, parent), Some(1));
		// An element listed itself, as Finder's rename field is.
		assert_eq!(nearest_matching(1, listed, parent), Some(1));
		assert_eq!(nearest_matching(5, |element: &u32| *element == 9, parent), None);
		// A parent that answers with the element itself ends at the bound.
		assert_eq!(nearest_matching(5, |_: &u32| false, |element: &u32| Some(*element)), None);
	}

	#[test]
	fn row_action_deep_descendant_finds_its_row() {
		let roles = ["AXWindow", "AXRow", "AXCell", "AXLink", "AXStaticText"];
		let row = super::ancestor_row(
			4_usize,
			|node| Ok(Some(roles[*node].into())),
			|node| Ok(node.checked_sub(1)),
		)
		.unwrap();
		assert_eq!(row, Some(1));
		assert_eq!(
			super::ancestor_row(
				0_usize,
				|node| Ok(Some(roles[*node].into())),
				|_| panic!("must not walk beyond the window"),
			)
			.unwrap(),
			None
		);
		let reads = Cell::new(0);
		assert_eq!(
			super::ancestor_row(
				0,
				|_| {
					reads.set(reads.get() + 1);
					Ok(Some("AXCell".into()))
				},
				|node| Ok(Some(*node)),
			)
			.unwrap(),
			None
		);
		assert_eq!(reads.get(), super::MAX_ANCESTRY_DEPTH);
	}

	#[test]
	fn only_a_uikit_press_scrolls_its_element_into_view_first() {
		use super::scroll_before_press;

		let actions = |names: &[&str]| {
			names
				.iter()
				.map(|name| (*name).to_owned())
				.collect::<Vec<_>>()
		};
		let row = actions(&["AXPress", "AXScrollToVisible", "AXShowMenu"]);
		assert_eq!(scroll_before_press("AXPress", &row, || true), Some("AXScrollToVisible"));
		// An element advertising its actions in another case scrolls by its own
		// spelling.
		let lower = actions(&["axpress", "axscrolltovisible"]);
		assert_eq!(scroll_before_press("axpress", &lower, || true), Some("axscrolltovisible"));
		// An AppKit app, another action, or an element that cannot scroll: press
		// as is.
		assert_eq!(scroll_before_press("AXPress", &row, || false), None);
		assert_eq!(scroll_before_press("AXShowMenu", &row, || true), None);
		assert_eq!(scroll_before_press("AXPress", &actions(&["AXPress"]), || true), None);
		// The app is only classified when the press could scroll.
		assert_eq!(scroll_before_press("AXShowMenu", &row, || unreachable!()), None);
	}

	#[test]
	fn a_press_follows_its_scroll_unless_the_run_was_cancelled() {
		use super::{press_into_view, scroll_before_press, supported_action};
		use crate::desktop::control;

		// `available` as the element advertises it, pressed through
		// `perform("press")`.
		let run = |available: &[&str], scroll_result: AXError, cancel: bool| {
			let available: Vec<String> = available.iter().map(|name| (*name).to_owned()).collect();
			let native = supported_action(&available, "press")
				.expect("a press")
				.clone();
			let scroll = scroll_before_press(&native, &available, || true);
			let source = control::CancellationSource::default();
			let token = source.token();
			let mut sent = Vec::new();
			let result = control::with_token_for_test(&token, || {
				press_into_view(&native, scroll, |action| {
					sent.push(action.to_owned());
					if Some(action) != scroll {
						return AXError::Success;
					}
					if cancel {
						source.cancel();
					}
					scroll_result
				})
			});
			(result.map_err(|error| error.code), sent)
		};
		let sent = |names: &[&str]| {
			names
				.iter()
				.map(|name| (*name).to_owned())
				.collect::<Vec<_>>()
		};
		let canonical = ["AXPress", "AXScrollToVisible"];
		let both = sent(&["AXScrollToVisible", "AXPress"]);
		assert_eq!(run(&canonical, AXError::Success, false), (Ok(()), both.clone()));
		// A failed scroll still presses.
		assert_eq!(run(&canonical, AXError::Failure, false), (Ok(()), both));
		assert_eq!(run(&["AXPress"], AXError::Success, false), (Ok(()), sent(&["AXPress"])));
		// Cancelled while scrolling: the press is never sent.
		assert_eq!(
			run(&canonical, AXError::Success, true),
			(Err(ErrorCode::Cancelled), sent(&["AXScrollToVisible"]))
		);
		// An element advertising both in another case gets its own spellings:
		// the scroll, then one press, and no press once cancelled.
		let lower = ["axpress", "axscrolltovisible"];
		assert_eq!(
			run(&lower, AXError::Success, false),
			(Ok(()), sent(&["axscrolltovisible", "axpress"]))
		);
		assert_eq!(
			run(&lower, AXError::Success, true),
			(Err(ErrorCode::Cancelled), sent(&["axscrolltovisible"]))
		);
	}

	#[test]
	fn a_run_cancelled_before_the_send_sends_no_action() {
		use super::{SCROLL_TO_VISIBLE, choose_action, press_into_view};
		use crate::desktop::control;

		// Cancelled while the reads that chose the action blocked on a slow app.
		let source = control::CancellationSource::default();
		let token = source.token();
		source.cancel();
		control::with_token_for_test(&token, || {
			let mut sent = Vec::new();
			let pressed = press_into_view("AXPress", Some(SCROLL_TO_VISIBLE), |action| {
				sent.push(action.to_owned());
				AXError::Success
			});
			assert_eq!(pressed.unwrap_err().code, ErrorCode::Cancelled);
			let mut raise = || {
				choose_action(
					&["AXRaise".to_owned()],
					"AXRaise",
					|| None,
					|native| {
						sent.push(native.clone());
						Ok(())
					},
				)
			};
			assert_eq!(raise().unwrap_err().code, ErrorCode::Cancelled);
			// Takeover puts back the window it covered from inside cleanup.
			assert!(control::cleanup(raise).is_ok());
			assert_eq!(sent, ["AXRaise"]);
		});
	}

	#[test]
	fn no_action_is_sent_once_the_user_used_the_app() {
		use super::{SCROLL_TO_VISIBLE, press_into_view};
		use crate::desktop::control::{CancellationSource, intervention::Listener};

		let run = |used_before: bool| {
			let listener = Listener::simulated();
			listener.touch(7, Some(1), || "Music".to_string());
			let _watch = listener
				.admit(7, &CancellationSource::default().token())
				.unwrap();
			if used_before {
				listener.record_for_test(7, std::time::Instant::now());
			}
			let mut sent = Vec::new();
			let result = press_into_view("AXPress", Some(SCROLL_TO_VISIBLE), |action| {
				sent.push(action.to_owned());
				// The user clicks in the app while the scroll runs.
				listener.record_for_test(7, std::time::Instant::now());
				AXError::Success
			});
			(result.map_err(|error| error.code), sent)
		};
		assert_eq!(run(true), (Err(ErrorCode::UserIntervened), vec![]));
		assert_eq!(run(false), (Err(ErrorCode::UserIntervened), vec![SCROLL_TO_VISIBLE.to_owned()]));
	}

	#[test]
	fn ax_windows_without_a_window_id_stay_as_records() {
		// Finder lists its desktop in AXWindows, and `_AXUIElementGetWindow`
		// cannot map it; the system-wide element is unmappable the same way.
		let records = window_records_of(&[create_system_wide()]);
		assert!(matches!(records.as_slice(), [AxWindowRecord { id: None, .. }]));
	}

	#[test]
	fn only_finders_unmapped_scroll_area_is_focus_outside_windows() {
		// Finder's desktop after a click on it.
		assert!(is_outside_windows(true, false, Some("AXScrollArea")));
		// Another app's unmappable scroll view is not a verified desktop.
		assert!(!is_outside_windows(false, false, Some("AXScrollArea")));
		// A window that maps, a real window that fails to, or anything else.
		assert!(!is_outside_windows(true, true, Some("AXScrollArea")));
		assert!(!is_outside_windows(true, false, Some("AXWindow")));
		assert!(!is_outside_windows(true, false, Some("AXUnknown")));
		assert!(!is_outside_windows(true, false, None));
	}

	#[test]
	fn a_focused_sheet_is_not_the_window_it_is_attached_to() {
		// Finder's Go to Folder sheet 41740 on window 41732: its path field
		// reports 41732 as its AXWindow but lives in the sheet's own window.
		let focus = KeyFocus {
			window:         FocusedWindow::Id(41740),
			element_window: Some(41740),
			element_mapped: true,
		};
		let attached = |id| (id == 41740).then_some(41732);
		assert_eq!(focus.destination(7, 41732, attached), KeyDestination::Other(Some(41740)));
		assert!(!focus.holds_text_for(7, 41732, attached));
		assert_eq!(focus.destination(7, 41740, attached), KeyDestination::Target(7));
		assert!(focus.holds_text_for(7, 41740, attached));
	}

	#[test]
	fn a_failed_focused_window_read_is_not_an_app_without_one() {
		let none = |_: &u32| -> Option<u32> { None };
		// Only "no value" says the application has no focused window.
		assert_eq!(focused_window(Ok(None), none), FocusedWindow::Unreported);
		assert_eq!(focused_window(Err(AXError::NoValue), none), FocusedWindow::Unreported);
		assert_eq!(focused_window(Ok(Some(5)), |&id| Some(id)), FocusedWindow::Id(5));
		// An application that did not answer in time may have a new modal or
		// sibling focused: keys must not go out as if the target were its only
		// possible key window.
		let unread = focused_window(Err(AXError::CannotComplete), none);
		assert_eq!(unread, FocusedWindow::Unreadable);
		let focus = KeyFocus { window: unread, ..KeyFocus::default() };
		assert_eq!(focus.destination(7, 42, |_| None), KeyDestination::Other(None));
	}

	#[test]
	fn an_editor_overlay_attached_to_the_target_holds_its_focus() {
		// Finder's inline rename field is overlay window 41743, attached to
		// window 41732; while it has focus Finder reports no focused window.
		let focus = KeyFocus {
			window:         FocusedWindow::Unreported,
			element_window: Some(41743),
			element_mapped: true,
		};
		let attached = |id| (id == 41743).then_some(41732);
		assert_eq!(focus.destination(7, 41732, attached), KeyDestination::Target(7));
		assert!(focus.holds_text_for(7, 41732, attached));
		assert!(focus.in_overlay_of(41732, attached));
		// Keys addressed to the overlay window itself reach the field too.
		assert_eq!(focus.destination(7, 41743, attached), KeyDestination::Target(7));
		assert!(focus.in_overlay_of(41743, attached));
		// A top-level window holding the focus is no overlay.
		let top_level = KeyFocus { element_window: Some(41732), ..focus };
		assert!(!top_level.in_overlay_of(41732, attached));
		// The same overlay in another Finder window is not this window's.
		assert_eq!(focus.destination(7, 35240, attached), KeyDestination::Unreported);
		assert!(!focus.holds_text_for(7, 35240, attached));
		assert!(!focus.in_overlay_of(35240, attached));
		// A popover attached to its focused window (Reminders' details popover
		// is window 90 on window 79) is an overlay too; the window itself is not.
		let popover = KeyFocus {
			window:         FocusedWindow::Id(79),
			element_window: Some(90),
			element_mapped: true,
		};
		assert!(popover.in_overlay_of(79, |id| (id == 90).then_some(79)));
		let window = KeyFocus {
			window:         FocusedWindow::Id(79),
			element_window: Some(79),
			element_mapped: true,
		};
		assert!(!window.in_overlay_of(79, |_| None));
	}

	#[test]
	fn a_popover_holding_focus_takes_its_own_keys() {
		// Reminders reports its window 79 as focused while a date field in
		// its details popover, window 90 attached to 79, has focus.
		let focus = KeyFocus {
			window:         FocusedWindow::Id(79),
			element_window: Some(90),
			element_mapped: true,
		};
		let attached = |id| (id == 90).then_some(79);
		assert_eq!(focus.destination(7, 90, attached), KeyDestination::Target(7));
		assert!(focus.in_overlay_of(90, attached));
		assert_eq!(focus.destination(7, 79, attached), KeyDestination::Target(7));
		// The popover does not take keys while focus is elsewhere in window 79,
		// nor does a window that is not attached to the focused one.
		let elsewhere = KeyFocus { element_window: Some(79), ..focus };
		assert_eq!(elsewhere.destination(7, 90, attached), KeyDestination::Other(Some(79)));
		assert!(!elsewhere.in_overlay_of(90, attached));
		assert_eq!(focus.destination(7, 90, |_| None), KeyDestination::Other(Some(79)));
		assert!(!focus.in_overlay_of(90, |_| None));
	}

	#[test]
	fn a_system_panel_is_drawn_by_the_process_its_children_map_to() {
		// TextEdit (pid 7581) shows its Open panel as window 554, whose one
		// child maps to window 556 of openAndSavePanelService (pid 7592). Its
		// Go to Folder sheet 561 has three children that map to no window and
		// one in the service's window 559.
		let owners = |id| match id {
			556 | 559 => Some(7592),
			543 | 554 | 561 => Some(7581),
			_ => None,
		};
		let remote = |window| WindowContent::Remote { pid: 7592, window };
		assert_eq!(content_owner(7581, 554, [Some(556)], owners), remote(556));
		assert_eq!(content_owner(7581, 561, [None, None, None, Some(559)], owners), remote(559));
		// A document window's children map to the window itself.
		assert_eq!(content_owner(7581, 543, [Some(543), Some(543)], owners), WindowContent::Own);
		// A remote view embedded beside the window's own controls is not the
		// window's content.
		assert_eq!(content_owner(7581, 543, [Some(556), Some(543)], owners), WindowContent::Own);
		// A child in another window of the same process, an owner that cannot
		// be read, or no mapped child at all shows no other process.
		assert_eq!(content_owner(7581, 561, [Some(554), Some(559)], owners), WindowContent::Own);
		assert_eq!(content_owner(7581, 554, [Some(999)], owners), WindowContent::Own);
		assert_eq!(content_owner(7581, 554, [None, None], owners), WindowContent::Own);
	}

	#[test]
	fn a_panel_behind_another_window_is_read_from_its_own_window() {
		// TextEdit's document window 543 is focused while its Open panel 554
		// is not: the panel's content still comes from window 554.
		let found = Cell::new(false);
		let find = || {
			found.set(true);
			Some(554)
		};
		assert_eq!(target_window(554, Some(543), |&id| Some(id), find), Some(554));
		assert!(found.get());
		// The focused window answers for itself without a search.
		found.set(false);
		assert_eq!(target_window(554, Some(554), |&id| Some(id), find), Some(554));
		assert!(!found.get());
		// Neither the focused window nor a search shows the window.
		assert_eq!(target_window(554, Some(543), |&id| Some(id), || None::<u32>), None);
	}
}
