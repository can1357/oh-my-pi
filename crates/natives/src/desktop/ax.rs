#[cfg(any(target_os = "macos", test))]
use std::cell::RefCell;
use std::{
	collections::{HashMap, HashSet},
	fmt::Write as _,
	hash::{DefaultHasher, Hash, Hasher},
	sync::Arc,
};

use super::{
	backend::AxBackend,
	control,
	error::{CoreResult, DesktopError, ErrorCode},
	types::{AxFindResult, AxNode, AxQuery, AxSnapshot, AxSnapshotOptions, DesktopWindow},
};

#[derive(Clone)]
pub enum AxHandle {
	#[cfg(target_os = "macos")]
	Mac(objc2_core_foundation::CFRetained<objc2_application_services::AXUIElement>),
	/// The element and its `RuntimeId`, read once when the handle is made;
	/// `None` when the element reports none.
	#[cfg(target_os = "windows")]
	Uia(uiautomation::UIElement, Option<Box<[i32]>>),
	#[cfg(target_os = "linux")]
	AtSpi(atspi::ObjectRefOwned),
	#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux", test)))]
	Unsupported,
	#[cfg(test)]
	Test(u64),
	/// A test element without an identity, like a UIA element whose
	/// `RuntimeId` cannot be read: all of them compare equal.
	#[cfg(test)]
	TestUnidentified(u64),
}

impl AxHandle {
	/// Whether the handle carries an identity naming its element across reads.
	/// Handles without one all compare equal, so they never enter the ref
	/// index.
	pub(super) const fn identified(&self) -> bool {
		match self {
			#[cfg(target_os = "macos")]
			Self::Mac(_) => true,
			#[cfg(target_os = "windows")]
			Self::Uia(_, runtime_id) => runtime_id.is_some(),
			#[cfg(target_os = "linux")]
			Self::AtSpi(_) => true,
			#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux", test)))]
			Self::Unsupported => false,
			#[cfg(test)]
			Self::Test(_) => true,
			#[cfg(test)]
			Self::TestUnidentified(_) => false,
		}
	}
}

/// Two handles are equal when they name the same live element, however many
/// reads produced them: `CFEqual` on macOS, the `RuntimeId` on Windows, the bus
/// name and object path on Linux.
impl PartialEq for AxHandle {
	fn eq(&self, other: &Self) -> bool {
		match (self, other) {
			#[cfg(target_os = "macos")]
			(Self::Mac(a), Self::Mac(b)) => **a == **b,
			#[cfg(target_os = "windows")]
			(Self::Uia(_, a), Self::Uia(_, b)) => a == b,
			#[cfg(target_os = "linux")]
			(Self::AtSpi(a), Self::AtSpi(b)) => a == b,
			#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux", test)))]
			(Self::Unsupported, Self::Unsupported) => true,
			#[cfg(test)]
			(Self::Test(a), Self::Test(b)) => a == b,
			#[cfg(test)]
			(Self::TestUnidentified(_), Self::TestUnidentified(_)) => true,
			#[cfg(test)]
			_ => false,
		}
	}
}

impl Eq for AxHandle {}

impl Hash for AxHandle {
	fn hash<H: Hasher>(&self, state: &mut H) {
		match self {
			#[cfg(target_os = "macos")]
			Self::Mac(element) => (**element).hash(state),
			#[cfg(target_os = "windows")]
			Self::Uia(_, runtime_id) => runtime_id.hash(state),
			#[cfg(target_os = "linux")]
			Self::AtSpi(object) => object.hash(state),
			#[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux", test)))]
			Self::Unsupported => {},
			#[cfg(test)]
			Self::Test(id) => id.hash(state),
			#[cfg(test)]
			Self::TestUnidentified(_) => {},
		}
	}
}

#[derive(Debug, Clone)]
pub struct AxProps {
	pub role:                String,
	pub native_role:         String,
	pub title:               Option<String>,
	pub value:               Option<String>,
	pub description:         Option<String>,
	/// The location the element names: a link's destination, a web area's
	/// page, a file row's path. Only Quartz reports it (`AXURL`); inline
	/// `data:` payloads are content, not a location, and are not reported.
	pub url:                 Option<String>,
	pub enabled:             bool,
	pub focused:             bool,
	pub bounds:              Option<AxBounds>,
	pub actions:             Vec<String>,
	pub child_count:         u32,
	/// Hash of the fields that tell the element apart in its window, compared
	/// to name the one element left with them once the app has destroyed it;
	/// `None` where the backend reads none or could not read them all.
	pub identity:            Option<u64>,
	/// The backend failed to read an identifying field or the children of an
	/// element that is still there, so a read that met it cannot tell whether
	/// an identity is unique in the window.
	pub partial:             bool,
	/// The backend answered the role and every field needed to choose the
	/// displayed label. Unrelated identity fields may still be unanswered.
	pub label_complete:      bool,
	/// The read-as guard's fingerprint when it differs from the displayed
	/// label's fingerprint. None uses the displayed fingerprint.
	#[cfg(any(target_os = "macos", test))]
	pub read_as_fingerprint: Option<u64>,
	/// Item selection, when the provider and role report it. The ordinary
	/// snapshot marks only a positive selection.
	pub selected:            Option<bool>,
	/// A name the platform derives when the element has neither title nor
	/// description, such as a window's close button.
	pub role_name:           Option<String>,
	/// Children left unread; [`UNKNOWN_UNREAD_CHILDREN`] when their count
	/// could not be read.
	pub unread_children:     u32,
}

/// An unread child count that could not be determined; dominates saturating
/// sums.
pub(crate) const UNKNOWN_UNREAD_CHILDREN: u32 = u32::MAX;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct AxBounds {
	pub x:      f64,
	pub y:      f64,
	pub width:  f64,
	pub height: f64,
}

impl AxBounds {
	/// The usual click point, in the platform's desktop coordinates.
	pub(super) fn center(self) -> (f64, f64) {
		(self.x + self.width / 2.0, self.y + self.height / 2.0)
	}
}

/// Whether a tree walk reads each element's bounds: `ax()` renders none,
/// while `find()` returns them on its nodes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WalkBounds {
	Read,
	Skip,
}

/// What one read says about an element's identity.
pub(crate) enum Uniqueness<'a> {
	/// No other element of this walk of the whole window shares it.
	Proven(&'a WholeWalk),
	/// Another element of the walk shares it.
	Shared,
	/// A read that cannot tell, of the element alone or of part of the
	/// window: an earlier proof stands while the identity is unchanged.
	Unknown,
}

/// A walk that read every element of the window element `root` still there,
/// within these limits. A window id the system has since given to another
/// window is not the window to search, and a search reads as far as the walk
/// that proved the identity did.
#[derive(Clone)]
pub(crate) struct WholeWalk {
	root:      AxHandle,
	max_nodes: u32,
	max_depth: u32,
}

/// Why a ref's identity can name its element's one copy: it was unique in
/// `walk`.
#[derive(Clone)]
struct Proof {
	identity: u64,
	walk:     WholeWalk,
}

/// Where a ref's element sits in a table row that no other row of a walk of
/// the whole window matched element for element. An app that rebuilds its
/// rows as it refreshes, as Activity Monitor does every few seconds, draws
/// the same row again from new elements; the ref follows it there
/// ([`follow_row`]).
#[derive(Clone)]
struct RowProof {
	/// The row's [`row_print`].
	print:    u64,
	/// Child indices from the row down to the element.
	path:     Vec<usize>,
	/// The element's own [`AxProps::identity`].
	identity: u64,
	walk:     WholeWalk,
	/// What the row read, for the error that names a copy of the element.
	text:     Arc<str>,
}

#[derive(Clone)]
struct Registered {
	handle:      AxHandle,
	target_key:  String,
	generation:  u64,
	/// Role and label at registration. An identity read again with another
	/// role or label gets a new ref.
	fingerprint: u64,
	proof:       Option<Proof>,
	row:         Option<RowProof>,
	/// The fingerprint held by an action through this ref; not held when its
	/// own label was unanswered, nor for a window naming its document.
	#[cfg(any(target_os = "macos", test))]
	held:        Option<u64>,
}

pub struct AxRegistry {
	next_ref:    u64,
	generations: HashMap<String, WindowRefState>,
	entries:     HashMap<u64, Registered>,
	/// Ref of each element registered under each target, so an element read
	/// again keeps its ref.
	refs:        HashMap<String, HashMap<AxHandle, u64>>,
}

impl Default for AxRegistry {
	fn default() -> Self {
		Self {
			next_ref:    1,
			generations: HashMap::new(),
			entries:     HashMap::new(),
			refs:        HashMap::new(),
		}
	}
}

#[derive(Clone, Default)]
struct WindowRefState {
	generation: u64,
	minimized:  bool,
	/// The ref to the last exact root, if that read registered it. This never
	/// retains an AX object beyond the registry's normal lifetime.
	root_ref:   Option<u64>,
}

impl AxRegistry {
	fn window_read(&mut self, target: &str, snapshot: bool) -> &mut WindowRefState {
		let read = self.generations.entry(target.to_owned()).or_default();
		if snapshot {
			read.generation = read.generation.saturating_add(1);
		} else {
			read.generation = read.generation.max(1);
		}
		read
	}

	/// A minimized read locks the window's refs at once; only
	/// [`Self::finish_visible_read`] unlocks them, so a visible read that fails
	/// or reads no tree leaves refs from the minimized read inspection-only.
	fn begin_read(&mut self, window: &WindowRoot, snapshot: bool) -> u64 {
		let read = self.window_read(&window.id, snapshot);
		if matches!(window.state, RootState::Minimized) {
			read.minimized = true;
		}
		read.generation
	}

	/// Marks `window`'s refs actionable after a visible read produced its tree.
	fn finish_visible_read(&mut self, window: &WindowRoot) {
		if !matches!(window.state, RootState::Minimized)
			&& let Some(read) = self.generations.get_mut(&window.id)
		{
			read.minimized = false;
		}
	}

	/// Starts a snapshot of `target`, returning its generation.
	#[cfg(test)]
	pub(crate) fn begin_snapshot(&mut self, target: &str) -> u64 {
		self.window_read(target, true).generation
	}

	/// Ends `target`'s snapshot `generation` once it has registered its
	/// elements: refs that neither it nor the previous snapshot registered
	/// expire, so an element missing from a single snapshot keeps its ref.
	pub(crate) fn end_snapshot(&mut self, target: &str, generation: u64) {
		self.evict(|entry| {
			entry.target_key == target && entry.generation.saturating_add(1) < generation
		});
	}

	pub(crate) fn current_generation(&mut self, target: &str) -> u64 {
		self.window_read(target, false).generation
	}

	/// Returns the element's ref under `target`, minting one the first time it
	/// is seen there, and renews it for `target`'s `generation`. An identity
	/// read again with another role or label, or whose element from the last
	/// read is gone, gets a new ref; the old ref keeps the element it was read
	/// from until it expires like any ref not read again. An element without an
	/// identity gets a new ref on every read. `uniqueness` says whether the
	/// element's [`AxProps::identity`] can name its one copy once the app has
	/// destroyed it.
	pub(crate) fn register(
		&mut self,
		backend: &mut dyn AxBackend,
		target: &str,
		generation: u64,
		handle: AxHandle,
		props: &AxProps,
		uniqueness: Uniqueness,
	) -> String {
		let fingerprint = fingerprint(props);
		let identified = handle.identified();
		let known = if identified {
			self
				.refs
				.get(target)
				.and_then(|refs| refs.get(&handle))
				.copied()
		} else {
			None
		};
		let renewed = known.filter(|id| {
			self
				.entries
				.get(id)
				.is_some_and(|entry| entry.fingerprint == fingerprint && backend.alive(&entry.handle))
		});
		let id = renewed.unwrap_or_else(|| {
			let id = self.next_ref;
			self.next_ref = self.next_ref.saturating_add(1);
			if identified {
				self
					.refs
					.entry(target.to_string())
					.or_default()
					.insert(handle.clone(), id);
			}
			id
		});
		// An earlier proof stands while the identity is unchanged, until a
		// read that can tell decides it again.
		let kept = |identity| props.identity == Some(identity);
		let (earlier_proof, row) =
			renewed
				.and_then(|id| self.entries.remove(&id))
				.map_or((None, None), |entry| {
					(
						entry.proof.filter(|proof| kept(proof.identity)),
						entry.row.filter(|row| kept(row.identity)),
					)
				});
		let proof = match uniqueness {
			Uniqueness::Proven(walk) => props
				.identity
				.map(|identity| Proof { identity, walk: walk.clone() }),
			Uniqueness::Shared => None,
			Uniqueness::Unknown => earlier_proof,
		};
		self.entries.insert(id, Registered {
			handle,
			target_key: target.to_string(),
			generation,
			fingerprint,
			proof,
			row,
			#[cfg(any(target_os = "macos", test))]
			held: (props.label_complete && props.role != "window")
				.then(|| props.read_as_fingerprint.unwrap_or(fingerprint)),
		});
		self.enforce_cap();
		format!("e{id}")
	}

	fn entry(&self, reference: &str) -> CoreResult<&Registered> {
		ref_id(reference)
			.and_then(|id| self.entries.get(&id))
			.ok_or_else(|| DesktopError::stale_ref(format!("{reference} expired; re-run ax()/find()")))
	}

	pub(crate) fn resolve(&self, reference: &str) -> CoreResult<AxHandle> {
		self.entry(reference).map(|entry| entry.handle.clone())
	}

	pub(crate) fn target(&self, reference: &str) -> CoreResult<String> {
		self.entry(reference).map(|entry| entry.target_key.clone())
	}

	fn remember_root(&mut self, window: &WindowRoot) {
		if let Some(read) = self.generations.get_mut(&window.id) {
			read.root_ref = self
				.refs
				.get(&window.id)
				.and_then(|refs| refs.get(&window.element))
				.copied();
		}
	}

	pub(super) fn retained_root(&self, id: &str) -> Option<&AxHandle> {
		let reference = self.generations.get(id)?.root_ref?;
		Some(&self.entries.get(&reference)?.handle)
	}

	/// Child and parent refs inherit their window's target key too. A fresh
	/// visible read, not an action through a minimized tree, makes them usable
	/// for input again.
	pub(super) fn require_actionable(&self, reference: &str) -> CoreResult<()> {
		if let Ok(entry) = self.entry(reference)
			&& self
				.generations
				.get(&entry.target_key)
				.is_some_and(|read| read.minimized)
		{
			let target = &entry.target_key;
			return Err(DesktopError::window_unavailable(format!(
				"window '{target}' was read while minimized; restore it and read it again before \
				 sending input"
			)));
		}
		Ok(())
	}

	/// Whether `reference` was read with an identity that can name its
	/// element's one copy, so [`refind`] can search for it.
	pub(crate) fn has_proof(&self, reference: &str) -> bool {
		self
			.entry(reference)
			.is_ok_and(|entry| entry.proof.is_some())
	}

	/// Holds the element action the current request makes on `reference` to
	/// the role and label the ref was read with ([`require_read_as`]) until the
	/// scope drops. `None` for a ref that no longer resolves or is not held
	/// to its label.
	#[cfg(any(target_os = "macos", test))]
	pub(crate) fn expect_read_as(&self, reference: &str) -> Option<ReadAsScope> {
		let fingerprint = self.entry(reference).ok()?.held?;
		READ_AS.with_borrow_mut(|read_as| {
			*read_as = Some(ReadAs {
				reference: reference.to_owned(),
				fingerprint,
				role: None,
				checked: false,
				tripped: false,
			});
		});
		Some(ReadAsScope(()))
	}

	/// Whether `reference` was read in a row no other row of the window
	/// matched, so [`follow_row`] can follow the row's rebuilt copy.
	pub(crate) fn has_row(&self, reference: &str) -> bool {
		self.entry(reference).is_ok_and(|entry| entry.row.is_some())
	}

	/// What the rows `reference` and `found` were read in read, and whether
	/// they read alike element for element.
	pub(crate) fn rows_read(
		&self,
		reference: &str,
		found: &str,
	) -> Option<(Arc<str>, Arc<str>, bool)> {
		let then = self.entry(reference).ok()?.row.as_ref()?;
		let now = self.entry(found).ok()?.row.as_ref()?;
		Some((then.text.clone(), now.text.clone(), then.print == now.print))
	}

	/// Decides, for a read of the whole window, whether `reference` can follow
	/// its row.
	fn set_row(&mut self, reference: &str, row: Option<RowProof>) {
		if let Some(entry) = ref_id(reference).and_then(|id| self.entries.get_mut(&id)) {
			entry.row = row;
		}
	}

	/// Points `reference` at `handle`, the element in its place in a rebuilt
	/// copy of its row. Another ref that already names `handle` keeps it.
	fn repoint(&mut self, reference: &str, handle: AxHandle, row: RowProof) {
		let Some(id) = ref_id(reference) else { return };
		let Some(entry) = self.entries.get_mut(&id) else {
			return;
		};
		let old = std::mem::replace(&mut entry.handle, handle.clone());
		entry.row = Some(row);
		let Some(refs) = self.refs.get_mut(&entry.target_key) else {
			return;
		};
		if refs.get(&old) == Some(&id) {
			refs.remove(&old);
		}
		if handle.identified() {
			refs.entry(handle).or_insert(id);
		}
	}

	/// Drops expired refs. An identity a newer ref took over keeps pointing at
	/// that one.
	fn evict(&mut self, mut expired: impl FnMut(&Registered) -> bool) {
		for (id, entry) in self.entries.extract_if(|_, entry| expired(entry)) {
			if let Some(target_refs) = self.refs.get_mut(&entry.target_key)
				&& target_refs.get(&entry.handle) == Some(&id)
			{
				target_refs.remove(&entry.handle);
			}
		}
	}

	/// A structural read stages refs separately from live action handles until
	/// its reply is delivered. Only this window has to be copied, and a reused
	/// window id must start with fresh refs even when the provider recycles
	/// child handles.
	pub(super) fn stage_window(&self, target: &str, reuse: bool) -> Self {
		let mut staged = Self { next_ref: self.next_ref, ..Self::default() };
		if reuse {
			staged.entries.extend(
				self
					.entries
					.iter()
					.filter(|(_, entry)| entry.target_key == target)
					.map(|(&id, entry)| (id, entry.clone())),
			);
			if let Some(refs) = self.refs.get(target) {
				staged.refs.insert(target.to_string(), refs.clone());
			}
			if let Some(read) = self.generations.get(target) {
				staged.generations.insert(target.to_string(), read.clone());
			}
		}
		staged
	}

	pub(super) fn commit_window(&mut self, target: &str, staged: Self) {
		self.entries.retain(|_, entry| entry.target_key != target);
		self.refs.remove(target);
		self.generations.remove(target);
		// Make room before publishing the staged refs, so none just delivered
		// can be evicted by this very operation.
		self.trim_to(REF_CAP - staged.entries.len());
		self.entries.extend(staged.entries);
		self.refs.extend(staged.refs);
		self.generations.extend(staged.generations);
		self.next_ref = staged.next_ref;
	}

	fn enforce_cap(&mut self) {
		self.trim_to(REF_CAP);
	}

	fn trim_to(&mut self, cap: usize) {
		while self.entries.len() > cap {
			let mut target_sizes: HashMap<&str, usize> = HashMap::new();
			for entry in self.entries.values() {
				*target_sizes.entry(&entry.target_key).or_default() += 1;
			}
			let Some(target) = target_sizes
				.into_iter()
				.max_by_key(|(_, count)| *count)
				.map(|(target, _)| target.to_string())
			else {
				break;
			};
			let Some(oldest) = self
				.entries
				.values()
				.filter(|entry| entry.target_key == target)
				.map(|entry| entry.generation)
				.min()
			else {
				break;
			};
			self.evict(|entry| entry.target_key == target && entry.generation == oldest);
		}
	}
}

