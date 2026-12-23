//! `apply_patch` mode: Codex `*** Begin Patch` envelopes expanded to per-file
//! patch entries. Port of `packages/coding-agent/src/edit/apply-patch/*` and
//! `modes/apply-patch.ts`.

use std::{
	borrow::Cow,
	collections::{HashMap, HashSet},
	path::PathBuf,
	sync::Arc,
};

use super::patch::{Operation, PatchEngine, PatchInput, stage_patch};
use crate::{
	diff_string::normalize_create_content,
	engine::{
		EditMode, FileOp, FileOpIntent, Inspection, Location, ModeEngine, NamedTarget, PreviewFile,
		Resolved, StagedFile,
	},
	error::{EditError, Rejection},
	files::{FileRead, FileSource},
	notebook::notebook_to_editable_text,
	path_policy::{NamedFile, PathPolicy, PathRoots, canonical_key},
	scan::{keyword, space},
	store::EditStore,
	stream_json::{ArgSnapshot, EditEntry},
	text::{LineEnding, detect_line_ending, js_trim, normalize_to_lf, strip_bom},
};

const BEGIN_PATCH_MARKER: &str = "*** Begin Patch";
const END_PATCH_MARKER: &str = "*** End Patch";
const ADD_FILE_MARKER: &str = "*** Add File: ";
const DELETE_FILE_MARKER: &str = "*** Delete File: ";
const UPDATE_FILE_MARKER: &str = "*** Update File: ";
const MOVE_TO_MARKER: &str = "*** Move to: ";

/// Strips a file or move header accidentally nested in a path.
fn strip_path_header<'a>(value: &'a str, verbs: &[&str], noun: &str) -> Option<&'a str> {
	let rest = value.trim_start().strip_prefix("***")?.trim_start();
	let rest = verbs.iter().find_map(|verb| keyword(rest, verb))?;
	let rest = keyword(space(rest)?, noun)?;
	Some(rest.trim_start().strip_prefix(':')?.trim_start())
}

/// Remove an accidentally nested apply-patch header from a path.
pub fn strip_apply_patch_path_noise(value: &str) -> String {
	let value = strip_path_header(value, &["Add", "Update", "Delete"], "File").unwrap_or(value);
	strip_path_header(value, &["Move"], "to")
		.unwrap_or(value)
		.to_owned()
}

/// Parses a case-sensitive file header and finds the start of its path.
fn envelope_path_start(line: &str) -> Option<&str> {
	let rest = space(line.strip_prefix("***")?)?;
	let rest = rest
		.strip_prefix("Add")
		.or_else(|| rest.strip_prefix("Update"))
		.or_else(|| rest.strip_prefix("Delete"))?;
	let rest = space(rest)?.strip_prefix("File")?;
	let path = rest.trim_start().strip_prefix(':')?.trim_start();
	(!path.is_empty()).then_some(path)
}

/// Finds authored paths in an envelope, including headers with wrapped
/// whitespace. Inside an update, an indented header-shaped row is a context
/// line, as in the parser, which ends an update body only at a column-zero
/// header.
fn envelope_paths(mut input: &str) -> impl Iterator<Item = &str> {
	let mut in_update = false;
	std::iter::from_fn(move || {
		loop {
			let line = input.trim_start();
			if line.is_empty() {
				return None;
			}
			// Whitespace after the last skipped newline indents this row; blank
			// rows do not.
			let skipped = &input[..input.len() - line.len()];
			let indented = !skipped.is_empty() && !skipped.ends_with('\n');
			if let Some(path) = envelope_path_start(line)
				&& !(indented && in_update)
			{
				in_update = line["***".len()..].trim_start().starts_with("Update");
				let (path, rest) = path.split_once('\n').unwrap_or((path, ""));
				// Any remaining whitespace is also skipped before the next header.
				input = rest;
				return Some(path.trim_end());
			}
			input = line.split_once('\n')?.1;
		}
	})
}

/// One parsed Codex envelope entry.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplyPatchEntry {
	/// Authored source path.
	pub path:   String,
	/// Requested file operation.
	pub op:     Operation,
	/// Optional update destination.
	pub rename: Option<String>,
	/// Full create content or update hunks.
	pub diff:   Option<String>,
}

