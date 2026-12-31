//! Linux's legacy desktop backend cannot report session lock. A continuous
//! feed must not interpret that missing evidence as permission. Ask logind
//! about *this process's* local graphical login (not an arbitrary session
//! id supplied by the caller). Keep only the bus and object path, never the
//! lock or active property; a missing seat, disconnected bus or a timeout
//! terminates the feed without publishing buffered pixels.

use std::{collections::HashMap, time::Duration};

use parking_lot::Mutex;
use zbus::{
	Connection,
	zvariant::{OwnedObjectPath, OwnedValue},
};

use super::{CoreResult, DesktopError};

const SERVICE: &str = "org.freedesktop.login1";
const SESSION: &str = "org.freedesktop.login1.Session";
const GRAPHICAL_STATE_TIMEOUT: Duration = Duration::from_millis(800);

#[derive(Default)]
pub(super) struct Login(Mutex<Option<(Connection, OwnedObjectPath)>>);

impl Login {
	pub(super) fn require_unlocked(&self) -> CoreResult<()> {
		let mut bound = self.0.lock();
		let rt = crate::dbus_rt::runtime().map_err(DesktopError::unsupported)?;
		let queried = rt.block_on(async {
			tokio::time::timeout(GRAPHICAL_STATE_TIMEOUT, async {
				if bound.is_none() {
					let bus = Connection::system().await?;
					let path = bus
						.call_method(
							Some(SERVICE),
							"/org/freedesktop/login1",
							Some("org.freedesktop.login1.Manager"),
							"GetSessionByPID",
							&std::process::id(),
						)
						.await?
						.body()
						.deserialize::<OwnedObjectPath>()?;
					*bound = Some((bus, path));
				}
				let (bus, path) = bound
					.as_ref()
					.ok_or_else(|| zbus::Error::Failure("missing login session".into()))?;
				let reply = bus
					.call_method(
						Some(SERVICE),
						path.as_str(),
						Some("org.freedesktop.DBus.Properties"),
						"GetAll",
						&SESSION,
					)
					.await?;
				reply.body().deserialize::<HashMap<String, OwnedValue>>()
			})
			.await
		});
		let props = match queried {
			Ok(Ok(props)) => props,
			Ok(Err(error)) => {
				*bound = None;
				return Err(DesktopError::unsupported(format!(
					"cannot bind feed to active graphical login: {error}"
				)));
			},
			Err(_) => {
				*bound = None;
				return Err(DesktopError::timeout(
					"could not verify current graphical session lock state",
				));
			},
		};
		let flag = |key| props.get(key).and_then(|v| bool::try_from(v).ok());
		let text = |key| props.get(key).and_then(|v| <&str>::try_from(v).ok());
		if flag("Remote") != Some(false) || !matches!(text("Type"), Some("x11" | "wayland")) {
			return Err(DesktopError::unsupported("raw feed requires a local graphical login"));
		}
		if text("Type") == Some("x11") {
			let local = std::env::var("DISPLAY").ok();
			// :0 and :0.0 name the same local X server. A forwarded TCP X
			// connection is never authorized by this seat's lock state.
			let canonical = |s: &str| {
				s.strip_prefix(':')
					.and_then(|display| display.split('.').next())
					.and_then(|n| n.parse::<u32>().ok())
			};
			let server = text("Display").and_then(canonical);
			if server.is_none() || local.as_deref().and_then(canonical) != server {
				return Err(DesktopError::unsupported(
					"X11 display does not match the graphical login",
				));
			}
		}
		if flag("Active") != Some(true) || flag("LockedHint") != Some(false) {
			return Err(DesktopError::window_unavailable(
				"graphical login is locked, inactive or its state is unknown",
			));
		}
		Ok(())
	}
}