pub(super) const REF_CAP: usize = 5_000;

/// The number in an `eN` ref.
pub(super) fn ref_id(reference: &str) -> Option<u64> {
	reference.strip_prefix('e')?.parse().ok()
}

/// The role and label a ref was read with, as [`AxRegistry::register`]
/// compares them: an element read again with others gets a new ref.
pub(crate) fn fingerprint(props: &AxProps) -> u64 {
	label_fingerprint(&props.role, label(props))
}

fn label_fingerprint(role: &str, label: Option<&str>) -> u64 {
	let mut hasher = DefaultHasher::new();
	role.hash(&mut hasher);
	label.hash(&mut hasher);
	hasher.finish()
}

/// The answered role and chosen label, without decoding an unused value or
/// the broader identity during an action's fingerprint probe.
#[cfg(any(target_os = "macos", test))]
#[derive(Debug)]
pub(crate) struct AxReadAs {
	role:          String,
	label:         Option<String>,
	/// Whether its label and value both read the text a write left in it;
	/// only a read after a write compares them.
	reads_written: bool,
}

#[cfg(any(target_os = "macos", test))]
impl AxReadAs {
	/// Callers pass only an answered role and fully answered chosen labels.
	/// After a write, `holds` is the text it left; `value_reads` tells whether
	/// the element's value reads it, asked only when the label does.
	pub(crate) fn from_labels(
		role: String,
		labels: [Option<String>; 3],
		holds: Option<&str>,
		value_reads: impl FnOnce(&str) -> bool,
	) -> Self {
		let label = labels
			.into_iter()
			.flatten()
			.find(|label| !label.trim().is_empty());
		let reads_written =
			holds.is_some_and(|holds| label.as_deref() == Some(holds) && value_reads(holds));
		Self { role, label, reads_written }
	}

	#[cfg(test)]
	pub(crate) fn from_props(props: AxProps, holds: Option<&str>) -> Option<Self> {
		let value = props.value;
		props.label_complete.then(|| {
			Self::from_labels(
				props.role,
				[props.title, props.description, props.role_name],
				holds,
				|holds| value.as_deref() == Some(holds),
			)
		})
	}
}

/// The ref the current request acts on, and what it was read as.
#[cfg(any(target_os = "macos", test))]
struct ReadAs {
	reference:   String,
	fingerprint: u64,
	/// The role the element answered when a backend checked it.
	role:        Option<String>,
	/// Whether a backend has checked the element it acts on, so the elements
	/// the action goes on to touch (a menu's items) are not held to it.
	checked:     bool,
	/// Whether the element read otherwise when a backend checked it.
	tripped:     bool,
}

#[cfg(any(target_os = "macos", test))]
thread_local! {
	/// Set by the worker thread for the one request it serves.
	static READ_AS: RefCell<Option<ReadAs>> = const { RefCell::new(None) };
}

/// The current request's [`ReadAs`], cleared on drop.
#[cfg(any(target_os = "macos", test))]
pub(crate) struct ReadAsScope(());

#[cfg(any(target_os = "macos", test))]
impl ReadAsScope {
	/// Ends the scope: whether a backend refused the action because the
	/// element read with another role or label.
	pub(crate) fn finish(self) -> bool {
		let tripped =
			READ_AS.with_borrow(|read_as| read_as.as_ref().is_some_and(|read_as| read_as.tripped));
		drop(self);
		tripped
	}
}

#[cfg(any(target_os = "macos", test))]
impl Drop for ReadAsScope {
	fn drop(&mut self) {
		READ_AS.with_borrow_mut(Option::take);
	}
}

/// Whether the current request holds an element action to its ref, and
/// whether the element was checked already.
#[cfg(any(target_os = "macos", test))]
fn read_as_state() -> Option<bool> {
	READ_AS.with_borrow(|read_as| read_as.as_ref().map(|read_as| read_as.checked))
}

/// Compares the element `props` reads with the current request's ref: what
/// it reads as now when that is another role or label. A read the app did
/// not answer, or left the role or a field needed for its label unanswered,
/// cannot tell, so it passes. After a write, an element with its checked
/// role whose label and value both read the text the write left passes: a
/// field naming itself by its content is relabelled by the write.
#[cfg(any(target_os = "macos", test))]
fn check_read_as(props: Option<AxReadAs>) -> Option<String> {
	READ_AS.with_borrow_mut(|read_as| {
		let read_as = read_as.as_mut()?;
		read_as.checked = true;
		let props = props?;
		let label = props.label.as_deref().map(str::trim);
		if read_as.fingerprint == label_fingerprint(&props.role, label) {
			read_as.role = Some(props.role);
			return None;
		}
		if props.reads_written && read_as.role.as_ref() == Some(&props.role) {
			return None;
		}
		read_as.tripped = true;
		let mut message = format!("{} now reads as {}", read_as.reference, props.role);
		if let Some(label) = label {
			message.push(' ');
			push_quoted_label(&mut message, label);
		}
		Some(message)
	})
}

/// For a backend about to act on the element of the current request's ref,
/// once it has read the user's front app: `StaleRef`, with nothing sent, when
/// the element reads with another role or label than the ref was read with.
/// An app can hand a control's element to another control: Contacts answers
/// the element read as an address's "City" field as its "Street" field once
/// the street is typed. `props` reads the element, `None` when the app did
/// not answer; outside such a request, or once the request's element was
/// checked, nothing is read.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn require_read_as(
	props: impl FnOnce() -> CoreResult<Option<AxReadAs>>,
) -> CoreResult<()> {
	if read_as_state() != Some(false) {
		return Ok(());
	}
	match check_read_as(props()?) {
		None => Ok(()),
		Some(message) => Err(DesktopError::stale_ref(format!(
			"{message}, not with the role and label it was read with; nothing was sent"
		))),
	}
}

/// [`require_read_as`] for the read-back after a write to the checked
/// element: a write it confirmed while it reads as another control may have
/// gone to that one, so it is unconfirmed. A read that fails after the write,
/// as when the app rebuilt the element, cannot tell: the write's own
/// read-back stands. `written` names what was written ("the text"); `holds`
/// is the text the read-back confirmed the element holds, if any, passed on
/// to `props`.
#[cfg(any(target_os = "macos", test))]
pub(crate) fn confirm_read_as(
	written: &str,
	holds: Option<&str>,
	props: impl FnOnce(Option<&str>) -> CoreResult<Option<AxReadAs>>,
) -> CoreResult<()> {
	if read_as_state() != Some(true) {
		return Ok(());
	}
	match check_read_as(props(holds).ok().flatten()) {
		None => Ok(()),
		Some(message) => Err(DesktopError::new(
			ErrorCode::AxUnconfirmed,
			format!(
				"{written} was written, but {message} after the write, so it may have gone to that \
				 control: read the window before retrying"
			),
		)),
	}
}

/// What an `ax()` line says about writing an element's value.
#[derive(Clone, Copy, Default)]
enum Writable {
	#[default]
	Unmarked,
	/// A date `setValue` can write.
	Settable,
	/// A web page's text field the page declares read-only.
	ReadOnly,
}

struct WalkNode {
	handle:   AxHandle,
	props:    AxProps,
	writable: Writable,
	children: Vec<Self>,
}

/// What a walk reads of each element beyond what `find()` matches on.
#[derive(Clone, Copy, PartialEq, Eq)]
enum WalkExtras {
	None,
	Actions,
	/// Actions, and the states only `ax()` lines print.
	Lines,
}

struct WalkState {
	visited:   u32,
	skipped:   u32,
	/// The skipped nodes the app destroyed before the walk read them, as
	/// Activity Monitor does with its rows while the walk is under way.
	vanished:  u32,
	/// Whether a node was read with [`AxProps::partial`] set.
	partial:   bool,
	max_nodes: u32,
	max_depth: u32,
	truncated: bool,
	/// Children left unread under elements with too many to read whole.
	unread:    u32,
	bounds:    WalkBounds,
	extras:    WalkExtras,
}

impl WalkState {
	const fn new(max_nodes: u32, max_depth: u32, bounds: WalkBounds) -> Self {
		Self {
			visited: 0,
			skipped: 0,
			vanished: 0,
			partial: false,
			max_nodes,
			max_depth,
			truncated: false,
			unread: 0,
			bounds,
			extras: WalkExtras::None,
		}
	}

	const fn with(mut self, extras: WalkExtras) -> Self {
		self.extras = extras;
		self
	}

	/// The walk of the window element `root`, when it read every element of
	/// the window that still exists, so it can vouch that an identity is unique
	/// there. An element the app destroyed under the walk hides none. A root
	/// without an identity of its own could be any window.
	fn whole(&self, root: &AxHandle) -> Option<WholeWalk> {
		if self.truncated || self.skipped != self.vanished || self.partial || !root.identified() {
			return None;
		}
		Some(WholeWalk {
			root:      root.clone(),
			max_nodes: self.max_nodes,
			max_depth: self.max_depth,
		})
	}
}

fn walk_raw(
	backend: &mut dyn AxBackend,
	handle: AxHandle,
	depth: u32,
	in_web: bool,
	state: &mut WalkState,
) -> CoreResult<Option<WalkNode>> {
	let mut reads = backend
		.walk_reads(&handle, state.bounds, state.max_nodes, state.max_depth)?
		.into_iter()
		.peekable();
	walk_raw_with(
		backend,
		handle,
		depth,
		in_web,
		state,
		&mut |backend, h, bounds, limit| match reads.next_if(|(read, _)| read == h) {
			Some((_, read)) => read,
			None => backend.walk_node(h, bounds, limit),
		},
	)
}

fn walk_raw_with(
	backend: &mut dyn AxBackend,
	handle: AxHandle,
	depth: u32,
	in_web: bool,
	state: &mut WalkState,
	read: &mut impl FnMut(
		&mut dyn AxBackend,
		&AxHandle,
		WalkBounds,
		u32,
	) -> CoreResult<(AxProps, Vec<AxHandle>)>,
) -> CoreResult<Option<WalkNode>> {
	if depth > state.max_depth || state.visited >= state.max_nodes {
		state.truncated = true;
		return Ok(None);
	}
	control::check()?;
	state.visited += 1;
	// Children past the depth limit are never visited, so none is read.
	let max_children = if depth < state.max_depth {
		state.max_nodes - state.visited
	} else {
		0
	};
	let (mut props, child_handles) = match read(backend, &handle, state.bounds, max_children) {
		Ok(node) => node,
		// An app that stops answering would make every node left wait it out,
		// and every read after a cancel fails the same way.
		Err(error)
			if depth > 0 && !matches!(error.code, ErrorCode::Timeout | ErrorCode::Cancelled) =>
		{
			state.skipped = state.skipped.saturating_add(1);
			if error.code == ErrorCode::StaleRef {
				state.vanished = state.vanished.saturating_add(1);
			}
			return Ok(None);
		},
		Err(error) => return Err(error),
	};
	state.partial |= props.partial;
	if props.unread_children > 0 {
		state.truncated = true;
		state.unread = state.unread.saturating_add(props.unread_children);
	}
	let in_web = in_web || props.role == "webarea";
	let writable = if state.extras == WalkExtras::Lines {
		writable(backend, &handle, &props, in_web)
	} else {
		Writable::Unmarked
	};
	let mut children = Vec::new();
	for child in child_handles {
		if let Some(child) = walk_raw_with(backend, child, depth + 1, in_web, state, read)? {
			children.push(child);
		}
		if state.truncated && state.visited >= state.max_nodes {
			break;
		}
	}
	// Asked for its actions, a Contacts group can replace its children: the
	// ones listed above are read first.
	if state.extras != WalkExtras::None {
		backend.read_actions(&handle, &mut props)?;
	}
	Ok(Some(WalkNode { handle, props, writable, children }))
}

/// Whether a line marks the element's value `(settable)` or `(readonly)`,
/// asking the backend only about the elements either mark can apply to.
/// `(settable)` marks a date outside web content, which `setValue` refuses;
/// sliders, steppers and color wells hold numbers or colors `setValue`
/// cannot write, and text fields are left unmarked. `(readonly)` marks an
/// enabled text field or area in a web page that answers its value is not
/// settable, as a page's `readonly` or `aria-readonly` field does. Outside
/// web content that answer proves nothing: a terminal's text area takes keys
/// yet reports its value unsettable. A combo box can be a choice-only popup
/// with no text to set, so it stays unmarked.
fn writable(
	backend: &mut dyn AxBackend,
	handle: &AxHandle,
	props: &AxProps,
	in_web: bool,
) -> Writable {
	let role = props.role.as_str();
	let date = !in_web && matches!(role, "datetimearea" | "datefield" | "timefield");
	let page_text = in_web && props.enabled && matches!(role, "textfield" | "textarea");
	if !date && !page_text {
		return Writable::Unmarked;
	}
	match backend.value_settable(handle) {
		Some(true) if date => Writable::Settable,
		Some(false) if page_text => Writable::ReadOnly,
		Some(_) | None => Writable::Unmarked,
	}
}

fn named(props: &AxProps) -> bool {
	[&props.title, &props.value, &props.description]
		.into_iter()
		.flatten()
		.any(|value| !value.trim().is_empty())
}
/// Display and match name for a node. Many toolbar controls — Chrome's
/// Back/Forward/Reload among them — carry no `AXTitle` and name themselves
/// through `AXDescription` alone.
fn label(props: &AxProps) -> Option<&str> {
	labelled(props).map(|(label, _)| label)
}
/// The label and the element field that holds it in full. A name derived
/// from a window control's subrole is a word or two and never cut, so its
/// field never shows in a note.
fn labelled(props: &AxProps) -> Option<(&str, &'static str)> {
	[
		(props.title.as_deref(), "title"),
		(props.description.as_deref(), "description"),
		(props.role_name.as_deref(), "role"),
	]
	.into_iter()
	.filter_map(|(label, field)| Some((label?.trim(), field)))
	.find(|(label, _)| !label.is_empty())
}
fn interactable(props: &AxProps) -> bool {
	!props.actions.is_empty()
		|| matches!(
			props.role.as_str(),
			"button"
				| "checkbox"
				| "radio"
				| "textfield"
				| "textarea"
				| "link"
				| "menuitem"
				| "tab"
				| "slider"
				| "combobox"
				| "popupbutton"
				| "listitem"
				| "outlineitem"
				| "cell"
		)
}
/// Containers that keep their own line even around a single survivor: the role
/// itself tells the model where the child sits (a list, a toolbar, a scroll
/// area).
fn structural(role: &str) -> bool {
	matches!(
		role,
		"window"
			| "webarea"
			| "list"
			| "table"
			| "row"
			| "menu"
			| "menubar"
			| "tabgroup"
			| "toolbar"
			| "scrollarea"
			| "outline"
	)
}

/// Drops unnamed, inactionable nodes that carry nothing, while keeping every
/// survivor below them: a container with no survivors disappears, one wrapping
/// a single survivor (any role outside [`structural`], `group` included) gives
/// way to it, and one grouping several survivors stays. A container's role
/// never decides whether its content is shown; `AXSplitGroup`, which holds the
/// list and detail panes of Reminders, Contacts and Notes, is on no role list.
fn filter_node(mut node: WalkNode, all: bool) -> Option<WalkNode> {
	node.children = node
		.children
		.into_iter()
		.filter_map(|child| filter_node(child, all))
		.collect();
	if all || interactable(&node.props) || named(&node.props) {
		return Some(node);
	}
	match node.children.len() {
		0 => None,
		1 if !structural(&node.props.role) => node.children.pop(),
		_ => Some(node),
	}
}

/// Characters of a label or value a line shows before cutting it.
const SHOWN_CHARS: usize = 200;

/// Writes `text` quoted. Only Quartz offers the full-text recovery note:
/// AT-SPI may already have clipped its value before the formatter sees it.
/// Other platforms keep their existing 80-character preview.
fn push_quoted(line: &mut String, text: &str, reference: &str, accessor: &str) {
	if !cfg!(target_os = "macos") {
		text_preview(line, text);
		return;
	}
	let total = text.chars().count();
	let cut = total.checked_sub(SHOWN_CHARS).and_then(|hidden| {
		let note = format!(
			"… (+{} chars; (await computer.ref(\"{reference}\")).{accessor})",
			grouped(hidden)
		);
		(note.chars().count() < hidden).then_some(note)
	});
	let shown = if cut.is_some() { SHOWN_CHARS } else { total };
	push_quoted_chars(line, text, shown);
	if let Some(note) = cut {
		line.push_str(&note);
	}
}

/// The non-Quartz preview, without claiming the backend can recover a suffix.
fn text_preview(line: &mut String, text: &str) {
	line.push('"');
	let mut chars = text.chars();
	for ch in chars.by_ref().take(80) {
		match ch {
			'\\' => line.push_str("\\\\"),
			'"' => line.push_str("\\\""),
			'\n' => line.push(' '),
			ch => line.push(ch),
		}
	}
	if chars.next().is_some() {
		line.push('…');
	}
	line.push('"');
}

/// Quotes untrusted window metadata without letting it add lines or an
/// unbounded label to an action error. Unlike an element value, it has no
/// accessor to offer for the omitted suffix.
pub(super) fn push_quoted_label(line: &mut String, text: &str) {
	push_quoted_chars(line, text, SHOWN_CHARS);
	if text.chars().nth(SHOWN_CHARS).is_some() {
		line.push('…');
	}
}

pub(super) fn push_quoted_chars(line: &mut String, text: &str, shown: usize) {
	line.push('"');
	for ch in text.chars().take(shown) {
		match ch {
			'"' => line.push_str("\\\""),
			'\\' => line.push_str("\\\\"),
			'\n' => line.push_str("\\n"),
			'\r' => line.push_str("\\r"),
			'\t' => line.push_str("\\t"),
			ch if ch.is_control() => {
				let _ = write!(line, "\\u{:04x}", u32::from(ch));
			},
			ch => line.push(ch),
		}
	}
	line.push('"');
}

/// The longest text a number control takes. Every value it can spell lies
/// inside `f32`'s normal range, below 1e32 and, when nonzero, at least 1e-30
/// (`f32` holds 1.2e-38 to 3.4e38), so a control that keeps a `Float` neither
/// overflows nor underflows on it; and it still spells any `i64` and more
/// significant digits than an `f64` keeps.
#[cfg(any(target_os = "macos", target_os = "windows"))]
const NUMBER_TEXT_MAX: usize = 32;

/// Whether `text` is plain decimal: an optional sign, digits, and optionally a
/// point and digits, at most [`NUMBER_TEXT_MAX`] characters. `Some(true)` when
/// it names a whole number: no fraction, or a fraction of zeros.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(super) fn plain_decimal(text: &str) -> Option<bool> {
	if text.len() > NUMBER_TEXT_MAX {
		return None;
	}
	let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
	let (integer, fraction) = unsigned
		.split_once('.')
		.map_or((unsigned, None), |(integer, fraction)| (integer, Some(fraction)));
	let digits = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
	(digits(integer) && fraction.is_none_or(digits))
		.then(|| fraction.is_none_or(|fraction| fraction.bytes().all(|byte| byte == b'0')))
}