fn parse_error(message: impl Into<String>, line: Option<usize>) -> EditError {
	let message = message.into();
	EditError::parse(match line {
		Some(line) => format!("Line {line}: {message}"),
		None => message,
	})
}

fn parse_with_options(
	patch_text: &str,
	streaming: bool,
) -> Result<Vec<ApplyPatchEntry>, EditError> {
	// A payload written on Windows (or by a model emitting `\r\n`) splits on
	// `\n` into rows that keep a trailing `\r`, which would land in a path
	// (`*** Move to: dest\r`) or in every added line. Normalize first.
	let normalized = normalize_to_lf(patch_text);
	let mut lines = js_trim(&normalized).split('\n').collect::<Vec<_>>();
	if lines.len() >= 2
		&& matches!(lines[0], "<<EOF" | "<<'EOF'" | "<<\"EOF\"")
		&& js_trim(lines[lines.len() - 1]) == "EOF"
	{
		lines = lines[1..lines.len() - 1].to_vec();
	}
	if lines.is_empty()
		|| lines
			.first()
			.is_none_or(|line| js_trim(line) != BEGIN_PATCH_MARKER)
	{
		return if streaming {
			Ok(Vec::new())
		} else {
			Err(parse_error("The first line of the patch must be '*** Begin Patch'", None))
		};
	}
	let has_end = lines
		.last()
		.is_some_and(|line| js_trim(line) == END_PATCH_MARKER);
	if !has_end && !streaming {
		return Err(parse_error("The last line of the patch must be '*** End Patch'", None));
	}
	let end = if has_end {
		lines.len() - 1
	} else {
		lines.len()
	};
	let mut index = 1;
	let mut output = Vec::new();
	while index < end {
		if js_trim(lines[index]).is_empty() {
			index += 1;
			continue;
		}
		let first = js_trim(lines[index]);
		if let Some(path) = first.strip_prefix(ADD_FILE_MARKER) {
			index += 1;
			let mut content = String::new();
			while index < end {
				let Some(line) = lines[index].strip_prefix('+') else {
					break;
				};
				content.push_str(line);
				content.push('\n');
				index += 1;
			}
			output.push(ApplyPatchEntry {
				path:   path.to_owned(),
				op:     Operation::Create,
				rename: None,
				diff:   Some(content),
			});
			continue;
		}
		if let Some(path) = first.strip_prefix(DELETE_FILE_MARKER) {
			output.push(ApplyPatchEntry {
				path:   path.to_owned(),
				op:     Operation::Delete,
				rename: None,
				diff:   None,
			});
			index += 1;
			continue;
		}
		if let Some(path) = first.strip_prefix(UPDATE_FILE_MARKER) {
			let path = path.to_owned();
			index += 1;
			let mut rename = None;
			if index < end
				&& let Some(destination) = lines[index].strip_prefix(MOVE_TO_MARKER)
			{
				rename = Some(destination.to_owned());
				index += 1;
			}
			let body_start = index;
			while index < end {
				let line = lines[index];
				if line.starts_with("*** Add File:")
					|| line.starts_with("*** Delete File:")
					|| line.starts_with("*** Update File:")
				{
					break;
				}
				index += 1;
			}
			if body_start == index {
				if streaming || rename.is_some() {
					output.push(ApplyPatchEntry {
						path,
						op: Operation::Update,
						rename,
						diff: Some(String::new()),
					});
					continue;
				}
				return Err(parse_error(
					format!("Update file hunk for path '{path}' is empty"),
					Some(body_start + 1),
				));
			}
			output.push(ApplyPatchEntry {
				path,
				op: Operation::Update,
				rename,
				diff: Some(lines[body_start..index].join("\n")),
			});
			continue;
		}
		if streaming {
			break;
		}
		return Err(parse_error(
			format!(
				"'{first}' is not a valid hunk header. Valid hunk headers: '*** Add File: {{path}}', \
				 '*** Delete File: {{path}}', '*** Update File: {{path}}'"
			),
			Some(index + 1),
		));
	}
	Ok(output)
}

