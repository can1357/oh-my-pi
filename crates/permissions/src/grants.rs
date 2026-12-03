//! Pure-Rust persistent (`redb`) and session-scoped permission grant storage.
//!
//! `redb` acquires an exclusive OS file lock for the lifetime of a `Database`
//! handle. To support multiple concurrent `omp` processes sharing
//! `<agentDir>/permissions.redb` cleanly:
//! - Persistent grants are cached in memory keyed by `(len, mtime_nanos,
//!   header_hash, ...)` of the `.redb` file.
//! - Disk reads open `redb::ReadOnlyDatabase` (shared lock, zero writes so the
//!   file header and mtime never churn), and disk writes open `redb::Database`
//!   with bounded retry on `DatabaseError::DatabaseAlreadyOpen`, committing and
//!   dropping the handle immediately.

use std::{
	collections::HashMap,
	fs,
	io::Read,
	path::{Path, PathBuf},
	sync::atomic::{AtomicU64, Ordering},
	thread,
	time::{Duration, SystemTime, UNIX_EPOCH},
};

use parking_lot::RwLock;
use redb::{
	Database, DatabaseError, ReadOnlyDatabase, ReadableDatabase, ReadableTable, TableDefinition,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use xxhash_rust::xxh64::xxh64;

use crate::types::{GrantScope, PermissionGrantSpec, PolicyScope};

const GRANTS_TABLE: TableDefinition<&str, &str> = TableDefinition::new("grants");
/// Store metadata kept apart from `grants`, which `clear_all` deletes.
const META_TABLE: TableDefinition<&str, &str> = TableDefinition::new("meta");
const LEGACY_MIGRATION_DONE: &str = "legacy_migration_done";
const DB_FILENAME: &str = "permissions.redb";
const READ_LOCK_RETRY_BUDGET: Duration = Duration::from_millis(250);
const WRITE_LOCK_RETRY_BUDGET: Duration = Duration::from_secs(3);

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredGrantRecord {
	fact:       Value,
	created_at: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct FileFingerprint {
	len:         u64,
	mtime_nanos: u128,
	header_hash: u64,
	#[cfg(unix)]
	dev:         u64,
	#[cfg(unix)]
	ino:         u64,
	#[cfg(unix)]
	ctime_nanos: i128,
}

#[derive(Debug, Default)]
struct PersistentCache {
	fingerprint: Option<FileFingerprint>,
	grants:      Vec<PermissionGrantSpec>,
}

/// Errors returned by persistent grant storage operations.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum GrantStoreError {
	#[error("failed to create grant directory {path}: {source}")]
	CreateDir { path: PathBuf, source: std::io::Error },
	#[error("persistent grant storage error: {0}")]
	Storage(#[source] Box<dyn std::error::Error + Send + Sync>),
	#[error("grant serialization error: {0}")]
	Json(#[from] serde_json::Error),
}

impl GrantStoreError {
	fn storage(err: impl std::error::Error + Send + Sync + 'static) -> Self {
		Self::Storage(Box::new(err))
	}
}
/// Manages both persistent `redb` grants (per `agent_dir`) and in-memory
/// session grants (per `session_id`).
#[derive(Debug)]
pub struct GrantStore {
	db_path:    PathBuf,
	generation: AtomicU64,
	persistent: RwLock<PersistentCache>,
	sessions:   RwLock<HashMap<String, HashMap<String, PermissionGrantSpec>>>,
}

fn is_anonymous_session(session_id: &str) -> bool {
	session_id.is_empty() || session_id == "__anonymous__"
}

impl GrantStore {
	/// Create a grant store backed by `<agent_dir>/permissions.redb`.
	#[must_use]
	pub fn new(agent_dir: impl AsRef<Path>) -> Self {
		Self {
			db_path:    agent_dir.as_ref().join(DB_FILENAME),
			generation: AtomicU64::new(0),
			persistent: RwLock::new(PersistentCache::default()),
			sessions:   RwLock::new(HashMap::new()),
		}
	}

	/// Return all active grants (persistent + session) for `session_id`.
	#[must_use]
	pub fn list_active(&self, session_id: &str) -> Vec<PermissionGrantSpec> {
		let mut out = self.list_persistent();
		if !is_anonymous_session(session_id)
			&& let Some(session_map) = self.sessions.read().get(session_id)
		{
			let mut session_grants: Vec<PermissionGrantSpec> = session_map.values().cloned().collect();
			session_grants.sort_by(|a, b| a.key.cmp(&b.key));
			out.extend(session_grants);
		}
		out
	}

	/// Check which keys in `keys` are currently present in persistent or
	/// session grants without cloning or serializing the full grant set.
	#[must_use]
	pub fn has_grants(&self, session_id: &str, keys: &[String]) -> Vec<String> {
		if keys.is_empty() {
			return Vec::new();
		}
		let mut present = Vec::new();
		let persistent = self.list_persistent();
		let sessions = self.sessions.read();
		let session_map = if is_anonymous_session(session_id) {
			None
		} else {
			sessions.get(session_id)
		};
		for key in keys {
			let in_persistent = persistent
				.binary_search_by(|g| g.key.as_str().cmp(key.as_str()))
				.is_ok();
			let in_session = session_map
				.is_some_and(|map| map.contains_key(key) || map.values().any(|g| g.key == *key));
			if in_persistent || in_session {
				present.push(key.clone());
			}
		}
		present
	}

	/// Return `(operator_grants, project_grants)` derived from a single DB read.
	/// - Operator (`PolicyScope::User`) sees ONLY operator-issued grants
	///   (`issuer != Project`).
	/// - Project (`PolicyScope::Project`) sees operator grants plus
	///   project-issued grants for `workspace_cwd`.
	#[must_use]
	pub fn list_active_for_layers(
		&self,
		session_id: &str,
		workspace_cwd: &str,
		include_project: bool,
	) -> (Vec<PermissionGrantSpec>, Vec<PermissionGrantSpec>) {
		let mut all = self.list_active(session_id);
		if !include_project {
			all.retain(|g| g.issuer != Some(PolicyScope::Project));
			return (all, Vec::new());
		}
		let mut op = Vec::with_capacity(all.len());
		let mut proj = Vec::with_capacity(all.len());
		for g in all {
			if g.issuer == Some(PolicyScope::Project) {
				if g.workspace_cwd.as_deref() == Some(workspace_cwd) {
					proj.push(g);
				}
			} else {
				proj.push(g.clone());
				op.push(g);
			}
		}
		(op, proj)
	}

	/// Load persistent grants, using the metadata-keyed in-memory cache when
	/// fresh. Fails closed (returns empty and invalidates cache) if the DB
	/// fingerprint changed and reload fails.
	#[must_use]
	pub fn list_persistent(&self) -> Vec<PermissionGrantSpec> {
		let seen_gen = self.generation.load(Ordering::Acquire);
		let current_fp = file_fingerprint(&self.db_path);
		if current_fp.is_none() {
			self.invalidate_cache();
			return Vec::new();
		}
		{
			let cache = self.persistent.read();
			if cache.fingerprint == current_fp {
				return cache.grants.clone();
			}
		}
		if let Ok(loaded) = self.read_all_from_disk() {
			let mut cache = self.persistent.write();
			if self.generation.load(Ordering::Acquire) == seen_gen {
				cache.fingerprint = current_fp;
				cache.grants.clone_from(&loaded);
			}
			loaded
		} else {
			self.invalidate_cache();
			Vec::new()
		}
	}

	/// Record one session or persistent grant.
	/// Project-issued grants are restricted to session scope and namespaced so
	/// they cannot overwrite operator grants or persist across sessions.
	pub fn record(
		&self,
		session_id: &str,
		mut grant: PermissionGrantSpec,
	) -> Result<(), GrantStoreError> {
		if grant.issuer == Some(PolicyScope::Project) {
			if is_anonymous_session(session_id) {
				return Ok(());
			}
			grant.scope = GrantScope::Session;
			let map_key =
				format!("__proj__\0{}\0{}", grant.workspace_cwd.as_deref().unwrap_or(""), grant.key);
			let mut sessions = self.sessions.write();
			sessions
				.entry(session_id.to_owned())
				.or_default()
				.insert(map_key, grant);
			return Ok(());
		}
		match grant.scope {
			GrantScope::Session => {
				if is_anonymous_session(session_id) {
					return Ok(());
				}
				let mut sessions = self.sessions.write();
				sessions
					.entry(session_id.to_owned())
					.or_default()
					.insert(grant.key.clone(), grant);
				Ok(())
			},
			GrantScope::Persistent => self.import_persistent(&[grant]),
		}
	}

	/// Bulk-insert persistent grants in a single ACID `redb` write transaction.
	pub fn import_persistent(&self, grants: &[PermissionGrantSpec]) -> Result<(), GrantStoreError> {
		let eligible = eligible_persistent(grants);
		if eligible.is_empty() {
			return Ok(());
		}
		self.with_write_txn(|write_txn| {
			insert_grants(write_txn, &eligible)?;
			Ok(true)
		})?;
		Ok(())
	}

	/// Import legacy grants at most once per store: one write transaction checks
	/// the migration marker, then inserts `grants` and sets it. Returns `false`
	/// when a prior import (or `clear_all`) already set the marker.
	pub fn import_legacy_once(
		&self,
		grants: &[PermissionGrantSpec],
	) -> Result<bool, GrantStoreError> {
		self.with_write_txn(|write_txn| {
			let already_done = mark_legacy_migration_done(write_txn, false)?;
			if already_done {
				return Ok(false);
			}
			insert_grants(write_txn, &eligible_persistent(grants))?;
			Ok(true)
		})
	}

	/// Clear in-memory session grants for `session_id`.
	pub fn clear_session(&self, session_id: &str) {
		self.sessions.write().remove(session_id);
	}

	/// Clear only in-memory session grants whose `key` starts with `prefix`.
	pub fn clear_session_prefix(&self, session_id: &str, prefix: &str) {
		self.retain_session_grants(session_id, |grant| !grant.key.starts_with(prefix));
	}

	fn retain_session_grants(
		&self,
		session_id: &str,
		mut keep: impl FnMut(&PermissionGrantSpec) -> bool,
	) -> usize {
		let mut sessions = self.sessions.write();
		let Some(session_map) = sessions.get_mut(session_id) else {
			return 0;
		};
		let before = session_map.len();
		session_map.retain(|_, grant| keep(grant));
		let removed = before - session_map.len();
		if session_map.is_empty() {
			sessions.remove(session_id);
		}
		removed
	}

	/// Revoke a single grant by `scope` and `key`, returning `true` if a grant
	/// was removed.
	pub fn revoke(
		&self,
		session_id: &str,
		scope: GrantScope,
		key: &str,
	) -> Result<bool, GrantStoreError> {
		self.revoke_matching(session_id, scope, key, None, None)
	}

	/// Revoke a grant matching `scope`, `key`, and optional `(issuer,
	/// workspace_cwd)` identity. When `issuer` is `Some(PolicyScope::User)`,
	/// only operator-issued grants (`issuer != Some(Project)`) match; when
	/// `Some(PolicyScope::Project)`, only project-issued grants for
	/// `workspace_cwd` match.
	pub fn revoke_matching(
		&self,
		session_id: &str,
		scope: GrantScope,
		key: &str,
		issuer: Option<PolicyScope>,
		workspace_cwd: Option<&str>,
	) -> Result<bool, GrantStoreError> {
		match scope {
			GrantScope::Session => Ok(self.retain_session_grants(session_id, |g| {
				if g.key != key {
					return true;
				}
				match issuer {
					None => false,
					Some(PolicyScope::User) => g.issuer == Some(PolicyScope::Project),
					Some(PolicyScope::Project) => {
						g.issuer != Some(PolicyScope::Project)
							|| g.workspace_cwd.as_deref() != workspace_cwd
					},
				}
			}) > 0),
			GrantScope::Persistent => {
				if issuer == Some(PolicyScope::Project) || !self.db_path.exists() {
					return Ok(false);
				}
				self.with_write_txn(|write_txn| {
					let mut table = match write_txn.open_table(GRANTS_TABLE) {
						Ok(table) => table,
						Err(redb::TableError::TableDoesNotExist(_)) => return Ok(false),
						Err(err) => return Err(GrantStoreError::storage(err)),
					};
					let removed = table
						.remove(key)
						.map_err(GrantStoreError::storage)?
						.is_some();
					Ok(removed)
				})
			},
		}
	}

	/// Clear all persistent (`redb`) and in-memory session grants, and set the
	/// legacy migration marker so a cleared store is never re-imported.
	pub fn clear_all(&self) -> Result<(), GrantStoreError> {
		self.sessions.write().clear();
		self.with_write_txn(|write_txn| {
			let _ = write_txn
				.delete_table(GRANTS_TABLE)
				.map_err(GrantStoreError::storage)?;
			mark_legacy_migration_done(write_txn, true)?;
			Ok(true)
		})?;
		Ok(())
	}

	/// Run a short-lived `redb` write transaction, committing when `f` returns
	/// `Ok(true)` or aborting on `Ok(false)`, dropping the DB handle before
	/// invalidating the cache.
	fn with_write_txn<F>(&self, f: F) -> Result<bool, GrantStoreError>
	where
		F: FnOnce(&redb::WriteTransaction) -> Result<bool, GrantStoreError>,
	{
		if let Some(parent) = self.db_path.parent() {
			fs::create_dir_all(parent)
				.map_err(|source| GrantStoreError::CreateDir { path: parent.to_path_buf(), source })?;
		}
		let db = open_or_create_with_retry(&self.db_path)?;
		let committed = {
			let write_txn = db.begin_write().map_err(GrantStoreError::storage)?;
			if f(&write_txn)? {
				write_txn.commit().map_err(GrantStoreError::storage)?;
				true
			} else {
				write_txn.abort().map_err(GrantStoreError::storage)?;
				false
			}
		};
		drop(db);
		if committed {
			self.invalidate_cache();
		}
		Ok(committed)
	}

	fn invalidate_cache(&self) {
		let mut cache = self.persistent.write();
		self.generation.fetch_add(1, Ordering::Release);
		cache.fingerprint = None;
		cache.grants.clear();
	}

	fn read_all_from_disk(&self) -> Result<Vec<PermissionGrantSpec>, GrantStoreError> {
		let read_txn = match open_readonly_with_retry(&self.db_path) {
			Ok(db) => db.begin_read().map_err(GrantStoreError::storage)?,
			Err(ReadOpenError::RepairAborted) => {
				// Prior process crashed mid-write; run one-time writable recovery.
				let db = open_existing_writable_with_retry(&self.db_path)?;
				db.begin_read().map_err(GrantStoreError::storage)?
			},
			Err(ReadOpenError::Other(err)) => return Err(err),
		};
		let table = match read_txn.open_table(GRANTS_TABLE) {
			Ok(table) => table,
			Err(redb::TableError::TableDoesNotExist(_)) => return Ok(Vec::new()),
			Err(err) => return Err(GrantStoreError::storage(err)),
		};
		let mut grants = Vec::new();
		for entry in table.iter().map_err(GrantStoreError::storage)? {
			let (k, v) = entry.map_err(GrantStoreError::storage)?;
			if let Ok(record) = serde_json::from_str::<StoredGrantRecord>(v.value()) {
				grants.push(PermissionGrantSpec {
					scope:         GrantScope::Persistent,
					key:           k.value().to_owned(),
					fact:          record.fact,
					issuer:        Some(PolicyScope::User),
					workspace_cwd: None,
				});
			}
		}
		grants.sort_by(|a, b| a.key.cmp(&b.key));
		Ok(grants)
	}
}
fn mark_legacy_migration_done(
	write_txn: &redb::WriteTransaction,
	overwrite: bool,
) -> Result<bool, GrantStoreError> {
	let mut meta = write_txn
		.open_table(META_TABLE)
		.map_err(GrantStoreError::storage)?;
	let already_done = meta
		.get(LEGACY_MIGRATION_DONE)
		.map_err(GrantStoreError::storage)?
		.is_some();
	if overwrite || !already_done {
		let now = unix_timestamp_secs().to_string();
		meta
			.insert(LEGACY_MIGRATION_DONE, now.as_str())
			.map_err(GrantStoreError::storage)?;
	}
	Ok(already_done)
}

/// Project-issued grants never persist.
fn eligible_persistent(grants: &[PermissionGrantSpec]) -> Vec<&PermissionGrantSpec> {
	grants
		.iter()
		.filter(|g| g.issuer != Some(PolicyScope::Project))
		.collect()
}

fn insert_grants(
	write_txn: &redb::WriteTransaction,
	grants: &[&PermissionGrantSpec],
) -> Result<(), GrantStoreError> {
	let now = unix_timestamp_secs();
	let mut table = write_txn
		.open_table(GRANTS_TABLE)
		.map_err(GrantStoreError::storage)?;
	for grant in grants {
		let payload = serde_json::to_string(&StoredGrantRecord {
			fact:       grant.fact.clone(),
			created_at: now,
		})?;
		table
			.insert(grant.key.as_str(), payload.as_str())
			.map_err(GrantStoreError::storage)?;
	}
	Ok(())
}

fn file_fingerprint(path: &Path) -> Option<FileFingerprint> {
	let mut file = fs::File::open(path).ok()?;
	let meta = file.metadata().ok()?;
	let mtime_nanos = meta
		.modified()
		.ok()
		.and_then(|t| t.duration_since(UNIX_EPOCH).ok())
		.map_or(0, |d| d.as_nanos());
	let mut header = [0u8; 4096];
	let mut read_len = 0usize;
	while read_len < header.len() {
		match file.read(&mut header[read_len..]) {
			Ok(0) => break,
			Ok(n) => read_len += n,
			Err(err) if err.kind() == std::io::ErrorKind::Interrupted => {},
			Err(_) => return None,
		}
	}
	let header_hash = xxh64(&header[..read_len], 0);
	#[cfg(unix)]
	{
		use std::os::unix::fs::MetadataExt;
		let ctime_nanos = i128::from(meta.ctime()) * 1_000_000_000 + i128::from(meta.ctime_nsec());
		Some(FileFingerprint {
			len: meta.len(),
			mtime_nanos,
			header_hash,
			dev: meta.dev(),
			ino: meta.ino(),
			ctime_nanos,
		})
	}
	#[cfg(not(unix))]
	Some(FileFingerprint { len: meta.len(), mtime_nanos, header_hash })
}

fn unix_timestamp_secs() -> u64 {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0, |d| d.as_secs())
}

enum ReadOpenError {
	RepairAborted,
	Other(GrantStoreError),
}

fn open_or_create_with_retry(path: &Path) -> Result<Database, GrantStoreError> {
	retry_on_lock(WRITE_LOCK_RETRY_BUDGET, || Database::create(path))
}

fn open_existing_writable_with_retry(path: &Path) -> Result<Database, GrantStoreError> {
	retry_on_lock(READ_LOCK_RETRY_BUDGET, || Database::open(path))
}

fn open_readonly_with_retry(path: &Path) -> Result<ReadOnlyDatabase, ReadOpenError> {
	let start = std::time::Instant::now();
	let mut backoff = Duration::from_millis(5);
	loop {
		match ReadOnlyDatabase::open(path) {
			Ok(db) => return Ok(db),
			Err(DatabaseError::DatabaseAlreadyOpen) if start.elapsed() < READ_LOCK_RETRY_BUDGET => {
				thread::sleep(backoff);
				backoff = (backoff * 2).min(Duration::from_millis(50));
			},
			Err(DatabaseError::RepairAborted) => return Err(ReadOpenError::RepairAborted),
			Err(err) => return Err(ReadOpenError::Other(GrantStoreError::storage(err))),
		}
	}
}

fn retry_on_lock<T, F>(budget: Duration, mut open_fn: F) -> Result<T, GrantStoreError>
where
	F: FnMut() -> Result<T, DatabaseError>,
{
	let start = std::time::Instant::now();
	let mut backoff = Duration::from_millis(5);
	loop {
		match open_fn() {
			Ok(db) => return Ok(db),
			Err(DatabaseError::DatabaseAlreadyOpen) if start.elapsed() < budget => {
				thread::sleep(backoff);
				backoff = (backoff * 2).min(Duration::from_millis(50));
			},
			Err(err) => return Err(GrantStoreError::storage(err)),
		}
	}
}

#[cfg(test)]
mod tests {
	use std::sync::Arc;

	use serde_json::json;

	use super::*;

	#[test]
	fn persistent_and_session_grants_roundtrip() {
		let dir = tempfile::tempdir().unwrap();
		let store = GrantStore::new(dir.path());
		assert!(store.list_active("s1").is_empty());

		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Session,
				key:           "tool:write:edit".to_owned(),
				fact:          json!({"kind": "tool_tier", "tier": "write", "tool": "edit"}),
				issuer:        None,
				workspace_cwd: None,
			})
			.unwrap();
		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Persistent,
				key:           "read\0/tmp/foo".to_owned(),
				fact:          json!({"kind": "path_tier", "tier": "read", "target": "/tmp/foo"}),
				issuer:        None,
				workspace_cwd: None,
			})
			.unwrap();

		assert_eq!(store.list_active("s1").len(), 2);
		assert_eq!(store.list_active("s2").len(), 1);

		// A second independent store sees the persistent grant cleanly.
		let store2 = GrantStore::new(dir.path());
		assert_eq!(store2.list_persistent().len(), 1);

		// Clearing wipes both persistent and session grants.
		store.clear_all().unwrap();
		assert!(store.list_active("s1").is_empty());
		assert!(store2.list_persistent().is_empty());
	}

	#[test]
	fn legacy_import_runs_once_and_never_after_clear_all() {
		let legacy = |key: &str| PermissionGrantSpec {
			scope:         GrantScope::Persistent,
			key:           key.to_owned(),
			fact:          json!({"kind": "legacy"}),
			issuer:        None,
			workspace_cwd: None,
		};
		let dir = tempfile::tempdir().unwrap();
		let store = GrantStore::new(dir.path().join("agent"));
		assert!(store.import_legacy_once(&[legacy("a")]).unwrap());
		assert_eq!(store.list_persistent().len(), 1);
		// A second process racing the same migration imports nothing.
		let other = GrantStore::new(dir.path().join("agent"));
		assert!(!other.import_legacy_once(&[legacy("b")]).unwrap());
		assert_eq!(other.list_persistent().len(), 1);

		// `clear_all` on a store with no database still blocks a later import.
		let fresh = GrantStore::new(dir.path().join("fresh"));
		fresh.clear_all().unwrap();
		assert!(!fresh.import_legacy_once(&[legacy("c")]).unwrap());
		assert!(fresh.list_persistent().is_empty());

		// Clearing a migrated store keeps the marker.
		store.clear_all().unwrap();
		assert!(!store.import_legacy_once(&[legacy("d")]).unwrap());
		assert!(store.list_persistent().is_empty());
	}

	#[test]
	fn concurrent_writers_succeed_with_lock_retry() {
		let dir = tempfile::tempdir().unwrap();
		let path = Arc::new(dir.path().to_path_buf());
		let handles: Vec<_> = (0..6)
			.map(|idx| {
				let dir_path = Arc::clone(&path);
				thread::spawn(move || {
					let store = GrantStore::new(dir_path.as_path());
					for j in 0..5 {
						store
							.record("s", PermissionGrantSpec {
								scope:         GrantScope::Persistent,
								key:           format!("k:{idx}:{j}"),
								fact:          json!({"idx": idx, "j": j}),
								issuer:        None,
								workspace_cwd: None,
							})
							.unwrap();
					}
				})
			})
			.collect();
		for h in handles {
			h.join().unwrap();
		}
		let store = GrantStore::new(dir.path());
		assert_eq!(store.list_persistent().len(), 30);
	}

	#[test]
	fn revoke_removes_single_session_or_persistent_grant() {
		let dir = tempfile::tempdir().unwrap();
		let store = GrantStore::new(dir.path());
		// Revoking from a non-existent DB returns false without creating it.
		assert!(
			!store
				.revoke("s1", GrantScope::Persistent, "missing")
				.unwrap()
		);
		assert!(!dir.path().join(DB_FILENAME).exists());

		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Session,
				key:           "sess-a".to_owned(),
				fact:          json!({ "kind": "k" }),
				issuer:        None,
				workspace_cwd: None,
			})
			.unwrap();
		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Session,
				key:           "sess-b".to_owned(),
				fact:          json!({ "kind": "k" }),
				issuer:        Some(PolicyScope::Project),
				workspace_cwd: Some("/repo".to_owned()),
			})
			.unwrap();
		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Persistent,
				key:           "pers-a".to_owned(),
				fact:          json!({ "kind": "k" }),
				issuer:        None,
				workspace_cwd: None,
			})
			.unwrap();
		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Persistent,
				key:           "pers-b".to_owned(),
				fact:          json!({ "kind": "k" }),
				issuer:        None,
				workspace_cwd: None,
			})
			.unwrap();

		assert!(store.revoke("s1", GrantScope::Session, "sess-b").unwrap());
		assert!(!store.revoke("s1", GrantScope::Session, "sess-b").unwrap());
		assert!(
			store
				.revoke("s1", GrantScope::Persistent, "pers-a")
				.unwrap()
		);
		assert!(
			!store
				.revoke("s1", GrantScope::Persistent, "pers-a")
				.unwrap()
		);

		let remaining: Vec<String> = store.list_active("s1").into_iter().map(|g| g.key).collect();
		assert_eq!(remaining, vec!["pers-b".to_owned(), "sess-a".to_owned()]);
	}

	#[test]
	fn f6_cross_store_same_tick_overwrite_busts_cache_via_header_hash() {
		let dir = tempfile::tempdir().unwrap();
		let store1 = GrantStore::new(dir.path());
		let store2 = GrantStore::new(dir.path());
		let mk = |key: &str| PermissionGrantSpec {
			scope:         GrantScope::Persistent,
			key:           key.to_owned(),
			fact:          json!({"kind": "k", "key": key}),
			issuer:        None,
			workspace_cwd: None,
		};

		store1.record("s1", mk("grant-aaa")).unwrap();
		let first = store1.list_persistent();
		assert_eq!(first.len(), 1);
		assert_eq!(first[0].key, "grant-aaa");

		assert!(
			store2
				.revoke("s1", GrantScope::Persistent, "grant-aaa")
				.unwrap()
		);
		store2.record("s1", mk("grant-bbb")).unwrap();
		let second = store1.list_persistent();
		assert_eq!(second.len(), 1);
		assert_eq!(second[0].key, "grant-bbb");
	}

	#[test]
	fn f6_generation_bumps_on_invalidation_and_concurrent_reads_stay_fresh() {
		let dir = tempfile::tempdir().unwrap();
		let store = Arc::new(GrantStore::new(dir.path()));
		let g0 = store.generation.load(Ordering::Acquire);
		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Persistent,
				key:           "init".to_owned(),
				fact:          json!({"kind": "k"}),
				issuer:        None,
				workspace_cwd: None,
			})
			.unwrap();
		let g1 = store.generation.load(Ordering::Acquire);
		assert!(g1 > g0);

		let store_r = Arc::clone(&store);
		let reader = thread::spawn(move || {
			for _ in 0..50 {
				let _ = store_r.list_persistent();
			}
		});
		for i in 0..10 {
			store
				.record("s1", PermissionGrantSpec {
					scope:         GrantScope::Persistent,
					key:           format!("k-{i}"),
					fact:          json!({"i": i}),
					issuer:        None,
					workspace_cwd: None,
				})
				.unwrap();
		}
		reader.join().unwrap();
		assert_eq!(store.list_persistent().len(), 11);
	}

	#[test]
	fn list_persistent_uses_readonly_handle_and_preserves_file_fingerprint() {
		let dir = tempfile::tempdir().unwrap();
		let store = GrantStore::new(dir.path());
		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Persistent,
				key:           "read\0/tmp/foo".to_owned(),
				fact:          json!({"kind": "path_tier", "tier": "read", "target": "/tmp/foo"}),
				issuer:        None,
				workspace_cwd: None,
			})
			.unwrap();

		let fp_before = file_fingerprint(&store.db_path).expect("db fingerprint");
		// First read populates cache via ReadOnlyDatabase without mutating the
		// file.
		let first = store.list_persistent();
		assert_eq!(first.len(), 1);
		let fp_after_first = file_fingerprint(&store.db_path).expect("db fingerprint");
		assert_eq!(
			fp_before, fp_after_first,
			"ReadOnlyDatabase read must not alter header or mtime/ctime"
		);

		// Cache now matches the unchanged file fingerprint, so a second read hits
		// memory.
		assert_eq!(store.persistent.read().fingerprint, Some(fp_after_first));
		let second = store.list_persistent();
		assert_eq!(second.len(), 1);
		let fp_after_second = file_fingerprint(&store.db_path).expect("db fingerprint");
		assert_eq!(fp_after_first, fp_after_second);
	}

	#[test]
	fn has_grants_and_exact_revoke_matching() {
		let dir = tempfile::tempdir().unwrap();
		let store = GrantStore::new(dir.path());
		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Persistent,
				key:           "persist:k1".to_owned(),
				fact:          json!({"kind": "k"}),
				issuer:        Some(PolicyScope::User),
				workspace_cwd: None,
			})
			.unwrap();
		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Session,
				key:           "shared:k".to_owned(),
				fact:          json!({"kind": "op"}),
				issuer:        Some(PolicyScope::User),
				workspace_cwd: None,
			})
			.unwrap();
		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Session,
				key:           "shared:k".to_owned(),
				fact:          json!({"kind": "proj"}),
				issuer:        Some(PolicyScope::Project),
				workspace_cwd: Some("/ws/a".to_owned()),
			})
			.unwrap();
		store
			.record("s1", PermissionGrantSpec {
				scope:         GrantScope::Session,
				key:           "shared:k".to_owned(),
				fact:          json!({"kind": "proj_b"}),
				issuer:        Some(PolicyScope::Project),
				workspace_cwd: Some("/ws/b".to_owned()),
			})
			.unwrap();

		let found = store.has_grants("s1", &[
			"persist:k1".to_owned(),
			"shared:k".to_owned(),
			"missing".to_owned(),
		]);
		assert_eq!(found, vec!["persist:k1".to_owned(), "shared:k".to_owned()]);

		// Revoking only project grant in /ws/a leaves operator and /ws/b intact.
		assert!(
			store
				.revoke_matching(
					"s1",
					GrantScope::Session,
					"shared:k",
					Some(PolicyScope::Project),
					Some("/ws/a"),
				)
				.unwrap()
		);
		let (op_a, proj_a) = store.list_active_for_layers("s1", "/ws/a", true);
		assert!(op_a.iter().any(|g| g.key == "shared:k"));
		assert!(
			!proj_a
				.iter()
				.any(|g| g.issuer == Some(PolicyScope::Project))
		);
		let (_, proj_b) = store.list_active_for_layers("s1", "/ws/b", true);
		assert!(
			proj_b
				.iter()
				.any(|g| g.issuer == Some(PolicyScope::Project))
		);
	}
}