/// Plain decimal `text` reduced to what decides its value: whether it is
/// negative, its integer digits without leading zeros, and its fraction
/// without trailing zeros. Zero is never negative.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(super) fn decimal_value(text: &str) -> (bool, &str, &str) {
	let (negative, unsigned) = match text.strip_prefix('-') {
		Some(unsigned) => (true, unsigned),
		None => (false, text.strip_prefix('+').unwrap_or(text)),
	};
	let (integer, fraction) = unsigned.split_once('.').unwrap_or((unsigned, ""));
	let integer = integer.trim_start_matches('0');
	let fraction = fraction.trim_end_matches('0');
	(negative && !(integer.is_empty() && fraction.is_empty()), integer, fraction)
}

/// Whether a control that reads back `read` holds the number `target`. It
/// may be within a few `f64` ulps of it, for an app's own arithmetic, which
/// never spans two decimals of 15 significant digits, but never a quarter
/// away, so a whole number apart never passes this way; and with no absolute
/// floor, so an unchanged 0 never passes for 5e-8. Or it may be `target`
/// rounded to `f32`, which is what a control keeping its value in a `Float`
/// reads back (0.3 as 0.30000001192092896), where that `f32` still reads as
/// `target`: a clamp or step that lands on a coarser `f32` (100 for
/// 100.000001, 16777216 for 16777217, 0 for 1e-50) does not pass for it.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(super) fn real_reached(target: f64, read: f64) -> bool {
	let rounded = target as f32;
	(read - target).abs() <= (target.abs() * 4.0 * f64::EPSILON).min(0.25)
		|| (read == f64::from(rounded) && rounded.to_string().parse() == Ok(target))
}

/// `14230` as `14,230`.
fn grouped(count: usize) -> String {
	let digits = count.to_string();
	let mut out = String::with_capacity(digits.len() + digits.len() / 3);
	for (index, digit) in digits.chars().enumerate() {
		if index > 0 && (digits.len() - index).is_multiple_of(3) {
			out.push(',');
		}
		out.push(digit);
	}
	out
}

/// Controls whose own action is a press, so a line never lists it.
fn pressable(role: &str) -> bool {
	matches!(
		role,
		"button"
			| "checkbox"
			| "radio"
			| "link"
			| "menuitem"
			| "menubaritem"
			| "menubutton"
			| "popupbutton"
			| "tab"
			| "disclosuretriangle"
	)
}

/// Longest action name, past its `AX` prefix, a line lists; the standard ones
/// run to 17 characters (`ScrollRightByPage`).
const MAX_SHOWN_ACTION: usize = 32;

/// Most actions a line lists: more than an element offers in practice, few
/// enough that no app can make a line arbitrarily long.
const MAX_SHOWN_ACTIONS: usize = 16;

/// The name `perform()` takes for `action`, one macOS action an element
/// lists: lowercased past its `AX` prefix in any case. `None` for an
/// app-defined custom action, which cannot be performed by name, and for a
/// name that is not one ASCII word of at most [`MAX_SHOWN_ACTION`] characters,
/// which an app could otherwise use to write its own lines into the tool's
/// output.
fn performable_name(action: &str) -> Option<String> {
	let name = action
		.get(..2)?
		.eq_ignore_ascii_case("AX")
		.then(|| &action[2..])?;
	(!name.is_empty()
		&& name.len() <= MAX_SHOWN_ACTION
		&& name.bytes().all(|byte| byte.is_ascii_alphanumeric()))
	.then(|| name.to_ascii_lowercase())
}

/// The names `perform()` takes, each once in the element's order.
pub(crate) fn performable_names(actions: &[String]) -> Vec<String> {
	let mut names = Vec::new();
	for name in actions.iter().filter_map(|action| performable_name(action)) {
		if !names.contains(&name) {
			names.push(name);
		}
	}
	names
}

/// What a line lists after `actions=`: the macOS actions an element offers
/// beyond what its role implies. A control's press, a text field's confirm
/// and cancel, and the actions nearly every element has (scroll into view,
/// context menu, raise, page scrolls, hover variants) go unlisted, except on a
/// control without press, which lists all it has. Only names
/// [`performable_name`] keeps are listed. Each name is listed once, and past
/// [`MAX_SHOWN_ACTIONS`] the list ends with how many it left out and the call
/// that lists them all, so no app can make one line arbitrarily long.
fn shown_actions(props: &AxProps, reference: &str) -> Option<String> {
	// Only Quartz accepts names with their AX prefix stripped. AT-SPI action
	// names are provider-defined, even when they happen to start with AX.
	if !cfg!(target_os = "macos") {
		return None;
	}
	let role = props.role.as_str();
	let mut names = performable_names(&props.actions);
	if !pressable(role) || names.iter().any(|name| name == "press") {
		names.retain(|name| {
			let implied = match name.as_str() {
				"press" => pressable(role),
				"confirm" | "cancel" => matches!(role, "textfield" | "textarea" | "combobox"),
				"scrolltovisible" | "showmenu" | "raise" | "showalternateui" | "showdefaultui"
				| "zoomwindow" | "scrollupbypage" | "scrolldownbypage" | "scrollleftbypage"
				| "scrollrightbypage" => true,
				_ => false,
			};
			!implied
		});
	}
	if names.is_empty() {
		return None;
	}
	let hidden = names.len().saturating_sub(MAX_SHOWN_ACTIONS);
	names.truncate(MAX_SHOWN_ACTIONS);
	let mut shown = names.join(",");
	if hidden > 0 {
		let _ = write!(shown, "… (+{hidden} more; (await computer.ref(\"{reference}\")).actions())");
	}
	Some(shown)
}

pub fn node_to_napi(reference: String, props: AxProps) -> AxNode {
	let (x, y, width, height) = props
		.bounds
		.map_or((None, None, None, None), |b| (Some(b.x), Some(b.y), Some(b.width), Some(b.height)));
	AxNode {
		ref_: reference,
		role: props.role,
		native_role: props.native_role,
		title: props.title,
		value: props.value,
		description: props.description,
		enabled: props.enabled,
		focused: props.focused,
		x,
		y,
		width,
		height,
		actions: (!props.actions.is_empty()).then_some(props.actions),
		child_count: props.child_count,
	}
}

/// The exact accessibility root for a read. A minimized root has an identity
/// but no on-screen frame that could authorize pointer or keyboard input.
pub struct WindowRoot {
	pub id:      String,
	pub app:     String,
	pub state:   RootState,
	pub element: AxHandle,
}

pub enum RootState {
	Visible {
		focused: bool,
	},
	#[cfg_attr(
		not(target_os = "macos"),
		allow(dead_code, reason = "only the macOS backend reads minimized windows")
	)]
	Minimized,
}

impl WindowRoot {
	pub(super) fn listed(backend: &mut dyn AxBackend, window: DesktopWindow) -> CoreResult<Self> {
		let element = backend.window_root(&window)?;
		Ok(Self {
			id: window.id,
			app: window.app,
			state: RootState::Visible { focused: window.focused },
			element,
		})
	}
}

fn format_tree(
	node: WalkNode,
	depth: usize,
	window: &WindowRoot,
	focus: &mut AppFocus,
	backend: &mut dyn AxBackend,
	registry: &mut AxRegistry,
	target: &str,
	generation: u64,
	identities: &ReadIdentities,
	text: &mut String,
	nodes: &mut u32,
) {
	// The root's own AXFocused only reflects app-local focus; report the global
	// roster flag instead.
	let (app, focused) = if depth == 0 {
		(Some(window.app.as_str()), matches!(window.state, RootState::Visible { focused: true }))
	} else {
		(
			None,
			!matches!(window.state, RootState::Minimized)
				&& focus.holds(backend, &node.handle, &node.props),
		)
	};
	let reference =
		identities.register(backend, registry, target, generation, node.handle, &node.props);
	if !text.is_empty() {
		text.push('\n');
	}
	text.push_str(&"  ".repeat(depth));
	write_line(text, &node.props, &reference, app, focused, node.writable);
	if depth == 0 && matches!(window.state, RootState::Minimized) {
		text.push_str(" (minimized)");
	}
	*nodes += 1;
	for child in node.children {
		format_tree(
			child,
			depth + 1,
			window,
			focus,
			backend,
			registry,
			target,
			generation,
			identities,
			text,
			nodes,
		);
	}
}

/// One element's line as `ax()` prints it, without its indent.
fn write_line(
	text: &mut String,
	props: &AxProps,
	reference: &str,
	app: Option<&str>,
	focused: bool,
	writable: Writable,
) {
	text.push_str("- ");
	text.push_str(&props.role);
	if let Some((label, field)) = labelled(props) {
		text.push(' ');
		push_quoted(text, label, reference, field);
	}
	let _ = write!(text, " [ref={reference}]");
	if let Some(app) = app {
		let _ = write!(text, " app={app}");
	}
	if let Some(value) = props.value.as_deref().filter(|value| !value.is_empty()) {
		text.push_str(": ");
		push_quoted(text, value, reference, "value()");
	}
	// A link's text rarely says where it goes, and a web area's never does.
	if let Some(url) = props.url.as_deref() {
		text.push_str(" url=");
		push_quoted_label(text, url);
	}
	if !props.enabled {
		text.push_str(" (disabled)");
	}
	match writable {
		Writable::Unmarked => {},
		Writable::Settable => text.push_str(" (settable)"),
		Writable::ReadOnly => text.push_str(" (readonly)"),
	}
	if props.selected == Some(true) {
		text.push_str(" (selected)");
	}
	if focused {
		text.push_str(" (focused)");
	}
	if let Some(actions) = shown_actions(props, reference) {
		let _ = write!(text, " actions={actions}");
	}
}

/// `handle`'s line as `ax()` prints it, registered under `target` so its ref
/// resolves.
pub fn element_line(
	backend: &mut dyn AxBackend,
	registry: &mut AxRegistry,
	target: &str,
	handle: AxHandle,
) -> CoreResult<String> {
	let props = backend.props(&handle)?;
	let generation = registry.current_generation(target);
	let reference =
		registry.register(backend, target, generation, handle, &props, Uniqueness::Unknown);
	let mut line = String::new();
	// The element is its application's focused one, so its own flag holds;
	// the walk-only `(settable)` and `(readonly)` states are not read.
	write_line(&mut line, &props, &reference, None, props.focused, Writable::Unmarked);
	Ok(line)
}

pub(super) fn snapshot(
	backend: &mut dyn AxBackend,
	registry: &mut AxRegistry,
	window: &WindowRoot,
	options: &AxSnapshotOptions,
) -> CoreResult<AxSnapshot> {
	let target = &window.id;
	let generation = registry.begin_read(window, true);
	let root = &window.element;
	let mut state = WalkState::new(
		options.max_nodes.unwrap_or(800).max(1),
		options.max_depth.unwrap_or(FIND_MAX_DEPTH),
		WalkBounds::Skip,
	)
	.with(WalkExtras::Lines);
	let tree = walk_raw(backend, root.clone(), 0, false, &mut state)?;
	if tree.is_some() {
		registry.finish_visible_read(window);
	}
	let identities = ReadIdentities::new(root, tree.as_ref(), &state);
	let root = tree.and_then(|node| filter_node(node, options.all.unwrap_or(false)));
	let mut text = String::new();
	let mut node_count = 0;
	if let Some(root) = root {
		format_tree(
			root,
			0,
			window,
			&mut AppFocus::default(),
			backend,
			registry,
			target,
			generation,
			&identities,
			&mut text,
			&mut node_count,
		);
	}
	registry.end_snapshot(target, generation);
	registry.remember_root(window);
	if state.truncated {
		if !text.is_empty() {
			text.push('\n');
		}
		let _ = write!(text, "… truncated ({} nodes)", state.visited);
		if state.unread == UNKNOWN_UNREAD_CHILDREN {
			text.push_str("; some children not read");
		} else if state.unread > 0 {
			let _ = write!(text, "; {} children not read", state.unread);
		}
	}
	if state.skipped > 0 {
		if !text.is_empty() {
			text.push('\n');
		}
		let _ = write!(text, "… skipped {} unreadable nodes", state.skipped);
	}
	Ok(AxSnapshot { text, node_count, truncated: state.truncated, covered: false })
}

/// Collect structured rows during the opt-in read, directly from native props
/// and registered handles. Ordinary snapshots do not build or retain these.
pub(super) fn structural_read(
	backend: &mut dyn AxBackend,
	registry: &mut AxRegistry,
	window: &WindowRoot,
	options: &AxSnapshotOptions,
) -> CoreResult<(Vec<super::ax_delta::AxDeltaNode>, bool)> {
	use super::ax_delta::AxDeltaNode;

	let max_nodes = options.max_nodes.unwrap_or(800).max(1);
	let max_depth = options.max_depth.unwrap_or(FIND_MAX_DEPTH);
	if max_nodes > FIND_MAX_NODES || max_depth > FIND_MAX_DEPTH {
		return Err(DesktopError::invalid_target(format!(
			"structural AX reads support at most {FIND_MAX_NODES} nodes and {FIND_MAX_DEPTH} levels"
		)));
	}
	let mut state = WalkState::new(max_nodes, max_depth, WalkBounds::Skip).with(WalkExtras::Actions);
	#[cfg(target_os = "windows")]
	let condition = if matches!(window.element, AxHandle::Uia(_, _)) {
		Some(
			uiautomation::UIAutomation::new_direct()
				.and_then(|a| a.create_true_condition())
				.map_err(|e| DesktopError::ax_failed(format!("UIA child condition: {e}")))?,
		)
	} else {
		None
	};
	let tree = walk_raw_with(
		backend,
		window.element.clone(),
		0,
		false,
		&mut state,
		&mut |backend, handle, bounds, limit| {
			#[cfg(target_os = "windows")]
			if let (AxHandle::Uia(element, _), Some(condition)) = (handle, &condition) {
				// UITreeWalker::get_children silently treats failed sibling
				// calls as the end. FindAll distinguishes an empty result from
				// an enumeration failure; only the former can prove removal.
				use uiautomation::types::TreeScope;
				let children = element
					.find_all(TreeScope::Children, condition)
					.map_err(|e| DesktopError::ax_failed(format!("UIA children: {e}")))?;
				let mut props = backend.props(handle)?;
				props.child_count = u32::try_from(children.len()).unwrap_or(u32::MAX);
				props.unread_children = props.child_count.saturating_sub(limit);
				return Ok((
					props,
					children
						.into_iter()
						.take(limit as usize)
						.map(super::win32::ax::uia_handle)
						.collect(),
				));
			}
			backend.walk_node(handle, bounds, limit)
		},
	)?;
	let complete = !state.truncated && state.skipped == 0 && !state.partial;
	let identities = ReadIdentities::new(&window.element, tree.as_ref(), &state);
	let root = if options.all.unwrap_or(true) {
		tree
	} else {
		tree.and_then(|node| filter_node(node, false))
	};
	let generation = registry.begin_read(window, true);
	let mut nodes = Vec::<AxDeltaNode>::new();
	let mut focus = AppFocus::default();
	let mut stack = root
		.into_iter()
		.map(|node| (node, None, 0))
		.collect::<Vec<_>>();
	while let Some((node, parent, index)) = stack.pop() {
		control::check()?;
		if !node.handle.identified() {
			return Err(DesktopError::unsupported(
				"structural AX diff requires stable native element identities; use ax() for this \
				 window",
			));
		}
		let focused = if parent.is_none() {
			matches!(window.state, RootState::Visible { focused: true })
		} else {
			focus.holds(backend, &node.handle, &node.props)
		};
		#[cfg(any(not(target_os = "windows"), test))]
		let selected = node.props.selected;
		#[cfg(target_os = "windows")]
		let selected = match &node.handle {
			AxHandle::Uia(el, _) => el
				.get_pattern::<uiautomation::patterns::UISelectionItemPattern>()
				.and_then(|pattern| pattern.is_selected())
				.ok(),
			#[cfg(test)]
			_ => selected,
		};
		let reference =
			identities.register(backend, registry, &window.id, generation, node.handle, &node.props);
		let at = nodes.len();
		let parent_ref = parent.map(|p: usize| nodes[p].ref_.clone());
		let mut props = node.props;
		// Action order depends on the provider, not the available operations.
		props.actions.sort_unstable();
		props.actions.dedup();
		nodes.push(AxDeltaNode {
			ref_: reference,
			parent_ref,
			index,
			role: props.role,
			native_role: props.native_role,
			title: props.title,
			description: props.description,
			value: props.value,
			url: props.url,
			selected,
			enabled: props.enabled,
			focused,
			actions: props.actions,
			child_count: props.child_count,
		});
		stack.extend(
			node
				.children
				.into_iter()
				.enumerate()
				.rev()
				.map(|(index, child)| (child, Some(at), index as u32)),
		);
	}
	if complete {
		registry.end_snapshot(&window.id, generation);
	}
	if !nodes.is_empty() {
		registry.finish_visible_read(window);
	}
	registry.remember_root(window);
	Ok((nodes, complete))
}

/// How many elements `find()` reads; bounds its work.
const FIND_MAX_NODES: u32 = 5_000;
/// How many levels below the window `find()` reads, and the default for
/// snapshots and deltas. Electron can nest content behind dozens of groups.
const FIND_MAX_DEPTH: u32 = 64;

/// Accepts printed substrings, compact printed substrings, exact compact native
/// roles and aliases. Empty compact queries cannot add matches: separator-only
/// queries must stay empty.
fn matches_role(props: &AxProps, query: &str, compact: &str) -> bool {
	let printed = props.role.to_lowercase();
	printed.contains(query)
		|| (!compact.is_empty()
			&& ((compact.len() != query.len() && printed.contains(compact))
				|| props
					.native_role
					.chars()
					.filter(|c| !matches!(c, ' ' | '_' | '-'))
					.flat_map(char::to_lowercase)
					.eq(compact.chars())
				|| ROLE_ALIASES
					.iter()
					.any(|&(alias, role)| compact == alias && printed == role)))
}

pub(super) fn query(
	backend: &mut dyn AxBackend,
	registry: &mut AxRegistry,
	window: &WindowRoot,
	query: &AxQuery,
) -> CoreResult<AxFindResult> {
	let target = &window.id;
	let generation = registry.begin_read(window, false);
	let root = &window.element;
	let mut state = WalkState::new(FIND_MAX_NODES, FIND_MAX_DEPTH, WalkBounds::Read);
	let tree = walk_raw(backend, root.clone(), 0, false, &mut state)?;
	let unread = state.unread.saturating_add(state.skipped - state.vanished);
	let mut found = AxFindResult {
		nodes: Vec::new(),
		complete: !state.truncated && unread == 0 && !state.partial,
		visited: state.visited,
		truncated: state.truncated,
		unread,
	};
	let Some(tree) = tree else {
		return Ok(found);
	};
	registry.finish_visible_read(window);
	let identities = ReadIdentities::new(root, Some(&tree), &state);
	let role = query.role.as_deref().map(str::to_lowercase);
	let compact_role = role
		.as_deref()
		.map(|role| role.replace([' ', '_', '-'], ""));
	let title = query.title.as_deref().map(str::to_lowercase);
	let value = query.value.as_deref().map(str::to_lowercase);
	let limit = query.limit.unwrap_or(100).min(5_000) as usize;
	let mut matched = Vec::new();
	let mut stack = vec![tree];
	while let Some(node) = stack.pop() {
		stack.extend(node.children.into_iter().rev());
		let contains = |actual: Option<&str>, expected: Option<&String>| {
			expected
				.is_none_or(|needle| actual.is_some_and(|text| text.to_lowercase().contains(needle)))
		};
		if role.as_deref().is_none_or(|role| {
			matches_role(&node.props, role, compact_role.as_deref().unwrap_or(role))
		}) && contains(label(&node.props), title.as_ref())
			&& contains(node.props.value.as_deref(), value.as_ref())
		{
			matched.push((node.handle, node.props));
			if matched.len() >= limit {
				break;
			}
		}
	}
	// As in a walk, a match's actions are read after those of the matches
	// inside it, which the app may replace in answering.
	for (handle, props) in matched.iter_mut().rev() {
		control::check()?;
		backend.read_actions(handle, props)?;
	}
	let mut focus = AppFocus::default();
	let mut result = Vec::with_capacity(matched.len());
	for (handle, mut props) in matched {
		props.focused =
			!matches!(window.state, RootState::Minimized) && focus.holds(backend, &handle, &props);
		let reference = identities.register(backend, registry, target, generation, handle, &props);
		result.push(node_to_napi(reference, props));
	}
	registry.remember_root(window);
	found.nodes = result;
	Ok(found)
}