/// Parse a complete Codex `apply_patch` envelope.
pub fn parse_apply_patch(patch_text: &str) -> Result<Vec<ApplyPatchEntry>, EditError> {
	parse_with_options(patch_text, false)
}

/// Best-effort parser for a partially streamed envelope.
pub fn parse_apply_patch_streaming(patch_text: &str) -> Result<Vec<ApplyPatchEntry>, EditError> {
	parse_with_options(patch_text, true)
}

/// Format the Codex A/M/D success summary.
pub fn format_apply_codex_patch_summary(
	added: &[String],
	modified: &[String],
	deleted: &[String],
) -> String {
	let mut lines = vec!["Success. Updated the following files:".to_owned()];
	lines.extend(added.iter().map(|path| format!("A {path}")));
	lines.extend(modified.iter().map(|path| format!("M {path}")));
	lines.extend(deleted.iter().map(|path| format!("D {path}")));
	lines.join("\n")
}

fn as_patch_input(entry: &ApplyPatchEntry) -> PatchInput<'_> {
	PatchInput {
		path:        &entry.path,
		op:          entry.op,
		rename:      entry.rename.as_deref(),
		diff:        entry.diff.as_deref(),
		first_match: true,
	}
}

fn as_edit_entry(entry: &ApplyPatchEntry) -> EditEntry {
	EditEntry {
		op: Some(
			match entry.op {
				Operation::Create => "create",
				Operation::Delete => "delete",
				Operation::Update => "update",
			}
			.to_owned(),
		),
		rename: entry.rename.clone(),
		diff: entry.diff.clone(),
		closed: true,
		..EditEntry::default()
	}
}

fn distinct_paths(entries: &[ApplyPatchEntry]) -> usize {
	entries
		.iter()
		.map(|entry| entry.path.as_str())
		.collect::<HashSet<_>>()
		.len()
}

/// Prefix a multi-file failure with its path. An unresolved internal URL
/// stays typed so the host can resolve it and retry.
fn wrap_file_error(path: &str, error: EditError, multiple_files: bool) -> EditError {
	if multiple_files && !matches!(error, EditError::UnresolvedUrl(_)) {
		EditError::InFile { path: path.to_owned(), source: Box::new(error) }
	} else {
		error
	}
}

enum VirtualFile {
	Raw(String),
	Read(Arc<FileRead>),
}

/// The ordered envelope's read-through namespace. Disk remains untouched until
/// every section has staged; tombstones prevent suffix recovery from reviving
/// a path that an earlier section deleted or moved.
struct VirtualFiles<'a> {
	source: &'a mut dyn FileSource,
	state:  HashMap<Location, Option<VirtualFile>>,
}

impl VirtualFiles<'_> {
	fn record(&mut self, file: &StagedFile) {
		if file.op == FileOp::Delete || file.move_to.is_some() {
			self.state.insert(file.location.canonical_key(), None);
		}
		if let Some(raw) = &file.persisted {
			let target = file
				.move_to
				.as_ref()
				.map_or(&file.location, |to| &to.location);
			self
				.state
				.insert(target.canonical_key(), Some(VirtualFile::Raw(raw.clone())));
		}
	}
}

