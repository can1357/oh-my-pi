//! Incremental structural AX reads. Generations name delivered observations,
//! not walk attempts. The ordinary snapshot/read paths keep no structural
//! baseline.

use std::{
	collections::{BTreeMap, HashSet, VecDeque},
	sync::Arc,
};

use napi::Result;
use napi_derive::napi;

use super::{
	AxRegistry, AxSnapshotOptions, DesktopSession, Request, Response, Target, Worker,
	ax::{self, AxHandle, RootState, WindowRoot},
	error::{CoreResult, DesktopError},
};
use crate::task;

/// A node in the requested tree projection. `ref` is the ordinary session
/// element ref; `index` counts siblings in this projection, starting at zero.
#[napi(object)]
#[derive(Clone, Debug)]
pub struct AxDeltaNode {
	#[napi(js_name = "ref")]
	pub ref_:        String,
	pub parent_ref:  Option<String>,
	pub index:       u32,
	pub role:        String,
	pub native_role: String,
	pub title:       Option<String>,
	pub description: Option<String>,
	/// The provider's value (AT-SPI text may already be clipped by the backend).
	pub value:       Option<String>,
	/// Where the element leads (Quartz `AXURL`): a link's destination or a web
	/// area's page, so a navigation shows as a change of the web area.
	pub url:         Option<String>,
	/// Item selection, not a text range. Omitted when the provider has no
	/// readable selection state: Quartz's `AXSelected` on supported roles,
	/// AT-SPI's selectable/selected states, or UIA's `SelectionItem`.
	pub selected:    Option<bool>,
	pub enabled:     bool,
	pub focused:     bool,
	pub actions:     Vec<String>,
	/// Native direct children, before filtering or traversal limits.
	pub child_count: u32,
}

impl AxDeltaNode {
	fn same_content(&self, other: &Self) -> bool {
		self.role == other.role
			&& self.native_role == other.native_role
			&& self.title == other.title
			&& self.description == other.description
			&& self.value == other.value
			&& self.url == other.url
			&& self.selected == other.selected
			&& self.enabled == other.enabled
			&& self.focused == other.focused
			&& self.actions == other.actions
			&& self.child_count == other.child_count
	}
}

#[napi(object)]
#[derive(Debug)]
pub struct AxDeltaMove {
	#[napi(js_name = "ref")]
	pub ref_:           String,
	pub old_parent_ref: Option<String>,
	pub old_index:      u32,
	pub parent_ref:     Option<String>,
	pub index:          u32,
}

#[napi(object)]
#[derive(Debug)]
pub struct AxDelta {
	pub window_id:  String,
	pub baseline:   Option<String>,
	pub generation: String,
	/// False if the traversal hit a limit, failed to read a child, or the
	/// provider reported a partial read. Missing rows and old positions are
	/// retained until a complete observation can establish removals and moves.
	pub complete:   bool,
	pub inserted:   Vec<AxDeltaNode>,
	pub removed:    Vec<String>,
	pub changed:    Vec<AxDeltaNode>,
	pub moved:      Vec<AxDeltaMove>,
}

struct Owner {
	root: AxHandle,
	pid:  Option<u32>,
	app:  String,
}

impl Owner {
	fn matches(&self, window: &WindowRoot, pid: Option<u32>) -> bool {
		self.root == window.element && self.pid == pid && self.app == window.app
	}
}

struct Baseline {
	window:     String,
	owner:      Owner,
	generation: String,
	all:        bool,
	rows:       BTreeMap<u64, AxDeltaNode>,
}

struct Pending {
	window:     String,
	owner:      Owner,
	generation: String,
	all:        bool,
	reset:      bool,
	registry:   AxRegistry,
	updates:    Vec<(u64, AxDeltaNode)>,
	removed:    Vec<u64>,
}

const WINDOW_LIMIT: usize = 8;

#[derive(Default)]
pub(super) struct DeltaState {
	/// Most recently delivered at the back. Evicted tokens fail, never reseed.
	windows: VecDeque<Baseline>,
	pending: Option<Pending>,
}

fn stale() -> DesktopError {
	DesktopError::stale_ref(
		"AX baseline is missing, expired, or belongs to another window/owner; start a new axDelta() \
		 without a baseline",
	)
}

impl DeltaState {
	fn window(&self, id: &str) -> Option<&Baseline> {
		self.windows.iter().find(|b| b.window == id)
	}

