//! Orphaned jobs ([`EngineConfig::end_orphan_jobs`]): a subshell or a job
//! that ends takes the in-engine work it leaves behind with it.
//!
//! A child whose parent subshell is gone is an orphan: the root of an
//! orphaned job tree (the vprocs [`Shell::in_job`] counts as its job,
//! nested jobs excluded). The tree is ended as a `TERM` ends a vproc
//! ([`Shell::kill`]: its native task or external signalled, its frames
//! unwound) once one of its vprocs runs in-engine work: a shell loop, a
//! native task, a `wait`. Until then it is watched, after each slice of one
//! of its vprocs: a job that is just its program (`(server &)`, `$(server
//! & …)`) waits on that external and runs on as its own process, as in
//! bash; one that only runs builtins on the way to it (`(cd d && server
//! &)`) gets there. A detached tree (`nohup`) is never ended, and a vproc
//! of a detached lineage never counts.
//!
//! A job the host tracks is neither an orphan nor part of one, and an orphan
//! left in such a job is judged when that job ends. Nor is a reader (`>( … )`,
//! a coprocess) one: it still has to read what the shell wrote, and ends with
//! that input. Only one in a loop that never tried to read an input that is
//! over without a byte left is leftover work like any other. A program started
//! on that input counts as a read, and only the reader's own loops count, not
//! those of its children. A vproc with a trap due or running is spared until
//! it is done; a running trap's foreground work is spared with it. Any other
//! reader that loops on after its input, and a trap that never ends, run on,
//! as in bash.
//!
//! The judgement is derived from the vprocs alone, so nothing of it is
//! externalized: a restored shell finds its orphans again
//! ([`Shell::seed_orphans`]).
//!
//! [`EngineConfig::end_orphan_jobs`]: crate::bash::EngineConfig::end_orphan_jobs

use super::{
	Cx, Shell,
	proc::{Awaited, Live, LoopKind, Target, Vproc},
};
use crate::bash::{
	ids::{IntrinsicId, Vpid},
	mem::MemFile,
	signal::{SigSet, Signal},
};

impl Shell {
	/// Judge orphaned jobs: first the children of the vprocs gone since the
	/// last call ([`Self::reaped`]), then, after a slice of `ran`, the
	/// orphaned job tree `ran` belongs to. A no-op unless
	/// [`EngineConfig::end_orphan_jobs`](crate::bash::EngineConfig::end_orphan_jobs)
	/// is set.
	pub(super) fn end_orphans(&mut self, cx: &mut Cx<'_>, ran: Option<Vpid>) {
		if self.gone.is_empty() && self.orphans.is_empty() {
			return;
		}
		self.judge_gone(cx);
		if let Some(ran) = ran
			&& let Some(job) = self.orphan_root(ran)
			&& self.abandoned(job)
			&& self
				.procs
				.iter()
				.any(|p| p.vpid == ran && !p.lineage.detached && in_engine(p))
		{
			self.end_job(cx, job);
			self.judge_gone(cx);
		}
	}

	/// Judge the children of the vprocs gone since the last call, and the
	/// orphans left in a tracked job that ended with one: a job tree already
	/// running in-engine work ends at once, any other is watched
	/// ([`Self::orphans`]). Orphans that ended meanwhile are forgotten.
	fn judge_gone(&mut self, cx: &mut Cx<'_>) {
		// A watched orphan that ended is gone too: nothing to forget either.
		if self.gone.is_empty() {
			return;
		}
		// Children not adopted yet (a callout's subshell) are judged once
		// they are.
		let mut later = Vec::new();
		while let Some(parent) = self.gone.pop() {
			if self.k.spawned.iter().any(|p| p.parent == Some(parent)) {
				later.push(parent);
			}
			let found: Vec<Vpid> = self
				.procs
				.iter()
				.filter(|p| p.parent == Some(parent) && !p.lineage.detached)
				.map(|p| p.vpid)
				.filter(|v| !self.orphans.contains(v))
				.collect();
			self.orphans.extend(found);
			for i in 0..self.orphans.len() {
				let job = self.orphans[i];
				if self.abandoned(job) && self.tree_in_engine(job) {
					// Ending it may orphan its nested jobs: `gone` again.
					self.end_job(cx, job);
				}
			}
		}
		self.gone = later;
		let procs = &self.procs;
		self
			.orphans
			.retain(|&job| procs.iter().any(|p| p.vpid == job));
	}