impl FileSource for VirtualFiles<'_> {
	fn policy(&self) -> &PathPolicy {
		self.source.policy()
	}

	fn resolve(&mut self, authored: &str, must_exist: bool) -> Result<Resolved, EditError> {
		let resolved = self.source.resolve(authored, false)?;
		if self.state.contains_key(&resolved.location.canonical_key()) || !must_exist {
			return Ok(resolved);
		}
		self.source.resolve(authored, true)
	}

	fn exists(&mut self, location: &Location) -> bool {
		self
			.state
			.get(&location.canonical_key())
			.map_or_else(|| self.source.exists(location), Option::is_some)
	}

	fn read(&mut self, authored: &str) -> Result<Arc<FileRead>, EditError> {
		let resolved = self.resolve(authored, true)?;
		self.try_read(&resolved)?.ok_or_else(|| {
			EditError::rejected(
				Rejection::FileNotFound,
				format!("File not found: {}", resolved.display),
			)
		})
	}

	fn try_read(&mut self, resolved: &Resolved) -> Result<Option<Arc<FileRead>>, EditError> {
		let key = resolved.location.canonical_key();
		let Some(state) = self.state.remove(&key) else {
			return self.source.try_read(resolved);
		};
		let read = match state {
			None => {
				self.state.insert(key, None);
				return Ok(None);
			},
			Some(VirtualFile::Read(read)) => read,
			Some(VirtualFile::Raw(raw)) => {
				if let Some(message) = self
					.policy()
					.auto_generated_message(&resolved.display, &raw.as_bytes()[..raw.len().min(1024)])
				{
					return Err(EditError::apply(message));
				}
				let is_notebook = resolved.location.is_notebook();
				let (bom, body) = strip_bom(&raw);
				let ending = if is_notebook {
					LineEnding::Lf
				} else {
					detect_line_ending(body)
				};
				let (bom, text) = if is_notebook {
					let text = notebook_to_editable_text(&raw, &resolved.display)
						.map_err(|error| EditError::apply(error.to_string()))?;
					("", normalize_to_lf(&text).into_owned())
				} else {
					(bom, normalize_to_lf(body).into_owned())
				};
				Arc::new(FileRead {
					resolved: resolved.clone(),
					canonical: key.clone(),
					raw,
					bom,
					ending,
					text,
					is_notebook,
				})
			},
		};
		self
			.state
			.insert(key, Some(VirtualFile::Read(Arc::clone(&read))));
		Ok(Some(read))
	}

	fn clear(&mut self) {
		self.state.clear();
		self.source.clear();
	}
}

fn stage_entries(
	entries: &[ApplyPatchEntry],
	files: &mut dyn FileSource,
	allow_fuzzy: bool,
	threshold: f64,
) -> Result<Vec<StagedFile>, EditError> {
	if entries.is_empty() {
		return Err(EditError::apply("No files were modified."));
	}
	let multiple_files = distinct_paths(entries) > 1;
	let mut files = VirtualFiles { source: files, state: HashMap::new() };
	let engine = PatchEngine { allow_fuzzy, fuzzy_threshold: threshold, first_match: true };
	let mut staged = Vec::with_capacity(entries.len());
	let mut index = 0;
	while index < entries.len() {
		let start = index;
		let path = &entries[start].path;
		index += 1;
		// Only adjacent, non-moving sections may coalesce. A move must publish
		// its source and destination state before any later section is read.
		if entries[start].rename.is_none() {
			while index < entries.len()
				&& entries[index].path == *path
				&& entries[index].rename.is_none()
			{
				index += 1;
			}
		}
		let group = &entries[start..index];
		let result = if group.len() == 1 {
			stage_patch(as_patch_input(&group[0]), &mut files, allow_fuzzy, threshold, false)
				.map(|file| vec![file])
		} else {
			// Validate the strict Add File contract against the running state. A
			// preceding delete permits a later add of the same path.
			let resolved = files
				.resolve(path, group[0].op != Operation::Create)
				.map_err(|error| wrap_file_error(path, error, multiple_files))?;
			let mut exists = files.exists(&resolved.location);
			for entry in group {
				match entry.op {
					Operation::Create if exists => {
						return Err(wrap_file_error(
							path,
							EditError::apply(format!(
								"Cannot create {path}: file already exists. Use *** Update File to modify \
								 it in place."
							)),
							multiple_files,
						));
					},
					Operation::Create => exists = true,
					Operation::Delete => exists = false,
					Operation::Update => {},
				}
			}
			let args = ArgSnapshot {
				path: Some(path.clone()),
				edits: group.iter().map(as_edit_entry).collect(),
				has_edits: true,
				complete: true,
				..ArgSnapshot::default()
			};
			engine.stage(&args, &mut files, &EditStore::new())
		};
		match result {
			Ok(mut next) => {
				if index < entries.len() {
					for file in &next {
						files.record(file);
					}
				}
				staged.append(&mut next);
			},
			Err(error) => return Err(wrap_file_error(path, error, multiple_files)),
		}
	}
	Ok(staged)
}

