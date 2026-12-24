//! Bounded, lock-aware access to the Linux Secret Service credential key.

use napi::{Error, Result};
use napi_derive::napi;

/// The default keyring is usable, or an existing credential key was found.
#[napi(object)]
pub struct LinuxCredentialKey {
	/// Whether the Secret Service can store or already holds the key.
	pub available: bool,
	/// The stored key, when present.
	pub key:       Option<String>,
}

/// Read the credential key, or store `value` if missing (or `replace` was
/// requested). A locked or unresponsive keyring fails without falling back to
/// plaintext.
#[napi]
pub async fn linux_credential_key(
	service: String,
	account: String,
	value: Option<String>,
	replace: Option<bool>,
) -> Result<LinuxCredentialKey> {
	#[cfg(target_os = "linux")]
	{
		use std::time::Duration;

		tokio::time::timeout(
			Duration::from_secs(2),
			linux::lookup(&service, &account, value, replace.unwrap_or_default()),
		)
		.await
		.map_err(|_| Error::from_reason("The Linux credential keyring did not respond."))?
	}
	#[cfg(not(target_os = "linux"))]
	{
		let _ = (service, account, value, replace);
		Err(Error::from_reason("The Secret Service is only available on Linux."))
	}
}

#[cfg(target_os = "linux")]
mod linux {
	use std::collections::HashMap;

	use secret_service::{EncryptionType, Error as ServiceError, SecretService};

	use super::{Error, LinuxCredentialKey, Result};

	fn locked() -> Error {
		Error::from_reason("The Linux credential keyring is locked. Unlock it and reopen omp.")
	}

	/// Whether the bus has no Secret Service to offer: none is installed, or it
	/// cannot be started.
	fn no_service(error: &ServiceError) -> bool {
		let ServiceError::Zbus(zbus::Error::MethodError(name, ..)) = error else {
			return false;
		};
		matches!(
			name.as_str(),
			"org.freedesktop.DBus.Error.ServiceUnknown" | "org.freedesktop.DBus.Error.NameHasNoOwner"
		) || name.starts_with("org.freedesktop.DBus.Error.Spawn.")
	}

	fn failed(error: ServiceError) -> Error {
		match &error {
			ServiceError::Locked | ServiceError::Prompt => locked(),
			ServiceError::Zbus(zbus::Error::MethodError(name, ..))
				if name.as_str() == "org.freedesktop.Secret.Error.IsLocked" =>
			{
				locked()
			},
			_ => Error::from_reason(format!(
				"The Linux credential keyring could not be accessed: {error}"
			)),
		}
	}

	pub(super) async fn lookup(
		service: &str,
		account: &str,
		value: Option<String>,
		replace: bool,
	) -> Result<LinuxCredentialKey> {
		let unavailable = LinuxCredentialKey { available: false, key: None };
		// No session bus (containers, SSH, a stale address in tmux) means no
		// vault.
		let Ok(bus) = zbus::Connection::session().await else {
			return Ok(unavailable);
		};
		let vault = match SecretService::connect_with_existing(EncryptionType::Dh, bus).await {
			Ok(vault) => vault,
			Err(error) if no_service(&error) => return Ok(unavailable),
			Err(error) => return Err(failed(error)),
		};

		// GNOME Keyring can hide xdg:schema on locked items until the first
		// unlock.
		let mut attrs = HashMap::from([("service", service), ("account", account)]);
		let items = vault.search_items(attrs.clone()).await.map_err(failed)?;
		if !items.locked.is_empty() {
			return Err(locked());
		}
		if let Some(item) = items.unlocked.first() {
			let key = if let Some(value) = value.filter(|_| replace) {
				item
					.set_secret(value.as_bytes(), "text/plain")
					.await
					.map_err(failed)?;
				value
			} else {
				String::from_utf8(item.get_secret().await.map_err(failed)?).map_err(|_| {
					Error::from_reason("The Linux credential keyring holds an invalid master key.")
				})?
			};
			return Ok(LinuxCredentialKey { available: true, key: Some(key) });
		}

		let collection = match vault.get_default_collection().await {
			Ok(collection) => collection,
			Err(ServiceError::NoResult) => return Ok(unavailable),
			Err(error) => return Err(failed(error)),
		};
		if collection.is_locked().await.map_err(failed)? {
			return Err(locked());
		}
		if let Some(key) = value {
			// Keep the schema on new items for interoperability with Bun.secrets.
			// Never let create replace anything, even if the collection changed
			// since lookup.
			attrs.insert("xdg:schema", "com.oven-sh.bun.Secret");
			collection
				.create_item("omp credential master key", attrs, key.as_bytes(), false, "text/plain")
				.await
				.map_err(failed)?;
			return Ok(LinuxCredentialKey { available: true, key: Some(key) });
		}
		Ok(LinuxCredentialKey { available: true, key: None })
	}
}
