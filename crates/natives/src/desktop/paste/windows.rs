//! Classic Edit supports a window-addressed replacement. `RichEdit`'s native
//! Text Object Model also accepts a private `IDataObject` with an explicit
//! CLIPFORMAT. Never pass a NULL/empty VARIANT (TOM interprets it as the
//! system clipboard), publish with `OleSetClipboard`, or post `WM_PASTE`.
use std::{
	mem::{ManuallyDrop, size_of},
	ptr,
};

use windows::{
	Win32::{
		Foundation::{GlobalFree, HWND as ComHwnd},
		System::{
			Com::{
				DVASPECT_CONTENT, FORMATETC, IDataObject, IDispatch, STGMEDIUM, STGMEDIUM_0,
				TYMED_HGLOBAL,
			},
			DataExchange::RegisterClipboardFormatW,
			Memory::{GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalUnlock},
			Variant::VARIANT,
		},
		UI::{
			Accessibility::AccessibleObjectFromWindow,
			Controls::RichEdit::{ITextDocument, ITextSelection},
			Shell::SHCreateDataObject,
		},
	},
	core::{IUnknown, Interface, w},
};
use windows_sys::Win32::{
	Foundation::HWND,
	UI::{
		Controls::{EM_GETSEL, EM_REPLACESEL},
		Input::KeyboardAndMouse::IsWindowEnabled,
		WindowsAndMessaging::{
			ES_NUMBER, ES_PASSWORD, ES_READONLY, GA_ROOT, GUITHREADINFO, GWL_STYLE, GetAncestor,
			GetClassNameW, GetForegroundWindow, GetGUIThreadInfo, GetWindowLongW,
			GetWindowThreadProcessId, IsWindowVisible, OBJID_NATIVEOM, SMTO_ABORTIFHUNG, SMTO_BLOCK,
			SMTO_ERRORONEXIT, SendMessageTimeoutW, WM_GETTEXT,
		},
	},
};

use super::{
	AxHandle, CoreResult, DesktopError, DesktopWindow, Format, OperationToken, cf_html, changed,
	uncertain,
};

struct Endpoint<'a> {
	hwnd:       HWND,
	root:       HWND,
	pid:        u32,
	retained:   &'a uiautomation::UIElement,
	automation: uiautomation::UIAutomation,
}

impl Endpoint<'_> {
	fn check(&self) -> CoreResult<()> {
		// A virtual UIA child can advertise its host's HWND. Messaging that
		// HWND would edit the host selection, not the registered child.
		let native = self
			.automation
			.element_from_handle((self.hwnd as isize).into())
			.map_err(|_| changed())?;
		if self
			.automation
			.compare_elements(self.retained, &native)
			.ok()
			!= Some(true)
			|| self.retained.is_password().ok() != Some(false)
		{
			return Err(changed());
		}
		let mut pid = 0;
		let mut info =
			GUITHREADINFO { cbSize: size_of::<GUITHREADINFO>() as u32, ..Default::default() };
		// SAFETY: Win32 validates these opaque HWNDs. Both out parameters
		// live through the calls; 0 asks for the actual foreground GUI thread.
		unsafe {
			if GetWindowThreadProcessId(self.hwnd, &mut pid) == 0
				|| pid != self.pid
				|| GetForegroundWindow() != self.root
				|| GetAncestor(self.hwnd, GA_ROOT) != self.root
				|| GetGUIThreadInfo(0, &mut info) == 0
				|| info.hwndFocus != self.hwnd
				|| info.hwndActive != self.root
				|| !info.hwndMenuOwner.is_null()
				|| !info.hwndMoveSize.is_null()
				|| windows_sys::Win32::UI::WindowsAndMessaging::IsWindowUnicode(self.hwnd) == 0
				|| IsWindowEnabled(self.root) == 0
				|| IsWindowEnabled(self.hwnd) == 0
				|| IsWindowVisible(self.hwnd) == 0
				|| GetWindowLongW(self.hwnd, GWL_STYLE) & (ES_READONLY | ES_PASSWORD | ES_NUMBER) != 0
			{
				return Err(changed());
			}
		}
		Ok(())
	}

	fn message(&self, msg: u32, w: usize, l: isize) -> Option<usize> {
		let mut result = 0;
		// SAFETY: all callers use system-marshalled (< WM_USER) Edit messages;
		// any buffer pointer and its declared size remain valid until return.
		(unsafe {
			SendMessageTimeoutW(
				self.hwnd,
				msg,
				w,
				l,
				SMTO_BLOCK | SMTO_ERRORONEXIT | SMTO_ABORTIFHUNG,
				500,
				&mut result,
			)
		} != 0)
			.then_some(result)
	}
}