fn natural_order_previews(input: &str) -> Vec<PreviewFile> {
	// Same `\r\n` payloads the parser normalizes: a body row would otherwise
	// preview an addition with a trailing `\r` that the applied file lacks.
	let normalized = normalize_to_lf(input);
	let mut order = Vec::<String>::new();
	let mut groups = HashMap::<String, Vec<String>>::new();
	let mut current = None::<String>;
	for raw in normalized.split('\n') {
		let trimmed = raw.trim_end();
		if matches!(trimmed, BEGIN_PATCH_MARKER | END_PATCH_MARKER | "*** Abort Patch") {
			continue;
		}
		let header = trimmed
			.strip_prefix(ADD_FILE_MARKER)
			.or_else(|| trimmed.strip_prefix(DELETE_FILE_MARKER))
			.or_else(|| trimmed.strip_prefix(UPDATE_FILE_MARKER));
		if let Some(path) = header {
			let path = path.to_owned();
			if !groups.contains_key(&path) {
				order.push(path.clone());
			}
			groups.entry(path.clone()).or_default();
			current = Some(path);
			continue;
		}
		if trimmed.starts_with("*** Move to:") || trimmed.starts_with("*** End of File") {
			continue;
		}
		if let Some(path) = &current
			&& (matches!(raw.as_bytes().first(), Some(b'+' | b'-' | b' ')) || raw.starts_with("@@"))
		{
			groups.get_mut(path).unwrap().push(raw.to_owned());
		}
	}
	order
		.into_iter()
		.filter_map(|path| {
			let body = groups.remove(&path).unwrap_or_default();
			(!body.is_empty()).then(|| PreviewFile {
				display: path,
				diff: Some(body.join("\n")),
				..PreviewFile::default()
			})
		})
		.collect()
}

/// Byte offset where the envelope's file sections end: the start of the
/// closing `*** End Patch` line when it is the last line (inside an optional
/// heredoc wrapper), the way `parse_with_options` reads the envelope, else the
/// end of the input. Marker text inside a hunk line never ends a section.
fn envelope_body_end(input: &str) -> usize {
	let mut text = input.trim_end();
	let last_line = |text: &str| text.rfind('\n').map_or(0, |at| at + 1);
	// The parser reads the opener after CRLF normalization, so a `\r` before
	// the first line break is not part of it.
	let opener = js_trim(input)
		.split('\n')
		.next()
		.map(|row| row.strip_suffix('\r').unwrap_or(row));
	if matches!(opener, Some("<<EOF" | "<<'EOF'" | "<<\"EOF\""))
		&& js_trim(&text[last_line(text)..]) == "EOF"
	{
		text = text[..last_line(text)].trim_end();
	}
	let line = last_line(text);
	if js_trim(&text[line..]) == END_PATCH_MARKER {
		line
	} else {
		input.len()
	}
}

/// Start offset and path of each line before `body_end` that
/// `parse_with_options` reads as a file header. Inside an update body only a
/// column-0 `*** Add/Delete/Update File:` line ends the body, and inside an add
/// body every `+` line is content, so header text on a hunk line never starts
/// a section.
fn section_headers(input: &str, body_end: usize) -> Vec<(String, usize)> {
	enum Body {
		None,
		Add,
		Update,
	}
	let mut headers = Vec::new();
	let mut body = Body::None;
	let mut offset = 0;
	for raw in input[..body_end].split_inclusive('\n') {
		let start = offset;
		offset += raw.len();
		let line = raw.strip_suffix('\n').unwrap_or(raw);
		let in_body = match body {
			Body::None => false,
			Body::Add => line.starts_with('+'),
			Body::Update => {
				!(line.starts_with("*** Add File:")
					|| line.starts_with("*** Delete File:")
					|| line.starts_with("*** Update File:"))
			},
		};
		if in_body {
			continue;
		}
		let trimmed = js_trim(line);
		let header = trimmed
			.strip_prefix(ADD_FILE_MARKER)
			.map(|path| (path, Body::Add))
			.or_else(|| {
				trimmed
					.strip_prefix(DELETE_FILE_MARKER)
					.map(|path| (path, Body::None))
			})
			.or_else(|| {
				trimmed
					.strip_prefix(UPDATE_FILE_MARKER)
					.map(|path| (path, Body::Update))
			});
		body = Body::None;
		if let Some((path, next)) = header {
			headers.push((path.to_owned(), start));
			body = next;
		}
	}
	headers
}

