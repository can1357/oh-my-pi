//! `hashline` mode: `[path#TAG]` sections of line-anchored ops.
//! Port of the `@oh-my-pi/hashline` engine package plus the coding-agent
//! runner (`edit/hashline/*`).

pub mod apply;
pub mod block;
pub mod clipboard;
pub mod format;
pub mod input;
pub mod messages;
pub mod mismatch;
pub mod parser;
pub mod patcher;
pub mod prefixes;
pub mod preview;
pub mod recovery;
pub mod syntax;
pub mod tokenizer;
pub mod types;

use std::path::Path;

use self::{
	input::{Patch, SplitOptions, normalize_hashline_path},
	types::{Edit, FileOp},
};
use crate::{
	engine::{EditMode, FileOpIntent, Inspection, ModeEngine, NamedTarget, PreviewFile, StagedFile},
	error::EditError,
	files::FileSource,
	path_policy::PathRoots,
	store::EditStore,
	stream_json::ArgSnapshot,
};

pub struct HashlineEngine {
	pub enforce_seen_lines: bool,
	/// See [`crate::session::SessionConfig::max_columns`].
	pub max_columns:        usize,
}

impl ModeEngine for HashlineEngine {
	fn mode(&self) -> EditMode {
		EditMode::Hashline
	}

	fn preview(
		&self,
		args: &ArgSnapshot,
		streaming: bool,
		files: &mut dyn FileSource,
		store: &EditStore,
	) -> Vec<PreviewFile> {
		let Some(input) = args.input.as_deref().filter(|input| !input.is_empty()) else {
			return Vec::new();
		};
		match Patch::parse(input, &SplitOptions { cwd: Some(&files.policy().cwd), path: None }) {
			Ok(patch) if !patch.sections.is_empty() => {
				preview::preview_patch(&patch, streaming, files, store)
			},
			Ok(_) => Vec::new(),
			Err(_) if streaming => Vec::new(),
			Err(error) => {
				vec![PreviewFile { error: Some(error.to_string()), ..PreviewFile::default() }]
			},
		}
	}

	fn stage(
		&self,
		args: &ArgSnapshot,
		files: &mut dyn FileSource,
		store: &EditStore,
	) -> Result<Vec<StagedFile>, EditError> {
		let input = args.input.as_deref().unwrap_or_default();
		let patch =
			Patch::parse(input, &SplitOptions { cwd: Some(&files.policy().cwd), path: None })?;
		if patch.sections.is_empty() {
			let path = input::first_header_path(input, &SplitOptions {
				cwd:  Some(&files.policy().cwd),
				path: None,
			});
			return Err(match path {
				Some(path) => patcher::header_only_error(&path, files),
				None => EditError::parse("No hashline sections found in input."),
			});
		}
		patcher::stage_patch(&patch, input, self.enforce_seen_lines, self.max_columns, files, store)
	}

	fn inspect(&self, args: &ArgSnapshot) -> Inspection {
		inspect_input(args.input.as_deref().unwrap_or_default(), None)
	}

	fn inspect_in(&self, args: &ArgSnapshot, roots: PathRoots<'_>) -> Inspection {
		inspect_input(args.input.as_deref().unwrap_or_default(), Some(roots.cwd))
	}

	fn resolve_targets(
		&self,
		args: &ArgSnapshot,
		files: &mut dyn FileSource,
		store: &EditStore,
	) -> Vec<NamedTarget> {
		let input = args.input.as_deref().unwrap_or_default();
		let Ok(patch) =
			Patch::parse(input, &SplitOptions { cwd: Some(&files.policy().cwd), path: None })
		else {
			return Vec::new();
		};
		patch
			.sections
			.iter()
			.flat_map(|section| {
				let source = files
					.resolve(&section.path, false)
					.and_then(|initial| {
						let recovered = patcher::recover_target(section, &initial, files, store)?;
						Ok(recovered.map_or(initial, |(_, resolved)| resolved))
					})
					.map(|resolved| NamedTarget {
						authored: section.path.clone(),
						resolved,
						removed: matches!(section.file_op(), Ok(Some(FileOp::Rem | FileOp::Move { .. }))),
					});
				let destination = match section.file_op() {
					Ok(Some(FileOp::Move { dest })) => files
						.resolve(dest, false)
						.ok()
						.map(|resolved| NamedTarget { authored: dest.clone(), resolved, removed: false }),
					_ => None,
				};
				source.ok().into_iter().chain(destination)
			})
			.collect()
	}
}