pub(super) struct Offer<'a> {
	endpoint: Endpoint<'a>,
	body:     Body,
}
enum Body {
	Text(Vec<u16>),
	Html { range: ITextSelection, data: VARIANT, format: i32 },
}

fn no_tom() -> DesktopError {
	DesktopError::unsupported(
		"the focused RichEdit control does not expose an editable native HTML paste range",
	)
}

fn html_object(bytes: &[u8]) -> CoreResult<(VARIANT, i32)> {
	// SAFETY: the string is static; registering a format only obtains its
	// numeric id. The new shell data object is private, not the clipboard.
	let format = unsafe { RegisterClipboardFormatW(w!("HTML Format")) };
	let cf: u16 = format
		.try_into()
		.ok()
		.filter(|id| *id != 0)
		.ok_or_else(no_tom)?;
	// SAFETY: every argument is None, so the shell creates an empty data
	// object with no folder, items or inner object to borrow.
	let object: IDataObject =
		unsafe { SHCreateDataObject(None, None, None::<&IDataObject>) }.map_err(|_| no_tom())?;
	// SAFETY: movable HGLOBAL owns exactly bytes.len() bytes. On success
	// SetData(TRUE) transfers it; every earlier failure frees it here.
	unsafe {
		let memory = GlobalAlloc(GMEM_MOVEABLE, bytes.len()).map_err(|_| no_tom())?;
		let pointer = GlobalLock(memory).cast::<u8>();
		if pointer.is_null() {
			let _ = GlobalFree(Some(memory));
			return Err(no_tom());
		}
		ptr::copy_nonoverlapping(bytes.as_ptr(), pointer, bytes.len());
		let _ = GlobalUnlock(memory);
		let etc = FORMATETC {
			cfFormat: cf,
			ptd:      ptr::null_mut(),
			dwAspect: DVASPECT_CONTENT.0,
			lindex:   -1,
			tymed:    TYMED_HGLOBAL.0 as u32,
		};
		let medium = STGMEDIUM {
			tymed:          etc.tymed,
			u:              STGMEDIUM_0 { hGlobal: memory },
			pUnkForRelease: ManuallyDrop::new(None),
		};
		if object.SetData(&etc, &medium, true).is_err() {
			let _ = GlobalFree(Some(memory));
			return Err(no_tom());
		}
	}
	let unknown: IUnknown = object.into();
	Ok((VARIANT::from(unknown), i32::from(cf)))
}

