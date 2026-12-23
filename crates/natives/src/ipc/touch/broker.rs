//! Local touch relay. Only first/last-route transitions reach JS. A writer's
//! single outstanding request waits directly on its authenticated owner's
//! native receipt; neither socket I/O nor receipt waits hold the route lock.

use std::{collections::HashMap, fmt::Write as _, io, sync::Arc, time::Duration};

use napi::{
	Env, Error, Result, Status,
	bindgen_prelude::PromiseRaw,
	threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use parking_lot::Mutex;
use tokio::{
	sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot},
	task::JoinSet,
	time::{Instant, timeout, timeout_at},
};
use tokio_util::sync::CancellationToken;

use super::{
	CHANGES, CLOSE, DELIVERY, ENVELOPE, FILTERED_TOUCH, HELLO, MAX_CONTROL_TEXT, MAX_LIVE_BYTES,
	MAX_PAYLOAD, OPEN, OPENED, OWNER_DELIVERIES, OWNER_ROUTES, RECEIPT, REQUEST_TIMEOUT,
	SKIP_PARENT, TOUCH, VERSION, WELCOME, fields, platform, read_exact, read_some, write_bytes,
	write_frame,
};
use crate::ipc::accept_retry;

const MAX_PEERS: usize = 256;
const MAX_UNIDENTIFIED: usize = 16;
const MAX_ROUTES: usize = 4096;
const MAX_DELIVERIES: usize = 256;
const MAX_OWNER_FRAME: usize = ENVELOPE + MAX_CONTROL_TEXT;
const MAX_PATH: usize = 65536;
const RECEIPT_TIMEOUT: Duration = Duration::from_millis(1500);

// A queued notification already tells JS to re-read `active`. Do not build
// an unbounded TSFN backlog while JS is busy and routes are churning.
type Liveness = ThreadsafeFunction<(), (), (), Status, false, true, 1>;

struct Frame {
	bytes:   Vec<u8>,
	_budget: OwnedSemaphorePermit,
}

enum DeliveryState {
	Queued(Frame),
	Sending,
	/// Entire writer frame handed off; only this kind may be acknowledged.
	Delivered(u8),
}

struct Pending {
	route:    Arc<str>,
	deadline: Instant,
	state:    DeliveryState,
	ack:      oneshot::Sender<u8>,
}

enum Outbound {
	Opened { id: Option<Arc<str>>, request: u64, _budget: OwnedSemaphorePermit },
	// The payload lives in Pending until dequeued. Revoke/timeout can free
	// queued bytes immediately without leaving an undeliverable report behind.
	Deliver(u64),
}

struct Owner {
	out:     mpsc::Sender<Outbound>,
	routes:  usize,
	pending: HashMap<u64, Pending>,
}

struct Registry {
	accepting:     bool,
	on_change:     Option<Liveness>,
	next_owner:    u64,
	next_route:    u64,
	next_delivery: u64,
	routes:        HashMap<Arc<str>, u64>,
	owners:        HashMap<u64, Owner>,
	pending:       usize,
}

impl Registry {
	fn notify(&self) {
		if let Some(callback) = &self.on_change {
			callback.call((), ThreadsafeFunctionCallMode::NonBlocking);
		}
	}

	fn admit(&mut self, out: mpsc::Sender<Outbound>) -> io::Result<u64> {
		if !self.accepting {
			return Err(io::ErrorKind::PermissionDenied.into());
		}
		let number = advance(&mut self.next_owner)?;
		self
			.owners
			.insert(number, Owner { out, routes: 0, pending: HashMap::new() });
		Ok(number)
	}

	fn allows_route(&self, number: u64) -> bool {
		self.accepting && self.routes.len() < MAX_ROUTES && self.owners[&number].routes < OWNER_ROUTES
	}

	fn revoke(&mut self, number: u64, id: &str) {
		if self.routes.get(id) != Some(&number) {
			return;
		}
		self.routes.remove(id);
		let owner = self.owners.get_mut(&number).expect("registered owner");
		owner.routes -= 1;
		let previous = owner.pending.len();
		owner
			.pending
			.retain(|_, report| report.route.as_ref() != id);
		self.pending -= previous - owner.pending.len();
		if self.routes.is_empty() {
			self.notify();
		}
	}

