//! The collector end of a touch session. Only opening a route needs a JS
//! promise; reading deliveries, snapshotting and acknowledging are all native.

use std::{collections::HashMap, io, sync::Arc};

use napi::{Env, Error, Result, bindgen_prelude::PromiseRaw};
use napi_derive::napi;
use parking_lot::Mutex;
use tokio::{
	sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot},
	time::timeout,
};
use tokio_util::sync::CancellationToken;

use super::{
	CHANGES, CLOSE, DELIVERY, ENVELOPE, FILTERED_TOUCH, HELLO, MAX_CONTROL_TEXT, MAX_LIVE_BYTES,
	OPEN, OPENED, OWNER_DELIVERIES, OWNER_ROUTES, RECEIPT, REQUEST_TIMEOUT, SKIP_PARENT, TOUCH,
	WELCOME, fields, platform, read_len, read_payload, write_frame,
};

const MAX_COMMANDS: usize = 2 * OWNER_ROUTES + OWNER_DELIVERIES;

/// Authenticated owner of routes whose writers report to this process.
#[napi]
pub struct TouchOwner {
	shared: Arc<Shared>,
}

#[napi]
impl TouchOwner {
	/// Connect to a local broker and complete the versioned hello before
	/// exposing the session.
	#[napi(ts_return_type = "Promise<TouchOwner>")]
	pub fn connect(env: &Env, endpoint: String, token: String) -> Result<PromiseRaw<'_, Self>> {
		env.spawn_future(async move {
			if token.is_empty() || token.len() > MAX_CONTROL_TEXT {
				return Err(Error::from_reason("Invalid touch owner token"));
			}
			let stream = timeout(REQUEST_TIMEOUT, async {
				let stream = platform::connect(&endpoint, REQUEST_TIMEOUT)
					.await
					.map_err(|err| Error::from_reason(err.reason()))?;
				write_frame(&stream, HELLO, "", &[], token.as_bytes()).await?;
				let len = read_len(&stream).await?;
				if len != ENVELOPE {
					return Err(Error::from_reason("Invalid touch owner welcome"));
				}
				let welcome = read_payload(&stream, len).await?;
				let (kind, id, body) = fields(&welcome)?;
				if kind != WELCOME || !id.is_empty() || sequence(body)? == 0 {
					return Err(Error::from_reason("Invalid touch owner welcome"));
				}
				Ok(stream)
			})
			.await
			.map_err(|_| Error::from_reason("Touch owner hello timed out"))??;
			let (outbound, commands) = mpsc::channel(MAX_COMMANDS);
			let shared =
				Arc::new(Shared { book: Mutex::default(), stop: CancellationToken::new(), outbound });
			tokio::spawn(session(Arc::clone(&shared), stream, commands));
			Ok(Self { shared })
		})
	}

	#[napi(getter)]
	pub fn closed(&self) -> bool {
		self.shared.stop.is_cancelled()
	}

	/// Reserve one route for a step; the returned opaque ID goes to its writers.
	#[napi]
	pub async fn open(&self, step: String) -> Result<String> {
		if step.is_empty() || step.len() > MAX_CONTROL_TEXT {
			return Err(Error::from_reason("Invalid touch step ID"));
		}
		let (send, reply) = oneshot::channel();
		let request = {
			let mut book = self.shared.book.lock();
			if self.closed() {
				return Err(Error::from_reason("Touch owner closed"));
			}
			if book.pending.len() + book.routes.len() >= OWNER_ROUTES {
				return Err(Error::from_reason("Too many concurrent touch routes"));
			}
			let request = book
				.next
				.checked_add(1)
				.ok_or_else(|| Error::from_reason("Touch request IDs exhausted"))?;
			book.next = request;
			book.pending.insert(request, send);
			request
		};
		let _pending = Pending { owner: &self.shared, request };
		self.shared.enqueue(Command::Open(request, step))?;
		let mut grant = timeout(REQUEST_TIMEOUT, reply)
			.await
			.map_err(|_| Error::from_reason("Touch route open timed out"))?
			.map_err(|_| Error::from_reason("Touch owner disconnected"))?
			.ok_or_else(|| Error::from_reason("Touch broker refused route"))?;
		if self.closed() {
			return Err(Error::from_reason("Touch owner closed"));
		}
		Ok(grant.id.take().expect("new grant").to_string())
	}

	#[napi]
	pub fn revoke(&self, id: String) {
		self.shared.revoke(&id);
	}

	#[napi]
	pub fn close(&self) {
		self.shared.close();
	}
}

