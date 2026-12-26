//! `KWin`'s windows, read through its scripting interface.
//!
//! `KWin` runs scripts that programs of the user's session load over D-Bus.
//! Each listing loads one that reports the windows back to a connection opened
//! for that listing, then unloads it. The script only reads.

use std::{fmt::Display, fs, io::Write as _, os::unix::fs::OpenOptionsExt as _, path::PathBuf};

use serde::{Deserialize, Serialize};
use tokio::{sync::mpsc, time::timeout};
use zbus::{
	Connection, Message,
	fdo::DBusProxy,
	message::Header,
	names::{BusName, OwnedUniqueName},
	zvariant::DynamicType,
};

use super::{super::portal::portal_runtime, ListedWindow, WindowSource};
use crate::desktop::{
	CLOSE_TIMEOUT, control,
	error::{CoreResult, DesktopError},
	types::DesktopWindow,
};

const KWIN: &str = "org.kde.KWin";
const SCRIPTING: &str = "org.kde.kwin.Scripting";
/// Where and as what the script reports.
const REPORT_PATH: &str = "/sh/omp/KWinWindows";
const REPORT_INTERFACE: &str = "sh.omp.KWinWindows";
/// How long `KWin` may take to list its windows; it answers within
/// milliseconds unless it hangs.
const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(5);

/// Popups are left out: they belong to the window that opened them.
const SCRIPT: &str = r#"
const report = (() => {
	try {
		const shown = window => !window.deleted && !window.minimized && !window.popupWindow
			&& (window.desktops.length === 0 || window.desktops.includes(workspace.currentDesktop))
			&& (window.activities.length === 0 || window.activities.includes(workspace.currentActivity));
		const active = workspace.activeWindow;
		return {
			windows: workspace.stackingOrder.filter(shown).reverse().map(window => ({
				id: String(window.internalId),
				title: window.caption,
				app: window.resourceClass || window.desktopFileName,
				pid: window.pid,
				x: window.frameGeometry.x,
				y: window.frameGeometry.y,
				width: window.frameGeometry.width,
				height: window.frameGeometry.height,
				focused: window === active,
				panel: window.dock,
			})),
		};
	} catch (error) {
		return { error: String(error) };
	}
})();
callDBus("@DESTINATION@", "@PATH@", "@INTERFACE@", "Report", JSON.stringify(report));
"#;

pub(super) struct KWin;

impl WindowSource for KWin {
	fn windows(&self) -> CoreResult<Vec<ListedWindow>> {
		parse(&portal_runtime()?.block_on(report())?)
	}
}

fn failed(step: &str, error: impl Display) -> DesktopError {
	DesktopError::ax_failed(format!("KWin window list: {step}: {error}"))
}

/// Receives the script's report, from `KWin` only: any program on the session
/// bus can call it.
struct Receiver {
	kwin:    OwnedUniqueName,
	reports: mpsc::Sender<String>,
}

#[zbus::interface(name = "sh.omp.KWinWindows")]
impl Receiver {
	fn report(&self, report: String, #[zbus(header)] header: Header<'_>) {
		if header
			.sender()
			.is_some_and(|sender| *sender == *self.kwin.inner())
		{
			// The listing takes one report and needs no other.
			let _ = self.reports.try_send(report);
		}
	}
}

/// The script on disk, where `KWin` reads it from; removed when dropped.
struct ScriptFile(PathBuf);

impl ScriptFile {
	/// Writes into the runtime directory, which only the user can access.
	fn create(name: &str, source: &str) -> CoreResult<Self> {
		let directory = std::env::var_os("XDG_RUNTIME_DIR")
			.ok_or_else(|| failed("script file", "XDG_RUNTIME_DIR is unset"))?;
		let path = PathBuf::from(directory).join(format!("{name}.js"));
		let mut file = fs::OpenOptions::new()
			.write(true)
			.create_new(true)
			.mode(0o600)
			.open(&path)
			.map_err(|error| failed("script file", error))?;
		let script = Self(path);
		file
			.write_all(source.as_bytes())
			.map_err(|error| failed("script file", error))?;
		Ok(script)
	}
}

impl Drop for ScriptFile {
	fn drop(&mut self) {
		let _ = fs::remove_file(&self.0);
	}
}

async fn call(
	bus: &Connection,
	path: &str,
	interface: &str,
	method: &str,
	body: &(impl Serialize + DynamicType + Sync),
) -> CoreResult<Message> {
	timeout(TIMEOUT, bus.call_method(Some(KWIN), path, Some(interface), method, body))
		.await
		.map_err(|_| failed(method, "KWin did not answer"))?
		.map_err(|error| failed(method, error))
}