pub fn register_node(
	backend: &mut dyn AxBackend,
	registry: &mut AxRegistry,
	target: &str,
	handle: AxHandle,
	focus: &mut AppFocus,
) -> CoreResult<AxNode> {
	let props = node_props(backend, &handle, focus)?;
	let generation = registry.current_generation(target);
	let reference =
		registry.register(backend, target, generation, handle, &props, Uniqueness::Unknown);
	Ok(node_to_napi(reference, props))
}

/// The application's focused element for one request: read once, and only
/// once an element reports itself focused, so reads of unfocused elements
/// cost no round trip to the app.
#[derive(Default)]
pub struct AppFocus {
	read:  bool,
	focus: Option<AxHandle>,
}

impl AppFocus {
	/// Whether the element `handle` read as `props` holds focus: it reports
	/// itself focused and, where the backend reports the application's
	/// focused element, it is that element. A focused table reports every
	/// cell focused.
	fn holds(&mut self, backend: &mut dyn AxBackend, handle: &AxHandle, props: &AxProps) -> bool {
		if !props.focused {
			return false;
		}
		if !self.read {
			self.focus = backend.focused_within(handle);
			self.read = true;
		}
		self.focus.as_ref().is_none_or(|focus| focus == handle)
	}
}

/// An element's props, `focused` only on the application's focused element.
pub fn node_props(
	backend: &mut dyn AxBackend,
	handle: &AxHandle,
	focus: &mut AppFocus,
) -> CoreResult<AxProps> {
	let mut props = backend.props(handle)?;
	props.focused = focus.holds(backend, handle, &props);
	Ok(props)
}

pub fn element_at_node(
	backend: &mut dyn AxBackend,
	registry: &mut AxRegistry,
	target: &str,
	x: f64,
	y: f64,
) -> CoreResult<Option<AxNode>> {
	let Some(handle) = backend.element_at(x, y)? else {
		return Ok(None);
	};
	register_node(backend, registry, target, handle, &mut AppFocus::default()).map(Some)
}

/// What one tree walk can say about whether each identity is unique in its
/// window.
struct ReadIdentities {
	/// The identities more than one element of the walk shares.
	shared: HashSet<u64>,
	/// The walk, when it read the whole window.
	whole:  Option<WholeWalk>,
	/// Where each element of a row no other row matched sits in it, when the
	/// walk read the whole window.
	rows:   HashMap<AxHandle, RowProof>,
}

impl ReadIdentities {
	fn new(root: &AxHandle, tree: Option<&WalkNode>, state: &WalkState) -> Self {
		let mut seen = HashSet::new();
		let mut shared = HashSet::new();
		let mut stack: Vec<_> = tree.into_iter().collect();
		while let Some(node) = stack.pop() {
			stack.extend(&node.children);
			if let Some(identity) = node.props.identity
				&& !seen.insert(identity)
			{
				shared.insert(identity);
			}
		}
		let whole = state.whole(root);
		let rows = match (tree, &whole) {
			(Some(tree), Some(walk)) => row_places(tree, walk),
			_ => HashMap::new(),
		};
		Self { shared, whole, rows }
	}

	/// A twin anywhere in the walk rules naming out, but only a walk of the
	/// whole window can rule it in.
	fn of(&self, props: &AxProps) -> Uniqueness<'_> {
		match (props.identity, &self.whole) {
			(Some(identity), _) if self.shared.contains(&identity) => Uniqueness::Shared,
			(Some(_), Some(walk)) => Uniqueness::Proven(walk),
			_ => Uniqueness::Unknown,
		}
	}

	/// Registers `handle`'s element as `register` does, then records where it
	/// sits in its row when the walk read the whole window: a partial walk
	/// leaves an earlier decision standing.
	fn register(
		&self,
		backend: &mut dyn AxBackend,
		registry: &mut AxRegistry,
		target: &str,
		generation: u64,
		handle: AxHandle,
		props: &AxProps,
	) -> String {
		let row = self.rows.get(&handle).cloned();
		let reference = registry.register(backend, target, generation, handle, props, self.of(props));
		if self.whole.is_some() {
			registry.set_row(&reference, row);
		}
		reference
	}
}

/// Role of a table or outline row, after normalization.
const ROW: &str = "row";

/// A row's elements, each as its depth below the row and its identity, in
/// walk order, hashed: two rows match when they hold the same elements in
/// the same places. `None` when an element of the row has no identity.
fn row_print(row: &WalkNode) -> Option<u64> {
	fn add(node: &WalkNode, depth: u32, hasher: &mut DefaultHasher) -> Option<()> {
		depth.hash(hasher);
		node.props.identity?.hash(hasher);
		for child in &node.children {
			add(child, depth + 1, hasher)?;
		}
		Some(())
	}
	let mut hasher = DefaultHasher::new();
	add(row, 0, &mut hasher)?;
	Some(hasher.finish())
}

/// Every row of `tree`, outer before inner, with its [`row_print`].
fn rows_of(tree: &WalkNode) -> Vec<(&WalkNode, Option<u64>)> {
	let mut rows = Vec::new();
	let mut stack = vec![tree];
	while let Some(node) = stack.pop() {
		if node.props.role == ROW {
			rows.push((node, row_print(node)));
		}
		stack.extend(node.children.iter().rev());
	}
	rows
}

/// What a row reads, label and value of each element in order, as an error
/// quotes it: its first [`ROW_FIELDS`] fields.
fn row_reading(row: &WalkNode) -> String {
	let mut text = String::new();
	let mut stack = vec![row];
	let mut fields = 0;
	while let Some(node) = stack.pop() {
		stack.extend(node.children.iter().rev());
		for field in [label(&node.props), node.props.value.as_deref()]
			.into_iter()
			.flatten()
			.filter(|field| !field.is_empty())
		{
			if fields == ROW_FIELDS {
				text.push_str(", …");
				return text;
			}
			if fields > 0 {
				text.push_str(", ");
			}
			push_quoted_label(&mut text, field);
			fields += 1;
		}
	}
	text
}

/// How many fields of a row an error quotes.
const ROW_FIELDS: usize = 16;

/// Where each element of a row of `tree` that no other row matches sits in
/// it. An element of a row inside a row is placed in the inner one.
fn row_places(tree: &WalkNode, walk: &WholeWalk) -> HashMap<AxHandle, RowProof> {
	fn place(
		node: &WalkNode,
		path: &mut Vec<usize>,
		row: &(u64, Arc<str>),
		walk: &WholeWalk,
		places: &mut HashMap<AxHandle, RowProof>,
	) {
		// A row's elements all have an identity, or it has no print.
		if let Some(identity) = node.props.identity {
			places.insert(node.handle.clone(), RowProof {
				print: row.0,
				path: path.clone(),
				identity,
				walk: walk.clone(),
				text: row.1.clone(),
			});
		}
		for (index, child) in node.children.iter().enumerate() {
			path.push(index);
			place(child, path, row, walk, places);
			path.pop();
		}
	}
	let rows = rows_of(tree);
	let mut counts: HashMap<u64, u32> = HashMap::new();
	for print in rows.iter().filter_map(|(_, print)| *print) {
		*counts.entry(print).or_default() += 1;
	}
	let mut places = HashMap::new();
	for (row, print) in rows {
		if let Some(print) = print.filter(|print| counts[print] == 1) {
			let text = row_reading(row).into();
			place(row, &mut Vec::new(), &(print, text), walk, &mut places);
		}
	}
	places
}

/// A read of the whole window, from the root a ref's walk was taken from.
pub struct WindowRead {
	root: AxHandle,
	tree: Option<WalkNode>,
	walk: WholeWalk,
}

/// Reads the whole of `window`, as far as `bounds` did and at least as far as
/// `find()` does. `None` when the window id now names another window than
/// `bounds` read, or this walk could not read the whole window; it stops with
/// `Cancelled` once the current operation is cancelled.
fn read_whole(
	backend: &mut dyn AxBackend,
	window: &DesktopWindow,
	bounds: &WholeWalk,
) -> CoreResult<Option<WindowRead>> {
	// Finding a sheet's, popover's or menu's root walks the app's tree too.
	control::check()?;
	let root = backend.window_root(window)?;
	// The window id may now name another window, of this app or another.
	if root != bounds.root {
		return Ok(None);
	}
	let mut state = WalkState::new(
		bounds.max_nodes.max(FIND_MAX_NODES),
		bounds.max_depth.max(FIND_MAX_DEPTH),
		WalkBounds::Skip,
	);
	let tree = walk_raw(backend, root.clone(), 0, false, &mut state)?;
	// A copy in a part the walk could not read would make a match ambiguous.
	Ok(state
		.whole(&root)
		.map(|walk| WindowRead { root, tree, walk }))
}

/// Points `reference` at the element in its place in the one row of
/// `window` that reads, element for element, as the ref's row did when read,
/// once the app has rebuilt that row from new elements: Activity Monitor
/// does so with its process table every few seconds. Nothing follows when
/// the ref was not read in a row no other row of a walk of the whole window
/// matched, the window id now names another window, this walk could not
/// read the whole window, or no row or several rows read that way now: a
/// row whose elements changed may be another one. Then the read of the
/// window, when there was one, is returned for [`refind_in`]; `Ok(None)`
/// otherwise, and once the ref followed its row.
/// The walk reads as far as the one that placed the ref did, and at least as
/// far as `find()` does; it stops with `Cancelled` once the current
/// operation is cancelled.
pub fn follow_row(
	backend: &mut dyn AxBackend,
	registry: &mut AxRegistry,
	window: &DesktopWindow,
	reference: &str,
) -> CoreResult<Option<WindowRead>> {
	let Some(row) = registry.entry(reference)?.row.clone() else {
		return Ok(None);
	};
	let Some(read) = read_whole(backend, window, &row.walk)? else {
		return Ok(None);
	};
	let Some(tree) = &read.tree else {
		return Ok(Some(read));
	};
	let rows = rows_of(tree);
	let mut same = rows.iter().filter(|(_, print)| *print == Some(row.print));
	let (Some((copy, _)), None) = (same.next(), same.next()) else {
		return Ok(Some(read));
	};
	let Some(element) = row
		.path
		.iter()
		.try_fold(*copy, |node, &index| node.children.get(index))
		.filter(|element| element.props.identity == Some(row.identity))
	else {
		return Ok(Some(read));
	};
	let handle = element.handle.clone();
	registry.repoint(reference, handle, RowProof { walk: read.walk, ..row });
	Ok(None)
}

/// The one element of `window` with the identity `reference` was read with,
/// registered under the ref's target, for a `StaleRef` to name once the app
/// has destroyed the ref's element, as apps do when they rebuild a row or a
/// control in place. The ref itself keeps naming the destroyed element: equal
/// fields do not prove the match is the same control. For a ref read in a
/// row, the match's row is recorded too, so the error can quote what it
/// reads now. `None` when the ref's identity was not unique in a walk of the
/// whole window, the window id now names another window, this walk could not
/// read the whole window, zero or several elements match, or the registry
/// cap evicted the match as it was registered. The walk reads as far as the
/// one that proved the identity did, and at least as far as `find()` does;
/// it stops with `Cancelled` once the current operation is cancelled.
#[cfg(test)]
pub fn refind(
	backend: &mut dyn AxBackend,
	registry: &mut AxRegistry,
	window: &DesktopWindow,
	reference: &str,
) -> CoreResult<Option<String>> {
	refind_in(backend, registry, window, reference, None)
}

/// [`refind`], searching `read` instead of walking the window again when it
/// read the whole window from the root the ref's identity was proved in, as
/// a [`follow_row`] that found no row to follow did moments before.
pub fn refind_in(
	backend: &mut dyn AxBackend,
	registry: &mut AxRegistry,
	window: &DesktopWindow,
	reference: &str,
	read: Option<WindowRead>,
) -> CoreResult<Option<String>> {
	let entry = registry.entry(reference)?;
	let (Some(proof), target) = (entry.proof.clone(), entry.target_key.clone()) else {
		return Ok(None);
	};
	let in_row = entry.row.is_some();
	let read = match read.filter(|read| read.root == proof.walk.root) {
		Some(read) => read,
		None => match read_whole(backend, window, &proof.walk)? {
			Some(read) => read,
			None => return Ok(None),
		},
	};
	let WindowRead { tree, walk, .. } = read;
	let mut rows = match &tree {
		Some(tree) if in_row => row_places(tree, &walk),
		_ => HashMap::new(),
	};
	let mut matches = Vec::new();
	let mut stack: Vec<_> = tree.into_iter().collect();
	while let Some(node) = stack.pop() {
		stack.extend(node.children);
		if node.props.identity == Some(proof.identity) {
			matches.push((node.handle, node.props));
		}
	}
	let Ok([(handle, props)]) = <[_; 1]>::try_from(matches) else {
		return Ok(None);
	};
	let row = rows.remove(&handle);
	let generation = registry.current_generation(&target);
	let found =
		registry.register(backend, &target, generation, handle, &props, Uniqueness::Proven(&walk));
	registry.set_row(&found, row);
	// At the registry cap, registering it can evict its own generation: name
	// no ref that already expired.
	Ok(registry.resolve(&found).is_ok().then_some(found))
}

/// The one element of `window`, other than the one `reference` names, that
/// reads with the role and label the ref was read with, registered under the
/// ref's target: where the control went once the app handed the ref's
/// element to another control ([`require_read_as`]), as Contacts' "City"
/// field does when typing the street adds a button to its row. Unlike
/// [`refind`] it needs no proof, so a copy in a part of the window this walk
/// could not read stays unseen; the error says it is what this read found.
/// `None` when zero or several elements match. The walk reads as far as
/// `find()` does and stops with `Cancelled` once the operation is cancelled.
pub fn find_read_as(
	backend: &mut dyn AxBackend,
	registry: &mut AxRegistry,
	window: &DesktopWindow,
	reference: &str,
) -> CoreResult<Option<String>> {
	let entry = registry.entry(reference)?;
	let (read_as, handle, target) =
		(entry.fingerprint, entry.handle.clone(), entry.target_key.clone());
	control::check()?;
	let root = backend.window_root(window)?;
	let mut state = WalkState::new(FIND_MAX_NODES, FIND_MAX_DEPTH, WalkBounds::Skip);
	let tree = walk_raw(backend, root, 0, false, &mut state)?;
	let mut matches = Vec::new();
	let mut stack: Vec<_> = tree.into_iter().collect();
	while let Some(node) = stack.pop() {
		stack.extend(node.children);
		// Identity-only failures do not hide a definite role/label match.
		if node.handle != handle && node.props.label_complete && fingerprint(&node.props) == read_as {
			matches.push((node.handle, node.props));
		}
	}
	let Ok([(found, props)]) = <[_; 1]>::try_from(matches) else {
		return Ok(None);
	};
	let generation = registry.current_generation(&target);
	let found = registry.register(backend, &target, generation, found, &props, Uniqueness::Unknown);
	Ok(registry.resolve(&found).is_ok().then_some(found))
}

/// An [`AxProps::identity`] hashed from `fields`, as a backend hashes its own.
#[cfg(test)]
pub(crate) fn test_identity(fields: impl Hash) -> u64 {
	let mut hasher = DefaultHasher::new();
	fields.hash(&mut hasher);
	hasher.finish()
}

pub fn ax_press(backend: &mut dyn AxBackend, handle: &AxHandle) -> CoreResult<()> {
	backend.perform(handle, "press")
}

/// Exact equality or a same-length mask is the verdict: a rewritten value has
/// not been shown to hold what was sent (Contacts regroups a phone number in
/// the field and stores none of it). The error never quotes the written text,
/// which the caller already has and which may be a password the field's role
/// does not reveal; it counts its characters and names what the field reads so
/// the next step needs no extra read, with the written text replaced wherever
/// the read-back repeats it (a field that appends to a password still holds the
/// password). What a secure field reads, or a field that reads back as mask
/// characters (Qt password fields on macOS report a plain text field), is
/// described, never quoted.
pub(crate) fn text_readback(
	sent: &str,
	expected: &str,
	actual: Option<&str>,
	secure: bool,
) -> CoreResult<()> {
	const SHOWN: usize = 200;
	if actual == Some(expected) {
		return Ok(());
	}
	if actual.is_some_and(|actual| masks(actual, expected)) {
		return Ok(());
	}
	let count = |text: &str| match text.chars().count() {
		1 => "1 character".to_owned(),
		count => format!("{count} characters"),
	};
	let whole = if sent == expected {
		String::new()
	} else {
		format!(" into a value that should now be {}", count(expected))
	};
	let reads = match actual {
		None if secure => "the secure text field's value could not be confirmed".to_owned(),
		None => "the field's value could not be read back".to_owned(),
		Some(actual) => {
			let reads = match actual {
				"" => "the field now reads empty".to_owned(),
				actual if masked(actual) => {
					format!("the field now reads as a mask of {}", count(actual))
				},
				_ if secure => "the secure text field's value is not shown".to_owned(),
				actual => {
					let shown = if sent.is_empty() {
						actual.to_owned()
					} else {
						actual.replace(sent, WRITTEN)
					};
					format!("the field now reads {:?}", truncate_chars(shown, SHOWN))
				},
			};
			format!("{reads}. The app may have reformatted it or not taken it")
		},
	};
	Err(DesktopError::ax_failed(format!(
		"wrote {}{whole}, but {reads}; inspect the target before writing again",
		count(sent),
	)))
}

/// What a read-back shows in place of the written text.
const WRITTEN: &str = "<the written text>";

/// Whether `actual` is one repeated mask character: one of GTK's, or the `*`
/// toolkits fall back on.
pub(crate) fn masked(actual: &str) -> bool {
	let mut chars = actual.chars();
	chars.next().is_some_and(|first| {
		['●', '•', '✱', '✺', '*'].contains(&first) && chars.all(|char| char == first)
	})
}

/// Whether `actual` masks `value`: one mask character per character or UTF-16
/// unit.
pub(crate) fn masks(actual: &str, value: &str) -> bool {
	let shown = actual.chars().count();
	masked(actual) && (shown == value.chars().count() || shown == value.encode_utf16().count())
}

/// `value` cut to `max` characters, the last one an ellipsis when cut.
pub(crate) fn truncate_chars(value: String, max: usize) -> String {
	if value.chars().count() <= max {
		return value;
	}
	let mut result: String = value.chars().take(max.saturating_sub(1)).collect();
	result.push('…');
	result
}

/// A number as `Display` writes it, or in scientific notation where that would
/// run past 24 characters (`f64::MAX` has 309 digits), the longest an `f64`
/// takes in scientific notation: an extreme value an app publishes stays short.
#[cfg(any(target_os = "macos", target_os = "linux"))]
pub(crate) fn bounded_number<T: std::fmt::Display + std::fmt::LowerExp>(value: T) -> String {
	let text = value.to_string();
	if text.len() <= 24 {
		text
	} else {
		format!("{value:e}")
	}
}