impl Drop for TouchOwner {
	fn drop(&mut self) {
		self.shared.close();
	}
}

#[derive(Default)]
struct Book {
	next:    u64,
	pending: HashMap<u64, oneshot::Sender<Option<Grant>>>,
	routes:  HashMap<Arc<str>, mpsc::Sender<Delivery>>,
}

struct Shared {
	book:     Mutex<Book>,
	stop:     CancellationToken,
	outbound: mpsc::Sender<Command>,
}

struct Pending<'a> {
	owner:   &'a Shared,
	request: u64,
}

impl Drop for Pending<'_> {
	fn drop(&mut self) {
		self.owner.book.lock().pending.remove(&self.request);
	}
}

/// A reply racing timeout/cancellation still owns its CLOSE until `open` claims
/// it.
struct Grant {
	owner: Arc<Shared>,
	id:    Option<Arc<str>>,
}

impl Drop for Grant {
	fn drop(&mut self) {
		if let Some(id) = &self.id {
			self.owner.revoke(id);
		}
	}
}

enum Command {
	Open(u64, String),
	Close(Arc<str>),
	/// Only an authorized, successful snapshot carries its route to the final
	/// write check.
	Receipt(u64, Option<(Arc<str>, u8)>),
}

impl Shared {
	fn close(&self) {
		let mut book = self.book.lock();
		self.stop.cancel();
		book.routes.clear();
		book.pending.clear();
	}

	fn enqueue(&self, command: Command) -> io::Result<()> {
		// Never silently lose a CLOSE or receipt: the broker cleans up all state
		// on disconnect.
		self.outbound.try_send(command).map_err(|_| {
			self.close();
			io::Error::other("Touch owner output unavailable")
		})
	}

	fn revoke(&self, id: &str) {
		let removed = self.book.lock().routes.remove_entry(id);
		if let Some((id, _)) = removed {
			let _ = self.enqueue(Command::Close(id));
		}
	}

	fn opened(self: &Arc<Self>, request: u64, id: &str) -> io::Result<()> {
		let mut book = self.book.lock();
		if request == 0 || request > book.next || book.routes.contains_key(id) {
			return Err(io::ErrorKind::InvalidData.into());
		}
		let Some(reply) = book.pending.remove(&request) else {
			drop(book);
			// A delayed reply allocated a route for an open nobody is awaiting
			// anymore.
			return if id.is_empty() {
				Ok(())
			} else {
				self.enqueue(Command::Close(id.into()))
			};
		};
		let grant = (!id.is_empty()).then(|| {
			let id: Arc<str> = id.into();
			let (tx, rx) = mpsc::channel(OWNER_DELIVERIES);
			book.routes.insert(Arc::clone(&id), tx);
			let owner = Arc::clone(self);
			tokio::spawn(async move {
				if snapshot(&owner, rx).await.is_err() {
					owner.close();
				}
			});
			Grant { owner: Arc::clone(self), id: Some(id) }
		});
		drop(book);
		let _ = reply.send(grant);
		Ok(())
	}
}

fn sequence(bytes: &[u8]) -> io::Result<u64> {
	Ok(u64::from_le_bytes(bytes.try_into().map_err(|_| io::ErrorKind::InvalidData)?))
}

async fn session(shared: Arc<Shared>, stream: platform::Stream, commands: mpsc::Receiver<Command>) {
	tokio::select! {
		biased;
		() = shared.stop.cancelled() => {},
		_ = receive(&shared, &stream) => {},
		_ = transmit(&shared, &stream, commands) => {},
	}
	shared.close();
}