/// Runs the script once and returns its report.
async fn report() -> CoreResult<String> {
	control::check()?;
	let bus = Connection::session()
		.await
		.map_err(|error| failed("session bus", error))?;
	let kwin = BusName::try_from(KWIN).map_err(|error| failed("name", error))?;
	let kwin = DBusProxy::new(&bus)
		.await
		.map_err(|error| failed("session bus", error))?
		.get_name_owner(kwin)
		.await
		.map_err(|error| failed("not on the session bus", error))?;
	let (reports, mut inbox) = mpsc::channel(1);
	bus.object_server()
		.at(REPORT_PATH, Receiver { kwin, reports })
		.await
		.map_err(|error| failed("report receiver", error))?;
	let destination = bus
		.unique_name()
		.ok_or_else(|| failed("session bus", "the connection has no name"))?
		.as_str();
	// The connection is this listing's own, so its name is unique to it too.
	let name = format!("omp-windows{}", destination.replace([':', '.'], "-"));
	let source = SCRIPT
		.replace("@DESTINATION@", destination)
		.replace("@PATH@", REPORT_PATH)
		.replace("@INTERFACE@", REPORT_INTERFACE);
	let file = ScriptFile::create(&name, &source)?;
	let path = file
		.0
		.to_str()
		.ok_or_else(|| failed("script file", "its path is not UTF-8"))?;
	let id: i32 = call(&bus, "/Scripting", SCRIPTING, "loadScript", &(path, &name))
		.await?
		.body()
		.deserialize()
		.map_err(|error| failed("loadScript", error))?;
	if id < 0 {
		return Err(failed("loadScript", "KWin refused the script"));
	}
	let answer = control::cancellable(async {
		call(&bus, &format!("/Scripting/Script{id}"), "org.kde.kwin.Script", "run", &()).await?;
		timeout(TIMEOUT, inbox.recv())
			.await
			.ok()
			.flatten()
			.ok_or_else(|| failed("run", "the script did not report"))
	})
	.await;
	let _ = timeout(CLOSE_TIMEOUT, call(&bus, "/Scripting", SCRIPTING, "unloadScript", &name)).await;
	answer?
}

#[derive(Deserialize)]
struct Report {
	#[serde(default)]
	windows: Vec<ReportedWindow>,
	error:   Option<String>,
}

#[derive(Deserialize)]
struct ReportedWindow {
	id:      String,
	title:   String,
	app:     String,
	pid:     i64,
	x:       f64,
	y:       f64,
	width:   f64,
	height:  f64,
	focused: bool,
	panel:   bool,
}

fn parse(report: &str) -> CoreResult<Vec<ListedWindow>> {
	let report: Report =
		serde_json::from_str(report).map_err(|error| failed("unreadable report", error))?;
	if let Some(error) = report.error {
		return Err(failed("the script failed", error));
	}
	Ok(report
		.windows
		.into_iter()
		.map(|window| {
			// Rounding edges rather than sizes keeps windows that touch under a
			// fractional scale touching, not overlapping.
			let (x, y) = (window.x.round(), window.y.round());
			ListedWindow {
				covers: !window.panel,
				window: DesktopWindow {
					id:      format!("kwin:{}", window.id),
					title:   window.title,
					app:     window.app,
					pid:     u32::try_from(window.pid).ok().filter(|pid| *pid > 0),
					x:       x as i32,
					y:       y as i32,
					width:   ((window.x + window.width).round() - x) as u32,
					height:  ((window.y + window.height).round() - y) as u32,
					focused: window.focused,
				},
			}
		})
		.collect())
}

#[cfg(test)]
mod tests {
	use super::*;

	/// Two windows side by side on monitors of scale 1.3 and 1, the left one
	/// under a panel that reaches over its lower edge, as `KWin` reports them.
	#[test]
	fn neither_a_touching_window_nor_a_panel_covers_a_window() {
		let windows = parse(
			r#"{"windows":[
				{"id":"{p}","title":"","app":"plasmashell","pid":9271,"x":0,"y":1598,
				 "width":2954,"height":64,"focused":false,"panel":true},
				{"id":"{a}","title":"Issue — Browser","app":"browser","pid":13070,"x":2953.846153846154,
				 "y":222,"width":2560,"height":1392,"focused":true,"panel":false},
				{"id":"{b}","title":"","app":"viewer","pid":0,"x":0,"y":0,
				 "width":2953.846153846154,"height":1613.8461538461538,"focused":false,"panel":false}
			]}"#,
		)
		.expect("a well-formed report");
		let [_, right, left] = windows.as_slice() else {
			panic!("expected three windows, got {windows:?}");
		};
		let (right, left) = (&right.window, &left.window);
		assert_eq!(right.id, "kwin:{a}");
		assert_eq!(right.pid, Some(13070));
		assert!(right.focused);
		assert_eq!(left.pid, None);
		assert_eq!([left.width, left.height], [2954, 1614]);
		assert_eq!([right.x, right.y], [2954, 222]);
		assert_eq!([right.width, right.height], [2560, 1392]);
		let above = super::super::covering(&windows, 2);
		assert!(above.is_none(), "covered by {above:?}");
	}

	#[test]
	fn a_script_error_is_reported_not_listed_as_no_windows() {
		let error = parse(r#"{"error":"TypeError: stackingOrder is undefined"}"#)
			.expect_err("a failed script lists nothing");
		assert!(error.message.contains("stackingOrder is undefined"), "{error}");
	}
}