	/// Whether the orphan `job` still runs, and no tracked job that it is or
	/// was started in.
	fn abandoned(&self, job: Vpid) -> bool {
		self
			.procs
			.iter()
			.find(|p| p.vpid == job)
			.is_some_and(|p| p.lineage.unit.is_none_or(|unit| !self.unit_live(unit)))
	}

	/// The orphan whose job tree `vpid` belongs to, if any.
	fn orphan_root(&self, mut vpid: Vpid) -> Option<Vpid> {
		loop {
			let p = self.procs.iter().find(|p| p.vpid == vpid)?;
			if reads_on(p) {
				return None;
			}
			if self.orphans.contains(&vpid) {
				return Some(vpid);
			}
			if self.k.units.contains_key(&vpid) {
				return None;
			}
			let parent = p.parent?;
			let process = self.procs.iter().find(|p| p.vpid == parent)?;
			if process.jobs.by_vpid(vpid).is_some() {
				return None;
			}
			// Background jobs stop at the job check above. Foreground work
			// belongs to a trap that is running (not one merely due); after
			// the trap ends this walk reaches the orphan again.
			if process.trap_frames != 0 && process.waiting_foreground() {
				return None;
			}
			vpid = parent;
		}
	}

	/// Whether a vproc of the job tree rooted at the orphan `job` runs
	/// in-engine work.
	fn tree_in_engine(&self, job: Vpid) -> bool {
		self
			.procs
			.iter()
			.any(|p| !p.lineage.detached && in_engine(p) && self.orphan_root(p.vpid) == Some(job))
	}

	/// End the job tree rooted at the orphan `job` as an untrapped `TERM`
	/// does, sparing its detached vprocs and those with a trap to finish. The
	/// children of the vprocs it removes are judged next ([`Self::reaped`]
	/// lists them as gone).
	fn end_job(&mut self, cx: &mut Cx<'_>, job: Vpid) {
		let status = Signal::Term.exit_status(self.k.engine.config().platform);
		let hits: Vec<usize> = (0..self.procs.len())
			.filter(|&i| {
				let p = &self.procs[i];
				!p.lineage.detached && !in_trap(p) && self.orphan_root(p.vpid) == Some(job)
			})
			.collect();
		for &i in hits.iter().rev() {
			self.kill(cx, i, Signal::Term, status);
		}
	}

	/// After a restore: the vprocs whose parent is gone are orphans again,
	/// judged at the next step.
	pub(super) fn seed_orphans(&mut self) {
		if !self.k.engine.config().end_orphan_jobs {
			return;
		}
		for p in &self.procs {
			if let Some(parent) = p.parent
				&& !self.gone.contains(&parent)
				&& !self.procs.iter().any(|q| q.vpid == parent)
			{
				self.gone.push(parent);
			}
		}
	}
}

/// Whether `p` has a trap due or running.
fn in_trap(p: &Vproc) -> bool {
	p.trap_frames != 0 || p.pending_traps != SigSet::EMPTY
}

/// Whether `p` is in a shell loop (a zsh `always` block is none).
fn looping(p: &Vproc) -> bool {
	p.frames
		.iter()
		.flat_map(|f| &f.loops)
		.any(|l| !matches!(l.kind, LoopKind::Try { .. }))
}

/// Whether `p` is a reader that may still have to read: any but one that loops
/// without ever having looked at its input, now over.
fn reads_on(p: &Vproc) -> bool {
	p.reader
		&& !(looping(p)
			&& p.fds.get(0).is_some_and(|fd| {
				fd.with_mem(|m| matches!(m, MemFile::PipeRead(r) if r.ended_unread())) == Some(true)
			}))
}

/// Whether `p` runs in-engine work that may not end on its own: it is in a
/// shell loop, runs a native task, or waits for its children (`wait`). A trap
/// finishes first.
fn in_engine(p: &Vproc) -> bool {
	if in_trap(p) {
		return false;
	}
	looping(p)
		|| p
			.frames
			.iter()
			.filter_map(|f| f.scratch.as_ref())
			.any(|sc| {
				// The `wait` builtin; a nested shell or a hook parks on its child
				// as `Jobs` too, and is judged by that child.
				let waits = sc.exec.as_ref().is_some_and(|e| {
					e.target == Some(Target::Intrinsic(IntrinsicId::Wait))
						&& matches!(
							e.waiting,
							Some(Awaited::Jobs { .. } | Awaited::AllJobs | Awaited::AnyJob)
						)
				});
				waits || matches!(sc.live, Live::Task(_))
			})
}