async fn transmit(
	shared: &Shared,
	stream: &platform::Stream,
	mut commands: mpsc::Receiver<Command>,
) -> io::Result<()> {
	while let Some(command) = commands.recv().await {
		timeout(REQUEST_TIMEOUT, async {
			match command {
				Command::Open(request, step) => {
					write_frame(stream, OPEN, "", &request.to_le_bytes(), step.as_bytes()).await
				},
				Command::Close(id) => write_frame(stream, CLOSE, &id, &[], &[]).await,
				Command::Receipt(seq, result) => {
					let ack = result
						.filter(|(id, _)| shared.book.lock().routes.contains_key(id))
						.map_or(0, |(_, ack)| ack);
					write_frame(stream, RECEIPT, "", &seq.to_le_bytes(), &[ack]).await
				},
			}
		})
		.await??;
	}
	Ok(())
}

struct Delivery {
	seq:     u64,
	kind:    u8,
	id:      Arc<str>,
	frame:   Vec<u8>,
	body_at: usize,
	_permit: OwnedSemaphorePermit,
	_slot:   OwnedSemaphorePermit,
}

async fn receive(shared: &Arc<Shared>, stream: &platform::Stream) -> io::Result<()> {
	let budget = Arc::new(Semaphore::new(MAX_LIVE_BYTES));
	// All route workers share the count and byte limits, but a slow directory
	// snapshot on one route cannot hold up an unrelated writer's pre-write ACK.
	let slots = Arc::new(Semaphore::new(OWNER_DELIVERIES));
	loop {
		let len = read_len(stream).await?;
		// Reserve before allocating, including the frame currently being read
		// from the socket.
		let permit = Arc::clone(&budget)
			.acquire_many_owned(len as u32)
			.await
			.map_err(io::Error::other)?;
		let frame = timeout(REQUEST_TIMEOUT, read_payload(stream, len)).await??;
		let (kind, id, body) = fields(&frame)?;
		match kind {
			OPENED => shared.opened(sequence(body)?, id)?,
			DELIVERY if id.is_empty() => {
				let (seq, event) = body
					.split_first_chunk::<8>()
					.ok_or(io::ErrorKind::InvalidData)?;
				let seq = u64::from_le_bytes(*seq);
				let (kind, id, data) = fields(event)?;
				if seq == 0 || id.is_empty() || !matches!(kind, TOUCH | FILTERED_TOUCH | CHANGES) {
					return Err(io::ErrorKind::InvalidData.into());
				}
				let body_at = len - data.len();
				{
					let book = shared.book.lock();
					if let Some((id, worker)) = book.routes.get_key_value(id)
						&& let Ok(slot) = Arc::clone(&slots).try_acquire_owned()
					{
						let job = Delivery {
							seq,
							kind,
							id: Arc::clone(id),
							frame,
							body_at,
							_permit: permit,
							_slot: slot,
						};
						if worker.try_send(job).is_ok() {
							continue;
						}
					}
				}
				shared.enqueue(Command::Receipt(seq, None))?;
			},
			_ => return Err(io::ErrorKind::InvalidData.into()),
		}
	}
}

async fn snapshot(shared: &Arc<Shared>, mut jobs: mpsc::Receiver<Delivery>) -> io::Result<()> {
	while let Some(job) = jobs.recv().await {
		let seq = job.seq;
		let owner = Arc::clone(shared);
		let result = tokio::task::spawn_blocking(move || {
			// Validate again at admission to disk work, not just at admission to
			// the queue.
			if !owner.book.lock().routes.contains_key(&job.id) {
				return None;
			}
			let body = &job.frame[job.body_at..];
			let ack = match job.kind {
				TOUCH => u8::from(omp_vfs::report_touch(&job.id, omp_vfs::decode_touch_path(body)?)),
				FILTERED_TOUCH => {
					match omp_vfs::report_filtered_touch(&job.id, omp_vfs::decode_touch_path(body)?) {
						omp_vfs::TouchDisposition::Refused => 0,
						omp_vfs::TouchDisposition::Handled => 1,
						omp_vfs::TouchDisposition::SkipParent => SKIP_PARENT,
					}
				},
				CHANGES => u8::from(omp_vfs::report_touch_changes(&job.id, body)),
				_ => unreachable!("validated delivery kind"),
			};
			(ack != 0).then_some((job.id, ack))
		})
		.await
		.map_err(io::Error::other)?;
		shared.enqueue(Command::Receipt(seq, result))?;
	}
	Ok(())
}