	fn baseline(
		&self,
		window: &WindowRoot,
		pid: Option<u32>,
		token: Option<&str>,
		all: bool,
	) -> CoreResult<Option<&Baseline>> {
		let Some(token) = token else { return Ok(None) };
		let baseline = self
			.window(&window.id)
			.filter(|b| b.generation == token && b.owner.matches(window, pid))
			.ok_or_else(stale)?;
		if baseline.all != all {
			return Err(DesktopError::invalid_target(
				"changing the AX tree's all setting requires a new baseline",
			));
		}
		Ok(Some(baseline))
	}

	pub(super) fn stage(
		&mut self,
		window: WindowRoot,
		pid: Option<u32>,
		token: Option<&str>,
		all: bool,
		registry: AxRegistry,
		read: (Vec<AxDeltaNode>, bool),
		generation: String,
	) -> CoreResult<AxDelta> {
		let previous = self.baseline(&window, pid, token, all)?;
		let (nodes, complete) = read;
		let mut seen = HashSet::with_capacity(nodes.len());
		let mut updates = Vec::new();
		let mut delta = AxDelta {
			window_id: window.id.clone(),
			baseline: token.map(str::to_owned),
			generation: generation.clone(),
			complete,
			inserted: Vec::new(),
			removed: Vec::new(),
			changed: Vec::new(),
			moved: Vec::new(),
		};
		for mut now in nodes {
			let id = ax::ref_id(&now.ref_).expect("AX registry minted the ref");
			if !seen.insert(id) {
				return Err(DesktopError::ax_failed(
					"the provider returned one element in multiple tree positions; no unambiguous AX \
					 delta is possible",
				));
			}
			if let Some(old) = previous.and_then(|b| b.rows.get(&id)) {
				let moved = complete && (old.parent_ref != now.parent_ref || old.index != now.index);
				if moved {
					delta.moved.push(AxDeltaMove {
						ref_:           now.ref_.clone(),
						old_parent_ref: old.parent_ref.clone(),
						old_index:      old.index,
						parent_ref:     now.parent_ref.clone(),
						index:          now.index,
					});
				}
				let changed = !old.same_content(&now);
				if changed {
					if !complete {
						// An unread sibling or a filtered-out ancestor can shift a
						// visible row. Keep its last delivered position until proven.
						now.parent_ref.clone_from(&old.parent_ref);
						now.index = old.index;
					}
					delta.changed.push(now.clone());
				}
				if moved || changed {
					updates.push((id, now));
				}
			} else {
				delta.inserted.push(now.clone());
				updates.push((id, now));
			}
		}
		let mut removed = Vec::new();
		if let Some(previous) = previous {
			if complete {
				for (&id, row) in &previous.rows {
					if !seen.contains(&id) {
						removed.push(id);
						delta.removed.push(row.ref_.clone());
					}
				}
			} else if previous.rows.len() + delta.inserted.len() > ax::REF_CAP {
				return Err(DesktopError::ax_failed(
					"partial AX observations exceeded the retained node limit; start a new baseline",
				));
			}
		}
		self.pending = Some(Pending {
			window: window.id,
			owner: Owner { root: window.element, pid, app: window.app },
			generation,
			all,
			reset: token.is_none(),
			registry,
			updates,
			removed,
		});
		Ok(delta)
	}

	pub(super) fn finish(&mut self, registry: &mut AxRegistry, delivered: bool) {
		let Some(pending) = self.pending.take() else {
			return;
		};
		if !delivered {
			return;
		}
		let old = self
			.windows
			.iter()
			.position(|b| b.window == pending.window)
			.and_then(|index| self.windows.remove(index));
		let mut rows = if pending.reset {
			BTreeMap::new()
		} else {
			old.expect("validated baseline").rows
		};
		for id in pending.removed {
			rows.remove(&id);
		}
		rows.extend(pending.updates);
		registry.commit_window(&pending.window, pending.registry);
		if self.windows.len() == WINDOW_LIMIT {
			self.windows.pop_front();
		}
		self.windows.push_back(Baseline {
			window: pending.window,
			owner: pending.owner,
			generation: pending.generation,
			all: pending.all,
			rows,
		});
	}
}