/// Gives each move destination every value (section text or added-line digest)
/// of its source. Staging merges the sections whose paths are equal once
/// shortened against `cwd` before the move applies, so all of them move.
fn pair_move_destinations(
	values: &mut Vec<(String, String)>,
	file_ops: &[FileOpIntent],
	cwd: Option<&Path>,
) {
	for op in file_ops {
		let FileOpIntent::Move { from, to } = op else {
			continue;
		};
		let moved = values
			.iter()
			.filter(|(path, _)| normalize_hashline_path(path, cwd) == *from)
			.map(|(_, text)| text.as_str())
			.collect::<Vec<_>>()
			.join("\n");
		if !moved.is_empty() {
			super::push_section(values, to, &moved);
		}
	}
}

fn inspect_input(input: &str, cwd: Option<&Path>) -> Inspection {
	let (headers, patch_end) = input::header_spans(input);
	let paths = headers.iter().map(|(path, ..)| path.clone()).collect();
	let mut entries = Vec::<(String, String)>::new();
	let mut sections = Vec::new();
	for (index, (path, start, body_start)) in headers.iter().enumerate() {
		let body_end = headers
			.get(index + 1)
			.map_or(patch_end, |(_, start, _)| *start);
		super::push_section(&mut sections, path, super::section_text(&input[*start..body_end]));
		let digest = super::added_lines(input[*body_start..body_end].lines()).unwrap_or_default();
		if !digest.is_empty() {
			super::push_section(&mut entries, path, &digest);
		}
	}
	let mut file_ops = Vec::new();
	let mut unseen = Vec::new();
	if let Ok(patch) = Patch::parse(input, &SplitOptions { cwd, path: None }) {
		for section in patch.sections {
			if section
				.edits()
				.is_ok_and(|edits| edits.iter().any(Edit::pastes))
			{
				let spellings = headers.iter().map(|(path, ..)| path);
				unseen.extend(
					spellings
						.filter(|path| normalize_hashline_path(path, cwd) == section.path)
						.cloned(),
				);
			}
			if let Ok(Some(op)) = section.file_op() {
				match op {
					FileOp::Rem => file_ops.push(FileOpIntent::Delete { path: section.path.clone() }),
					FileOp::Move { dest } => file_ops
						.push(FileOpIntent::Move { from: section.path.clone(), to: dest.clone() }),
				}
			}
		}
	}
	pair_move_destinations(&mut sections, &file_ops, cwd);
	pair_move_destinations(&mut entries, &file_ops, cwd);
	unseen.extend(FileOpIntent::destinations(&file_ops));
	Inspection { paths, entries, file_ops, sections, unseen }
}

#[cfg(test)]
mod tests {
	use std::path::Path;

	use super::inspect_input;

	#[test]
	fn inspect_extracts_paths_and_added_lines_from_partial_input() {
		let inspected = inspect_input(
			"[*** Update File: src/a.ts#ABCD]\nPUT 1.=1:\n+new\n[src/b.ts]\nCUT 2.=2",
			None,
		);
		assert_eq!(inspected.paths, ["src/a.ts", "src/b.ts"]);
		assert_eq!(inspected.entries, [("src/a.ts".into(), "new".into())]);
		assert_eq!(inspected.sections, [
			("src/a.ts".into(), "[*** Update File: src/a.ts#ABCD]\nPUT 1.=1:\n+new".into()),
			("src/b.ts".into(), "[src/b.ts]\nCUT 2.=2".into()),
		]);
	}