/// Destination of a `*** Move to:` row directly under an update header, the
/// way `parse_with_options` reads it from the CRLF-normalized rows.
fn section_move_destination(section: &str) -> Option<&str> {
	let mut rows = section.split('\n');
	js_trim(rows.next()?).strip_prefix(UPDATE_FILE_MARKER)?;
	let row = rows.next()?;
	row.strip_suffix('\r')
		.unwrap_or(row)
		.strip_prefix(MOVE_TO_MARKER)
}

/// What the operations read so far put into each file that still holds it, in
/// patch order: a move carries its source's text to the destination, and text
/// written to the source path afterwards stays out.
struct LiveText<'a> {
	roots: Option<PathRoots<'a>>,
	/// Canonical working directory; empty without `roots`.
	cwd:   PathBuf,
	texts: Vec<(NamedFile, Cow<'a, str>)>,
}

impl<'a> LiveText<'a> {
	fn new(roots: Option<PathRoots<'a>>) -> Self {
		let cwd = roots.map_or_default(|roots| canonical_key(roots.cwd));
		Self { roots, cwd, texts: Vec::new() }
	}

	/// The file an operation on `path` reads. One an earlier operation created
	/// is not on disk yet, but not missing either.
	fn existing(&self, path: &str) -> NamedFile {
		let mut file = NamedFile::new(path, self.roots);
		if self
			.texts
			.iter()
			.any(|(known, _)| known.recovery.is_none() && known.key == file.key)
		{
			file.recovery = None;
		}
		file
	}

	/// Records `text` in the file at `path`, which `op` creates or edits.
	fn write(&mut self, path: &str, op: Operation, text: Cow<'a, str>) {
		let file = if op == Operation::Create {
			NamedFile { recovery: None, ..NamedFile::new(path, self.roots) }
		} else {
			self.existing(path)
		};
		self.texts.push((file, text));
	}

	fn delete(&mut self, path: &str) {
		let deleted = self.existing(path);
		self.texts.retain(|(file, _)| file.key != deleted.key);
	}

	/// Moves `from` to `to` and returns the text the destination receives. Text
	/// a missing path only may have put into `from` is carried too, but stays
	/// where it is.
	fn rename(&mut self, from: &str, to: &str) -> String {
		let source = self.existing(from);
		let carried = self
			.texts
			.iter()
			.filter(|(file, text)| !text.is_empty() && file.may_be(&source, &self.cwd))
			.map(|(_, text)| text.as_ref())
			.collect::<Vec<_>>()
			.join("\n");
		self.texts.retain(|(file, _)| file.key != source.key);
		self.write(to, Operation::Create, Cow::Owned(carried.clone()));
		carried
	}
}