	fn disconnect(&mut self, number: u64) {
		let owner = self.owners.remove(&number).expect("registered owner");
		self.pending -= owner.pending.len();
		if owner.routes != 0 {
			self.routes.retain(|_, target| *target != number);
			if self.routes.is_empty() {
				self.notify();
			}
		}
	}

	fn remove_delivery(&mut self, owner: u64, delivery: u64) -> Option<Pending> {
		let report = self.owners.get_mut(&owner)?.pending.remove(&delivery)?;
		self.pending -= 1;
		Some(report)
	}
}

fn advance(counter: &mut u64) -> io::Result<u64> {
	*counter = counter.checked_add(1).ok_or(io::ErrorKind::QuotaExceeded)?;
	Ok(*counter)
}

struct Shared {
	token:    String,
	registry: Mutex<Registry>,
	budget:   Arc<Semaphore>,
	stop:     CancellationToken,
	done:     CancellationToken,
}

impl Shared {
	fn queue_delivery(&self, frame: Frame, deadline: Instant) -> Option<AwaitReceipt> {
		let (_, id, _) = fields(&frame.bytes).ok()?;
		let registry = &mut *self.registry.lock();
		if registry.pending == MAX_DELIVERIES {
			return None;
		}
		let (route, &owner_number) = registry.routes.get_key_value(id)?;
		let owner = registry.owners.get_mut(&owner_number)?;
		if owner.pending.len() == OWNER_DELIVERIES {
			return None;
		}
		let delivery = advance(&mut registry.next_delivery).ok()?;
		owner.out.try_send(Outbound::Deliver(delivery)).ok()?;
		let (ack, receipt) = oneshot::channel();
		owner.pending.insert(delivery, Pending {
			route: Arc::clone(route),
			deadline,
			state: DeliveryState::Queued(frame),
			ack,
		});
		registry.pending += 1;
		Some(AwaitReceipt { owner: owner_number, delivery, receipt })
	}

	fn close(&self) {
		self.registry.lock().accepting = false;
		self.stop.cancel();
	}

	fn reserve(&self, bytes: usize) -> io::Result<OwnedSemaphorePermit> {
		Arc::clone(&self.budget)
			.try_acquire_many_owned(bytes as u32)
			.map_err(|_| io::ErrorKind::QuotaExceeded.into())
	}

	fn open(&self, number: u64) -> io::Result<Option<Arc<str>>> {
		if !self.registry.lock().allows_route(number) {
			return Ok(None);
		}
		// Fresh OS randomness is the bearer secret, not the step label or a
		// predictable counter. Never hold the route lock while obtaining it.
		let mut id = crate::nonce::random_id().map_err(io::Error::other)?;
		let mut registry = self.registry.lock();
		if !registry.allows_route(number) {
			return Ok(None);
		}
		write!(id, "{:x}", advance(&mut registry.next_route)?).expect("writing a String");
		let id: Arc<str> = id.into();
		registry.routes.insert(Arc::clone(&id), number);
		registry
			.owners
			.get_mut(&number)
			.expect("registered owner")
			.routes += 1;
		if registry.routes.len() == 1 {
			registry.notify();
		}
		Ok(Some(id))
	}
}

#[napi]
pub struct TouchBroker {
	shared: Arc<Shared>,
}

#[napi]
impl TouchBroker {
	#[napi(ts_return_type = "Promise<TouchBroker>")]
	pub fn listen(
		env: &Env,
		endpoint: String,
		token: String,
		#[napi(ts_arg_type = "() => void")] on_liveness_change: Liveness,
	) -> Result<PromiseRaw<'_, Self>> {
		if token.is_empty() || token.len() > MAX_CONTROL_TEXT {
			return Err(Error::from_reason("touch broker token must be 1..4096 UTF-8 bytes"));
		}
		env.spawn_future_with_callback(
			async move {
				Ok(platform::listen(&endpoint).await.map(|(listener, bound)| {
					let shared = Arc::new(Shared {
						token,
						registry: Mutex::new(Registry {
							accepting:     true,
							on_change:     Some(on_liveness_change),
							next_owner:    0,
							next_route:    0,
							next_delivery: 0,
							routes:        HashMap::new(),
							owners:        HashMap::new(),
							pending:       0,
						}),
						budget: Arc::new(Semaphore::new(MAX_LIVE_BYTES)),
						stop: CancellationToken::new(),
						done: CancellationToken::new(),
					});
					napi::bindgen_prelude::spawn(serve(listener, bound, Arc::clone(&shared)));
					Self { shared }
				}))
			},
			|env, outcome| outcome.map_err(|error| error.into_js(env)),
		)
	}

	#[napi(getter)]
	pub fn active(&self) -> bool {
		!self.shared.registry.lock().routes.is_empty()
	}

	#[napi]
	pub fn stop_if_idle(&self) -> bool {
		let mut registry = self.shared.registry.lock();
		if !registry.routes.is_empty() {
			return false;
		}
		registry.accepting = false;
		true
	}

	#[napi]
	pub fn stop_accepting(&self) {
		self.shared.registry.lock().accepting = false;
	}

	#[napi(ts_return_type = "Promise<void>")]
	pub fn close<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
		self.shared.close();
		let done = self.shared.done.clone();
		env.spawn_future(async move {
			done.cancelled().await;
			Ok(())
		})
	}
}

