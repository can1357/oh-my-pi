//! Length-prefixed touch IPC. Writers get one raw ACK byte: 0 refused, 1
//! handled; only [`FILTERED_TOUCH`] may receive 3 to skip its immediate parent.
//! Owners multiplex route control and deliveries; a delivery wraps the
//! untouched writer payload so the relay never decodes paths or splice records.

use std::{
	io::{self, IoSlice},
	time::Duration,
};

use super::platform;

mod broker;
mod owner;

const MAX_PAYLOAD: usize = 16 << 20;
const OWNER_ROUTES: usize = 256;
const OWNER_DELIVERIES: usize = 64;
const MAX_LIVE_BYTES: usize = 32 << 20;
const MAX_CONTROL_TEXT: usize = 4096;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(2);
const VERSION: u8 = 1;
const TOUCH: u8 = 1;
const CHANGES: u8 = 2;
const HELLO: u8 = 3;
const WELCOME: u8 = 4;
const OPEN: u8 = 5;
const OPENED: u8 = 6;
const CLOSE: u8 = 7;
const DELIVERY: u8 = 8;
const RECEIPT: u8 = 9;
const FILTERED_TOUCH: u8 = 10;
/// Writer ACK / owner receipt, valid only for a delivered [`FILTERED_TOUCH`].
const SKIP_PARENT: u8 = 3;
const ENVELOPE: usize = 3 + size_of::<u64>();

fn fields(payload: &[u8]) -> io::Result<(u8, &str, &[u8])> {
	let Some((&[VERSION, kind, id_len @ 0..=64], rest)) = payload.split_first_chunk::<3>() else {
		return Err(io::ErrorKind::InvalidData.into());
	};
	let (id, body) = rest
		.split_at_checked(usize::from(id_len))
		.ok_or(io::ErrorKind::InvalidData)?;
	if !id
		.iter()
		.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
	{
		return Err(io::ErrorKind::InvalidData.into());
	}
	Ok((kind, str::from_utf8(id).map_err(|_| io::ErrorKind::InvalidData)?, body))
}

async fn read_some(stream: &platform::Stream, buf: &mut [u8]) -> io::Result<usize> {
	loop {
		match stream.try_read(buf) {
			Ok(0) => return Err(io::ErrorKind::UnexpectedEof.into()),
			Ok(n) => return Ok(n),
			Err(err) if err.kind() == io::ErrorKind::WouldBlock => stream.readable().await?,
			Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
			Err(err) => return Err(err),
		}
	}
}

async fn read_exact(stream: &platform::Stream, mut buf: &mut [u8]) -> io::Result<()> {
	while !buf.is_empty() {
		let n = read_some(stream, buf).await?;
		buf = &mut buf[n..];
	}
	Ok(())
}

async fn read_len(stream: &platform::Stream) -> io::Result<usize> {
	let mut header = [0; 4];
	let n = read_some(stream, &mut header).await?;
	// An authenticated peer can idle indefinitely, but not stall a partial
	// frame.
	if n < header.len() {
		tokio::time::timeout(REQUEST_TIMEOUT, read_exact(stream, &mut header[n..]))
			.await
			.map_err(|_| io::ErrorKind::TimedOut)??;
	}
	let size = u32::from_le_bytes(header) as usize;
	(3..=MAX_PAYLOAD + ENVELOPE)
		.contains(&size)
		.then_some(size)
		.ok_or_else(|| io::ErrorKind::InvalidData.into())
}

async fn read_payload(stream: &platform::Stream, len: usize) -> io::Result<Vec<u8>> {
	let mut payload = vec![0; len];
	read_exact(stream, &mut payload).await?;
	Ok(payload)
}

async fn write_all(stream: &platform::Stream, mut slices: &mut [IoSlice<'_>]) -> io::Result<()> {
	while !slices.is_empty() {
		match stream.try_write_vectored(slices) {
			Ok(0) => return Err(io::ErrorKind::WriteZero.into()),
			Ok(n) => IoSlice::advance_slices(&mut slices, n),
			Err(err) if err.kind() == io::ErrorKind::WouldBlock => stream.writable().await?,
			Err(err) if err.kind() == io::ErrorKind::Interrupted => {},
			Err(err) => return Err(err),
		}
	}
	Ok(())
}

async fn write_bytes(stream: &platform::Stream, bytes: &[u8]) -> io::Result<()> {
	write_all(stream, &mut [IoSlice::new(bytes)]).await
}

async fn write_frame(
	stream: &platform::Stream,
	kind: u8,
	id: &str,
	head: &[u8],
	body: &[u8],
) -> io::Result<()> {
	let size = 3 + id.len() + head.len() + body.len();
	if id.len() > 64 || size > MAX_PAYLOAD + ENVELOPE {
		return Err(io::ErrorKind::InvalidInput.into());
	}
	let mut header = [0; 7];
	header[..4].copy_from_slice(&(size as u32).to_le_bytes());
	header[4..].copy_from_slice(&[VERSION, kind, id.len() as u8]);
	write_all(stream, &mut [
		IoSlice::new(&header),
		IoSlice::new(id.as_bytes()),
		IoSlice::new(head),
		IoSlice::new(body),
	])
	.await
}