/// Query aliases extend the vocabulary without changing printed roles or their
/// substring matches.
const ROLE_ALIASES: &[(&str, &str)] = &[("radiobutton", "radio")];

/// Maps a raw `AX*` macOS accessibility role onto the cross-platform role
/// vocabulary. Compiled only where it has a caller (macOS backend + tests).
#[cfg(any(target_os = "macos", test))]
pub fn normalize_role_macos(native: &str) -> String {
	match native {
		"AXTextArea" => "textarea",
		"AXTextField" => "textfield",
		"AXPopUpButton" => "popupbutton",
		"AXRadioButton" => "radio",
		"AXCheckBox" => "checkbox",
		"AXStaticText" => "statictext",
		"AXScrollArea" => "scrollarea",
		"AXTabGroup" => "tabgroup",
		"AXWebArea" => "webarea",
		"AXRow" => "row",
		"AXCell" => "cell",
		"AXOutline" => "outline",
		_ => native.strip_prefix("AX").unwrap_or(native),
	}
	.to_ascii_lowercase()
}
#[cfg(any(target_os = "windows", test))]
pub fn normalize_role_uia(native: &str) -> String {
	match native {
		"Edit" => "textfield",
		"Document" => "textarea",
		"Text" => "statictext",
		"Hyperlink" => "link",
		"Pane" => "group",
		"TabItem" => "tab",
		"Tab" => "tabgroup",
		"DataItem" => "listitem",
		"DataGrid" => "table",
		"SplitButton" => "popupbutton",
		other => return other.to_ascii_lowercase(),
	}
	.to_string()
}
#[cfg(any(target_os = "linux", test))]
pub fn normalize_role_atspi(native: &str, multiline: bool) -> String {
	match native.to_ascii_lowercase().as_str() {
		"push button" | "toggle button" => "button".into(),
		"entry" | "text" if multiline => "textarea".into(),
		"entry" | "text" => "textfield".into(),
		"label" => "statictext".into(),
		"page tab" => "tab".into(),
		"page tab list" => "tabgroup".into(),
		"table cell" => "cell".into(),
		"tree" => "outline".into(),
		"tree item" => "outlineitem".into(),
		"frame" | "dialog" => "window".into(),
		other => other.replace(' ', ""),
	}
}

/// Refuses input to an iPhone Mirroring window that shows a connection screen
/// ("Connection Paused", "iPhone in Use") instead of the phone: a picture of
/// the phone with static text beside it. Reads at most three levels and 64
/// nodes of the window, never the phone's content; a window it cannot read
/// takes the input as before.
#[cfg(any(target_os = "macos", test))]
pub(super) fn require_phone_screen(
	backend: &mut dyn AxBackend,
	window: &DesktopWindow,
) -> CoreResult<()> {
	match connection_screen(backend, window) {
		Ok(None) => Ok(()),
		Ok(Some((text, buttons))) => {
			let mut message = format!(
				"window {} of {} is not showing the phone; no input was sent; connection state: \
				 {text:?}",
				window.id, window.app,
			);
			if !buttons.is_empty() {
				let _ = write!(
					message,
					"; buttons: {}, pressed with press() on their element. Connecting needs the phone \
					 locked and plays the phone's audio on this Mac, so do not press one while the \
					 user is using the phone",
					buttons.join(", "),
				);
			}
			Err(DesktopError::input_failed(message))
		},
		Err(error) if error.code == ErrorCode::Cancelled => Err(error),
		Err(_) => Ok(()),
	}
}

/// The connection screen's text and titled buttons: the children of one
/// element that holds an image and non-empty static text.
#[cfg(any(target_os = "macos", test))]
pub(super) fn connection_screen(
	backend: &mut dyn AxBackend,
	window: &DesktopWindow,
) -> CoreResult<Option<(String, Vec<String>)>> {
	let root = backend.window_root(window)?;
	// (role, label, parent) per node read; parent indexes this list, the root
	// is `None`.
	let mut nodes: Vec<(String, String, Option<usize>)> = Vec::new();
	let mut pending: Vec<_> = backend
		.children(&root)?
		.into_iter()
		.rev()
		.map(|h| (h, 1, None))
		.collect();
	while nodes.len() < 64 {
		let Some((handle, depth, parent)) = pending.pop() else {
			break;
		};
		let (props, children) = backend.walk_node(&handle, WalkBounds::Skip, 64)?;
		let label = props
			.value
			.or(props.title)
			.or(props.description)
			.unwrap_or_default()
			.split_whitespace()
			.collect::<Vec<_>>()
			.join(" ");
		let index = nodes.len();
		nodes.push((props.role, label, parent));
		if depth < 3 {
			pending.extend(
				children
					.into_iter()
					.rev()
					.map(|h| (h, depth + 1, Some(index))),
			);
		}
	}
	let labels = |parent: Option<usize>, role: &str| -> Vec<String> {
		nodes
			.iter()
			.filter(|(r, label, p)| *p == parent && r == role && !label.is_empty())
			.map(|(_, label, _)| label.clone())
			.collect()
	};
	let mut parents: Vec<Option<usize>> = Vec::new();
	for (_, _, parent) in &nodes {
		if !parents.contains(parent) {
			parents.push(*parent);
		}
	}
	for parent in parents {
		let text = labels(parent, "statictext");
		let pictured = nodes
			.iter()
			.any(|(role, _, p)| *p == parent && role == "image");
		if pictured && !text.is_empty() {
			let text = text.join(" ");
			let mut shown: String = text.chars().take(512).collect();
			if text.chars().count() > 512 {
				shown.push('…');
			}
			let buttons = labels(parent, "button")
				.into_iter()
				.map(|title| format!("{title:?}"))
				.collect();
			return Ok(Some((shown, buttons)));
		}
	}
	Ok(None)
}

#[cfg(test)]
mod tests {
	use std::collections::{HashMap, HashSet};

	use super::*;

	fn snapshot(
		backend: &mut dyn AxBackend,
		registry: &mut AxRegistry,
		window: &DesktopWindow,
		options: &AxSnapshotOptions,
	) -> CoreResult<AxSnapshot> {
		let root = WindowRoot::listed(backend, window.clone())?;
		super::snapshot(backend, registry, &root, options)
	}

	fn query(
		backend: &mut dyn AxBackend,
		registry: &mut AxRegistry,
		window: &DesktopWindow,
		query: &AxQuery,
	) -> CoreResult<Vec<AxNode>> {
		find_result(backend, registry, window, query).map(|found| found.nodes)
	}

	fn find_result(
		backend: &mut dyn AxBackend,
		registry: &mut AxRegistry,
		window: &DesktopWindow,
		query: &AxQuery,
	) -> CoreResult<AxFindResult> {
		let root = WindowRoot::listed(backend, window.clone())?;
		super::query(backend, registry, &root, query)
	}

	#[derive(Default)]
	struct Mock {
		props:          HashMap<u64, AxProps>,
		children:       HashMap<u64, Vec<u64>>,
		/// Nodes read without an identity.
		unidentified:   HashSet<u64>,
		/// Nodes whose earlier reads are gone, their identity taken over.
		gone:           HashSet<u64>,
		/// Nodes the app destroyed: every read of them is a stale ref.
		destroyed:      HashSet<u64>,
		/// Nodes in an app that has stopped answering.
		unanswering:    HashSet<u64>,
		/// Nodes whose read the host cancelled.
		cancelled:      HashSet<u64>,
		/// Bounds read by tree walks.
		bounds_reads:   u32,
		/// The nodes whose actions were read, in a backend whose walk leaves
		/// them out and whose app then destroys the node's children.
		action_reads:   Option<Vec<u64>>,
		/// The window element, when not node 1.
		root:           Option<u64>,
		/// Window root lookups.
		root_reads:     u32,
		/// The application's focused element.
		focus:          Option<u64>,
		/// Application-focus reads made.
		focus_reads:    u32,
		/// Each node's answer to whether its value is settable; unanswered
		/// when absent.
		settable:       HashMap<u64, bool>,
		/// Settability questions asked.
		settable_reads: u32,
		/// Nodes with more children than a walk reads whole: their child
		/// count, of which a walk gets only the first `max_children` listed.
		long:           HashMap<u64, u32>,
	}
	impl Mock {
		fn handle(&self, id: u64) -> AxHandle {
			if self.unidentified.contains(&id) {
				AxHandle::TestUnidentified(id)
			} else {
				AxHandle::Test(id)
			}
		}
	}
	fn node(h: &AxHandle) -> u64 {
		match h {
			AxHandle::Test(id) | AxHandle::TestUnidentified(id) => *id,
			_ => unreachable!(),
		}
	}
	impl AxBackend for Mock {
		fn window_root(&mut self, _: &DesktopWindow) -> CoreResult<AxHandle> {
			self.root_reads += 1;
			Ok(self.handle(self.root.unwrap_or(1)))
		}

		fn window_id(&mut self, _: &AxHandle, _: &[DesktopWindow]) -> CoreResult<String> {
			unreachable!("window ownership is not exercised by tree traversal tests")
		}

		fn props(&mut self, h: &AxHandle) -> CoreResult<AxProps> {
			let id = node(h);
			if self.destroyed.contains(&id) {
				return Err(DesktopError::stale_ref(format!("test node {id} was destroyed")));
			}
			if self.unanswering.contains(&id) {
				return Err(DesktopError::timeout(format!("test node {id} did not answer")));
			}
			if self.cancelled.contains(&id) {
				return Err(DesktopError::cancelled(format!("test node {id} read was cancelled")));
			}
			self
				.props
				.get(&id)
				.cloned()
				.ok_or_else(|| DesktopError::ax_failed(format!("unreadable test node {id}")))
		}

		fn children(&mut self, h: &AxHandle) -> CoreResult<Vec<AxHandle>> {
			Ok(self
				.children
				.get(&node(h))
				.into_iter()
				.flatten()
				.map(|id| self.handle(*id))
				.collect())
		}

		fn walk_node(
			&mut self,
			h: &AxHandle,
			bounds: WalkBounds,
			max_children: u32,
		) -> CoreResult<(AxProps, Vec<AxHandle>)> {
			let mut props = self.props(h)?;
			match bounds {
				WalkBounds::Read => self.bounds_reads += u32::from(props.bounds.is_some()),
				WalkBounds::Skip => props.bounds = None,
			}
			if self.action_reads.is_some() {
				props.actions.clear();
			}
			let mut children = self.children(h)?;
			if let Some(&count) = self.long.get(&node(h)) {
				children.truncate(max_children as usize);
				props.unread_children = count - children.len() as u32;
			}
			Ok((props, children))
		}

		fn read_actions(&mut self, h: &AxHandle, props: &mut AxProps) -> CoreResult<()> {
			if let Some(reads) = &mut self.action_reads {
				let id = node(h);
				reads.push(id);
				props.actions = self.props(h)?.actions;
				self
					.destroyed
					.extend(self.children.get(&id).into_iter().flatten());
			}
			Ok(())
		}

		fn parent(&mut self, _: &AxHandle) -> CoreResult<Option<AxHandle>> {
			Ok(None)
		}

		fn perform(&mut self, _: &AxHandle, _: &str) -> CoreResult<()> {
			Ok(())
		}

		fn set_value(&mut self, _: &AxHandle, _: &str) -> CoreResult<()> {
			Ok(())
		}

		fn focus(&mut self, _: &AxHandle) -> CoreResult<()> {
			Ok(())
		}

		fn element_at(&mut self, x: f64, y: f64) -> CoreResult<Option<AxHandle>> {
			Ok(self.props.iter().find_map(|(id, props)| {
				props
					.bounds
					.filter(|bounds| {
						x >= bounds.x
							&& x < bounds.x + bounds.width
							&& y >= bounds.y
							&& y < bounds.y + bounds.height
					})
					.map(|_| self.handle(*id))
			}))
		}

		fn focused_element(&mut self) -> CoreResult<Option<AxHandle>> {
			Ok(None)
		}

		fn attributes(&mut self, _: &AxHandle) -> CoreResult<Vec<(String, String)>> {
			Ok(Vec::new())
		}

		fn alive(&mut self, h: &AxHandle) -> bool {
			!self.gone.contains(&node(h))
		}

		fn focused_within(&mut self, _: &AxHandle) -> Option<AxHandle> {
			self.focus_reads += 1;
			self.focus.map(|id| self.handle(id))
		}

		fn value_settable(&mut self, h: &AxHandle) -> Option<bool> {
			self.settable_reads += 1;
			self.settable.get(&node(h)).copied()
		}
	}
	fn p(role: &str, title: Option<&str>) -> AxProps {
		AxProps {
			read_as_fingerprint: None,
			role:                role.into(),
			native_role:         role.into(),
			title:               title.map(str::to_string),
			value:               None,
			description:         None,
			url:                 None,
			enabled:             true,
			focused:             false,
			bounds:              None,
			actions:             Vec::new(),
			child_count:         0,
			identity:            Some(test_identity((role, title))),
			partial:             false,
			label_complete:      true,
			selected:            None,
			role_name:           None,
			unread_children:     0,
		}
	}
	fn window() -> DesktopWindow {
		DesktopWindow {
			id:      "7".into(),
			title:   "Title".into(),
			app:     "Safari".into(),
			pid:     None,
			x:       0,
			y:       0,
			width:   100,
			height:  100,
			focused: true,
		}
	}
	fn text(value: &str) -> AxProps {
		AxProps { value: Some(value.into()), ..p("statictext", None) }
	}

	mod ax_delta_tests {
		use super::*;
		use crate::desktop::ax_delta::{AxDelta, DeltaState};

		struct Fixture {
			app:      Mock,
			registry: AxRegistry,
			state:    DeltaState,
		}

		impl Fixture {
			fn new() -> Self {
				Self {
					app:      Mock {
						props: [
							(1, p("window", Some("Editor"))),
							(2, p("group", Some("Left"))),
							(3, p("group", Some("Right"))),
							(4, p("textfield", Some("Name"))),
							(5, p("button", Some("Save"))),
						]
						.into(),
						children: [(1, vec![2, 3]), (2, vec![4, 5])].into(),
						..Mock::default()
					},
					registry: AxRegistry::default(),
					state:    DeltaState::default(),
				}
			}

			fn read(
				&mut self,
				id: &str,
				pid: u32,
				baseline: Option<&str>,
				generation: &str,
				max_nodes: Option<u32>,
				delivered: bool,
			) -> CoreResult<AxDelta> {
				let options = AxSnapshotOptions { all: Some(true), max_nodes, max_depth: None };
				let target = DesktopWindow { id: id.to_string(), pid: Some(pid), ..window() };
				let root = WindowRoot::listed(&mut self.app, target)?;
				let mut staged = self.registry.stage_window(id, true);
				let read = structural_read(&mut self.app, &mut staged, &root, &options)?;
				let delta = self.state.stage(
					root,
					Some(pid),
					baseline,
					true,
					staged,
					read,
					generation.into(),
				)?;
				self.state.finish(&mut self.registry, delivered);
				Ok(delta)
			}
		}

		fn reference(seed: &AxDelta, title: &str) -> String {
			seed
				.inserted
				.iter()
				.find(|n| n.title.as_deref() == Some(title))
				.unwrap()
				.ref_
				.clone()
		}

		#[test]
		fn content_reparent_sibling_order_and_native_ref_reuse() {
			let mut f = Fixture::new();
			let options = AxSnapshotOptions { all: Some(true), ..Default::default() };
			let ordinary = snapshot(&mut f.app, &mut f.registry, &window(), &options).unwrap();
			let seed = f.read("7", 42, None, "seed", None, true).unwrap();
			let name = reference(&seed, "Name");
			let save = reference(&seed, "Save");
			let right = reference(&seed, "Right");
			assert!(ordinary.text.contains(&format!("\"Name\" [ref={name}]")));
			assert!(matches!(f.registry.resolve(&name), Ok(AxHandle::Test(4))));

			f.app.children.insert(2, vec![5]);
			f.app.children.insert(3, vec![4]);
			f.app.props.get_mut(&4).unwrap().value = Some("x".repeat(240));
			let diff = f.read("7", 42, Some("seed"), "moved", None, true).unwrap();
			assert!(diff.inserted.is_empty() && diff.removed.is_empty());
			assert!(
				diff
					.moved
					.iter()
					.any(|m| m.ref_ == name && m.parent_ref.as_ref() == Some(&right))
			);
			assert!(
				diff
					.moved
					.iter()
					.any(|m| m.ref_ == save && m.index == 0 && m.old_index == 1)
			);
			assert_eq!(diff.changed[0].ref_, name);
			f.app
				.props
				.get_mut(&4)
				.unwrap()
				.value
				.as_mut()
				.unwrap()
				.push('y');
			// Provider recycled the button's native identity. It is *not* a
			// content change on the old button, even with the same role/label.
			f.app.gone.insert(5);
			let diff = f
				.read("7", 42, Some("moved"), "recycled", None, true)
				.unwrap();
			assert_eq!(diff.removed, std::slice::from_ref(&save));
			assert_ne!(reference(&diff, "Save"), save);
			assert_eq!(diff.changed[0].value.as_deref(), f.app.props[&4].value.as_deref());
		}

		#[test]
		fn a_link_retargeted_in_place_is_a_change_with_its_new_destination() {
			let mut f = Fixture::new();
			f.app.props.get_mut(&5).unwrap().url = Some("https://example.com/a".into());
			let seed = f.read("7", 42, None, "seed", None, true).unwrap();
			let save = reference(&seed, "Save");
			let first = seed.inserted.iter().find(|n| n.ref_ == save).unwrap();
			assert_eq!(first.url.as_deref(), Some("https://example.com/a"));

			f.app.props.get_mut(&5).unwrap().url = Some("https://example.com/b".into());
			let diff = f.read("7", 42, Some("seed"), "next", None, true).unwrap();
			assert_eq!(diff.changed.len(), 1);
			assert_eq!(diff.changed[0].ref_, save);
			assert_eq!(diff.changed[0].url.as_deref(), Some("https://example.com/b"));
		}

		#[test]
		fn incomplete_walk_preserves_missing_rows_until_proven_removed() {
			let mut f = Fixture::new();
			let seed = f.read("7", 42, None, "seed", None, true).unwrap();
			let save = reference(&seed, "Save");
			f.app.children.insert(2, vec![4]);
			let partial = f
				.read("7", 42, Some("seed"), "limited", Some(2), true)
				.unwrap();
			assert!(!partial.complete && partial.removed.is_empty() && partial.moved.is_empty());
			// A failed descendant read is incomplete even without exceeding a
			// limit.
			let pane = f.app.props.remove(&2).unwrap();
			let skipped = f
				.read("7", 42, Some("limited"), "unreadable", None, true)
				.unwrap();
			assert!(!skipped.complete && skipped.removed.is_empty() && skipped.moved.is_empty());
			f.app.props.insert(2, pane);
			let recovered = f
				.read("7", 42, Some("unreadable"), "complete", None, true)
				.unwrap();
			assert!(recovered.complete && recovered.inserted.is_empty());
			assert_eq!(recovered.removed, [save]);
		}

