use std::{
	cell::RefCell,
	fs,
	os::{fd::AsRawFd, unix::fs::MetadataExt},
	path::PathBuf,
};

use x11rb::{
	protocol::res::{ClientIdMask, ClientIdSpec, ConnectionExt as _},
	rust_connection::RustConnection,
};

use super::{CoreResult, DesktopWindow, Surface, Worker, unsupported};

thread_local! { static CAPTURING: RefCell<Option<DesktopWindow>> = const { RefCell::new(None) }; }
pub(in crate::desktop) fn capturing_viewer_window() -> Option<DesktopWindow> {
	CAPTURING.with_borrow(Clone::clone)
}
pub(super) struct CaptureScope(Option<DesktopWindow>);
impl CaptureScope {
	pub(super) fn enter(window: DesktopWindow) -> Self {
		Self(CAPTURING.replace(Some(window)))
	}
}
impl Drop for CaptureScope {
	fn drop(&mut self) {
		CAPTURING.set(self.0.take());
	}
}

pub(in crate::desktop) fn x11_owner(conn: &RustConnection, id: &str) -> CoreResult<(u32, u32)> {
	x11_client_owner(conn, id.parse().map_err(|_| unsupported())?)
}

/// Query on the SAME X server as capture. An X client's `_NET_WM_PID` property
/// is arbitrary client text, not proof. Remote X servers' PIDs are not local.
pub(in crate::desktop) fn x11_client_owner(
	conn: &RustConnection,
	client: u32,
) -> CoreResult<(u32, u32)> {
	let mut family = 0i32;
	let mut size = size_of_val(&family) as libc::socklen_t;
	// SAFETY: live borrowed fd; output and size are writable for the call.
	if unsafe {
		libc::getsockopt(
			conn.stream().as_raw_fd(),
			libc::SOL_SOCKET,
			libc::SO_DOMAIN,
			(&raw mut family).cast(),
			&raw mut size,
		)
	} != 0
		|| family != libc::AF_UNIX
		|| client == 0
	{
		return Err(unsupported());
	}
	let spec = ClientIdSpec { client, mask: ClientIdMask::LOCAL_CLIENT_PID };
	let reply = conn
		.res_query_client_ids(&[spec])
		.map_err(|_| unsupported())?
		.reply()
		.map_err(|_| unsupported())?;
	let [value] = reply.ids.as_slice() else {
		return Err(unsupported());
	};
	let [pid] = value.value.as_slice() else {
		return Err(unsupported());
	};
	(*pid > 0 && value.spec.client != 0 && value.spec.mask == ClientIdMask::LOCAL_CLIENT_PID)
		.then_some((value.spec.client, *pid))
		.ok_or_else(unsupported)
}
pub(in crate::desktop) fn x11_owner_pid(conn: &RustConnection, id: &str) -> CoreResult<u32> {
	x11_owner(conn, id).map(|(_, pid)| pid)
}

fn owner(worker: &mut Worker, window: &DesktopWindow) -> CoreResult<(u32, PathBuf)> {
	let pid = worker.backend()?.viewer_owner_pid(&window.id)?;
	if window.pid != Some(pid) {
		return Err(unsupported());
	}
	let image = fs::read_link(format!("/proc/{pid}/exe")).map_err(|_| unsupported())?;
	Ok((pid, image))
}

pub(super) fn is_viewer(worker: &mut Worker, window: &DesktopWindow) -> CoreResult<bool> {
	let (_, path) = owner(worker, window)?;
	let name = path
		.file_name()
		.and_then(|s| s.to_str())
		.ok_or_else(unsupported)?;
	Ok(matches!(
		name,
		"vncviewer"
			| "xtigervncviewer"
			| "tigervncviewer"
			| "remote-viewer"
			| "virt-viewer"
			| "remmina"
			| "vinagre"
			| "krdc"
			| "xfreerdp"
			| "xfreerdp3"
			| "wlfreerdp"
			| "wlfreerdp3"
			| "rustdesk"
			| "anydesk"
			| "teamviewer"
	) || super::suspicious_name(&window.app))
}

pub(super) fn surface(
	worker: &mut Worker,
	window: &DesktopWindow,
	pid: u32,
) -> CoreResult<(&'static str, u64, Surface)> {
	let (_, path) = owner(worker, window)?;
	// Distribution-managed binaries only. TigerVNC uses this caption for its
	// DesktopWindow (created for the established CConn), not its FLTK chooser,
	// authentication dialog or options. Unknown/localized formats fail closed.
	if !matches!(
		path.to_str(),
		Some("/usr/bin/vncviewer" | "/usr/bin/xtigervncviewer" | "/usr/bin/tigervncviewer")
	) || window
		.title
		.strip_suffix(" - TigerVNC")
		.is_none_or(|host| host.trim().is_empty())
	{
		return Err(unsupported());
	}
	let image = fs::metadata(format!("/proc/{pid}/exe")).map_err(|_| unsupported())?;
	let installed = fs::metadata(&path).map_err(|_| unsupported())?;
	if image.uid() != 0
		|| image.mode() & 0o022 != 0
		|| (image.dev(), image.ino()) != (installed.dev(), installed.ino())
	{
		return Err(unsupported());
	}
	let stat = fs::read_to_string(format!("/proc/{pid}/stat")).map_err(|_| unsupported())?;
	// comm is parenthesized and may itself contain spaces or ')'.
	let started = stat
		.rsplit_once(')')
		.and_then(|(_, fields)| fields.split_ascii_whitespace().nth(19)?.parse().ok())
		.ok_or_else(unsupported)?;
	// Pin socket inode identities only, never peers, names, addresses, or
	// network tables. This detects reconnection even if caption, XID and process
	// survive.
	let mut sockets = Vec::new();
	for (i, fd) in fs::read_dir(format!("/proc/{pid}/fd"))
		.map_err(|_| unsupported())?
		.enumerate()
	{
		if i >= 512 {
			return Err(unsupported());
		}
		let link = fs::read_link(fd.map_err(|_| unsupported())?.path()).map_err(|_| unsupported())?;
		if let Some(id) = link.to_str().and_then(|s| s.strip_prefix("socket:[")) {
			sockets.push(
				id.strip_suffix(']')
					.and_then(|id| id.parse::<u64>().ok())
					.ok_or_else(unsupported)?,
			);
		}
	}
	sockets.sort_unstable();
	sockets.dedup();
	if sockets.len() < 2 {
		return Err(unsupported());
	} // local X transport + viewer transport
	Ok(("TigerVNC", started, Surface::Vnc(sockets)))
}
