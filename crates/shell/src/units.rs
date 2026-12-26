//! Host-side observation of background command vprocs. The Bash job table is
//! shell state; these records instead belong to a live driver and are never
//! imaged.

use std::{
	collections::BTreeMap,
	sync::{
		Arc,
		atomic::{AtomicU64, Ordering},
	},
	time::{Duration, SystemTime},
};

use bstr::{BString, ByteSlice};
use parking_lot::Mutex;

use crate::{
	bash::{JobToken, PipeMirror, Platform, RunId, Signal, UnitStart, death_signal},
	taps::PipeTaps,
};

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct UnitInfo {
	pub token:      JobToken,
	pub parent:     Option<JobToken>,
	pub command:    String,
	pub pid:        Option<u32>,
	pub number:     Option<u32>,
	pub detached:   bool,
	pub started_at: SystemTime,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnitExitKind {
	Exited,
	Signaled,
	Cancelled,
	Lost,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct UnitExit {
	pub kind:     UnitExitKind,
	pub status:   Option<i32>,
	pub signal:   Option<Signal>,
	pub ended_at: SystemTime,
}

#[derive(Debug)]
pub enum UnitEvent {
	Settled { token: JobToken, exit: UnitExit, children: Vec<UnitInfo> },
	Output { token: JobToken, stream: u32, lines: u64, modified: SystemTime },
}

pub type UnitListener = Arc<dyn Fn(UnitEvent) + Send + Sync>;

/// Shared across replacement sessions of one public Shell, never across forks.
#[derive(Default)]
pub(crate) struct UnitFamily {
	next:     AtomicU64,
	listener: Mutex<Option<UnitListener>>,
}

impl UnitFamily {
	pub(crate) fn set_listener(&self, listener: Option<UnitListener>) {
		*self.listener.lock() = listener;
	}

	fn emit(&self, event: UnitEvent) {
		let listener = self.listener.lock().clone();
		if let Some(listener) = listener {
			listener(event);
		}
	}
}

#[derive(Clone, Copy)]
pub(crate) struct Admission {
	pub run:   RunId,
	/// First submitted script of this public command (minimizer segments share
	/// it).
	pub group: RunId,
	pub limit: Option<u32>,
	pub text:  bool,
}

struct Record {
	info:      UnitInfo,
	origin:    Admission,
	exit:      Option<UnitExit>,
	published: bool,
	cancelled: bool,
	streams:   Option<Arc<PipeTaps>>,
	// Pumps hold only a weak mirror: releasing a live unit releases its ring.
	output:    Option<Arc<dyn PipeMirror>>,
	watch:     Option<tokio_util::sync::DropGuard>,
}

#[derive(Clone, Default)]
pub struct Units {
	family:  Arc<UnitFamily>,
	records: Arc<Mutex<BTreeMap<JobToken, Record>>>,
}

impl Units {
	pub(crate) fn new(family: Arc<UnitFamily>) -> Self {
		Self { family, records: Arc::default() }
	}

	fn parent_origin(
		records: &BTreeMap<JobToken, Record>,
		token: JobToken,
	) -> Result<Option<Admission>, BString> {
		match records.get(&token) {
			Some(r) if r.cancelled => Err("omp: background job cancelled".into()),
			Some(r) if r.streams.is_some() => Ok(Some(r.origin)),
			_ => Ok(None),
		}
	}

	pub(crate) fn admission(
		&self,
		unit: &UnitStart<'_>,
		active: Option<Admission>,
	) -> Result<Option<Admission>, BString> {
		let records = self.records.lock();
		let origin = match unit.parent {
			Some(token) => Self::parent_origin(&records, token)?,
			None => active.filter(|a| a.run == unit.run),
		};
		if let Some(origin) = origin
			&& let Some(limit) = origin.limit
			&& records
				.values()
				.filter(|r| r.origin.group == origin.group && r.exit.is_none())
				.count()
				>= limit as usize
		{
			return Err(
				format!("omp: background job limit reached ({limit}); wait for a job or cancel one")
					.into(),
			);
		}
		Ok(origin)
	}

	pub(crate) fn start(
		&self,
		unit: &UnitStart<'_>,
		origin: Admission,
		streams: Arc<PipeTaps>,
		output: Arc<dyn PipeMirror>,
	) -> Result<Option<JobToken>, BString> {
		let mut records = self.records.lock();
		// Release/cancel can race setup of the capture pipe on another thread.
		if let Some(parent) = unit.parent
			&& Self::parent_origin(&records, parent)?.is_none()
		{
			return Ok(None);
		}
		let token = JobToken(self.family.next.fetch_add(1, Ordering::Relaxed) + 1);
		let info = UnitInfo {
			token,
			parent: unit.parent,
			command: unit.text.to_str_lossy().into_owned(),
			pid: None,
			number: None,
			detached: unit.detached,
			started_at: SystemTime::now(),
		};
		records.insert(token, Record {
			info,
			origin,
			exit: None,
			published: false,
			cancelled: false,
			streams: Some(streams),
			output: Some(output),
			watch: None,
		});
		Ok(Some(token))
	}

	pub(crate) fn identify(
		&self,
		token: JobToken,
		number: Option<u32>,
		pid: Option<u32>,
		detached: bool,
	) {
		if let Some(r) = self.records.lock().get_mut(&token) {
			r.info.number = number.or(r.info.number);
			r.info.pid = pid.or(r.info.pid);
			r.info.detached |= detached;
		}
	}

	pub(crate) fn publish(&self, run: RunId) -> Vec<UnitInfo> {
		self
			.records
			.lock()
			.values_mut()
			.filter(|r| {
				r.origin.group == run
					&& r.info.parent.is_none()
					&& !r.published
					&& r.streams.is_some()
					&& r.exit.is_none()
			})
			.map(|r| {
				r.published = true;
				r.info.clone()
			})
			.collect()
	}

	pub(crate) fn group_of(&self, token: JobToken) -> Option<RunId> {
		self.records.lock().get(&token).map(|r| r.origin.group)
	}

	/// Forget a cancelled invocation, including tombstones whose publication
	/// raced the cancellation. Return the tokens still needing a signal.
	pub(crate) fn discard(&self, group: RunId) -> Vec<JobToken> {
		let mut live = Vec::new();
		self.records.lock().retain(|&token, r| {
			if r.origin.group != group {
				return true;
			}
			if r.exit.is_some() {
				return false;
			}
			r.cancelled = true;
			r.streams = None;
			r.output = None;
			r.watch = None;
			live.push(token);
			true
		});
		live
	}

	pub(crate) fn live_in(&self, run: RunId) -> Vec<JobToken> {
		self
			.records
			.lock()
			.values()
			.filter(|r| r.origin.group == run && r.exit.is_none())
			.map(|r| r.info.token)
			.collect()
	}

	/// Returns whether this unit settled publicly and its live children
	/// now report their output independently.
	pub(crate) fn ended(&self, token: JobToken, status: i32) -> bool {
		let mut records = self.records.lock();
		let Some(r) = records.get_mut(&token) else {
			return false;
		};
		let signal = (status > 128)
			.then(|| death_signal(status, Platform::current()))
			.flatten();
		let kind = if r.cancelled {
			UnitExitKind::Cancelled
		} else if signal.is_some() {
			UnitExitKind::Signaled
		} else {
			UnitExitKind::Exited
		};
		let exit = UnitExit { kind, signal, status: Some(status), ended_at: SystemTime::now() };
		let published = r.published && r.streams.is_some();
		let parent = r.info.parent;
		let streams = r.streams.clone();
		if published {
			r.exit = Some(exit.clone());
			r.watch = None;
		} else {
			records.remove(&token);
		}
		let mut children = Vec::new();
		for child in records
			.values_mut()
			.filter(|r| r.info.parent == Some(token) && r.exit.is_none())
		{
			if published && child.streams.is_some() && !child.published {
				child.published = true;
				children.push(child.info.clone());
			}
			child.info.parent = parent;
		}
		drop(records);
		if let Some(streams) = streams {
			streams.end();
		}
		if published {
			self
				.family
				.emit(UnitEvent::Settled { token, exit, children });
		}
		published
	}

	pub(crate) fn lost(&self) {
		let records = std::mem::take(&mut *self.records.lock());
		for (token, r) in records {
			if r.exit.is_none()
				&& let Some(streams) = r.streams
			{
				streams.end();
				if r.published {
					self.family.emit(UnitEvent::Settled {
						token,
						exit: UnitExit {
							kind:     UnitExitKind::Lost,
							status:   None,
							signal:   None,
							ended_at: SystemTime::now(),
						},
						children: Vec::new(),
					});
				}
			}
		}
	}

	pub(crate) fn cancel(&self, token: JobToken) -> Vec<JobToken> {
		let mut records = self.records.lock();
		let Some(root) = records
			.get(&token)
			.filter(|r| r.exit.is_none() && r.streams.is_some())
		else {
			return Vec::new();
		};
		let mut targets = vec![root.info.token];
		let mut at = 0;
		while at < targets.len() {
			let parent = targets[at];
			if let Some(r) = records.get_mut(&parent) {
				r.cancelled = true;
			}
			targets.extend(
				records
					.values()
					.filter(|r| r.exit.is_none() && r.info.parent == Some(parent))
					.map(|r| r.info.token),
			);
			at += 1;
		}
		targets
	}

	pub(crate) fn release(&self, token: JobToken) {
		let mut records = self.records.lock();
		let Some(r) = records.get(&token) else { return };
		if r.exit.is_some() {
			records.remove(&token);
			return;
		}
		// Still-live unpublished children have no observer of their own.
		let mut retiring = vec![token];
		while let Some(parent) = retiring.pop() {
			if let Some(r) = records.get_mut(&parent) {
				r.streams = None;
				r.output = None;
				r.watch = None;
			}
			retiring.extend(
				records
					.values()
					.filter(|r| !r.published && r.streams.is_some() && r.info.parent == Some(parent))
					.map(|r| r.info.token),
			);
		}
	}

	pub(crate) fn exit(&self, token: JobToken) -> Option<UnitExit> {
		self.records.lock().get(&token)?.exit.clone()
	}

	pub(crate) fn streams(&self, token: JobToken) -> Option<Arc<PipeTaps>> {
		self.records.lock().get(&token)?.streams.clone()
	}

	pub(crate) fn set_listener(&self, listener: Option<UnitListener>) {
		self.family.set_listener(listener);
	}

	pub(crate) fn watch(&self, token: JobToken, on: bool, runtime: &tokio::runtime::Handle) {
		let mut records = self.records.lock();
		let Some(r) = records.get_mut(&token).filter(|r| r.exit.is_none()) else {
			return;
		};
		if !on {
			r.watch = None;
			return;
		}
		if r.watch.is_some() {
			return;
		}
		let Some(streams) = r.streams.clone() else {
			return;
		};
		let stop = tokio_util::sync::CancellationToken::new();
		r.watch = Some(stop.clone().drop_guard());
		let family = self.family.clone();
		runtime.spawn(async move {
			let mut seen = BTreeMap::new();
			let mut last = None;
			loop {
				// File indexing reads at most a bounded extent and never holds
				// the unit registry lock or occupies the shell driver thread.
				let taps = streams.clone();
				let Ok(snapshot) = tokio::task::spawn_blocking(move || taps.scan()).await else {
					break;
				};
				if stop.is_cancelled() {
					break;
				}
				let changed =
					|s: &&crate::taps::PipeStreamInfo| s.lines > seen.get(&s.id).copied().unwrap_or(0);
				let stream = snapshot
					.iter()
					.filter(changed)
					.find(|s| last.is_none_or(|id| s.id > id))
					.or_else(|| snapshot.iter().find(changed));
				if let Some(s) = stream {
					seen.insert(s.id, s.lines);
					last = Some(s.id);
					family.emit(UnitEvent::Output {
						token,
						stream: s.id,
						lines: s.lines,
						modified: s.modified,
					});
				}
				tokio::select! {
					() = stop.cancelled() => break,
					() = tokio::time::sleep(Duration::from_millis(250)) => {},
				}
			}
		});
	}
}