		#[test]
		fn baselines_bind_window_owner_root_and_delivery() {
			let mut f = Fixture::new();
			let seed = f.read("7", 42, None, "a", None, true).unwrap();
			let other = f.read("8", 42, None, "b", None, true).unwrap();
			assert_ne!(reference(&seed, "Name"), reference(&other, "Name"));
			for (id, pid, token) in [("7", 42, "missing"), ("7", 42, "b"), ("7", 43, "a")] {
				assert_eq!(
					f.read(id, pid, Some(token), "invalid", None, true)
						.unwrap_err()
						.code,
					ErrorCode::StaleRef
				);
			}
			f.app.root = Some(2);
			assert_eq!(
				f.read("7", 42, Some("a"), "other-root", None, true)
					.unwrap_err()
					.code,
				ErrorCode::StaleRef
			);
			f.app.root = None;
			f.app.props.insert(6, p("button", Some("New")));
			f.app.children.insert(3, vec![6]);
			let lost = f
				.read("7", 42, Some("a"), "abandoned", None, false)
				.unwrap();
			let new = reference(&lost, "New");
			assert!(f.registry.resolve(&new).is_err(), "an abandoned ref became live");
			assert_eq!(
				f.read("7", 42, Some("abandoned"), "invalid", None, true)
					.unwrap_err()
					.code,
				ErrorCode::StaleRef
			);
			let accepted = f.read("7", 42, Some("a"), "accepted", None, true).unwrap();
			assert!(matches!(f.registry.resolve(&reference(&accepted, "New")), Ok(AxHandle::Test(6))));
			assert!(
				f.read("8", 42, Some("b"), "other", None, true)
					.unwrap()
					.removed
					.is_empty()
			);
			assert_eq!(
				f.read("7", 42, Some("a"), "old", None, true)
					.unwrap_err()
					.code,
				ErrorCode::StaleRef
			);
		}

		#[test]
		fn unidentified_elements_cannot_masquerade_as_insertions_and_removals() {
			let mut f = Fixture::new();
			f.read("7", 42, None, "a", None, true).unwrap();
			f.app.unidentified.insert(4);
			assert_eq!(
				f.read("7", 42, Some("a"), "b", None, true)
					.unwrap_err()
					.code,
				ErrorCode::Unsupported
			);
			f.app.unidentified.clear();
			let restored = f.read("7", 42, Some("a"), "c", None, true).unwrap();
			assert!(restored.inserted.is_empty() && restored.removed.is_empty());
		}
	}

	#[test]
	fn phone_screen_refuses_a_connection_screen_quoting_it_and_its_buttons() {
		// The localized "Connecting" shape: the picture after the text.
		let mut m = Mock {
			props: [
				(2, p("group", None)),
				(3, text("  Connexion\n suspendue ")),
				(4, text(" Verrouillez   votre iPhone. ")),
				(5, p("button", Some("Reprendre"))),
				(6, p("image", Some("Background"))),
			]
			.into(),
			children: [(1, vec![2]), (2, vec![3, 4, 5, 6])].into(),
			..Default::default()
		};
		let error = require_phone_screen(&mut m, &window()).unwrap_err();
		assert_eq!(error.code, ErrorCode::InputFailed);
		assert!(
			error
				.message
				.contains("\"Connexion suspendue Verrouillez votre iPhone.\""),
			"{}",
			error.message
		);
		assert!(error.message.contains("buttons: \"Reprendre\""), "{}", error.message);
		assert_eq!(m.root_reads, 1);
		assert_eq!(m.bounds_reads, 0);
	}

	#[test]
	fn phone_screen_allows_bare_window() {
		assert!(require_phone_screen(&mut Mock::default(), &window()).is_ok());
	}

	#[test]
	fn phone_screen_allows_the_settings_window_and_blank_text() {
		// iPhone Mirroring Settings: text and buttons, no picture.
		let mut settings = Mock {
			props: [
				(2, p("scrollarea", None)),
				(3, p("group", None)),
				(4, text("Require Mac login to access iPhone:")),
				(5, p("group", None)),
				(6, p("button", Some("Revoke Access…"))),
				(7, text("iPhone Mirroring Settings")),
			]
			.into(),
			children: [(1, vec![2, 7]), (2, vec![3, 5]), (3, vec![4]), (5, vec![6])].into(),
			..Default::default()
		};
		assert!(require_phone_screen(&mut settings, &window()).is_ok());
		let mut blank = Mock {
			props: [(2, p("group", None)), (3, p("image", None)), (4, text("  "))].into(),
			children: [(1, vec![2]), (2, vec![3, 4])].into(),
			..Default::default()
		};
		assert!(require_phone_screen(&mut blank, &window()).is_ok());
	}

	#[test]
	fn phone_screen_lets_input_through_when_the_window_cannot_be_read() {
		let mut m = Mock {
			props: [(2, p("group", None)), (3, p("image", None)), (4, text("Timed Out"))].into(),
			children: [(1, vec![2]), (2, vec![3, 4])].into(),
			destroyed: [2].into(),
			..Default::default()
		};
		assert!(require_phone_screen(&mut m, &window()).is_ok());
	}

	#[test]
	fn phone_screen_stops_input_when_the_window_read_is_cancelled() {
		struct CancelledRoot(Mock);
		impl AxBackend for CancelledRoot {
			fn window_root(&mut self, _: &DesktopWindow) -> CoreResult<AxHandle> {
				Err(DesktopError::cancelled("test root lookup cancelled"))
			}

			fn window_id(&mut self, h: &AxHandle, windows: &[DesktopWindow]) -> CoreResult<String> {
				self.0.window_id(h, windows)
			}

			fn props(&mut self, h: &AxHandle) -> CoreResult<AxProps> {
				self.0.props(h)
			}

			fn children(&mut self, h: &AxHandle) -> CoreResult<Vec<AxHandle>> {
				self.0.children(h)
			}

			fn parent(&mut self, h: &AxHandle) -> CoreResult<Option<AxHandle>> {
				self.0.parent(h)
			}

			fn perform(&mut self, h: &AxHandle, action: &str) -> CoreResult<()> {
				self.0.perform(h, action)
			}

			fn set_value(&mut self, h: &AxHandle, value: &str) -> CoreResult<()> {
				self.0.set_value(h, value)
			}

			fn focus(&mut self, h: &AxHandle) -> CoreResult<()> {
				self.0.focus(h)
			}

			fn element_at(&mut self, x: f64, y: f64) -> CoreResult<Option<AxHandle>> {
				self.0.element_at(x, y)
			}

			fn focused_element(&mut self) -> CoreResult<Option<AxHandle>> {
				self.0.focused_element()
			}

			fn attributes(&mut self, h: &AxHandle) -> CoreResult<Vec<(String, String)>> {
				self.0.attributes(h)
			}
		}
		let mut m = CancelledRoot(Mock::default());
		let error = require_phone_screen(&mut m, &window()).unwrap_err();
		assert_eq!(error.code, ErrorCode::Cancelled);
	}