#[cfg(test)]
mod tests {
	use std::{
		path::{Path, PathBuf},
		sync::mpsc as sync_channel,
	};

	use omp_vfs::{ChangeSink, Fs, TouchRoute};

	use super::*;

	/// Holds the first snapshot on one route; other routes must still ACK.
	struct Gate(Mutex<Option<(oneshot::Sender<()>, sync_channel::Receiver<()>)>>);

	impl ChangeSink for Gate {
		fn wants(&self, _: &Path) -> bool {
			let waiting = self.0.lock().take();
			if let Some((started, release)) = waiting {
				let _ = started.send(());
				let _ = release.recv();
			}
			true
		}

		fn changed(&self, _: PathBuf, _: Option<Vec<u8>>, _: Option<Vec<u8>>) {}
	}

	#[tokio::test]
	async fn touch_owner_does_not_queue_other_routes_behind_a_slow_snapshot() {
		let (started, waiting) = oneshot::channel();
		let (release, held) = sync_channel::channel();
		let (outbound, mut events) = mpsc::channel(MAX_COMMANDS);
		let shared =
			Arc::new(Shared { book: Mutex::default(), stop: CancellationToken::new(), outbound });
		let mut routes = Vec::new();
		// If an assertion unwinds, unblock the snapshot before the route guards
		// flush.
		let release_gate = release;
		let base = std::env::temp_dir();
		for (request, (id, gate)) in (1..).zip([
			("touch-owner-slow", Gate(Mutex::new(Some((started, held))))),
			("touch-owner-fast", Gate(Mutex::new(None))),
		]) {
			let collector = Fs::native()
				.with_change_sink(Arc::new(gate))
				.change_collector()
				.unwrap();
			let (open, reply) = oneshot::channel();
			{
				let mut book = shared.book.lock();
				book.next = request;
				book.pending.insert(request, open);
			}
			shared.opened(request, id).unwrap();
			routes.push((
				TouchRoute::register(id.into(), collector).unwrap(),
				reply.await.unwrap().unwrap(),
			));
		}
		let budget = Arc::new(Semaphore::new(MAX_LIVE_BYTES));
		let slots = Arc::new(Semaphore::new(OWNER_DELIVERIES));
		let send = |id: &str, seq| {
			let file = base.join(format!("{id}-{seq}"));
			let frame = file.as_os_str().as_encoded_bytes().to_vec();
			let permit = Arc::clone(&budget)
				.try_acquire_many_owned(frame.len() as u32)
				.unwrap();
			let slot = Arc::clone(&slots).try_acquire_owned().unwrap();
			shared.book.lock().routes[id]
				.try_send(Delivery {
					seq,
					kind: TOUCH,
					id: id.into(),
					frame,
					body_at: 0,
					_permit: permit,
					_slot: slot,
				})
				.unwrap();
		};
		let mut next = async || {
			let Some(Command::Receipt(seq, Some((_, 1)))) =
				timeout(REQUEST_TIMEOUT, events.recv()).await.unwrap()
			else {
				panic!("expected a successful snapshot receipt");
			};
			seq
		};
		send("touch-owner-slow", 1);
		timeout(REQUEST_TIMEOUT, waiting).await.unwrap().unwrap();
		send("touch-owner-slow", 2);
		send("touch-owner-fast", 3);
		assert_eq!(next().await, 3);
		release_gate.send(()).unwrap();
		assert_eq!(next().await, 1);
		assert_eq!(next().await, 2);
	}
}