pub(super) fn prepare<'a>(
	handle: &'a AxHandle,
	window: &DesktopWindow,
	format: Format,
	content: &str,
) -> CoreResult<Offer<'a>> {
	let AxHandle::Uia(element, Some(_)) = handle else {
		return Err(changed());
	};
	// Timeout may return while a same-process handler still uses lParam.
	// Only a cross-process, OS-marshalled EM_REPLACESEL is safe here.
	if window.pid == Some(std::process::id()) && format == Format::Text {
		return Err(DesktopError::unsupported(
			"local thread Edit messages do not have cross-process buffer lifetime guarantees",
		));
	}
	let raw: isize = element
		.get_native_window_handle()
		.map_err(|_| changed())?
		.into();
	let endpoint = Endpoint {
		hwnd:       ptr::with_exposed_provenance_mut(raw as usize),
		root:       ptr::with_exposed_provenance_mut(window.id.parse().map_err(|_| changed())?),
		pid:        window.pid.ok_or_else(changed)?,
		retained:   element,
		automation: uiautomation::UIAutomation::new_direct().map_err(|_| changed())?,
	};
	endpoint.check()?;
	let mut class = [0u16; 128];
	// SAFETY: the array length is the capacity in UTF-16 units.
	let n = unsafe { GetClassNameW(endpoint.hwnd, class.as_mut_ptr(), class.len() as i32) };
	if n <= 0 {
		return Err(changed());
	}
	let class = String::from_utf16_lossy(&class[..n as usize]).to_ascii_lowercase();
	let rich = matches!(
		class.as_str(),
		"richedit" | "richedit20w" | "richedit50w" | "richedit60w" | "richeditd2dpt" | "richeditd2d"
	);
	if !rich && class != "edit" {
		return Err(DesktopError::unsupported(
			"paste requires a focused native Edit or RichEdit control",
		));
	}
	let body = if format == Format::Text {
		Body::Text(content.encode_utf16().chain(Some(0)).collect())
	} else {
		if !rich {
			return Err(no_tom());
		}
		let mut raw = ptr::null_mut();
		// SAFETY: native RichEdit exposes OBJID_NATIVEOM as IDispatch. The
		// successful result owns a reference; GetSelection stays on that one
		// document and never resolves a newly focused control.
		let range = unsafe {
			AccessibleObjectFromWindow(
				ComHwnd(endpoint.hwnd),
				OBJID_NATIVEOM as u32,
				&IDispatch::IID,
				&mut raw,
			)
			.map_err(|_| no_tom())?;
			if raw.is_null() {
				return Err(no_tom());
			}
			let document: ITextDocument = IDispatch::from_raw(raw).cast().map_err(|_| no_tom())?;
			document.GetSelection().map_err(|_| no_tom())?
		};
		let bytes = match format {
			Format::Markdown => cf_html::render_markdown(content)?,
			Format::Html => cf_html::encode(content),
			Format::Text => unreachable!("plain text uses the Edit message path"),
		};
		let (data, format) = html_object(&bytes)?;
		// SAFETY: data owns a non-null VT_UNKNOWN obtained from IDataObject;
		// the format is nonzero and exact, so there is no best-format fallback.
		if unsafe {
			range.CanEdit().unwrap_or(0) == 0 || range.CanPaste(&data, format).unwrap_or(0) == 0
		} {
			return Err(no_tom());
		}
		Body::Html { range, data, format }
	};
	Ok(Offer { endpoint, body })
}

impl Offer<'_> {
	pub(super) fn send(self, token: &OperationToken) -> CoreResult<()> {
		self.endpoint.check()?;
		match self.body {
			Body::Text(text) => {
				// Packed EM_GETSEL is available without pointer parameters up to
				// 64K. No secure or unbounded document read just to check a paste.
				let selection = self
					.endpoint
					.message(EM_GETSEL, 0, 0)
					.filter(|n| *n as u32 != u32::MAX)
					.ok_or_else(|| {
						DesktopError::unsupported(
							"the native edit's selection cannot be verified within the paste bound",
						)
					})?;
				let start = selection & 0xffff;
				let end = start + text.len() - 1;
				self.endpoint.check()?;
				super::dispatching(token)?;
				self
					.endpoint
					.message(EM_REPLACESEL, 1, text.as_ptr() as isize)
					.ok_or_else(uncertain)?;
				self.endpoint.check().map_err(|_| uncertain())?;
				let mut prefix = vec![0u16; end + 1];
				let copied = self
					.endpoint
					.message(WM_GETTEXT, prefix.len(), prefix.as_mut_ptr() as isize)
					.ok_or_else(uncertain)?;
				if copied < end || prefix[start..end] != text[..text.len() - 1] {
					return Err(uncertain());
				}
				Ok(())
			},
			Body::Html { range, data, format } => {
				super::dispatching(token)?;
				// SAFETY: use precisely the retained range, format, and private
				// data object validated by CanPaste, never the global clipboard.
				// The generated Paste() maps any nonnegative HRESULT to Ok;
				// only S_OK confirms acceptance, not an S_FALSE no-op.
				let hr = unsafe { (range.vtable().base__.Paste)(range.as_raw(), &data, format) };
				if hr.0 == 0 { Ok(()) } else { Err(uncertain()) }
			},
		}
	}
}