impl Drop for TouchBroker {
	fn drop(&mut self) {
		self.shared.close();
	}
}

async fn serve(mut listener: platform::Listener, bound: platform::Bound, shared: Arc<Shared>) {
	let unidentified = Arc::new(Semaphore::new(MAX_UNIDENTIFIED));
	let mut peers = JoinSet::new();
	loop {
		tokio::select! {
			biased;
			() = shared.stop.cancelled() => break,
			_ = peers.join_next(), if !peers.is_empty() => {},
			stream = accept_retry(&mut listener) => {
				if peers.len() < MAX_PEERS && let Ok(slot) = Arc::clone(&unidentified).try_acquire_owned() {
					let first_deadline = Instant::now() + REQUEST_TIMEOUT;
					peers.spawn(peer(stream, Arc::clone(&shared), slot, first_deadline));
				}
			},
		}
	}
	shared.registry.lock().accepting = false;
	peers.shutdown().await;
	// Release while the Unix listener is still live, then drop its handle
	// (including the next Windows pipe instance) before resolving any close.
	platform::release(bound);
	drop(listener);
	shared.registry.lock().on_change.take();
	shared.done.cancel();
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Role {
	Unknown,
	Owner,
	Writer,
}

fn kind_bounds(kind: u8, role: Role, token_len: usize) -> io::Result<(usize, usize)> {
	let bounds = match kind {
		TOUCH | FILTERED_TOUCH if role != Role::Owner => (5, 3 + 64 + MAX_PATH),
		CHANGES if role != Role::Owner => (5, MAX_PAYLOAD),
		HELLO if role == Role::Unknown => (3 + token_len, 3 + token_len),
		OPEN if role == Role::Owner => (ENVELOPE, ENVELOPE + MAX_CONTROL_TEXT),
		CLOSE if role == Role::Owner => (4, 3 + 64),
		RECEIPT if role == Role::Owner => (ENVELOPE + 1, ENVELOPE + 1),
		_ => return Err(io::ErrorKind::InvalidData.into()),
	};
	Ok(bounds)
}

async fn read_header(
	stream: &platform::Stream,
	token_len: usize,
	role: Role,
	first: Option<Instant>,
) -> io::Result<([u8; 3], usize, Instant)> {
	let mut header = [0; 7];
	// Read all seven fixed bytes with one syscall in the usual case. Start
	// an idle peer's deadline on its first byte, not stale readiness.
	let start = read_some(stream, &mut header);
	let (mut n, deadline) = if let Some(deadline) = first {
		(timeout_at(deadline, start).await??, deadline)
	} else {
		(start.await?, Instant::now() + REQUEST_TIMEOUT)
	};
	let len = loop {
		if n >= 4 {
			let len = u32::from_le_bytes(header[..4].try_into().expect("four-byte length")) as usize;
			let max = if role == Role::Owner {
				MAX_OWNER_FRAME
			} else {
				MAX_PAYLOAD
			};
			if !(3..=max).contains(&len) || (n >= 5 && header[4] != VERSION) {
				return Err(io::ErrorKind::InvalidData.into());
			}
			if n >= 6 {
				let (min, max) = kind_bounds(header[5], role, token_len)?;
				if !(min..=max).contains(&len) {
					return Err(io::ErrorKind::InvalidData.into());
				}
			}
			if n == header.len() {
				break len;
			}
		}
		n += timeout_at(deadline, read_some(stream, &mut header[n..])).await??;
	};
	let id_len = usize::from(header[6]);
	let body_len = len
		.checked_sub(3 + id_len)
		.ok_or(io::ErrorKind::InvalidData)?;
	let valid = match header[5] {
		TOUCH | FILTERED_TOUCH => id_len != 0 && (1..=MAX_PATH).contains(&body_len),
		CHANGES => id_len != 0 && body_len != 0,
		CLOSE => id_len != 0 && body_len == 0,
		_ => id_len == 0,
	};
	if !valid || id_len > 64 {
		return Err(io::ErrorKind::InvalidData.into());
	}
	Ok(([VERSION, header[5], header[6]], len, deadline))
}

async fn read_frame(
	stream: &platform::Stream,
	shared: &Shared,
	role: Role,
	first: Option<Instant>,
) -> io::Result<Option<Frame>> {
	let (prefix, len, deadline) = read_header(stream, shared.token.len(), role, first).await?;
	let envelope = if prefix[1] == HELLO { 0 } else { ENVELOPE };
	let budget = match shared.reserve(len + envelope) {
		Ok(budget) => budget,
		Err(_) if prefix[1] != HELLO => {
			// Refuse this complete writer frame with one zero ACK without
			// retaining its payload or losing framing for the next request.
			timeout_at(deadline, async {
				let mut scratch = [0; 1024];
				let mut remaining = len - prefix.len();
				while remaining != 0 {
					let n = remaining.min(scratch.len());
					remaining -= read_some(stream, &mut scratch[..n]).await?;
				}
				Ok::<_, io::Error>(())
			})
			.await??;
			return Ok(None);
		},
		Err(err) => return Err(err),
	};
	let mut bytes = vec![0; len];
	bytes[..3].copy_from_slice(&prefix);
	timeout_at(deadline, read_exact(stream, &mut bytes[3..])).await??;
	Ok(Some(Frame { bytes, _budget: budget }))
}

async fn peer(
	stream: platform::Stream,
	shared: Arc<Shared>,
	slot: OwnedSemaphorePermit,
	first_deadline: Instant,
) {
	let Ok(frame) = read_frame(&stream, &shared, Role::Unknown, Some(first_deadline)).await else {
		return;
	};
	let frame = match frame {
		Some(frame) if frame.bytes[1] == HELLO => frame,
		frame => {
			drop(slot);
			let _ = writer(&stream, &shared, frame).await;
			return;
		},
	};
	if frame.bytes[3..] != *shared.token.as_bytes() {
		return;
	}
	drop(frame);
	let (tx, rx) = mpsc::channel(OWNER_ROUTES);
	let Ok(number) = shared.registry.lock().admit(tx.clone()) else {
		return;
	};
	let _lease = OwnerLease { shared: &shared, number };
	drop(slot);
	let welcome = number.to_le_bytes();
	if timeout(REQUEST_TIMEOUT, write_frame(&stream, WELCOME, "", &welcome, &[]))
		.await
		.is_ok_and(|r| r.is_ok())
	{
		tokio::select! {
			_ = owner_read(&stream, &shared, number, tx) => {},
			_ = owner_write(&stream, &shared, number, rx) => {},
		}
	}
}

// The supervisor aborts peers at shutdown. RAII revokes the routes even if an
// owner future is cancelled in the middle of a blocked socket operation.
struct OwnerLease<'a> {
	shared: &'a Shared,
	number: u64,
}