impl Worker {
	/// Bind a visible exact window in both directions, against the complete
	/// roster so an ambiguous title/owner cannot resolve by narrowing the list.
	fn delta_root(&mut self, id: &str) -> CoreResult<(WindowRoot, Option<u32>)> {
		let backend = self.backend()?;
		if backend.screen_state(None).locked || backend.window_covered(id) {
			return Err(DesktopError::window_unavailable(
				"AX deltas are unavailable while the screen is locked or the window is reported \
				 covered",
			));
		}
		let mut roster = backend.windows()?;
		let index = roster
			.iter()
			.position(|w| w.id == id)
			.ok_or_else(|| DesktopError::window_not_found(format!("window '{id}' is not visible")))?;
		let ax = backend.ax().ok_or_else(DesktopError::ax_unsupported)?;
		let element = ax.window_root(&roster[index])?;
		if !element.identified() {
			return Err(DesktopError::unsupported(
				"the AX provider reports no stable identity for this window",
			));
		}
		if ax.window_id(&element, &roster)? != id {
			return Err(DesktopError::invalid_target(
				"the AX root does not resolve to the requested window",
			));
		}
		let window = roster.swap_remove(index);
		Ok((
			WindowRoot {
				id: window.id,
				app: window.app,
				state: RootState::Visible { focused: window.focused },
				element,
			},
			window.pid,
		))
	}

	pub(super) fn snapshot_delta(
		&mut self,
		target: &Target,
		token: Option<&str>,
		options: &AxSnapshotOptions,
	) -> CoreResult<AxDelta> {
		let Target::Window(id) = target else {
			return Err(DesktopError::invalid_target("axDelta requires an explicit window target"));
		};
		if let Some(token) = token
			&& self
				.ax_delta
				.as_ref()
				.and_then(|s| s.window(id))
				.is_none_or(|b| b.generation != token)
		{
			return Err(stale());
		}
		let (window, pid) = self.delta_root(id)?;
		let all = options.all.unwrap_or(true);
		let previous = self.ax_delta.as_ref().and_then(|s| s.window(id));
		if token.is_some() {
			let state = self.ax_delta.as_ref().ok_or_else(stale)?;
			state.baseline(&window, pid, token, all)?;
		}
		let owner_agrees = previous.is_none_or(|b| b.owner.matches(&window, pid));
		let retained = self.registry.retained_root(id);
		let mut reuse = owner_agrees && retained.is_none_or(|root| *root == window.element);
		// UIA runtime IDs can be recycled. Check the original root too, not
		// just the current object which reported the same ID. The prior AX
		// snapshot/query may have registered only a child; its live native
		// identity and the registry's ordinary reuse checks still stand.
		if reuse && let Some(old_root) = previous.map(|b| &b.owner.root).or(retained) {
			let backend = self.backend.as_mut().map_err(|e| e.clone())?;
			reuse = backend
				.ax()
				.ok_or_else(DesktopError::ax_unsupported)?
				.alive(old_root);
		}
		if token.is_some() && !reuse {
			return Err(stale());
		}
		let mut registry = self.registry.stage_window(id, reuse);
		let read = ax::structural_read(self.ax()?, &mut registry, &window, options)?;
		let (current, now_pid) = self.delta_root(id)?;
		if now_pid != pid
			|| current.app != window.app
			|| current.element != window.element
			|| !self.ax()?.alive(&window.element)
		{
			return Err(DesktopError::window_unavailable(
				"window ownership changed during the AX read; no baseline was published",
			));
		}
		let generation =
			crate::nonce::random_id().map_err(|e| DesktopError::internal(e.to_string()))?;
		self
			.ax_delta
			.get_or_insert_with(Default::default)
			.stage(window, pid, token, all, registry, read, generation)
	}

	pub(super) fn finish_ax_delta(&mut self, delivered: bool) {
		if let Some(state) = &mut self.ax_delta {
			state.finish(&mut self.registry, delivered);
		}
	}
}

#[napi]
impl DesktopSession {
	/// Without a baseline, return the initial observed rows as inserts. Pass
	/// that reply's generation to continue on this same window and projection.
	#[napi]
	pub fn ax_snapshot_delta(
		&self,
		target: String,
		baseline: Option<String>,
		opts: Option<AxSnapshotOptions>,
	) -> Result<task::Promise<AxDelta>> {
		let c = Arc::clone(&self.core);
		let token = c.cancellation.token();
		Ok(task::blocking("desktop.axSnapshotDelta", (), move |_| {
			match c.call(token, |reply| Request::AxDelta {
				target: Target::parse(&target),
				baseline,
				options: opts.unwrap_or_default(),
				reply,
			})? {
				Response::AxDelta(v) => Ok(v),
				_ => Err(DesktopError::internal("unexpected response")),
			}
			.map_err(Into::into)
		}))
	}
}