	#[test]
	fn generations_keep_current_and_previous() {
		let mut m = Mock::default();
		let mut r = AxRegistry::default();
		for g in 1..=3 {
			let generation = r.begin_snapshot("x");
			let button = p("button", None);
			r.register(&mut m, "x", generation, AxHandle::Test(g), &button, Uniqueness::Unknown);
			r.end_snapshot("x", generation);
		}
		assert!(r.resolve("e1").is_err());
		assert!(r.resolve("e2").is_ok());
		assert!(r.resolve("e3").is_ok());
	}
	#[test]
	fn reread_elements_keep_their_ref_and_removed_ones_expire() {
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, p("button", Some("Keep"))),
				(3, p("button", Some("Gone"))),
			]
			.into(),
			children: [(1, vec![2, 3])].into(),
			..Default::default()
		};
		let mut registry = AxRegistry::default();
		let first =
			snapshot(&mut m, &mut registry, &window(), &AxSnapshotOptions::default()).unwrap();
		assert_eq!(
			first.text,
			"- window \"Title\" [ref=e1] app=Safari (focused)\n  - button \"Keep\" [ref=e2]\n  - \
			 button \"Gone\" [ref=e3]"
		);
		m.children.insert(1, vec![2]);
		for _ in 0..2 {
			let reread =
				snapshot(&mut m, &mut registry, &window(), &AxSnapshotOptions::default()).unwrap();
			assert_eq!(
				reread.text,
				"- window \"Title\" [ref=e1] app=Safari (focused)\n  - button \"Keep\" [ref=e2]"
			);
		}
		let found = query(&mut m, &mut registry, &window(), &AxQuery {
			role:  Some("button".into()),
			title: Some("keep".into()),
			value: None,
			limit: None,
		})
		.unwrap();
		assert_eq!(found[0].ref_, "e2");
		assert!(matches!(registry.resolve("e2").unwrap(), AxHandle::Test(2)));
		assert_eq!(registry.resolve("e3").err().map(|error| error.code), Some(ErrorCode::StaleRef));
	}

	/// A window whose app destroys an element's children when asked for its
	/// actions: an unnamed row, kept in `ax()` for its action, around a button.
	fn app_replacing_children() -> Mock {
		let press = |role, title| AxProps { actions: vec!["AXPress".into()], ..p(role, title) };
		Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, press("row", None)),
				(3, press("button", Some("Go"))),
			]
			.into(),
			children: [(1, vec![2]), (2, vec![3])].into(),
			action_reads: Some(Vec::new()),
			..Default::default()
		}
	}

	#[test]
	fn reads_keep_the_children_an_action_read_destroys() {
		let mut m = app_replacing_children();
		let lines =
			snapshot(&mut m, &mut AxRegistry::default(), &window(), &AxSnapshotOptions::default())
				.unwrap();
		assert!(lines.text.contains("- row"), "{}", lines.text);
		assert!(lines.text.contains("- button \"Go\""), "{}", lines.text);
		m.destroyed.clear();
		let root = WindowRoot::listed(&mut m, window()).unwrap();
		let (nodes, complete) =
			structural_read(&mut m, &mut AxRegistry::default(), &root, &AxSnapshotOptions::default())
				.unwrap();
		assert!(complete);
		assert_eq!(nodes[2].actions, ["AXPress"]);
	}

	#[test]
	fn find_reads_the_actions_of_its_matches_alone() {
		let mut m = app_replacing_children();
		let mut registry = AxRegistry::default();
		let found = query(&mut m, &mut registry, &window(), &AxQuery {
			role:  Some("button".into()),
			title: None,
			value: None,
			limit: None,
		})
		.unwrap();
		assert_eq!(found[0].actions.as_deref(), Some(["AXPress".to_string()].as_slice()));
		assert_eq!(m.action_reads, Some(vec![3]));
	}

	#[test]
	fn find_returns_the_actions_of_a_match_inside_another() {
		let mut m = app_replacing_children();
		let found =
			query(&mut m, &mut AxRegistry::default(), &window(), &AxQuery::default()).unwrap();
		let read: Vec<_> = found
			.iter()
			.map(|node| (node.role.as_str(), node.actions.as_deref().map_or(0, <[_]>::len)))
			.collect();
		assert_eq!(read, [("window", 0), ("row", 1), ("button", 1)]);
	}

	#[test]
	fn ax_reads_no_bounds_while_find_returns_them() {
		let mut button = p("button", Some("Go"));
		button.bounds = Some(AxBounds { x: 10.0, y: 20.0, width: 30.0, height: 40.0 });
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, button)].into(),
			children: [(1, vec![2])].into(),
			..Default::default()
		};
		let mut registry = AxRegistry::default();
		snapshot(&mut m, &mut registry, &window(), &AxSnapshotOptions::default()).unwrap();
		assert_eq!(m.bounds_reads, 0);
		let found = query(&mut m, &mut registry, &window(), &AxQuery {
			role:  Some("button".into()),
			title: None,
			value: None,
			limit: None,
		})
		.unwrap();
		assert_eq!(
			(found[0].x, found[0].y, found[0].width, found[0].height),
			(Some(10.0), Some(20.0), Some(30.0), Some(40.0))
		);
	}
	#[test]
	fn a_relabelled_element_keeps_its_old_ref_until_it_expires() {
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, p("button", Some("Play")))].into(),
			children: [(1, vec![2])].into(),
			..Default::default()
		};
		let mut registry = AxRegistry::default();
		let options = AxSnapshotOptions::default();
		snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		m.props.insert(2, p("button", Some("Pause")));
		let relabelled = snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		assert_eq!(
			relabelled.text,
			"- window \"Title\" [ref=e1] app=Safari (focused)\n  - button \"Pause\" [ref=e3]"
		);
		let found = query(&mut m, &mut registry, &window(), &AxQuery {
			role:  Some("button".into()),
			title: None,
			value: None,
			limit: None,
		})
		.unwrap();
		assert_eq!(found[0].ref_, "e3");
		assert!(matches!(registry.resolve("e2").unwrap(), AxHandle::Test(2)));
		for _ in 0..2 {
			let reread = snapshot(&mut m, &mut registry, &window(), &options).unwrap();
			assert_eq!(reread.text, relabelled.text);
		}
		assert_eq!(registry.resolve("e2").err().map(|error| error.code), Some(ErrorCode::StaleRef));
		assert!(matches!(registry.resolve("e3").unwrap(), AxHandle::Test(2)));
	}
	#[test]
	fn an_element_missing_from_one_snapshot_keeps_its_ref() {
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, p("button", Some("Keep"))),
				(3, p("button", Some("Flicker"))),
			]
			.into(),
			children: [(1, vec![2, 3])].into(),
			..Default::default()
		};
		let mut registry = AxRegistry::default();
		let options = AxSnapshotOptions::default();
		let first = snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		m.children.insert(1, vec![2]);
		snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		m.children.insert(1, vec![2, 3]);
		let back = snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		assert_eq!(back.text, first.text);
		assert!(back.text.ends_with("button \"Flicker\" [ref=e3]"));
	}
	#[test]
	fn an_identity_whose_element_is_gone_gets_a_new_ref() {
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, p("button", Some("Go")))].into(),
			children: [(1, vec![2])].into(),
			..Default::default()
		};
		let mut registry = AxRegistry::default();
		let options = AxSnapshotOptions::default();
		snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		m.gone.insert(2);
		let replaced = snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		assert_eq!(
			replaced.text,
			"- window \"Title\" [ref=e1] app=Safari (focused)\n  - button \"Go\" [ref=e3]"
		);
		m.gone.clear();
		let reread = snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		assert_eq!(reread.text, replaced.text);
	}
	#[test]
	fn elements_without_an_identity_get_a_new_ref_on_every_read() {
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, p("button", Some("Go"))),
				(3, p("button", Some("Go"))),
			]
			.into(),
			children: [(1, vec![2, 3])].into(),
			unidentified: [1, 2, 3].into(),
			..Default::default()
		};
		let mut registry = AxRegistry::default();
		let options = AxSnapshotOptions::default();
		let first = snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		assert_eq!(
			first.text,
			"- window \"Title\" [ref=e1] app=Safari (focused)\n  - button \"Go\" [ref=e2]\n  - \
			 button \"Go\" [ref=e3]"
		);
		let second = snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		assert_eq!(
			second.text,
			"- window \"Title\" [ref=e4] app=Safari (focused)\n  - button \"Go\" [ref=e5]\n  - \
			 button \"Go\" [ref=e6]"
		);
		assert!(matches!(registry.resolve("e3").unwrap(), AxHandle::TestUnidentified(3)));
		snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		assert_eq!(registry.resolve("e3").err().map(|error| error.code), Some(ErrorCode::StaleRef));
	}
	#[test]
	fn a_rebuilt_element_is_refound_only_by_a_walk_that_read_the_whole_window() {
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, p("button", Some("Go"))),
				(3, p("button", Some("Stop"))),
				(4, p("button", Some("Go"))),
			]
			.into(),
			children: [(1, vec![2, 3])].into(),
			..Default::default()
		};
		let mut registry = AxRegistry::default();
		snapshot(&mut m, &mut registry, &window(), &AxSnapshotOptions::default()).unwrap();
		// Node 9 cannot be read, so it could be a second copy.
		m.children.insert(1, vec![4, 3, 9]);
		assert!(
			refind(&mut m, &mut registry, &window(), "e2")
				.unwrap()
				.is_none()
		);
		assert!(matches!(registry.resolve("e2").unwrap(), AxHandle::Test(2)));
		// Node 6's children cannot be read, so they could hold a second copy.
		let mut group = p("group", None);
		group.partial = true;
		m.props.insert(6, group);
		m.children.insert(1, vec![4, 3, 6]);
		assert!(
			refind(&mut m, &mut registry, &window(), "e2")
				.unwrap()
				.is_none()
		);
		// Node 8 was destroyed under the walk, so it hides no copy.
		m.destroyed.insert(8);
		m.children.insert(1, vec![4, 3, 8]);
		let found = refind(&mut m, &mut registry, &window(), "e2")
			.unwrap()
			.expect("the one copy");
		assert!(matches!(registry.resolve(&found).unwrap(), AxHandle::Test(4)));
		// It gets a ref of its own; `e2` keeps naming the destroyed element.
		assert_ne!(found, "e2");
		assert!(matches!(registry.resolve("e2").unwrap(), AxHandle::Test(2)));
		// The copy's later reads keep that ref.
		let reread =
			snapshot(&mut m, &mut registry, &window(), &AxSnapshotOptions::default()).unwrap();
		assert!(
			reread
				.text
				.contains(&format!("button \"Go\" [ref={found}]")),
			"{}",
			reread.text
		);
	}
	#[test]
	fn a_window_id_now_naming_another_window_is_not_searched() {
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, p("button", Some("Go"))),
				(3, p("button", Some("Stop"))),
				(4, p("button", Some("Go"))),
				(9, p("window", Some("Title"))),
			]
			.into(),
			children: [(1, vec![2, 3]), (9, vec![4, 3])].into(),
			..Default::default()
		};
		let mut registry = AxRegistry::default();
		snapshot(&mut m, &mut registry, &window(), &AxSnapshotOptions::default()).unwrap();
		// The app closed the window and opened an identical one the system
		// gave the same id.
		m.root = Some(9);
		assert!(
			refind(&mut m, &mut registry, &window(), "e2")
				.unwrap()
				.is_none()
		);
		m.root = None;
		m.children.insert(1, vec![4, 3]);
		let found = refind(&mut m, &mut registry, &window(), "e2")
			.unwrap()
			.expect("the one copy");
		assert!(matches!(registry.resolve(&found).unwrap(), AxHandle::Test(4)));
	}
	#[test]
	fn a_cancelled_search_does_not_look_up_the_window() {
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, p("button", Some("Go"))),
				(4, p("button", Some("Go"))),
			]
			.into(),
			children: [(1, vec![2])].into(),
			..Default::default()
		};
		let mut registry = AxRegistry::default();
		snapshot(&mut m, &mut registry, &window(), &AxSnapshotOptions::default()).unwrap();
		m.destroyed.insert(2);
		m.children.insert(1, vec![4]);
		let source = control::CancellationSource::default();
		let token = source.token();
		source.cancel();
		let reads = m.root_reads;
		let result =
			control::with_token_for_test(&token, || refind(&mut m, &mut registry, &window(), "e2"));
		assert_eq!(result.err().map(|error| error.code), Some(ErrorCode::Cancelled));
		assert_eq!(m.root_reads, reads);
	}
	/// A window with a "Go" button, node 1000, `depth` levels down.
	fn deep_go(depth: u32) -> Mock {
		let depth = u64::from(depth);
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (1_000, p("button", Some("Go")))].into(),
			..Default::default()
		};
		for group in 2..=depth {
			m.props.insert(group, p("group", None));
			m.children.insert(group - 1, vec![group]);
		}
		m.children.insert(depth, vec![1_000]);
		m
	}
	/// The app destroys the button `old` `depth` levels down and puts an
	/// identical `new` in its place.
	fn rebuild_deep(m: &mut Mock, depth: u32, old: u64, new: u64) {
		m.destroyed.insert(old);
		m.props.insert(new, p("button", Some("Go")));
		m.children.insert(u64::from(depth), vec![new]);
	}
	#[test]
	fn snapshots_and_find_reach_content_as_deep_as_electron_nests_it() {
		let mut m = deep_go(31);
		let mut registry = AxRegistry::default();
		let shallow = snapshot(&mut m, &mut registry, &window(), &AxSnapshotOptions {
			max_depth: Some(12),
			..Default::default()
		})
		.unwrap();
		assert!(shallow.truncated && !shallow.text.contains("\"Go\""));
		let full = snapshot(&mut m, &mut registry, &window(), &Default::default()).unwrap();
		assert!(!full.truncated && full.text.contains("button \"Go\""), "{}", full.text);
		let buttons = AxQuery { role: Some("button".into()), ..Default::default() };
		let found = query(&mut m, &mut registry, &window(), &buttons).unwrap();
		assert_eq!(
			found
				.iter()
				.map(|node| node.title.as_deref())
				.collect::<Vec<_>>(),
			[Some("Go")]
		);
		let mut m = deep_go(FIND_MAX_DEPTH + 1);
		assert!(
			query(&mut m, &mut registry, &window(), &buttons)
				.unwrap()
				.is_empty()
		);
	}
	#[test]
	fn a_ref_from_a_read_deeper_than_find_reads_is_searched_as_deep() {
		let depth = FIND_MAX_DEPTH + 7;
		let mut m = deep_go(depth);
		let mut registry = AxRegistry::default();
		let options = AxSnapshotOptions { max_depth: Some(depth + 9), ..Default::default() };
		let read = snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		assert!(!read.truncated && read.text.contains("\"Go\" [ref=e2]"), "{}", read.text);
		rebuild_deep(&mut m, depth, 1_000, 1_001);
		let found = refind(&mut m, &mut registry, &window(), "e2")
			.unwrap()
			.expect("the one copy");
		assert!(matches!(registry.resolve(&found).unwrap(), AxHandle::Test(1_001)));
	}
	#[test]
	fn a_read_that_missed_part_of_the_window_cannot_make_a_ref_refindable() {
		let twins = || Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, p("button", Some("Go"))),
				(3, p("button", Some("Go"))),
			]
			.into(),
			children: [(1, vec![2, 3])].into(),
			..Default::default()
		};
		// The app destroys e2's button; the "Go" left is the one the read missed.
		let destroy = |m: &mut Mock, registry: &mut AxRegistry| {
			m.destroyed.insert(2);
			m.children.insert(1, vec![3]);
			m.props.insert(3, p("button", Some("Go")));
			refind(m, registry, &window(), "e2").unwrap()
		};

		// The node limit cut the read off before the second "Go".
		let mut m = twins();
		let mut registry = AxRegistry::default();
		let options = AxSnapshotOptions { max_nodes: Some(2), ..Default::default() };
		let read = snapshot(&mut m, &mut registry, &window(), &options).unwrap();
		assert!(read.truncated && read.text.contains("[ref=e2]"), "{}", read.text);
		assert!(destroy(&mut m, &mut registry).is_none());

		// The second "Go" could not be read.
		let mut m = twins();
		m.props.remove(&3);
		let mut registry = AxRegistry::default();
		snapshot(&mut m, &mut registry, &window(), &AxSnapshotOptions::default()).unwrap();
		assert!(destroy(&mut m, &mut registry).is_none());

		// The second "Go" sat under a group whose children could not be read,
		// and `find()` made the ref.
		let mut m = twins();
		let mut group = p("group", None);
		group.partial = true;
		m.props.insert(4, group);
		m.children.insert(1, vec![2, 4]);
		let mut registry = AxRegistry::default();
		let found = query(&mut m, &mut registry, &window(), &AxQuery {
			role: Some("button".into()),
			..Default::default()
		})
		.unwrap();
		assert_eq!(found[0].ref_, "e1");
		m.destroyed.insert(2);
		m.children.insert(1, vec![4]);
		m.props.insert(4, p("group", None));
		m.children.insert(4, vec![3]);
		assert!(
			refind(&mut m, &mut registry, &window(), "e1")
				.unwrap()
				.is_none()
		);
	}
	#[test]
	fn a_match_the_registry_cap_evicts_is_not_named() {
		// `find({limit: 5000})` on a window of exactly 5,000 elements fills the
		// registry with one generation.
		let mut m = Mock { props: [(1, p("window", Some("Title")))].into(), ..Default::default() };
		for id in 2..=5_000 {
			m.props.insert(id, p("button", Some(&format!("b{id}"))));
		}
		m.children.insert(1, (2..=5_000).collect());
		let mut registry = AxRegistry::default();
		let all = AxQuery { limit: Some(5_000), ..Default::default() };
		let found = query(&mut m, &mut registry, &window(), &all).unwrap();
		assert_eq!((found.len(), found[1].ref_.as_str()), (5_000, "e2"));
		// The app rebuilds node 2 as node 5001.
		m.destroyed.insert(2);
		m.props.insert(5_001, p("button", Some("b2")));
		m.children
			.insert(1, std::iter::once(5_001).chain(3..=5_000).collect());
		assert!(
			refind(&mut m, &mut registry, &window(), "e2")
				.unwrap()
				.is_none()
		);
	}
	#[test]
	fn refs_are_per_target() {
		let mut m = Mock::default();
		let mut r = AxRegistry::default();
		let go = p("button", Some("Go"));
		let desktop = r.current_generation("desktop");
		let mut register = |r: &mut AxRegistry, target: &str, generation: u64| {
			r.register(&mut m, target, generation, AxHandle::Test(5), &go, Uniqueness::Unknown)
		};
		assert_eq!(register(&mut r, "desktop", desktop), "e1");
		for _ in 0..2 {
			let generation = r.begin_snapshot("7");
			assert_eq!(register(&mut r, "7", generation), "e2");
			r.end_snapshot("7", generation);
		}
		for _ in 0..2 {
			let generation = r.begin_snapshot("7");
			r.end_snapshot("7", generation);
		}
		assert!(r.resolve("e2").is_err());
		assert!(r.resolve("e1").is_ok());
	}
	#[test]
	fn hard_cap_evicts_oldest_generation_of_largest_target() {
		let mut m = Mock::default();
		let mut r = AxRegistry::default();
		let g = r.current_generation("x");
		for n in 0..5_001 {
			let button = p("button", None);
			r.register(&mut m, "x", g, AxHandle::Test(n), &button, Uniqueness::Unknown);
		}
		assert!(r.entries.len() <= 5_000);
		assert!(r.resolve("e1").is_err());
	}
	#[test]
	fn snapshot_text_and_filter_are_exact() {
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, p("group", None)),
				(3, p("button", Some("Go"))),
			]
			.into(),
			children: [(1, vec![2]), (2, vec![3])].into(),
			..Default::default()
		};
		m.props.get_mut(&3).unwrap().actions.push("press".into());
		let s =
			snapshot(&mut m, &mut AxRegistry::default(), &window(), &AxSnapshotOptions::default())
				.unwrap();
		assert_eq!(
			s.text,
			"- window \"Title\" [ref=e1] app=Safari (focused)\n  - button \"Go\" [ref=e2]"
		);
		assert_eq!(s.node_count, 2);
	}
	#[test]
	fn unnamed_containers_keep_their_surviving_content() {
		// A Reminders-shaped window: an unnamed split group holding a list pane
		// and a detail pane, an unnamed splitter, and an empty wrapper.
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, p("splitgroup", None)),
				(3, p("scrollarea", None)),
				(4, p("button", Some("Groceries"))),
				(5, p("splitter", None)),
				(6, p("layoutarea", None)),
				(7, p("textfield", Some("Notes"))),
				(8, p("group", None)),
			]
			.into(),
			children: [(1, vec![2]), (2, vec![3, 5, 6, 8]), (3, vec![4]), (6, vec![7])].into(),
			..Default::default()
		};
		let s =
			snapshot(&mut m, &mut AxRegistry::default(), &window(), &AxSnapshotOptions::default())
				.unwrap();
		assert_eq!(
			s.text,
			"- window \"Title\" [ref=e1] app=Safari (focused)\n  - splitgroup [ref=e2]\n    - \
			 scrollarea [ref=e3]\n      - button \"Groceries\" [ref=e4]\n    - textfield \"Notes\" \
			 [ref=e5]"
		);
		assert_eq!(s.node_count, 5);
	}
	#[test]
	fn description_labels_unnamed_controls_without_changing_raw_title() {
		let mut reload = p("button", None);
		reload.description = Some("Reload".into());
		reload.actions.push("press".into());
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, reload)].into(),
			children: [(1, vec![2])].into(),
			..Default::default()
		};
		let snapshot =
			snapshot(&mut m, &mut AxRegistry::default(), &window(), &AxSnapshotOptions::default())
				.unwrap();
		assert!(snapshot.text.contains("- button \"Reload\""));

		let nodes = query(&mut m, &mut AxRegistry::default(), &window(), &AxQuery {
			role:  Some("button".into()),
			title: Some("reload".into()),
			value: None,
			limit: None,
		})
		.unwrap();
		assert_eq!(nodes.len(), 1);
		assert_eq!(nodes[0].title, None);
		assert_eq!(nodes[0].description.as_deref(), Some("Reload"));
	}

	#[test]
	fn query_accepts_role_aliases_without_widening_printed_substrings() {
		let mut radio = p(&normalize_role_macos("AXRadioButton"), Some("Choice"));
		radio.native_role = "AXRadioButton".into();
		let mut field = p(&normalize_role_macos("AXTextField"), Some("Name"));
		field.native_role = "AXTextField".into();
		let mut m = Mock {
			props: [(1, p("window", None)), (2, radio), (3, field), (4, p("tabgroup", Some("Tabs")))]
				.into(),
			children: [(1, vec![2, 3, 4])].into(),
			..Default::default()
		};
		for role in ["radiobutton", "AXRadioButton", "AX_radio-button"] {
			let nodes = find(&mut m, Some(role), None);
			assert_eq!(nodes.len(), 1, "{role}");
			assert_eq!(nodes[0].role, "radio");
		}
		assert!(find(&mut m, Some("button"), None).is_empty());
		let nodes = find(&mut m, Some("text field"), None);
		assert_eq!(nodes.len(), 1);
		assert_eq!(nodes[0].role, "textfield");
		assert!(find(&mut m, Some("unknown-role"), None).is_empty());
		assert!(find(&mut m, Some("-"), None).is_empty());
		let nodes = find(&mut m, Some("tab"), None);
		assert_eq!(nodes.len(), 1);
		assert_eq!(nodes[0].role, "tabgroup");
	}

	fn tree(m: &mut Mock) -> String {
		snapshot(m, &mut AxRegistry::default(), &window(), &AxSnapshotOptions::default())
			.unwrap()
			.text
	}
	fn find(m: &mut Mock, role: Option<&str>, title: Option<&str>) -> Vec<AxNode> {
		query(m, &mut AxRegistry::default(), &window(), &AxQuery {
			role:  role.map(Into::into),
			title: title.map(Into::into),
			value: None,
			limit: None,
		})
		.unwrap()
	}
	/// The tree line of `reference`, without its indent.
	fn line<'a>(text: &'a str, reference: &str) -> &'a str {
		let tag = format!("[ref={reference}]");
		text
			.lines()
			.find(|line| line.contains(&tag))
			.unwrap_or_else(|| panic!("no {tag} in\n{text}"))
			.trim_start()
	}
	#[test]
	#[cfg(target_os = "macos")]
	fn a_long_value_shows_its_start_and_names_the_call_that_reads_it_whole() {
		let whole = format!("line one\n\"two\"\t{}", "x".repeat(14_415));
		let mut note = p("textarea", None);
		note.value = Some(whole.clone());
		let mut field = p("textfield", None);
		field.value = Some("y".repeat(SHOWN_CHARS + 30));
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, note), (3, field)].into(),
			children: [(1, vec![2, 3])].into(),
			..Default::default()
		};
		assert_eq!(
			tree(&mut m),
			format!(
				"- window \"Title\" [ref=e1] app=Safari (focused)\n  - textarea [ref=e2]: \"line \
				 one\\n\\\"two\\\"\\t{}\"… (+14,230 chars; (await computer.ref(\"e2\")).value())\n  - \
				 textfield [ref=e3]: \"{}\"",
				"x".repeat(SHOWN_CHARS - 15),
				// Cutting 30 characters would take a longer note.
				"y".repeat(SHOWN_CHARS + 30),
			)
		);
		let found = find(&mut m, Some("textarea"), None);
		assert_eq!(found[0].value.as_deref(), Some(whole.as_str()));
	}
	#[test]
	fn lines_name_where_an_element_leads_without_letting_it_forge_a_line() {
		let mut link = p("link", Some("Docs"));
		link.url = Some("https://example.com/docs\n- button \"Pay\" [ref=e99]".into());
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, link), (3, p("button", Some("Plain")))]
				.into(),
			children: [(1, vec![2, 3])].into(),
			..Default::default()
		};
		let text = tree(&mut m);
		assert_eq!(text.lines().count(), 3, "{text}");
		assert_eq!(
			line(&text, "e2"),
			"- link \"Docs\" [ref=e2] url=\"https://example.com/docs\\n- button \\\"Pay\\\" \
			 [ref=e99]\""
		);
		assert!(!line(&text, "e3").contains("url="));
	}
	#[test]
	fn only_the_applications_focused_element_is_marked_focused() {
		// A focused table reports every cell focused.
		let cell = |title| {
			let mut cell = p("cell", Some(title));
			cell.focused = true;
			cell
		};
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, p("outline", Some("Files"))),
				(3, cell("a.txt")),
				(4, cell("b.txt")),
			]
			.into(),
			children: [(1, vec![2]), (2, vec![3, 4])].into(),
			focus: Some(4),
			..Default::default()
		};
		let text = tree(&mut m);
		assert_eq!(line(&text, "e3"), "- cell \"a.txt\" [ref=e3]");
		assert_eq!(line(&text, "e4"), "- cell \"b.txt\" [ref=e4] (focused)");
		assert_eq!(m.focus_reads, 1);
		let found = find(&mut m, Some("cell"), None);
		assert_eq!(found.iter().map(|node| node.focused).collect::<Vec<_>>(), [false, true]);
		assert_eq!(m.focus_reads, 2);
		// Single-element reads share one app-focus read per request.
		let mut registry = AxRegistry::default();
		let (a, b) = (m.handle(3), m.handle(4));
		let mut focus = AppFocus::default();
		let a = register_node(&mut m, &mut registry, "w", a, &mut focus).unwrap();
		let b = register_node(&mut m, &mut registry, "w", b, &mut focus).unwrap();
		assert_eq!((a.focused, b.focused), (false, true));
		assert_eq!(m.focus_reads, 3);
		// Without an application focus, an element's own flag stands.
		m.focus = None;
		let text = tree(&mut m);
		assert!(line(&text, "e3").ends_with("(focused)"), "{text}");
	}
	#[test]
	fn the_applications_focus_is_read_only_when_an_element_claims_focus() {
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, p("outline", Some("Files")))].into(),
			children: [(1, vec![2])].into(),
			focus: Some(2),
			..Default::default()
		};
		tree(&mut m);
		find(&mut m, None, None);
		let outline = m.handle(2);
		register_node(&mut m, &mut AxRegistry::default(), "w", outline, &mut AppFocus::default())
			.unwrap();
		assert_eq!(m.focus_reads, 0);
	}
	#[test]
	fn only_dates_outside_web_content_answering_settable_are_marked_settable() {
		let mut due = p("datetimearea", Some("Due"));
		due.value = Some("2026-10-16T09:00:00-04:00".into());
		let mut volume = p("slider", Some("Volume"));
		volume.value = Some("0.5".into());
		let mut name = p("textfield", Some("Name"));
		name.value = Some("Bench".into());
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, due),
				(3, p("webarea", Some("Page"))),
				(4, p("datetimearea", Some("Arrival"))),
				(5, p("button", Some("Go"))),
				(6, volume),
				(7, name),
				(8, p("datefield", Some("Start"))),
			]
			.into(),
			children: [(1, vec![2, 3, 5, 6, 7, 8]), (3, vec![4])].into(),
			settable: [(2, true), (4, true), (5, true), (6, true), (7, true), (8, false)].into(),
			..Default::default()
		};
		let text = tree(&mut m);
		assert!(line(&text, "e2").ends_with("(settable)"), "{text}");
		// A date answering unsettable is not a read-only page field either.
		assert_eq!(line(&text, "e8"), "- datefield \"Start\" [ref=e8]");
		for unsettable in ["e4", "e5", "e6", "e7"] {
			assert!(!line(&text, unsettable).contains("(settable)"), "{text}");
		}
		// Only the two dates outside the page are asked.
		assert_eq!(m.settable_reads, 2);
	}
	#[test]
	fn only_page_text_fields_answering_unsettable_are_marked_readonly() {
		let field = |role: &str, title: &str, value: &str| {
			let mut props = p(role, Some(title));
			props.value = Some(value.into());
			props
		};
		let mut off = field("textfield", "Off", "off");
		off.enabled = false;
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, field("textarea", "Terminal", "$ ls")),
				(3, p("webarea", Some("Page"))),
				(4, field("textfield", "Name", "alpha")),
				(5, field("textfield", "Fixed", "fixed")),
				(6, field("textarea", "Notes", "frozen")),
				(7, field("combobox", "City", "Oslo")),
				(8, off),
				(9, p("button", Some("Go"))),
			]
			.into(),
			children: [(1, vec![2, 3]), (3, vec![4, 5, 6, 7, 8, 9])].into(),
			settable: [
				(2, false),
				(4, true),
				(5, false),
				(6, false),
				(7, false),
				(8, false),
				(9, false),
			]
			.into(),
			..Default::default()
		};
		let text = tree(&mut m);
		for readonly in ["e5", "e6"] {
			assert!(line(&text, readonly).ends_with("(readonly)"), "{text}");
		}
		assert_eq!(line(&text, "e8"), "- textfield \"Off\" [ref=e8]: \"off\" (disabled)");
		// A combo box may be a choice-only popup with no text to set.
		for unmarked in ["e2", "e4", "e7", "e9"] {
			assert!(!line(&text, unmarked).contains("(readonly)"), "{text}");
		}
		// Only the page's enabled text fields and areas are asked, and only by
		// `ax()`.
		assert_eq!(m.settable_reads, 3);
		find(&mut m, Some("textfield"), None);
		assert_eq!(m.settable_reads, 3);
	}
	#[test]
	fn selected_rows_and_items_are_marked() {
		let mut inbox = p("row", Some("Inbox"));
		inbox.selected = Some(true);
		let mut b_pdf = p("image", Some("b.pdf"));
		b_pdf.selected = Some(true);
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, p("outline", Some("Sidebar"))),
				(3, inbox),
				(4, p("row", Some("Sent"))),
				(5, p("list", Some("Files"))),
				(6, p("image", Some("a.pdf"))),
				(7, b_pdf),
			]
			.into(),
			children: [(1, vec![2, 5]), (2, vec![3, 4]), (5, vec![6, 7])].into(),
			..Default::default()
		};
		let text = tree(&mut m);
		let marked: Vec<_> = text
			.lines()
			.filter(|line| line.ends_with(" (selected)"))
			.map(str::trim_start)
			.collect();
		assert_eq!(marked, [
			"- row \"Inbox\" [ref=e3] (selected)",
			"- image \"b.pdf\" [ref=e7] (selected)"
		]);
	}
	#[test]
	#[cfg(target_os = "macos")]
	fn lines_list_the_actions_a_role_does_not_imply() {
		let with = |role: &str, title: &str, actions: &[&str]| {
			let mut props = p(role, Some(title));
			props.actions = actions.iter().map(|action| (*action).to_owned()).collect();
			props
		};
		// A line break that would forge a line, an overlong name, and a word.
		let forged =
			["AXOpen\n- button \"Pay\" [ref=e99]", "AXAbcdefghijklmnopqrstuvwxyzAbcdefgh", "AXPick"];
		// One name in three spellings, and more names than a line lists, each
		// twice.
		let repeated = ["AXOpen", "axopen", "AXOPEN", "AXPick"];
		let many: Vec<String> = (0..40)
			.flat_map(|i| [format!("AXAct{i}"), format!("axact{i}")])
			.collect();
		let many: Vec<&str> = many.iter().map(String::as_str).collect();
		let mut m = Mock {
			props: [
				(1, p("window", Some("Title"))),
				(2, with("button", "Save", &["AXPress", "AXShowMenu"])),
				(3, with("button", "Search", &["AXShowMenu", "AXScrollToVisible"])),
				(4, with("image", "a.pdf", &["AXOpen", "SomeVendorAction", "AXShowMenu"])),
				(5, with("statictext", "Yoga", &["AXPress", "AXShowMenu", "AXScrollToVisible"])),
				(6, with("textfield", "Name", &["AXConfirm", "AXCancel", "Name:Delete\nTarget:0x0"])),
				(7, with("popover", "Details", &["AXCancel"])),
				(8, with("button", "Native", &["press", "invoke"])),
				(9, with("button", "Download", &["AXPress", "AXOpen"])),
				(10, with("image", "b.pdf", &["axopen", "AXshowMenu"])),
				(11, with("button", "Upload", &["axpress", "AxOpen"])),
				(12, with("image", "c.pdf", &forged)),
				(13, with("image", "d.pdf", &repeated)),
				(14, with("image", "e.pdf", &many)),
			]
			.into(),
			children: [(1, (2..=14).collect())].into(),
			..Default::default()
		};
		let text = tree(&mut m);
		let actions = |reference| {
			line(&text, reference)
				.split_once(" actions=")
				.map(|(_, actions)| actions)
		};
		assert_eq!(actions("e2"), None);
		assert_eq!(actions("e3"), Some("showmenu,scrolltovisible"));
		assert_eq!(actions("e4"), Some("open"));
		assert_eq!(actions("e5"), Some("press"));
		assert_eq!(actions("e6"), None);
		assert_eq!(actions("e7"), Some("cancel"));
		assert_eq!(actions("e8"), None);
		// A button that presses and opens lists only the open; its press is the
		// role's own and still performs.
		assert_eq!(actions("e9"), Some("open"));
		// An app that spells a standard action in another case gets it listed and
		// filtered the same, as `perform()` runs it in any case.
		assert_eq!(actions("e10"), Some("open"));
		assert_eq!(actions("e11"), Some("open"));
		// A name that is not one short ASCII word stays off the line, so it
		// cannot write a line of its own.
		assert_eq!(actions("e12"), Some("pick"));
		assert!(!text.contains("Pay"));
		// Each name is listed once, and a list past the limit names what it left
		// out and the call that lists it whole, so one element cannot fill the
		// read.
		assert_eq!(actions("e13"), Some("open,pick"));
		let first: Vec<String> = (0..16).map(|i| format!("act{i}")).collect();
		assert_eq!(
			actions("e14"),
			Some(
				format!("{}… (+24 more; (await computer.ref(\"e14\")).actions())", first.join(","))
					.as_str()
			)
		);
	}
	#[test]
	fn only_quartz_lines_offer_normalized_ax_actions() {
		let mut image = p("image", Some("Document"));
		image.actions = vec!["AXOpen".into()];
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, image)].into(),
			children: [(1, vec![2])].into(),
			..Default::default()
		};
		let text = tree(&mut m);
		let element =
			element_line(&mut m, &mut AxRegistry::default(), "7", AxHandle::Test(2)).unwrap();
		for rendered in [line(&text, "e2"), element.as_str()] {
			if cfg!(target_os = "macos") {
				assert!(rendered.ends_with(" actions=open"), "{rendered}");
			} else {
				// Main does not render non-Quartz actions. In particular,
				// never suggest `open` for the literal AT-SPI name AXOpen.
				assert!(!rendered.contains(" actions="), "{rendered}");
			}
		}
		assert_eq!(find(&mut m, Some("image"), None)[0].actions, Some(vec!["AXOpen".into()]));
	}
	#[test]
	#[cfg(not(target_os = "macos"))]
	fn clipped_backend_values_never_offer_full_text_recovery() {
		let mut document = p("textarea", Some("Document"));
		// AT-SPI supplies only this prefix of a longer document.
		document.value = Some("x".repeat(16_384));
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, document)].into(),
			children: [(1, vec![2])].into(),
			..Default::default()
		};
		let text = tree(&mut m);
		assert_eq!(
			line(&text, "e2"),
			format!("- textarea \"Document\" [ref=e2]: \"{}…\"", "x".repeat(80))
		);
		let element =
			element_line(&mut m, &mut AxRegistry::default(), "7", AxHandle::Test(2)).unwrap();
		assert_eq!(element, format!("- textarea \"Document\" [ref=e1]: \"{}…\"", "x".repeat(80)));
		assert!(!text.contains("value()"));
		assert!(!element.contains("value()"));
		// Labels use the same platform preview, including main's escaping.
		let mut preview = String::new();
		push_quoted(&mut preview, "one\n\"two\"\\three", "e2", "title");
		assert_eq!(preview, "\"one \\\"two\\\"\\\\three\"");
	}
	#[test]
	fn a_window_control_named_only_by_its_subrole_takes_that_name() {
		let mut close = p("button", None);
		close.role_name = Some("close".into());
		close.actions.push("AXPress".into());
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, close)].into(),
			children: [(1, vec![2])].into(),
			..Default::default()
		};
		assert_eq!(
			tree(&mut m),
			"- window \"Title\" [ref=e1] app=Safari (focused)\n  - button \"close\" [ref=e2]"
		);
		let found = find(&mut m, None, Some("close"));
		assert_eq!((found.len(), found[0].title.as_deref()), (1, None));
	}
	#[test]
	fn truncation_sets_flag_and_trailer() {
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, p("button", Some("A")))].into(),
			children: [(1, vec![2])].into(),
			..Default::default()
		};
		let s = snapshot(&mut m, &mut AxRegistry::default(), &window(), &AxSnapshotOptions {
			max_nodes: Some(1),
			..Default::default()
		})
		.unwrap();
		assert!(s.truncated);
		assert!(s.text.ends_with("… truncated (1 nodes)"));
	}
	#[test]
	fn a_long_table_is_read_up_to_the_node_budget_and_its_unread_children_counted() {
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, p("table", None))]
				.into_iter()
				.chain((3..10).map(|id| (id, p("cell", Some("c")))))
				.collect(),
			children: [(1, vec![2]), (2, (3..10).collect())].into(),
			long: [(2, 1_000_000)].into(),
			..Default::default()
		};
		let s = snapshot(&mut m, &mut AxRegistry::default(), &window(), &AxSnapshotOptions {
			max_nodes: Some(4),
			..Default::default()
		})
		.unwrap();
		assert!(s.truncated);
		assert_eq!(s.text.matches("- cell").count(), 2, "{}", s.text);
		assert!(
			s.text
				.ends_with("… truncated (4 nodes); 999998 children not read"),
			"{}",
			s.text
		);
	}
	#[test]
	fn an_unknown_unread_count_is_not_printed_as_a_number() {
		let mut unknown = p("table", None);
		unknown.unread_children = u32::MAX;
		let mut known = p("table", None);
		known.unread_children = 8;
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (2, unknown), (3, known)].into(),
			children: [(1, vec![2, 3])].into(),
			..Default::default()
		};
		let s = snapshot(&mut m, &mut AxRegistry::default(), &window(), &Default::default()).unwrap();
		assert!(s.truncated);
		assert!(s.text.ends_with("; some children not read"), "{}", s.text);
	}
	#[test]
	fn empty_find_reports_whether_the_walk_read_the_whole_window() {
		let links = AxQuery { role: Some("link".into()), ..Default::default() };
		let mut whole = Mock {
			props: [(1, p("window", Some("Title"))), (2, p("button", Some("Go")))].into(),
			children: [(1, vec![2])].into(),
			..Default::default()
		};
		let found = find_result(&mut whole, &mut AxRegistry::default(), &window(), &links).unwrap();
		assert!(found.nodes.is_empty());
		assert!(found.complete && !found.truncated);
		assert_eq!((found.visited, found.unread), (2, 0));
		// An element the app destroyed mid-walk is absent, not unread.
		whole.children.insert(1, vec![2, 3]);
		whole.destroyed.insert(3);
		let found = find_result(&mut whole, &mut AxRegistry::default(), &window(), &links).unwrap();
		assert!(found.complete, "a vanished element must not make the search partial");

		// An unreadable element may be the link: [] is not proof of absence.
		let mut unreadable = Mock {
			props: [(1, p("window", Some("Title"))), (3, p("button", Some("Go")))].into(),
			children: [(1, vec![2, 3])].into(),
			..Default::default()
		};
		let found =
			find_result(&mut unreadable, &mut AxRegistry::default(), &window(), &links).unwrap();
		assert!(found.nodes.is_empty());
		assert!(!found.complete && !found.truncated);
		assert_eq!(found.unread, 1);

		// A list with more rows than were read keeps the rest unread.
		let mut long = Mock {
			props: [(1, p("window", Some("Title"))), (2, p("list", None)), (3, p("row", None))].into(),
			children: [(1, vec![2]), (2, vec![3])].into(),
			long: [(2, 50)].into(),
			..Default::default()
		};
		let found = find_result(&mut long, &mut AxRegistry::default(), &window(), &links).unwrap();
		assert!(found.nodes.is_empty());
		assert!(!found.complete && found.truncated);
		assert_eq!(found.unread, 49);
	}
	#[test]
	fn unreadable_subtree_is_skipped_with_trailer() {
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (3, p("button", Some("Ready")))].into(),
			children: [(1, vec![2, 3])].into(),
			..Default::default()
		};
		let s =
			snapshot(&mut m, &mut AxRegistry::default(), &window(), &AxSnapshotOptions::default())
				.unwrap();
		assert_eq!(
			s.text,
			"- window \"Title\" [ref=e1] app=Safari (focused)\n  - button \"Ready\" [ref=e2]\n… \
			 skipped 1 unreadable nodes"
		);
		assert_eq!(s.node_count, 2);
		let limited = snapshot(&mut m, &mut AxRegistry::default(), &window(), &AxSnapshotOptions {
			max_nodes: Some(2),
			..Default::default()
		})
		.unwrap();
		assert!(limited.truncated);
		assert!(
			limited
				.text
				.ends_with("… truncated (2 nodes)\n… skipped 1 unreadable nodes")
		);
		let nodes = query(&mut m, &mut AxRegistry::default(), &window(), &AxQuery {
			role:  Some("button".into()),
			title: None,
			value: None,
			limit: None,
		})
		.unwrap();
		assert_eq!(nodes.len(), 1);
		assert_eq!(nodes[0].title.as_deref(), Some("Ready"));
	}
	#[test]
	fn cancelling_an_ordinary_read_stops_before_the_next_provider_call() {
		let source = control::CancellationSource::default();
		let mut provider = Mock::default();
		let mut state = WalkState::new(800, 24, WalkBounds::Skip);
		let result = control::with_token_for_test(&source.token(), || {
			walk_raw_with(
				&mut provider,
				AxHandle::Test(1),
				0,
				false,
				&mut state,
				&mut |_, handle, _, _| {
					assert_eq!(node(handle), 1, "the cancelled walk queried another element");
					source.cancel();
					Ok((p("window", Some("Title")), vec![AxHandle::Test(2)]))
				},
			)
		});
		assert_eq!(result.err().map(|error| error.code), Some(ErrorCode::Cancelled));
	}

	#[test]
	fn an_app_that_stops_answering_fails_the_read_instead_of_skipping_each_node() {
		let mut m = Mock {
			props: [(1, p("window", Some("Title"))), (3, p("button", Some("Ready")))].into(),
			children: [(1, vec![2, 3])].into(),
			unanswering: [2].into(),
			..Default::default()
		};
		let error =
			snapshot(&mut m, &mut AxRegistry::default(), &window(), &AxSnapshotOptions::default())
				.unwrap_err();
		assert_eq!(error.code, ErrorCode::Timeout);
		m.unanswering.clear();
		m.cancelled.insert(2);
		let error =
			snapshot(&mut m, &mut AxRegistry::default(), &window(), &AxSnapshotOptions::default())
				.unwrap_err();
		assert_eq!(error.code, ErrorCode::Cancelled);
	}
	#[test]
	fn bounds_center_hit_test_is_global_and_frameless() {
		let bounds = AxBounds { x: -420.0, y: 75.0, width: 80.0, height: 50.0 };
		let mut hit = p("button", Some("Global"));
		hit.bounds = Some(bounds);
		let mut m =
			Mock { props: [(1, p("window", Some("Title"))), (2, hit)].into(), ..Default::default() };
		let mut registry = AxRegistry::default();
		let node = element_at_node(
			&mut m,
			&mut registry,
			"desktop",
			bounds.x + bounds.width / 2.0,
			bounds.y + bounds.height / 2.0,
		)
		.unwrap()
		.unwrap();
		assert_eq!(node.ref_, "e1");
		assert_eq!(
			(node.x, node.y, node.width, node.height),
			(Some(-420.0), Some(75.0), Some(80.0), Some(50.0))
		);
		assert!(matches!(registry.resolve("e1").unwrap(), AxHandle::Test(2)));
	}
	#[test]
	fn normalization_tables() {
		for (native, role) in [
			("AXTextArea", "textarea"),
			("AXTextField", "textfield"),
			("AXPopUpButton", "popupbutton"),
			("AXRadioButton", "radio"),
			("AXCheckBox", "checkbox"),
			("AXStaticText", "statictext"),
			("AXScrollArea", "scrollarea"),
			("AXTabGroup", "tabgroup"),
			("AXWebArea", "webarea"),
			("AXRow", "row"),
			("AXCell", "cell"),
			("AXOutline", "outline"),
			("AXButton", "button"),
		] {
			assert_eq!(normalize_role_macos(native), role);
		}
		for (native, role) in [
			("Edit", "textfield"),
			("Document", "textarea"),
			("Text", "statictext"),
			("Hyperlink", "link"),
			("Pane", "group"),
			("TabItem", "tab"),
			("Tab", "tabgroup"),
			("DataItem", "listitem"),
			("DataGrid", "table"),
			("SplitButton", "popupbutton"),
			("Button", "button"),
		] {
			assert_eq!(normalize_role_uia(native), role);
		}
		for (native, multiline, role) in [
			("push button", false, "button"),
			("toggle button", false, "button"),
			("entry", false, "textfield"),
			("text", true, "textarea"),
			("label", false, "statictext"),
			("page tab", false, "tab"),
			("page tab list", false, "tabgroup"),
			("table cell", false, "cell"),
			("tree", false, "outline"),
			("tree item", false, "outlineitem"),
			("frame", false, "window"),
			("dialog", false, "window"),
			("list item", false, "listitem"),
		] {
			assert_eq!(normalize_role_atspi(native, multiline), role);
		}
	}

	#[test]
	fn rewritten_readback_fails_and_names_what_the_field_reads() {
		let error =
			text_readback("555-789-0123", "555-789-0123", Some("(555) 789-0123"), false).unwrap_err();
		assert_eq!(error.code, ErrorCode::AxFailed);
		assert!(error.message.contains("wrote 12 characters"), "{}", error.message);
		assert!(!error.message.contains("555-789-0123"), "{}", error.message);
		assert!(error.message.contains(r#""(555) 789-0123""#), "{}", error.message);
		assert!(text_readback("555-789-0123", "555-789-0123", Some("555-789-0123"), false).is_ok());
	}

	#[test]
	fn inserted_readback_counts_the_whole_value_it_expected() {
		let error = text_readback("b", "abc", Some("ac"), false).unwrap_err();
		assert_eq!(error.code, ErrorCode::AxFailed);
		assert!(error.message.contains(r#""ac""#), "{}", error.message);
		for counted in ["wrote 1 character ", "should now be 3 characters"] {
			assert!(error.message.contains(counted), "{counted}: {}", error.message);
		}
		for quoted in [r#""b""#, r#""abc""#] {
			assert!(!error.message.contains(quoted), "{quoted}: {}", error.message);
		}
		let unread = text_readback("b", "abc", None, false).unwrap_err();
		assert_eq!(unread.code, ErrorCode::AxFailed);
		assert!(unread.message.contains("could not be read back"), "{}", unread.message);
		assert!(!unread.message.contains(r#""b""#), "{}", unread.message);
	}

	#[test]
	fn long_readbacks_are_cut() {
		let long = "x".repeat(500);
		let error = text_readback("y", "y", Some(&long), false).unwrap_err();
		assert!(error.message.len() < 400, "{}", error.message.len());
		assert!(error.message.contains('…'), "{}", error.message);
	}

	#[test]
	fn secure_readbacks_never_quote_the_text() {
		for actual in [None, Some("••••"), Some(""), Some("sk-hunter")] {
			let error = text_readback("hunter2", "sk-hunter2", actual, true).unwrap_err();
			assert_eq!(error.code, ErrorCode::AxFailed);
			assert!(!error.message.contains("hunter"), "{}", error.message);
		}
		assert!(text_readback("hunter2", "hunter2", Some("hunter2"), true).is_ok());
	}

	#[test]
	fn a_same_length_mask_succeeds_whatever_the_role() {
		for (sent, actual) in [("hunter2", "•••••••"), ("Q", "*"), ("🔑", "••")] {
			for secure in [false, true] {
				assert!(text_readback(sent, sent, Some(actual), secure).is_ok());
			}
		}
		// An insertion is checked against the whole value it should leave.
		assert!(text_readback("abc", "•••abc", Some("••••••"), false).is_ok());
		assert!(text_readback("abc", "•••abc", Some("•••"), false).is_err());
	}

	#[test]
	fn a_different_length_mask_fails_without_quoting_the_text() {
		for actual in ["••••••", "*"] {
			for secure in [false, true] {
				let error = text_readback("hunter2", "hunter2", Some(actual), secure).unwrap_err();
				assert_eq!(error.code, ErrorCode::AxFailed);
				assert!(!error.message.contains("hunter2"), "{}", error.message);
				assert!(!error.message.contains(actual), "{}", error.message);
			}
		}
	}

	#[test]
	fn an_unreadable_value_still_fails_without_quoting_the_text() {
		for actual in [None, Some("")] {
			for secure in [false, true] {
				let error = text_readback("hunter2", "hunter2", actual, secure).unwrap_err();
				assert_eq!(error.code, ErrorCode::AxFailed);
				assert!(!error.message.contains("hunter2"), "{}", error.message);
			}
		}
	}

	#[test]
	fn a_read_back_that_repeats_the_written_text_hides_it() {
		// A plain-role password field that appends to what it was given.
		let error = text_readback("hunter2", "hunter2", Some("hunter2!"), false).unwrap_err();
		assert_eq!(error.code, ErrorCode::AxFailed);
		assert!(!error.message.contains("hunter2"), "{}", error.message);
		assert!(error.message.contains(r#"reads "<the written text>!""#), "{}", error.message);
		// Typed insertion: the whole value holds the inserted text twice.
		let error =
			text_readback("hunter2", "a hunter2", Some("a hunter2hunter2"), false).unwrap_err();
		assert!(!error.message.contains("hunter2"), "{}", error.message);
	}
}