impl Drop for OwnerLease<'_> {
	fn drop(&mut self) {
		self.shared.registry.lock().disconnect(self.number);
	}
}

async fn owner_read(
	stream: &platform::Stream,
	shared: &Shared,
	number: u64,
	tx: mpsc::Sender<Outbound>,
) -> io::Result<()> {
	// Reserve the owner's fixed control buffer once. Large partial writer
	// frames cannot starve this connection of credit for RECEIPT or CLOSE.
	let _budget = shared.reserve(MAX_OWNER_FRAME)?;
	let mut control = vec![0; MAX_OWNER_FRAME];
	loop {
		tokio::task::consume_budget().await;
		let (prefix, len, deadline) =
			read_header(stream, shared.token.len(), Role::Owner, None).await?;
		control[..3].copy_from_slice(&prefix);
		timeout_at(deadline, read_exact(stream, &mut control[3..len])).await??;
		let (kind, id, body) = fields(&control[..len])?;
		match kind {
			OPEN => {
				let (req, step) = body
					.split_first_chunk::<8>()
					.ok_or(io::ErrorKind::InvalidData)?;
				let request = u64::from_le_bytes(*req);
				let id = if !step.is_empty() && str::from_utf8(step).is_ok() {
					shared.open(number)?
				} else {
					None
				};
				let budget = shared.reserve(ENVELOPE + id.as_deref().map_or(0, str::len))?;
				tx.try_send(Outbound::Opened { id, request, _budget: budget })
					.map_err(|_| io::ErrorKind::QuotaExceeded)?;
			},
			CLOSE => shared.registry.lock().revoke(number, id),
			RECEIPT => {
				let (seq, &[ack]) = body
					.split_first_chunk::<8>()
					.ok_or(io::ErrorKind::InvalidData)?
				else {
					return Err(io::ErrorKind::InvalidData.into());
				};
				// Look under this connection's owner number, never trust an owner
				// to name another owner's writer, even with its delivery number.
				let pending = shared
					.registry
					.lock()
					.remove_delivery(number, u64::from_le_bytes(*seq));
				if let Some(report) = pending {
					let ack = match (report.state, ack) {
						(DeliveryState::Delivered(_), 1) => 1,
						(DeliveryState::Delivered(FILTERED_TOUCH), SKIP_PARENT) => SKIP_PARENT,
						_ => 0,
					};
					let _ = report.ack.send(if Instant::now() < report.deadline {
						ack
					} else {
						0
					});
				}
			},
			_ => return Err(io::ErrorKind::InvalidData.into()),
		}
	}
}