fn inspect_entries(input: &str, roots: Option<PathRoots<'_>>) -> Inspection {
	let paths = envelope_paths(input).map(str::to_owned).collect::<Vec<_>>();
	let body_end = envelope_body_end(input);
	let headers = section_headers(input, body_end);
	let mut sections = Vec::new();
	let texts = headers
		.iter()
		.enumerate()
		.map(|(index, (path, start))| {
			let end = headers.get(index + 1).map_or(body_end, |(_, next)| *next);
			let text = super::section_text(&input[*start..end]);
			super::push_section(&mut sections, path, text);
			(path, text)
		})
		.collect::<Vec<_>>();
	let entries = parse_apply_patch(input)
		.or_else(|_| parse_apply_patch_streaming(input))
		.unwrap_or_default();
	// Only a move reads what the other operations wrote.
	if texts
		.iter()
		.any(|(_, text)| section_move_destination(text).is_some())
	{
		let mut live = LiveText::new(roots);
		for (path, text) in texts {
			if text.starts_with(DELETE_FILE_MARKER) {
				live.delete(path);
				continue;
			}
			let op = if text.starts_with(ADD_FILE_MARKER) {
				Operation::Create
			} else {
				Operation::Update
			};
			live.write(path, op, Cow::Borrowed(text));
			if let Some(destination) = section_move_destination(text) {
				super::push_section(&mut sections, destination, &live.rename(path, destination));
			}
		}
	}
	let mut live = entries
		.iter()
		.any(|entry| entry.rename.is_some())
		.then(|| LiveText::new(roots));
	let mut digests = Vec::<(String, String)>::new();
	let mut file_ops = Vec::new();
	for entry in entries {
		if entry.op == Operation::Delete {
			if let Some(live) = &mut live {
				live.delete(&entry.path);
			}
			file_ops.push(FileOpIntent::Delete { path: entry.path });
			continue;
		}
		// The parser took the `+` off a created file's rows already.
		let added = match entry.diff.as_deref() {
			Some(diff) if entry.op == Operation::Create => normalize_create_content(diff),
			Some(diff) => super::added_lines(diff.split('\n')).unwrap_or_default(),
			None => String::new(),
		};
		if !added.is_empty() {
			super::push_section(&mut digests, &entry.path, &added);
		}
		let Some(live) = &mut live else {
			continue;
		};
		live.write(&entry.path, entry.op, Cow::Owned(added));
		if let Some(rename) = entry.rename {
			let carried = live.rename(&entry.path, &rename);
			if !carried.is_empty() {
				super::push_section(&mut digests, &rename, &carried);
			}
			file_ops.push(FileOpIntent::Move { from: entry.path, to: rename });
		}
	}
	let unseen = FileOpIntent::destinations(&file_ops);
	Inspection { paths, entries: digests, file_ops, sections, unseen }
}

/// Codex envelope mode engine.
pub struct ApplyPatchEngine {
	/// Whether inexact hunk placement is allowed.
	pub allow_fuzzy:     bool,
	/// Minimum confidence for character-level fallback matching.
	pub fuzzy_threshold: f64,
}

impl ModeEngine for ApplyPatchEngine {
	fn mode(&self) -> EditMode {
		EditMode::ApplyPatch
	}

	fn preview(
		&self,
		args: &ArgSnapshot,
		streaming: bool,
		files: &mut dyn FileSource,
		_store: &EditStore,
	) -> Vec<PreviewFile> {
		let Some(input) = args.input.as_deref().filter(|input| !input.is_empty()) else {
			return Vec::new();
		};
		if streaming {
			let Some(last_newline) = input.rfind('\n') else {
				return Vec::new();
			};
			return natural_order_previews(&input[..=last_newline]);
		}
		let entries = match parse_apply_patch(input) {
			Ok(entries) if !entries.is_empty() => entries,
			Ok(_) | Err(_) => match parse_apply_patch_streaming(input) {
				Ok(entries) => entries,
				Err(error) => {
					return vec![PreviewFile {
						error: Some(error.to_string()),
						..PreviewFile::default()
					}];
				},
			},
		};
		if entries.is_empty() {
			return Vec::new();
		}
		match stage_entries(&entries, files, self.allow_fuzzy, self.fuzzy_threshold) {
			Ok(staged) => staged
				.into_iter()
				.map(|file| PreviewFile {
					display:            file.display,
					diff:               file.preview_diff.or(Some(file.diff)),
					first_changed_line: file.first_changed_line,
					error:              None,
					op:                 Some(file.op),
					rename:             file.move_to.map(|destination| destination.display),
				})
				.collect(),
			Err(error) => {
				vec![PreviewFile { error: Some(error.to_string()), ..PreviewFile::default() }]
			},
		}
	}

