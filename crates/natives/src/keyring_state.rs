//! Whether the Linux Secret Service can hand out a keyring item without asking
//! the user for a password.
//!
//! `Bun.secrets` cannot answer this: a locked item reads as missing, or its
//! read waits on an unlock dialog. Every call here is a query that never
//! prompts.

use napi_derive::napi;

/// What the Linux keyring can do for an item right now.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[napi(string_enum)]
pub enum LinuxKeyringState {
	/// The item can be read, or is missing and can be created.
	#[napi(value = "ready")]
	Ready,
	/// The item or the default keyring is locked, or the service did not answer.
	#[napi(value = "locked")]
	Locked,
	/// No session bus, Secret Service or default keyring.
	#[napi(value = "unavailable")]
	Unavailable,
}

/// The keyring's state for the item stored under `service` and `account`;
/// always `unavailable` off Linux.
#[napi]
pub async fn linux_keyring_state(service: String, account: String) -> LinuxKeyringState {
	#[cfg(target_os = "linux")]
	{
		let query = linux::query(&service, &account);
		match tokio::time::timeout(std::time::Duration::from_secs(2), query).await {
			Ok(state) => state.unwrap_or(LinuxKeyringState::Unavailable),
			Err(_) => LinuxKeyringState::Locked,
		}
	}
	#[cfg(not(target_os = "linux"))]
	{
		let _ = (service, account);
		LinuxKeyringState::Unavailable
	}
}

#[cfg(target_os = "linux")]
mod linux {
	use std::collections::HashMap;

	use zbus::{
		Connection,
		zvariant::{OwnedObjectPath, OwnedValue},
	};

	use super::LinuxKeyringState;

	const BUS_NAME: Option<&str> = Some("org.freedesktop.secrets");
	const ROOT: &str = "/org/freedesktop/secrets";
	const SERVICE: Option<&str> = Some("org.freedesktop.Secret.Service");

	pub(super) async fn query(service: &str, account: &str) -> zbus::Result<LinuxKeyringState> {
		let bus = Connection::session().await?;
		// Without `xdg:schema`, which GNOME Keyring leaves out of the match for
		// items it has not unlocked since it started.
		let attributes = HashMap::from([("service", service), ("account", account)]);
		let found = bus
			.call_method(BUS_NAME, ROOT, SERVICE, "SearchItems", &attributes)
			.await?;
		let (unlocked, locked): (Vec<OwnedObjectPath>, Vec<OwnedObjectPath>) =
			found.body().deserialize()?;
		if !unlocked.is_empty() {
			return Ok(LinuxKeyringState::Ready);
		}
		if !locked.is_empty() {
			return Ok(LinuxKeyringState::Locked);
		}

		let alias = bus
			.call_method(BUS_NAME, ROOT, SERVICE, "ReadAlias", &"default")
			.await?;
		let collection: OwnedObjectPath = alias.body().deserialize()?;
		if collection.as_str() == "/" {
			return Ok(LinuxKeyringState::Unavailable);
		}
		let property = bus
			.call_method(
				BUS_NAME,
				&collection,
				Some("org.freedesktop.DBus.Properties"),
				"Get",
				&("org.freedesktop.Secret.Collection", "Locked"),
			)
			.await?;
		let locked = bool::try_from(property.body().deserialize::<OwnedValue>()?)?;
		Ok(if locked {
			LinuxKeyringState::Locked
		} else {
			LinuxKeyringState::Ready
		})
	}
}