async fn owner_write(
	stream: &platform::Stream,
	shared: &Shared,
	number: u64,
	mut rx: mpsc::Receiver<Outbound>,
) -> io::Result<()> {
	while let Some(out) = rx.recv().await {
		match out {
			Outbound::Opened { id, request, _budget } => {
				let req = request.to_le_bytes();
				timeout(
					REQUEST_TIMEOUT,
					write_frame(stream, OPENED, id.as_deref().unwrap_or(""), &req, &[]),
				)
				.await??;
			},
			Outbound::Deliver(seq) => {
				let (frame, deadline) = {
					let mut registry = shared.registry.lock();
					let owner = registry.owners.get_mut(&number).expect("registered owner");
					let Some(report) = owner.pending.get_mut(&seq) else {
						continue;
					};
					if Instant::now() >= report.deadline {
						continue;
					}
					let DeliveryState::Queued(frame) =
						std::mem::replace(&mut report.state, DeliveryState::Sending)
					else {
						unreachable!("single queued delivery");
					};
					(frame, report.deadline)
				};
				// A partial write that times out poisons framing: disconnect this
				// owner, never append a control response to a truncated delivery.
				timeout_at(
					deadline,
					write_frame(stream, DELIVERY, "", &seq.to_le_bytes(), &frame.bytes),
				)
				.await??;
				let mut registry = shared.registry.lock();
				let owner = registry.owners.get_mut(&number).expect("registered owner");
				if let Some(report) = owner.pending.get_mut(&seq) {
					report.state = DeliveryState::Delivered(frame.bytes[1]);
				}
			},
		}
	}
	Ok(())
}

struct AwaitReceipt {
	owner:    u64,
	delivery: u64,
	receipt:  oneshot::Receiver<u8>,
}

async fn writer(
	stream: &platform::Stream,
	shared: &Shared,
	mut frame: Option<Frame>,
) -> io::Result<()> {
	loop {
		tokio::task::consume_budget().await;
		let deadline = Instant::now() + RECEIPT_TIMEOUT;
		let ack = if let Some(AwaitReceipt { owner, delivery, receipt }) =
			frame.and_then(|frame| shared.queue_delivery(frame, deadline))
		{
			// A writer has exactly one outstanding report. EOF or further data
			// before its ACK abandons the request and immediately frees its slot.
			let mut premature = [0];
			tokio::select! {
				biased;
				result = timeout_at(deadline, receipt) => {
					if result.is_err() { shared.registry.lock().remove_delivery(owner, delivery); }
					result.ok().and_then(|r| r.ok()).unwrap_or(0)
				},
				result = read_some(stream, &mut premature) => {
					shared.registry.lock().remove_delivery(owner, delivery);
					return Err(result.err().unwrap_or_else(|| io::ErrorKind::InvalidData.into()));
				},
			}
		} else {
			0
		};
		timeout(REQUEST_TIMEOUT, write_bytes(stream, &[ack])).await??;
		frame = read_frame(stream, shared, Role::Writer, None).await?;
	}
}