	fn stage(
		&self,
		args: &ArgSnapshot,
		files: &mut dyn FileSource,
		_store: &EditStore,
	) -> Result<Vec<StagedFile>, EditError> {
		let input = args.input.as_deref().ok_or_else(|| {
			EditError::parse("The first line of the patch must be '*** Begin Patch'")
		})?;
		let entries = parse_apply_patch(input)?;
		stage_entries(&entries, files, self.allow_fuzzy, self.fuzzy_threshold)
	}

	fn inspect(&self, args: &ArgSnapshot) -> Inspection {
		inspect_entries(args.input.as_deref().unwrap_or_default(), None)
	}

	fn inspect_in(&self, args: &ArgSnapshot, roots: PathRoots<'_>) -> Inspection {
		inspect_entries(args.input.as_deref().unwrap_or_default(), Some(roots))
	}

	fn resolve_targets(
		&self,
		args: &ArgSnapshot,
		files: &mut dyn FileSource,
		_store: &EditStore,
	) -> Vec<NamedTarget> {
		let Ok(entries) = parse_apply_patch(args.input.as_deref().unwrap_or_default()) else {
			return Vec::new();
		};
		// Later sections resolve against what earlier ones leave, as in `stage`:
		// a path the patch itself added or removed is never recovered.
		let mut files = VirtualFiles { source: files, state: HashMap::new() };
		let mut targets = Vec::with_capacity(entries.len());
		for entry in entries {
			// An internal URL may have no answer yet, but a move from one still
			// creates its destination.
			if let Ok(resolved) = files.resolve(&entry.path, entry.op != Operation::Create) {
				let leaves = entry.op == Operation::Delete || entry.rename.is_some();
				files.state.insert(
					resolved.location.canonical_key(),
					(!leaves).then(|| VirtualFile::Raw(String::new())),
				);
				targets.push(NamedTarget { authored: entry.path, resolved, removed: leaves });
			}
			if let Some(rename) = entry.rename
				&& let Ok(destination) = files.resolve(&rename, false)
			{
				files
					.state
					.insert(destination.location.canonical_key(), Some(VirtualFile::Raw(String::new())));
				targets.push(NamedTarget { authored: rename, resolved: destination, removed: false });
			}
		}
		targets
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn parses_heredoc_wrapper() {
		let parsed = parse_apply_patch(
			"<<'EOF'\n*** Begin Patch\n*** Add File: a.txt\n+hello\n*** End Patch\nEOF",
		)
		.unwrap();
		assert_eq!(parsed, vec![ApplyPatchEntry {
			path:   "a.txt".into(),
			op:     Operation::Create,
			rename: None,
			diff:   Some("hello\n".into()),
		}]);
	}

	#[test]
	fn inspect_paths_skip_update_context_rows() {
		let inspected = inspect_entries(
			"*** Begin Patch\n*** Update File: a.ts\n@@\n *** Add File: phantom.ts\n-old\n+new\n*** \
			 Add File: b.ts\n+hello\n*** End Patch",
			None,
		);
		assert_eq!(inspected.paths, ["a.ts", "b.ts"]);
	}

	#[test]
	fn inspect_paths_accept_indented_entry_headers() {
		let inspected = inspect_entries(
			"<<EOF\n*** Begin Patch\n  *** Add File: a.ts\n+hello\n  *** Update File: \
			 b.ts\n@@\n-old\n+new\n*** End Patch\nEOF",
			None,
		);
		assert_eq!(inspected.paths, ["a.ts", "b.ts"]);
	}

	#[test]
	fn requires_envelope_markers() {
		assert_eq!(
			parse_apply_patch("*** Add File: a")
				.unwrap_err()
				.to_string(),
			"The first line of the patch must be '*** Begin Patch'"
		);
		assert_eq!(
			parse_apply_patch("*** Begin Patch\n*** Add File: a\n+x")
				.unwrap_err()
				.to_string(),
			"The last line of the patch must be '*** End Patch'"
		);
	}

	#[test]
	fn summary_orders_operations() {
		assert_eq!(
			format_apply_codex_patch_summary(&["a".into()], &["m".into()], &["d".into()]),
			"Success. Updated the following files:\nA a\nM m\nD d"
		);
	}
}