	#[test]
	fn an_indented_bracket_row_stays_in_its_file_section() {
		let input = "[settings.toml#ABCD]\nPUT 3.=3:\n+[server]\n  [server.auth]\n+token = \"x\"";
		let inspected = inspect_input(input, None);
		assert_eq!(inspected.paths, ["settings.toml"]);
		assert_eq!(inspected.entries, [("settings.toml".into(), "[server]\ntoken = \"x\"".into())]);
		assert_eq!(inspected.sections, [("settings.toml".into(), input.into())]);
	}

	#[test]
	fn a_move_destination_gets_the_moved_sections_added_lines() {
		let inspected = inspect_input("[a.txt#ABCD]\nPUT 1.=1:\n+new\nMV b.txt", None);
		assert_eq!(inspected.entries, [
			("a.txt".into(), "new".into()),
			("b.txt".into(), "new".into()),
		]);
	}

	#[test]
	fn a_later_section_of_a_moved_path_edits_the_moved_file() {
		// Same-path sections merge before parsing, so the move carries every
		// `[a.txt]` section to `b.txt`; the destination judges all of them.
		let first = "[a.txt#ABCD]\nMV b.txt";
		let second = "[a.txt#ABCD]\nPUT <1:\n+fresh";
		let inspected = inspect_input(&format!("{first}\n{second}"), None);
		let merged = format!("{first}\n{second}");
		assert_eq!(inspected.sections, [("a.txt".into(), merged.clone()), ("b.txt".into(), merged)]);
	}

	#[test]
	fn a_move_carries_sections_that_spell_its_source_differently() {
		let cwd = Path::new("/work");
		for (edited, moved) in [("/work/a.txt", "a.txt"), ("a.txt", "/work/a.txt")] {
			let edit = format!("[{edited}#ABCD]\nPUT 1.=1:\n+new");
			let mv = format!("[{moved}#ABCD]\nMV b.txt");
			let inspected = inspect_input(&format!("{edit}\n{mv}"), Some(cwd));
			assert_eq!(inspected.paths, [edited, moved]);
			assert_eq!(inspected.sections.last(), Some(&("b.txt".into(), format!("{edit}\n{mv}"))));
			assert_eq!(inspected.entries.last(), Some(&("b.txt".into(), "new".into())));
		}
		let sibling = "[/other/a.txt#ABCD]\nPUT 1.=1:\n+new\n[a.txt#ABCD]\nMV b.txt";
		let inspected = inspect_input(sibling, Some(cwd));
		assert_eq!(
			inspected.sections.last(),
			Some(&("b.txt".into(), "[a.txt#ABCD]\nMV b.txt".into()))
		);
	}

	#[test]
	fn a_sections_last_row_keeps_its_trailing_spaces() {
		let inspected =
			inspect_input("[notes.md#ABCD]\nPUT 2.=2:\n+line  \n[b.md]\nCUT 1.=1\n", None);
		assert_eq!(inspected.sections, [
			("notes.md".into(), "[notes.md#ABCD]\nPUT 2.=2:\n+line  ".into()),
			("b.md".into(), "[b.md]\nCUT 1.=1".into()),
		]);
	}

	#[test]
	fn pasted_and_moved_files_get_text_the_payload_does_not_hold() {
		let cwd = Path::new("/work");
		for paste in ["PUT >1 @r", "PUT 1.=2 @r", "PUT >1* @r", "PUT 1* @r", "PUT >1"] {
			let input = format!("[a.txt#ABCD]\nCUT 1.=1 @r\n[/work/b.txt#ABCD]\n{paste}");
			let inspected = inspect_input(&input, Some(cwd));
			assert_eq!(inspected.unseen, ["/work/b.txt"], "{paste}");
		}
		let inspected = inspect_input("[a.txt#ABCD]\nMV b.txt\n[c.txt#ABCD]\nPUT 1.=1:\n+new", None);
		assert_eq!(inspected.unseen, ["b.txt"]);
		assert!(inspected.sections.iter().any(|(path, _)| path == "b.txt"));
	}
}
