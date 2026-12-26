//! Unpredictable owner capabilities for local IPC and OAuth registrations.

use anyhow::Result;

/// Mint a 128-bit OS nonce encoded as lowercase hexadecimal for paths and wire
/// IDs.
pub(crate) fn random_id() -> Result<String> {
	const HEX: &[u8; 16] = b"0123456789abcdef";
	let mut id = String::with_capacity(32);
	for byte in nonce()? {
		id.push(char::from(HEX[usize::from(byte >> 4)]));
		id.push(char::from(HEX[usize::from(byte & 0x0f)]));
	}
	Ok(id)
}

#[cfg(unix)]
fn nonce() -> Result<[u8; 16]> {
	use std::{fs::File, io::Read};

	use anyhow::Context;
	let mut bytes = [0; 16];
	File::open("/dev/urandom")
		.context("failed to open the operating-system random source")?
		.read_exact(&mut bytes)
		.context("failed to generate ownership nonce")?;
	Ok(bytes)
}

#[cfg(windows)]
fn nonce() -> Result<[u8; 16]> {
	use windows_sys::{Win32::System::Com::CoCreateGuid, core::GUID};
	let mut guid = GUID::default();
	// SAFETY: CoCreateGuid writes one GUID to the live local variable.
	let result = unsafe { CoCreateGuid(&raw mut guid) };
	if result < 0 {
		anyhow::bail!("failed to generate ownership nonce (HRESULT {result:#010x})");
	}
	// SAFETY: GUID is repr(C), contains exactly 16 bytes, and has no padding.
	Ok(unsafe { std::mem::transmute::<GUID, [u8; 16]>(guid) })
}
