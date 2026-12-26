//! Snapcompact frame rendering.
//!
//! Resolve one outline face for the entire transcript, then render
//! pre-normalized text on a fixed grid using only that face. Installed faces
//! come first; a bundled `DejaVu Sans Mono` subset backs them on systems with
//! no covering face, such as fontless containers. Text
//! normalization, pagination, and provider-specific shapes live in
//! `packages/snapcompact`.

use std::{
	borrow::Cow,
	collections::{BTreeMap, HashMap, HashSet, hash_map::Entry},
	fs::File,
	io::{Read, Seek, SeekFrom},
	iter::Peekable,
	path::Path,
	str::Chars,
	sync::{Arc, LazyLock, OnceLock, Weak},
};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use fontdue::{Font, FontSettings, Metrics};
use napi::bindgen_prelude::*;
use napi_derive::napi;
use parking_lot::Mutex;
use resvg::usvg::fontdb::{FaceInfo, ID, Source, Stretch, Style, Weight};
use ttf_parser::{Face, PlatformId, Tag, cmap};

use crate::{svg::system_font_db, task};

/// Upper bound on the frame edge: a hard stop against absurd allocations
/// (`size * size` pixel buffer), far above the 2576px production frame.
const MAX_FRAME_SIZE: u32 = 16384;

/// Ink palette: 0 is the white background, 1-6 are the six dark sentence
/// hues from the eval renderer (HLS l=0.22 s=0.95, h ∈ {0, .08, .3, .5, .62,
/// .78}), 7 is plain black ink (`bw` variant), 8 is the pale highlight band
/// behind repeated line copies, 9 is the dim gray ink for tool-output spans.
const PALETTE: [[u8; 3]; 10] = [
	[255, 255, 255],
	[109, 2, 2],     // red
	[109, 53, 2],    // amber
	[24, 109, 2],    // green
	[2, 109, 109],   // teal
	[2, 32, 109],    // blue
	[75, 2, 109],    // violet
	[0, 0, 0],       // bw ink
	[255, 247, 194], // repeat highlight band
	[128, 128, 128], // dim ink (tool-output spans)
];
const INK_COLORS: usize = 6;
const INK_BLACK: u8 = 7;
const BG_REPEAT: u8 = 8;
const INK_DIM: u8 = 9;
/// Zero-width ink toggles embedded in the text stream (shift-out/shift-in).
const DIM_ON: u32 = 0x0e;
const DIM_OFF: u32 = 0x0f;
/// FULL BLOCK: fills its entire cell box with pitch-black ink (`INK_BLACK`,
/// ignoring sentence hue and dim state). The TypeScript normalizer folds
/// newline runs to it.
const FULL_BLOCK: u32 = 0x2588;

/// `DejaVu Sans Mono` 2.37 subset to Latin, Greek, Cyrillic, punctuation,
/// arrows, math, technical, box-drawing, block and geometric glyphs (see
/// `data/README.md`). Decompressed only when no installed face covers a
/// transcript.
static BUNDLED_FONT: LazyLock<Box<[u8]>> = LazyLock::new(|| {
	zstd::decode_all(&include_bytes!("../data/dejavu-sans-mono.ttf.zst")[..])
		.expect("snapcompact: bundled font decode failed")
		.into_boxed_slice()
});

/// One face with only the outlines some text needs. `fontdue` expands every
/// glyph the `cmap` maps when it parses a font: a CJK face costs 60-230 MiB
/// that way, for the few hundred characters a transcript uses. Loaded faces
/// are dropped after use; parsing a subset again takes tens of milliseconds.
struct LoadedFace {
	font:  Font,
	/// Characters this face was loaded for, mapped or not.
	chars: HashSet<char>,
	/// `cmap` bytes copied from the same font snapshot as `font`, so lookup IDs
	/// stay aligned with `font`'s glyph table even if the file changes on disk.
	cmap:  Box<[u8]>,
}

impl LoadedFace {
	fn parse(mut data: Vec<u8>, collection_index: u32, chars: HashSet<char>) -> Option<Self> {
		let cmap = cmap_table(&data, collection_index)?;
		let subtable = cmap::Table::parse(&cmap).and_then(select_unicode_subtable)?;
		// `M` sets the narrow cell scale (see `render_indexed`).
		let glyphs: BTreeMap<_, _> = chars
			.iter()
			.copied()
			.chain(['M'])
			.filter_map(|ch| Some((ch, unicode_glyph_index(subtable, ch)?)))
			.collect();
		replace_cmap(&mut data, collection_index, &glyphs)?;
		let font = Font::from_bytes(data, FontSettings {
			collection_index,
			load_substitutions: false,
			..FontSettings::default()
		})
		.ok()?;
		Some(Self { font, chars, cmap })
	}

	fn subtable(&self) -> Option<cmap::Subtable<'_>> {
		cmap::Table::parse(&self.cmap).and_then(select_unicode_subtable)
	}
}

fn cmap_table(data: &[u8], collection_index: u32) -> Option<Box<[u8]>> {
	Face::parse(data, collection_index)
		.ok()?
		.raw_face()
		.table(Tag::from_bytes(b"cmap"))
		.map(Box::from)
}

/// Point the face's `cmap` record at an appended table that maps only `glyphs`.
fn replace_cmap(data: &mut Vec<u8>, index: u32, glyphs: &BTreeMap<char, u16>) -> Option<()> {
	let be32 = |data: &[u8], at: usize| {
		let bytes = data.get(at..)?.first_chunk::<4>()?;
		usize::try_from(u32::from_be_bytes(*bytes)).ok()
	};
	let face = if data.starts_with(b"ttcf") {
		be32(data, 12 + 4 * index as usize)?
	} else {
		0
	};
	let tables = usize::from(u16::from_be_bytes(*data.get(face + 4..)?.first_chunk()?));
	let record = (0..tables)
		.map(|table| face + 12 + 16 * table)
		.find(|&at| data.get(at..at + 4) == Some(b"cmap"))?;

	// One Windows full-repertoire subtable (3, 10) in format 12, one group per
	// character.
	let mut table = Vec::with_capacity(28 + 12 * glyphs.len());
	for half in [0u16, 1, 3, 10, 0, 12, 12, 0] {
		table.extend(half.to_be_bytes());
	}
	for word in [16 + 12 * glyphs.len(), 0, glyphs.len()] {
		table.extend(u32::try_from(word).ok()?.to_be_bytes());
	}
	for (&ch, &glyph) in glyphs {
		for word in [ch as u32, ch as u32, u32::from(glyph)] {
			table.extend(word.to_be_bytes());
		}
	}
	data.resize(data.len().next_multiple_of(4), 0);
	let offset = u32::try_from(data.len()).ok()?;
	data[record + 8..record + 12].copy_from_slice(&offset.to_be_bytes());
	data[record + 12..record + 16].copy_from_slice(&u32::try_from(table.len()).ok()?.to_be_bytes());
	data.append(&mut table);
	Some(())
}

enum FaceSource {
	Installed(ID),
	Embedded(&'static LazyLock<Box<[u8]>>),
}

impl FaceSource {
	fn cmap(&self) -> Option<Box<[u8]>> {
		match *self {
			Self::Installed(id) => read_cmap(id),
			Self::Embedded(data) => cmap_table(data, 0),
		}
	}

	/// The face with the outlines of `chars`; characters it does not map are
	/// left out.
	fn load(&self, chars: HashSet<char>) -> Option<LoadedFace> {
		let (data, index) = match *self {
			Self::Installed(id) => {
				let (source, index) = system_font_db().face_source(id)?;
				let data = match source {
					Source::File(path) => std::fs::read(path).ok()?,
					Source::Binary(data) => (*data).as_ref().to_vec(),
				};
				(data, index)
			},
			Self::Embedded(data) => (data.to_vec(), 0),
		};
		LoadedFace::parse(data, index, chars)
	}
}

struct CandidateFace {
	source: FaceSource,
	/// Reject non-covering faces without loading glyph outlines.
	cmap:   OnceLock<Option<Box<[u8]>>>,
	/// Whether each mapped character checked so far has a paintable outline.
	inked:  Mutex<HashMap<char, bool>>,
	/// The last face loaded for rendering, while a frame still uses it.
	shared: Mutex<Weak<LoadedFace>>,
}

impl CandidateFace {
	fn new(source: FaceSource) -> Self {
		Self { source, cmap: OnceLock::new(), inked: Mutex::default(), shared: Mutex::default() }
	}

	fn covers(&self, chars: &[char]) -> bool {
		let Some(subtable) = self
			.cmap
			.get_or_init(|| self.source.cmap())
			.as_deref()
			.and_then(cmap::Table::parse)
			.and_then(select_unicode_subtable)
		else {
			return false;
		};
		if !chars
			.iter()
			.all(|&ch| unicode_glyph_index(subtable, ch).is_some())
		{
			return false;
		}

		let mut inked = self.inked.lock();
		let unchecked: HashSet<_> = chars
			.iter()
			.copied()
			.filter(|ch| !inked.contains_key(ch))
			.collect();
		if !unchecked.is_empty() {
			let Some(loaded) = self.source.load(unchecked) else {
				return false;
			};
			let Some(subtable) = loaded.subtable() else {
				return false;
			};
			inked.extend(
				loaded
					.chars
					.iter()
					.map(|&ch| (ch, glyph_metrics(&loaded.font, subtable, ch).is_some())),
			);
		}
		chars.iter().all(|ch| inked[ch])
	}

	/// The face with the outlines of `chars`, shared with a frame now rendering
	/// when that frame loaded all of them. Frames load one at a time, so they
	/// never hold more than one copy of the font file.
	fn loaded(&self, chars: HashSet<char>) -> Option<Arc<LoadedFace>> {
		let mut shared = self.shared.lock();
		if let Some(loaded) = shared.upgrade()
			&& chars.is_subset(&loaded.chars)
		{
			return Some(loaded);
		}
		let loaded = Arc::new(self.source.load(chars)?);
		*shared = Arc::downgrade(&loaded);
		Some(loaded)
	}

	fn render(&self, text: &str, params: &RenderParams<'_>) -> Result<Latin1String> {
		let rendered = self
			.loaded(text.chars().filter(|&ch| needs_glyph(ch)).collect())
			.ok_or_else(|| Error::from_reason("Snapcompact font can no longer be read"))
			.and_then(|loaded| render_png_with_face(text, params, &loaded));
		if rendered.is_err() {
			// The file may have changed since `covers` read it: check it again
			// before choosing this face for another transcript.
			self.inked.lock().clear();
		}
		rendered
	}
}

/// Copy one face's `cmap` table out of its font source. File-backed faces
/// read only the sfnt directory and the table itself: a collection holds many
/// faces, and reading the whole file once per face multiplies startup I/O by
/// the face count.
fn read_cmap(id: ID) -> Option<Box<[u8]>> {
	let db = system_font_db();
	let (source, index) = db.face_source(id)?;
	if let Source::File(path) = &source {
		return read_file_cmap(path, index);
	}
	db.with_face_data(id, cmap_table)?
}

/// Read the `cmap` table of face `index` in an sfnt file or collection.
fn read_file_cmap(path: &Path, index: u32) -> Option<Box<[u8]>> {
	let mut file = File::open(path).ok()?;
	let file_len = file.metadata().ok()?.len();
	let mut read_at = |offset: u64, buf: &mut [u8]| -> Option<()> {
		file.seek(SeekFrom::Start(offset)).ok()?;
		file.read_exact(buf).ok()
	};
	let be32 = |bytes: &[u8; 4]| u64::from(u32::from_be_bytes(*bytes));

	// Offset table: sfnt version, numTables, then search hints (12 bytes).
	// A collection header (`ttcf`, version, numFonts) precedes per-face offsets.
	let mut header = [0; 12];
	read_at(0, &mut header)?;
	let face_offset = if header.starts_with(b"ttcf") {
		let (_, count) = header.split_last_chunk::<4>()?;
		if u64::from(index) >= be32(count) {
			return None;
		}
		let mut offset = [0; 4];
		read_at(12 + 4 * u64::from(index), &mut offset)?;
		let offset = be32(&offset);
		read_at(offset, &mut header)?;
		offset
	} else if index == 0 {
		0
	} else {
		return None;
	};
	let [_, _, _, _, hi, lo, ..] = header;
	let mut records = vec![0; usize::from(u16::from_be_bytes([hi, lo])) * 16];
	read_at(face_offset + 12, &mut records)?;
	let (records, _) = records.as_chunks::<16>();
	let record = records.iter().find(|record| record.starts_with(b"cmap"))?;
	let [_, _, offset, length] = record.as_chunks::<4>().0 else {
		return None;
	};
	let (offset, length) = (be32(offset), be32(length));
	if offset.checked_add(length)? > file_len {
		return None;
	}
	let mut table = vec![0; usize::try_from(length).ok()?].into_boxed_slice();
	read_at(offset, &mut table)?;
	Some(table)
}

struct CandidateFaces {
	/// Installed faces in CJK preference order, then the bundled face.
	faces:       Vec<CandidateFace>,
	latin_order: Vec<usize>,
}

static CANDIDATE_FACES: LazyLock<CandidateFaces> = LazyLock::new(|| {
	let mut installed: Vec<_> = system_font_db()
		.faces()
		.filter(|face| !is_last_resort(face))
		.collect();
	installed.sort_by_key(|&face| face_rank(face, true));
	let mut latin_order: Vec<_> = (0..installed.len()).collect();
	latin_order.sort_by_key(|&index| face_rank(installed[index], false));
	// The bundled face ranks last in both orders: an installed face that covers
	// the transcript keeps drawing it exactly as before.
	latin_order.push(installed.len());
	CandidateFaces {
		faces: installed
			.into_iter()
			.map(|face| FaceSource::Installed(face.id))
			.chain([FaceSource::Embedded(&BUNDLED_FONT)])
			.map(CandidateFace::new)
			.collect(),
		latin_order,
	}
});

fn is_last_resort(face: &FaceInfo) -> bool {
	// LastResort maps entire Unicode blocks to generic placeholder outlines.
	let is_placeholder = |name: &str| {
		let name = name.trim_start_matches('.');
		["LastResort", "Last Resort"].iter().any(|prefix| {
			name
				.get(..prefix.len())
				.is_some_and(|start| start.eq_ignore_ascii_case(prefix))
		})
	};
	is_placeholder(&face.post_script_name)
		|| face.families.iter().any(|(name, _)| is_placeholder(name))
}

fn face_rank(face: &FaceInfo, cjk: bool) -> (usize, bool, u16, bool, &str, &str) {
	let cjk_families = [
		"Arial Unicode",
		"Noto Sans CJK",
		"Noto Sans JP",
		"Noto Sans SC",
		"PingFang",
		"Hiragino Sans",
		"Microsoft YaHei",
		"Yu Gothic",
		"WenQuanYi",
	];
	let latin_families = [
		"Menlo",
		"DejaVu Sans Mono",
		"Liberation Mono",
		"Consolas",
		"Noto Sans Mono",
		"DejaVu Sans",
		"Noto Sans",
		"Arial Unicode",
	];
	let preferred: &[&str] = if cjk { &cjk_families } else { &latin_families };
	let rank = preferred
		.iter()
		.position(|prefix| {
			face
				.families
				.iter()
				.any(|(family, _)| family.starts_with(prefix))
		})
		.unwrap_or_else(|| preferred.len() + usize::from(!cjk && !face.monospaced));
	(
		rank,
		face.style != Style::Normal,
		face.weight.0.abs_diff(Weight::NORMAL.0),
		face.stretch != Stretch::Normal,
		face.families.first().map_or("", |(name, _)| name.as_str()),
		&face.post_script_name,
	)
}

fn resolve_font(chars: &str) -> Option<u32> {
	let mut chars: Vec<_> = chars.chars().filter(|&ch| needs_glyph(ch)).collect();
	// Check non-ASCII glyphs first: they rule out most candidate faces faster.
	chars.sort_unstable_by_key(char::is_ascii);
	let cjk = chars.iter().any(|&ch| is_wide(ch as u32));
	let fonts = &*CANDIDATE_FACES;
	(0..fonts.faces.len())
		.map(|index| if cjk { index } else { fonts.latin_order[index] })
		.find(|&index| fonts.faces[index].covers(&chars))
		.and_then(|index| u32::try_from(index).ok())
}

const fn needs_glyph(ch: char) -> bool {
	ch as u32 != FULL_BLOCK && !ch.is_whitespace() && !ch.is_control()
}

/// Select the single preferred base Unicode `cmap` subtable per OpenType
/// guidance: full-repertoire Unicode `(0,4)` / Windows `(3,10)` before BMP
/// `(0,3)` / `(3,1)`, before other Unicode subtables, ignoring Format 14
/// variation-sequence tables and non-Unicode (e.g. Mac Roman) tables.
fn select_unicode_subtable(table: cmap::Table<'_>) -> Option<cmap::Subtable<'_>> {
	table
		.subtables
		.into_iter()
		.filter(|s| {
			s.is_unicode()
				&& !matches!(
					s.format,
					cmap::Format::UnicodeVariationSequences(_) | cmap::Format::MixedCoverage
				)
		})
		.min_by_key(|s| {
			let tier = match (s.platform_id, s.encoding_id) {
				(PlatformId::Unicode, 4) | (PlatformId::Windows, 10) => 0u8,
				(PlatformId::Unicode, 3) | (PlatformId::Windows, 1) => 1u8,
				_ => 2u8,
			};
			let format_rank = match s.format {
				cmap::Format::SegmentedCoverage(_) => 0u8,
				cmap::Format::SegmentMappingToDeltaValues(_) => 1u8,
				_ => 2u8,
			};
			(tier, format_rank)
		})
}

fn unicode_glyph_index(subtable: cmap::Subtable<'_>, ch: char) -> Option<u16> {
	// Look up glyph IDs from the selected Unicode subtable rather than
	// `fontdue::Font::lookup_glyph_index`, which merges every cmap subtable in
	// order and lets trailing Mac Roman tables overwrite U+0080..=U+00FF.
	subtable
		.glyph_index(ch as u32)
		.map(|gid| gid.0)
		.filter(|&index| index != 0)
}

fn glyph_metrics(font: &Font, subtable: cmap::Subtable<'_>, ch: char) -> Option<(u16, Metrics)> {
	let index = unicode_glyph_index(subtable, ch)?;
	if index >= font.glyph_count() {
		return None;
	}
	let metrics = font.metrics_indexed(index, 1.0);
	// Color- and bitmap-only glyphs may have cmap entries but no outline
	// that our grayscale rasterizer can paint.
	(metrics.bounds.width > 0.0 && metrics.bounds.height > 0.0).then_some((index, metrics))
}

/// Frame grid geometry shared with the TypeScript caller. The cell box
/// (`cell_w` x `cell_h`) is the advance/pitch glyphs are laid out on.
struct Grid {
	cols:   usize,
	rows:   usize,
	repeat: usize,
	/// Cell advance (x) in pixels.
	cell_w: usize,
	/// Cell pitch (y) in pixels.
	cell_h: usize,
}

/// East Asian Wide / Fullwidth code points take two cells by default. The same
/// ranges are mirrored in `packages/snapcompact/src/snapcompact.ts` so the
/// TypeScript capacity/pagination math and this layout never disagree on cell
/// counts.
const fn is_wide(cp: u32) -> bool {
	matches!(cp,
		0x1100..=0x115F
		| 0x2E80..=0x2EFF
		| 0x2F00..=0x2FDF
		| 0x3000..=0x303E
		| 0x3041..=0x33FF
		| 0x3400..=0x4DBF
		| 0x4E00..=0x9FFF
		| 0xA000..=0xA4CF
		| 0xAC00..=0xD7A3
		| 0xF900..=0xFAFF
		| 0xFE30..=0xFE4F
		| 0xFF00..=0xFF60
		| 0xFFE0..=0xFFE6
		| 0x20000..=0x2FFFD
		| 0x30000..=0x3FFFD
	)
}

/// One inked cell yielded by [`Layout`]: the character, its resolved palette
/// ink, the pixel x origin of its (first) cell, the grid row band it prints
/// on, and how many cells it spans.
struct LaidCell {
	ch:    char,
	ink:   u8,
	x:     usize,
	row:   usize,
	units: usize,
}

/// The single layout/ink state machine behind every renderer and the canvas
/// height (`used_rows`), so cell accounting and drawing cannot drift apart.
///
/// Grid layout is row-major with no word wrap; characters beyond
/// `cols * rows` are dropped. Doc layout (`columns: 2`) splits on `'\n'`
/// (zero-width): line `li` lands at column `li / rows`, row `li % rows`; each
/// column is `(cols - GUTTER) / 2` cells wide, the second starts
/// `col_w + GUTTER` cells in; overlong lines clip and lines past the second
/// column are dropped (the TypeScript caller pre-wraps and paginates).
///
/// `U+000E`/`U+000F` toggle dim ink without occupying a cell. Ink is dim, else
/// black for `bw`, else one of six hues that advances after a terminator in
/// `.!?` followed by a space or full block (doc mode: also a newline). With
/// `wide_cells` East Asian wide code points take two cells and
/// are padded to the next row/column edge rather than split across it.
///
/// The walk ends at the first `None` (capacity reached, past the second doc
/// column, or end of text); it is not fused.
#[derive(Clone)]
struct Layout<'a> {
	chars:      Peekable<Chars<'a>>,
	grid:       &'a Grid,
	doc:        bool,
	/// Doc column width in cells.
	col_w:      usize,
	wide_cells: bool,
	black_ink:  bool,
	sentence:   usize,
	dim:        bool,
	/// Grid: next cell index. Doc: next cell within the current line.
	cursor:     usize,
	/// Doc: current `'\n'`-separated line.
	line:       usize,
}

impl<'a> Layout<'a> {
	fn new(text: &'a str, grid: &'a Grid, doc: bool, wide_cells: bool, black_ink: bool) -> Self {
		Self {
			chars: text.chars().peekable(),
			grid,
			doc,
			col_w: grid.cols.saturating_sub(GUTTER) / 2,
			wide_cells,
			black_ink,
			sentence: 0,
			dim: false,
			cursor: 0,
			line: 0,
		}
	}

	/// No cell can ever be placed, so renderers skip painting entirely.
	const fn is_empty(&self) -> bool {
		if self.doc {
			self.col_w == 0 || self.grid.rows == 0
		} else {
			self.grid.cols * self.grid.rows == 0
		}
	}

	/// Grid rows the text occupies, so the canvas height hugs the content
	/// instead of padding the frame to a full square. Runs the same walk the
	/// renderers draw from; when it stops early (capacity reached, or past the
	/// second doc column) the count already exceeds `grid.rows`, so the clamp
	/// gives the same answer as counting the whole text.
	fn used_rows(mut self) -> usize {
		self.by_ref().for_each(drop);
		let rows = if self.doc {
			self.line + 1
		} else {
			self.cursor.div_ceil(self.grid.cols)
		};
		rows.clamp(1, self.grid.rows)
	}
}

impl Iterator for Layout<'_> {
	type Item = LaidCell;

	fn next(&mut self) -> Option<LaidCell> {
		let grid = self.grid;
		loop {
			if !self.doc && self.cursor >= grid.cols * grid.rows {
				return None;
			}
			let ch = self.chars.next()?;
			let code = ch as u32;
			match code {
				DIM_ON => {
					self.dim = true;
					continue;
				},
				DIM_OFF => {
					self.dim = false;
					continue;
				},
				0x0a if self.doc => {
					self.line += 1;
					self.cursor = 0;
					if self.line >= grid.rows * 2 {
						return None;
					}
					continue;
				},
				_ => {},
			}
			let ink = if self.dim {
				INK_DIM
			} else if self.black_ink {
				INK_BLACK
			} else {
				(1 + self.sentence % INK_COLORS) as u8
			};
			if matches!(code, 0x2e | 0x21 | 0x3f)
				&& self.chars.peek().is_some_and(|&next| {
					matches!(next as u32, 0x20 | FULL_BLOCK) || (self.doc && next == '\n')
				}) {
				self.sentence += 1;
			}
			let units = if self.wide_cells && is_wide(code) {
				2
			} else {
				1
			};
			let mut cell = self.cursor;
			if self.doc {
				if units == 2 && self.col_w >= 2 && cell == self.col_w - 1 {
					cell += 1; // pad: never split a wide glyph across the column edge
				}
				self.cursor = cell + units;
				if self.cursor > self.col_w {
					continue; // clip past the column width
				}
				let column = self.line / grid.rows;
				let row = self.line - column * grid.rows;
				let x = (column * (self.col_w + GUTTER) + cell) * grid.cell_w;
				return Some(LaidCell { ch, ink, x, row, units });
			}
			if units == 2 && grid.cols >= 2 && cell % grid.cols == grid.cols - 1 {
				cell += 1; // pad: never split a wide glyph across two rows
			}
			self.cursor = cell + units;
			if cell >= grid.cols * grid.rows {
				return None;
			}
			let row = cell / grid.cols;
			let x = (cell - row * grid.cols) * grid.cell_w;
			return Some(LaidCell { ch, ink, x, row, units });
		}
	}
}

// Three nonzero coverage steps preserve antialiasing while fitting a plain
// black-on-white frame into a 2-bit palette. Repeated rows get a separate ramp
// blended onto the highlight instead of onto white.
const COVERAGE_STEPS: u8 = 3;
const RAMP_SIZE: u8 = PALETTE.len() as u8 * COVERAGE_STEPS;
const FRAME_COLORS: usize = 2 + 2 * RAMP_SIZE as usize;

const fn ramp_start(ink: u8, highlighted: bool) -> u8 {
	2 + ink * COVERAGE_STEPS + if highlighted { RAMP_SIZE } else { 0 }
}

const fn frame_palette() -> [[u8; 3]; FRAME_COLORS] {
	let mut colors = [[0; 3]; FRAME_COLORS];
	colors[0] = PALETTE[0];
	colors[1] = PALETTE[BG_REPEAT as usize];
	let mut index = 2;
	while index < colors.len() {
		let ramp = (index - 2) % RAMP_SIZE as usize;
		let ink = PALETTE[ramp / COVERAGE_STEPS as usize];
		let bg = colors[(index - 2) / RAMP_SIZE as usize];
		let alpha = (ramp % COVERAGE_STEPS as usize + 1) as u16;
		let steps = COVERAGE_STEPS as u16;
		let mut channel = 0;
		while channel < 3 {
			colors[index][channel] =
				((bg[channel] as u16 * (steps - alpha) + ink[channel] as u16 * alpha + steps / 2)
					/ steps) as u8;
			channel += 1;
		}
		index += 1;
	}
	colors
}

const FRAME_PALETTE: [[u8; 3]; FRAME_COLORS] = frame_palette();
const SOLID_BLACK: u8 = ramp_start(INK_BLACK, false) + COVERAGE_STEPS - 1;

fn fill_repeat_bands(pixels: &mut [u8], width: usize, grid: &Grid) {
	if grid.repeat <= 1 {
		return;
	}
	let pitch = width * grid.cell_h;
	for rows in pixels.chunks_exact_mut(pitch * grid.repeat) {
		rows[pitch..].fill(1);
	}
}

fn fill_block(pixels: &mut [u8], width: usize, grid: &Grid, col: usize, row: usize) {
	let pitch = width * grid.cell_h * grid.repeat;
	for scanline in pixels[row * pitch..(row + 1) * pitch].chunks_exact_mut(width) {
		scanline[col..col + grid.cell_w].fill(SOLID_BLACK);
	}
}

struct Glyph {
	index:      u16,
	unit:       Metrics,
	rasterized: Option<RasterizedGlyph>,
}

struct RasterizedGlyph {
	metrics:  Metrics,
	bitmap:   Vec<u8>,
	baseline: f32,
}

fn rasterize_glyph(
	font: &Font,
	glyph: &Glyph,
	cell_w: usize,
	cell_h: usize,
	width_per_em: f32,
	line_ascent: f32,
	line_height: f32,
) -> RasterizedGlyph {
	// Use the same scale for a cell class, shrinking only glyphs that would
	// overrun the box. Otherwise narrow letters would grow taller than wide
	// ones.
	let width = width_per_em
		.max(glyph.unit.advance_width)
		.max(glyph.unit.bounds.width);
	let height = line_height.max(glyph.unit.bounds.height);
	let px = (cell_w as f32 / width).min(cell_h as f32 / height);
	let baseline = line_ascent.mul_add(px, line_height.mul_add(-px, cell_h as f32) * 0.5);
	let (metrics, bitmap) = font.rasterize_indexed(glyph.index, px);
	RasterizedGlyph { metrics, bitmap, baseline }
}

fn missing_glyph(ch: char) -> Error {
	Error::from_reason(format!("Snapcompact font cannot render U+{:04X}", ch as u32))
}

fn blit_ttf_glyph(
	pixels: &mut [u8],
	width: usize,
	glyph: &RasterizedGlyph,
	(left, top): (usize, usize),
	(cell_w, cell_h): (usize, usize),
	ramp: u8,
) {
	let draw_w = glyph
		.metrics
		.width
		.min(cell_w)
		.min(width.saturating_sub(left));
	let draw_h = glyph
		.metrics
		.height
		.min(cell_h)
		.min((pixels.len() / width).saturating_sub(top));
	if draw_w == 0 {
		return;
	}
	for (y, row) in glyph
		.bitmap
		.chunks_exact(glyph.metrics.width)
		.take(draw_h)
		.enumerate()
	{
		let offset = (top + y) * width + left;
		for (&alpha, pixel) in row[..draw_w]
			.iter()
			.zip(&mut pixels[offset..offset + draw_w])
		{
			let step = (u16::from(alpha) + 42) / 85;
			if step != 0 {
				*pixel = ramp + step as u8 - 1;
			}
		}
	}
}

/// Draw quantized outline coverage from the resolved face into palette slots.
fn render_indexed(
	layout: Layout<'_>,
	width: usize,
	height: usize,
	content_height: usize,
	font: &Font,
	subtable: cmap::Subtable<'_>,
	mut glyphs: HashMap<char, Glyph>,
) -> Vec<u8> {
	let grid = layout.grid;
	let mut pixels = vec![0; width * height];
	if layout.is_empty() {
		return pixels;
	}
	fill_repeat_bands(&mut pixels[..content_height * width], width, grid);
	let (ascent, line_height) = font
		.horizontal_line_metrics(1.0)
		.map_or((0.8, 1.0), |line| (line.ascent, (line.ascent - line.descent).max(1.0)));
	let m_index = unicode_glyph_index(subtable, 'M')
		.filter(|&index| index < font.glyph_count())
		.unwrap_or(0);
	let narrow_width = if font.glyph_count() > 0 {
		font.metrics_indexed(m_index, 1.0).advance_width
	} else {
		0.0
	}
	.max(0.6);
	for cell in layout {
		if cell.ch as u32 == FULL_BLOCK {
			fill_block(&mut pixels, width, grid, cell.x, cell.row);
			continue;
		}
		if !needs_glyph(cell.ch) {
			continue;
		}
		let cell_w = cell.units * grid.cell_w;
		let glyph = glyphs
			.get_mut(&cell.ch)
			.expect("frame glyphs are validated before drawing");
		if glyph.rasterized.is_none() {
			let width = if is_wide(cell.ch as u32) {
				1.0
			} else {
				narrow_width
			};
			glyph.rasterized =
				Some(rasterize_glyph(font, glyph, cell_w, grid.cell_h, width, ascent, line_height));
		}
		let glyph = glyph.rasterized.as_ref().expect("glyph was rasterized");
		let metrics = &glyph.metrics;
		let pad = (cell_w as f32 - metrics.advance_width).max(0.0) * 0.5;
		let x = (pad.floor() as i32 + metrics.xmin)
			.clamp(0, cell_w.saturating_sub(metrics.width) as i32) as usize;
		let top = (glyph.baseline - metrics.height as f32 - metrics.ymin as f32).round() as i32;
		let y = top.clamp(0, grid.cell_h.saturating_sub(metrics.height) as i32) as usize;
		for copy in 0..grid.repeat {
			let cell_top = (cell.row * grid.repeat + copy) * grid.cell_h;
			blit_ttf_glyph(
				&mut pixels,
				width,
				glyph,
				(cell.x + x, cell_top + y),
				(cell_w - x, grid.cell_h - y),
				ramp_start(cell.ink, copy > 0),
			);
		}
	}
	pixels
}

/// Character cells between the two doc columns (eval `exp14` layout).
const GUTTER: usize = 3;

/// Drop unused colors and pack palette indices into the smallest PNG depth.
fn encode_indexed_png(mut pixels: Vec<u8>, width: usize, height: usize) -> Result<Vec<u8>> {
	let mut used = [false; FRAME_COLORS];
	for &index in &pixels {
		used[index as usize] = true;
	}
	let mut remap = [0; FRAME_COLORS];
	let mut palette = Vec::<[u8; 3]>::new();
	for (index, rgb) in FRAME_PALETTE
		.into_iter()
		.enumerate()
		.filter(|(i, _)| used[*i])
	{
		let slot = palette
			.iter()
			.position(|color| color == &rgb)
			.unwrap_or_else(|| {
				palette.push(rgb);
				palette.len() - 1
			});
		remap[index] = slot as u8;
	}
	let (depth, bits) = match palette.len() {
		0..=2 => (png::BitDepth::One, 1),
		3..=4 => (png::BitDepth::Two, 2),
		5..=16 => (png::BitDepth::Four, 4),
		_ => (png::BitDepth::Eight, 8),
	};
	if bits == 8 {
		for px in &mut pixels {
			*px = remap[*px as usize];
		}
	} else {
		let group = 8 / bits;
		let row_bytes = width.div_ceil(group);
		for y in 0..height {
			let row = y * width;
			for (x, start) in (0..width).step_by(group).enumerate() {
				let mut packed = 0;
				for (i, &px) in pixels[row + start..row + (start + group).min(width)]
					.iter()
					.enumerate()
				{
					packed |= remap[px as usize] << (8 - (i + 1) * bits);
				}
				pixels[y * row_bytes + x] = packed;
			}
		}
		pixels.truncate(height * row_bytes);
	}
	let mut out = Vec::new();
	let mut encoder = png::Encoder::new(&mut out, width as u32, height as u32);
	encoder.set_color(png::ColorType::Indexed);
	encoder.set_depth(depth);
	encoder.set_palette(Cow::Borrowed(palette.as_flattened()));
	encoder.set_compression(png::Compression::High);
	encoder.set_filter(png::Filter::NoFilter);
	let mut writer = encoder
		.write_header()
		.map_err(|err| Error::from_reason(format!("Failed to write PNG header: {err}")))?;
	writer
		.write_image_data(&pixels)
		.map_err(|err| Error::from_reason(format!("Failed to write PNG data: {err}")))?;
	writer
		.finish()
		.map_err(|err| Error::from_reason(format!("Failed to finish PNG stream: {err}")))?;
	Ok(out)
}

// ============================================================================
// Entry point
// ============================================================================

/// Shape options for one snapcompact frame.
#[napi(object)]
pub struct SnapcompactRenderOptions {
	/// Frame width in pixels; also bounds grid rows before the 64px height
	/// floor.
	pub size:        u32,
	/// Process-local face returned by `resolveSnapcompactFont`.
	pub font_id:     u32,
	/// Fixed cell advance and pitch in pixels.
	pub cell_width:  u32,
	pub cell_height: u32,
	/// Use two cells for East Asian wide glyphs (default true).
	pub wide_cells:  Option<bool>,
	/// Ink variant: `"sent"` (default, six-hue sentence cycling) or `"bw"`
	/// (black).
	pub variant:     Option<String>,
	/// Copies of each line; copies after the first have a highlight band
	/// (default 1).
	pub line_repeat: Option<u32>,
	/// `1` (default) row-major grid, `2` two columns of pre-wrapped lines.
	pub columns:     Option<u32>,
}

/// Select one face covering every supplied printable character: an installed
/// face when one does, else the bundled `DejaVu Sans Mono` subset.
///
/// Runs on a worker: the first call reads every installed face's `cmap` and
/// checks covering faces' outlines. The caller supplies distinct scalars,
/// without synthetic markers or controls.
#[napi(ts_return_type = "Promise<number | null>")]
pub fn resolve_snapcompact_font(chars: String) -> task::Promise<Option<u32>> {
	task::blocking("resolve_snapcompact_font", (), move |_| Ok(resolve_font(&chars)))
}

/// Render pre-normalized text on a worker and return its indexed PNG as base64.
/// Height hugs used rows with a 64px floor. Overlong input clips to the grid.
#[napi]
pub fn render_snapcompact_png(
	text: String,
	options: SnapcompactRenderOptions,
) -> task::Promise<Latin1String> {
	task::blocking("render_snapcompact_png", (), move |_| render_snapcompact_png_sync(text, options))
}

fn render_snapcompact_png_sync(
	text: String,
	options: SnapcompactRenderOptions,
) -> Result<Latin1String> {
	let size = options.size;
	if size == 0 || size > MAX_FRAME_SIZE {
		return Err(Error::from_reason(format!(
			"Invalid frame size {size}: expected 1..={MAX_FRAME_SIZE}"
		)));
	}
	let black_ink = match options.variant.as_deref().unwrap_or("sent") {
		"sent" => false,
		"bw" => true,
		other => {
			return Err(Error::from_reason(format!(
				"Unknown snapcompact variant {other:?}: expected \"sent\" or \"bw\""
			)));
		},
	};
	let target_w = options.cell_width.max(1) as usize;
	let target_h = options.cell_height.max(1) as usize;
	let repeat = options.line_repeat.unwrap_or(1).max(1) as usize;
	let columns = options.columns.unwrap_or(1);
	if !matches!(columns, 1 | 2) {
		return Err(Error::from_reason(format!(
			"Invalid snapcompact columns {columns}: expected 1 or 2"
		)));
	}
	let doc = columns == 2;
	let size = size as usize;
	let grid = Grid {
		cols: size / target_w,
		rows: size / target_h / repeat,
		repeat,
		cell_w: target_w,
		cell_h: target_h,
	};
	if grid.cols == 0 || grid.rows == 0 {
		return Err(Error::from_reason(format!(
			"Frame size {size} cannot fit a {target_w}x{target_h} cell grid (repeat {repeat})"
		)));
	}
	let face = CANDIDATE_FACES
		.faces
		.get(options.font_id as usize)
		.ok_or_else(|| {
			Error::from_reason(format!("Unknown snapcompact font ID {}", options.font_id))
		})?;
	let params = RenderParams {
		size,
		grid: &grid,
		doc,
		black_ink,
		wide_cells: options.wide_cells.unwrap_or(true),
	};
	face.render(&text, &params)
}

struct RenderParams<'a> {
	size:       usize,
	grid:       &'a Grid,
	doc:        bool,
	black_ink:  bool,
	wide_cells: bool,
}

fn render_png_with_face(
	text: &str,
	params: &RenderParams<'_>,
	face: &LoadedFace,
) -> Result<Latin1String> {
	let font = &face.font;
	let subtable = face
		.subtable()
		.ok_or_else(|| Error::from_reason("Snapcompact font has no Unicode cmap"))?;
	let mut glyphs = HashMap::new();
	for ch in text.chars().filter(|&ch| needs_glyph(ch)) {
		if let Entry::Vacant(entry) = glyphs.entry(ch) {
			let (index, unit) = glyph_metrics(font, subtable, ch).ok_or_else(|| missing_glyph(ch))?;
			entry.insert(Glyph { index, unit, rasterized: None });
		}
	}

	// Preserve the short-frame floor for vision processors that reject them.
	let layout = Layout::new(text, params.grid, params.doc, params.wide_cells, params.black_ink);
	let content_height = layout.clone().used_rows() * params.grid.repeat * params.grid.cell_h;
	let height = content_height.max(64);
	let pixels = render_indexed(layout, params.size, height, content_height, font, subtable, glyphs);
	Ok(STANDARD
		.encode(encode_indexed_png(pixels, params.size, height)?)
		.into())
}

#[cfg(test)]
mod tests {
	use super::*;

	fn options(size: u32, font_id: u32) -> SnapcompactRenderOptions {
		SnapcompactRenderOptions {
			size,
			font_id,
			cell_width: 8,
			cell_height: 16,
			wide_cells: None,
			variant: Some("bw".into()),
			line_repeat: None,
			columns: None,
		}
	}

	fn render(text: &str, options: SnapcompactRenderOptions) -> image::RgbImage {
		let encoded = render_snapcompact_png_sync(text.into(), options).expect("render frame");
		let png = STANDARD.decode(&*encoded).expect("base64 PNG");
		image::load_from_memory(&png)
			.expect("decode PNG")
			.into_rgb8()
	}

	#[test]
	fn wide_cells_wrap_and_single_cells_stay_on_the_row() {
		let grid = Grid { cols: 3, rows: 2, repeat: 1, cell_w: 8, cell_h: 16 };
		let positions = |wide_cells| {
			Layout::new("ab漢c", &grid, false, wide_cells, true)
				.map(|cell| (cell.ch, cell.x, cell.row, cell.units))
				.collect::<Vec<_>>()
		};
		assert_eq!(positions(true), [
			('a', 0, 0, 1),
			('b', 8, 0, 1),
			('漢', 0, 1, 2),
			('c', 16, 1, 1)
		]);
		assert_eq!(positions(false), [
			('a', 0, 0, 1),
			('b', 8, 0, 1),
			('漢', 16, 0, 1),
			('c', 0, 1, 1)
		]);
	}

	#[test]
	fn doc_layout_clips_columns_and_keeps_ink_markers_zero_width() {
		let grid = Grid { cols: 11, rows: 2, repeat: 1, cell_w: 8, cell_h: 16 };
		let layout = Layout::new("a.\n\u{e}b\u{f}█漢\nc", &grid, true, true, false);
		let cells: Vec<_> = layout
			.map(|cell| (cell.ch, cell.x, cell.row, cell.ink))
			.collect();
		assert_eq!(cells, [
			('a', 0, 0, 1),
			('.', 8, 0, 1),
			('b', 0, 1, INK_DIM),
			('█', 8, 1, 2),
			('漢', 16, 1, 2),
			('c', 56, 0, 2),
		]);
		let clipped: Vec<_> = Layout::new("abc漢\nz", &grid, true, true, true)
			.map(|cell| cell.ch)
			.collect();
		assert_eq!(clipped, ['a', 'b', 'c', 'z']);
	}

	#[test]
	fn no_face_for_a_noncharacter_and_unknown_handles_are_rejected() {
		assert!(resolve_font("A\u{10ffff}").is_none());
		let error = render_snapcompact_png_sync("A".into(), options(64, u32::MAX)).unwrap_err();
		assert!(error.reason.contains("Unknown snapcompact font ID"));
	}

	#[test]
	fn file_cmap_read_matches_the_parsed_face_table() {
		// Collections place each face's directory at its own offset; a misread
		// one would silently drop or misjudge every face after the first.
		let db = system_font_db();
		for face in db.faces() {
			let Some((Source::File(path), index)) = db.face_source(face.id) else {
				continue;
			};
			let data = std::fs::read(&path).expect("read font file");
			// The file read validates only the directory and `cmap`; a face that
			// does not parse is rejected later by its outlines, so it has no
			// parsed table to compare against.
			let Ok(parsed) = Face::parse(&data, index) else {
				continue;
			};
			let expected = parsed.raw_face().table(Tag::from_bytes(b"cmap"));
			assert_eq!(
				read_file_cmap(&path, index).as_deref(),
				expected,
				"{} #{index}",
				path.display()
			);
		}
	}

	#[test]
	fn resolved_face_renders_ink_and_rejects_unsupported_input() {
		let id = resolve_font("Ab").expect("the bundled face covers ASCII");
		// Reject unsupported characters even after the grid's clipping boundary.
		let too_long = "Ab".repeat(64) + "\u{10ffff}";
		let error = render_snapcompact_png_sync(too_long, options(64, id)).unwrap_err();
		assert!(error.reason.contains("U+10FFFF"));
		let png = render("█\u{e}A\u{f}b", SnapcompactRenderOptions {
			line_repeat: Some(2),
			..options(128, id)
		});
		assert_eq!(png.dimensions(), (128, 64));
		assert_eq!(png.get_pixel(7, 15).0, PALETTE[INK_BLACK as usize]);
		assert_eq!(png.get_pixel(7, 31).0, PALETTE[INK_BLACK as usize]);
		assert_eq!(png.get_pixel(24, 31).0, PALETTE[BG_REPEAT as usize]);
		assert_eq!(png.get_pixel(24, 32).0, PALETTE[0]);
		assert!((0..16).any(|y| (8..16).any(|x| png.get_pixel(x, y).0 != PALETTE[0])));
		assert!((0..16).any(|y| (16..24).any(|x| png.get_pixel(x, y).0 != PALETTE[0])));
	}

	#[test]
	fn bundled_face_draws_transcripts_without_installed_fonts() {
		// A fontless system's only candidate: the face after every installed one.
		let face = CandidateFace::new(FaceSource::Embedded(&BUNDLED_FONT));
		let text = "?Az09~éß€αΣЖ→≈≤±×µ°…“”—•─│▒■";
		assert!(face.covers(&text.chars().collect::<Vec<_>>()));
		assert!(!face.covers(&['漢']));
		let loaded = face
			.loaded(text.chars().collect())
			.expect("covering face loads");
		let grid = Grid { cols: 16, rows: 4, repeat: 1, cell_w: 8, cell_h: 16 };
		let params = RenderParams {
			size:       128,
			grid:       &grid,
			doc:        false,
			black_ink:  true,
			wide_cells: true,
		};
		let encoded = render_png_with_face(text, &params, &loaded).expect("render");
		let png = image::load_from_memory(&STANDARD.decode(&*encoded).expect("base64 PNG"))
			.expect("decode PNG")
			.into_rgb8();
		assert!((0..16).any(|y| (8..16).any(|x| png.get_pixel(x, y).0 != PALETTE[0])));
	}

	#[test]
	fn a_loaded_face_holds_only_requested_outlines_and_draws_them_unchanged() {
		// Expanding every glyph of a CJK face keeps 60-230 MiB resident.
		let text = "Az09~éαΣЖ→≈•─│▒";
		let grid = Grid { cols: 16, rows: 4, repeat: 1, cell_w: 8, cell_h: 16 };
		let params = RenderParams {
			size:       128,
			grid:       &grid,
			doc:        false,
			black_ink:  true,
			wide_cells: true,
		};
		let expanded = |data: &[u8], collection_index| LoadedFace {
			font:  Font::from_bytes(data, FontSettings {
				collection_index,
				load_substitutions: false,
				..FontSettings::default()
			})
			.expect("font parses"),
			chars: HashSet::new(),
			cmap:  cmap_table(data, collection_index).expect("font has a cmap"),
		};
		let loaded = FaceSource::Embedded(&BUNDLED_FONT)
			.load(text.chars().collect())
			.expect("subset loads");
		assert_eq!(
			&*render_png_with_face(text, &params, &loaded).expect("subset renders"),
			&*render_png_with_face(text, &params, &expanded(&BUNDLED_FONT, 0)).expect("full renders"),
		);
		let subtable = loaded.subtable().expect("Unicode cmap");
		assert!(glyph_metrics(&loaded.font, subtable, 'A').is_some());
		assert!(glyph_metrics(&loaded.font, subtable, 'Q').is_none(), "'Q' was not requested");

		// A collection keeps each face's directory at its own offset.
		let cmap = fmt12_subtable(&[(0x004d, 0x004d, 2), (0x00b7, 0x00b7, 1)]);
		let face = build_test_ttf(build_cmap(&[(3, 10, cmap)]));
		let mut collection = b"ttcf\0\x01\0\0\0\0\0\x01\0\0\0\x10".to_vec();
		let base = collection.len();
		collection.extend(&face);
		for table in 0..usize::from(u16::from_be_bytes([face[4], face[5]])) {
			let at = base + 12 + 16 * table + 8;
			let offset = u32::from_be_bytes(collection[at..at + 4].try_into().expect("four bytes"));
			collection[at..at + 4].copy_from_slice(&(offset + base as u32).to_be_bytes());
		}
		assert_eq!(
			&*render_png_with_face("·", &params, &expanded(&collection, 0)).expect("full renders"),
			&*render_png_with_face(
				"·",
				&params,
				&LoadedFace::parse(collection, 0, HashSet::from(['·']))
					.expect("collection subset loads"),
			)
			.expect("subset renders"),
		);
	}

	#[test]
	fn a_frame_loads_its_own_characters_whatever_was_checked_before() {
		let face = CandidateFace::new(FaceSource::Embedded(&BUNDLED_FONT));
		// Other transcripts asked about these; none of them asked about 'Q'.
		assert!(face.covers(&['A', 'B']));
		let has = |loaded: &LoadedFace, ch| {
			let subtable = loaded.subtable().expect("Unicode cmap");
			glyph_metrics(&loaded.font, subtable, ch).is_some()
		};

		let first = face.loaded(HashSet::from(['A'])).expect("face loads");
		assert!(has(&first, 'A') && !has(&first, 'B'));
		let shared = face.loaded(HashSet::from(['A'])).expect("face loads");
		assert!(Arc::ptr_eq(&first, &shared));

		// A disjoint frame starting while the first still draws takes nothing
		// over.
		let second = face.loaded(HashSet::from(['Q'])).expect("face loads");
		assert!(has(&second, 'Q') && !has(&second, 'A'));

		drop((first, shared, second));
		assert!(face.shared.lock().upgrade().is_none(), "outlines stay resident");
	}

	#[test]
	fn coverage_accepts_exactly_the_glyphs_the_renderer_can_paint() {
		static FONT: LazyLock<Box<[u8]>> = LazyLock::new(|| {
			let cmap = fmt12_subtable(&[
				(0x004d, 0x004d, 2),
				(0x2e3b, 0x2e3b, WIDE_GLYPH),
				(0x1f600, 0x1f600, BLANK_GLYPH),
			]);
			build_test_ttf(build_cmap(&[(3, 10, cmap)])).into_boxed_slice()
		});
		let face = CandidateFace::new(FaceSource::Embedded(&FONT));
		// Its width does not fit the `i16` coordinates it is stored with.
		assert!(face.covers(&['M', '\u{2e3b}']));
		assert!(!face.covers(&['M', '😀']), "mapped, but nothing to paint");
		assert!(!face.covers(&['M', 'A']), "not mapped");
		// One rejected character does not reject the others.
		assert!(face.covers(&['M', '\u{2e3b}']));
	}

	#[test]
	fn a_face_whose_file_changed_is_checked_again_after_a_failed_render() {
		static WITHOUT_A: LazyLock<Box<[u8]>> = LazyLock::new(|| {
			let cmap = fmt12_subtable(&[(0x004d, 0x004d, 2)]);
			build_test_ttf(build_cmap(&[(3, 10, cmap)])).into_boxed_slice()
		});
		static UNREADABLE: LazyLock<Box<[u8]>> = LazyLock::new(Box::default);
		let grid = Grid { cols: 8, rows: 4, repeat: 1, cell_w: 8, cell_h: 16 };
		let params = RenderParams {
			size:       64,
			grid:       &grid,
			doc:        false,
			black_ink:  true,
			wide_cells: true,
		};
		// What `covers` had recorded while the file still drew 'A'.
		let before_the_change = |data| {
			let face = CandidateFace::new(FaceSource::Embedded(data));
			let cmap = fmt12_subtable(&[(0x0041, 0x0041, 1), (0x004d, 0x004d, 2)]);
			face
				.cmap
				.set(Some(build_cmap(&[(3, 10, cmap)]).into()))
				.expect("cmap is unset");
			face.inked.lock().extend([('A', true), ('M', true)]);
			face
		};

		let changed = before_the_change(&WITHOUT_A);
		assert!(changed.covers(&['A']));
		assert!(changed.render("A", &params).is_err());
		assert!(!changed.covers(&['A']), "another face must be chosen");
		assert!(changed.covers(&['M']));
		assert!(changed.render("M", &params).is_ok());

		let gone = before_the_change(&UNREADABLE);
		let error = gone.render("A", &params).unwrap_err();
		assert!(error.reason.contains("can no longer be read"), "{}", error.reason);
		assert!(!gone.covers(&['A']), "another face must be chosen");
	}

	#[test]
	fn frame_height_hugs_rows_and_columns_must_be_valid() {
		let id = resolve_font("A").expect("the bundled face covers ASCII");
		let text = "A".repeat(16 * 5);
		let png = render(&text, options(128, id));
		assert_eq!(png.dimensions(), (128, 80));
		let err = render_snapcompact_png_sync("A".into(), SnapcompactRenderOptions {
			columns: Some(3),
			..options(128, id)
		})
		.unwrap_err();
		assert!(err.reason.contains("columns"));
	}

	fn build_cmap(records: &[(u16, u16, Vec<u8>)]) -> Vec<u8> {
		let mut buf = Vec::new();
		buf.extend_from_slice(&0u16.to_be_bytes());
		buf.extend_from_slice(&(records.len() as u16).to_be_bytes());
		let mut offset = 4u32 + (records.len() as u32) * 8;
		for (platform, encoding, data) in records {
			buf.extend_from_slice(&platform.to_be_bytes());
			buf.extend_from_slice(&encoding.to_be_bytes());
			buf.extend_from_slice(&offset.to_be_bytes());
			offset += data.len() as u32;
		}
		for (_, _, data) in records {
			buf.extend_from_slice(data);
		}
		buf
	}

	fn fmt6_subtable(first_code: u16, glyphs: &[u16]) -> Vec<u8> {
		let mut out = Vec::new();
		let len = 10u16 + (glyphs.len() as u16) * 2;
		out.extend_from_slice(&6u16.to_be_bytes());
		out.extend_from_slice(&len.to_be_bytes());
		out.extend_from_slice(&0u16.to_be_bytes());
		out.extend_from_slice(&first_code.to_be_bytes());
		out.extend_from_slice(&(glyphs.len() as u16).to_be_bytes());
		for &gid in glyphs {
			out.extend_from_slice(&gid.to_be_bytes());
		}
		out
	}

	fn fmt12_subtable(groups: &[(u32, u32, u32)]) -> Vec<u8> {
		let mut out = Vec::new();
		let len = 16u32 + (groups.len() as u32) * 12;
		out.extend_from_slice(&12u16.to_be_bytes());
		out.extend_from_slice(&0u16.to_be_bytes());
		out.extend_from_slice(&len.to_be_bytes());
		out.extend_from_slice(&0u32.to_be_bytes());
		out.extend_from_slice(&(groups.len() as u32).to_be_bytes());
		for &(start, end, start_gid) in groups {
			out.extend_from_slice(&start.to_be_bytes());
			out.extend_from_slice(&end.to_be_bytes());
			out.extend_from_slice(&start_gid.to_be_bytes());
		}
		out
	}

	#[test]
	fn unicode_subtable_prefers_full_repertoire_and_ignores_mac_roman() {
		// Sorted cmap: Unicode BMP (0,3), Unicode Full (0,4), Mac Roman (1,0).
		let buf = build_cmap(&[
			(0, 3, fmt6_subtable(0x00b7, &[43, 0, 0, 0, 42])),
			(0, 4, fmt12_subtable(&[(0x00b7, 0x00b7, 53), (0x00bb, 0x00bb, 52)])),
			(1, 0, fmt6_subtable(0x00b7, &[98, 0, 0, 0, 99])),
		]);
		let table = cmap::Table::parse(&buf).expect("valid synthetic cmap");
		let subtable = select_unicode_subtable(table).expect("unicode subtable");
		assert_eq!(unicode_glyph_index(subtable, '·'), Some(53));
		assert_eq!(unicode_glyph_index(subtable, '»'), Some(52));
		assert_eq!(unicode_glyph_index(subtable, '\u{00B8}'), None);

		// BMP-only Unicode followed by Mac Roman still resolves Unicode, never
		// Mac Roman.
		let bmp_only = build_cmap(&[
			(0, 3, fmt6_subtable(0x00b7, &[43, 0, 0, 0, 42])),
			(1, 0, fmt6_subtable(0x00b7, &[98, 0, 0, 0, 99])),
		]);
		let bmp_subtable =
			select_unicode_subtable(cmap::Table::parse(&bmp_only).expect("valid cmap"))
				.expect("unicode subtable");
		assert_eq!(unicode_glyph_index(bmp_subtable, '·'), Some(43));
		assert_eq!(unicode_glyph_index(bmp_subtable, '»'), Some(42));

		// Unsupported Format 8 on (0,4) must not shadow a usable BMP table.
		let fmt8 = 8u16.to_be_bytes().to_vec();
		let with_fmt8 =
			build_cmap(&[(0, 3, fmt6_subtable(0x00b7, &[43, 0, 0, 0, 42])), (0, 4, fmt8)]);
		let fmt8_subtable =
			select_unicode_subtable(cmap::Table::parse(&with_fmt8).expect("valid cmap"))
				.expect("BMP fallback over unsupported format 8");
		assert_eq!(unicode_glyph_index(fmt8_subtable, '·'), Some(43));
		assert_eq!(unicode_glyph_index(fmt8_subtable, '»'), Some(42));

		// OpenType prefers Format 12 over Format 10 within the full-repertoire
		// tier even when (0,4) Format 10 appears before (3,10) Format 12.
		let mut fmt10 = Vec::new();
		fmt10.extend_from_slice(&10u16.to_be_bytes());
		fmt10.extend_from_slice(&0u16.to_be_bytes());
		fmt10.extend_from_slice(&24u32.to_be_bytes()); // length
		fmt10.extend_from_slice(&0u32.to_be_bytes()); // language
		fmt10.extend_from_slice(&0x00b7u32.to_be_bytes()); // startCharCode
		fmt10.extend_from_slice(&2u32.to_be_bytes()); // numChars
		fmt10.extend_from_slice(&70u16.to_be_bytes());
		fmt10.extend_from_slice(&71u16.to_be_bytes());
		let fmt10_vs_12 = build_cmap(&[
			(0, 4, fmt10),
			(3, 10, fmt12_subtable(&[(0x00b7, 0x00b7, 83), (0x00bb, 0x00bb, 82)])),
		]);
		let chosen = select_unicode_subtable(cmap::Table::parse(&fmt10_vs_12).expect("valid cmap"))
			.expect("format 12 wins over format 10");
		assert_eq!(unicode_glyph_index(chosen, '·'), Some(83));
		assert_eq!(unicode_glyph_index(chosen, '»'), Some(82));
	}

	/// Glyph in [`build_test_ttf`] wider than `i16::MAX` font units.
	const WIDE_GLYPH: u32 = 3;
	/// Glyph in [`build_test_ttf`] with no outline.
	const BLANK_GLYPH: u32 = 4;

	/// Build a minimal valid TrueType font (`.notdef`, small dot glyph 1, large
	/// box glyph 2, [`WIDE_GLYPH`], [`BLANK_GLYPH`]) with the caller's `cmap`
	/// table, independent of host fonts.
	fn build_test_ttf(cmap_table: Vec<u8>) -> Vec<u8> {
		fn polygon_glyph(points: &[(i16, i16)]) -> Vec<u8> {
			let (xs, ys): (Vec<_>, Vec<_>) = points.iter().copied().unzip();
			let mut g = Vec::new();
			g.extend_from_slice(&1i16.to_be_bytes()); // numberOfContours
			for bound in [xs.iter().min(), ys.iter().min(), xs.iter().max(), ys.iter().max()] {
				g.extend_from_slice(&bound.expect("points").to_be_bytes());
			}
			g.extend_from_slice(&(points.len() as u16 - 1).to_be_bytes()); // endPtsOfContours[0]
			g.extend_from_slice(&0u16.to_be_bytes()); // instructionLength
			g.extend(points.iter().map(|_| 0x01)); // on-curve 16-bit deltas
			for axis in [xs, ys] {
				let mut previous = 0;
				for coordinate in axis {
					g.extend_from_slice(&(coordinate - previous).to_be_bytes());
					previous = coordinate;
				}
			}
			while g.len() % 4 != 0 {
				g.push(0);
			}
			g
		}
		// Clockwise rectangle: (x0,y0) -> (x0,y1) -> (x1,y1) -> (x1,y0)
		fn simple_rect_glyph(x0: i16, y0: i16, x1: i16, y1: i16) -> Vec<u8> {
			polygon_glyph(&[(x0, y0), (x0, y1), (x1, y1), (x1, y0)])
		}

		let g0 = simple_rect_glyph(100, 0, 500, 700);
		let g1 = simple_rect_glyph(250, 300, 350, 400); // small middle dot
		let g2 = simple_rect_glyph(20, 0, 580, 780); // large box (summation stand-in)
		let wide = polygon_glyph(&[
			(-20_000, 0),
			(-20_000, 700),
			(0, 700),
			(20_000, 700),
			(20_000, 0),
			(0, 0),
		]);
		let blank = Vec::new();
		let glyphs = [&g0, &g1, &g2, &wide, &blank];
		let mut glyf = Vec::new();
		let mut loca = Vec::new();
		for glyph in glyphs {
			loca.extend_from_slice(&((glyf.len() / 2) as u16).to_be_bytes());
			glyf.extend_from_slice(glyph);
		}
		loca.extend_from_slice(&((glyf.len() / 2) as u16).to_be_bytes());

		let mut head = vec![0u8; 54];
		head[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
		head[12..16].copy_from_slice(&0x5f0f_3cf5u32.to_be_bytes()); // magic
		head[18..20].copy_from_slice(&1000u16.to_be_bytes()); // unitsPerEm
		head[36..38].copy_from_slice(&20i16.to_be_bytes());
		head[38..40].copy_from_slice(&0i16.to_be_bytes());
		head[40..42].copy_from_slice(&580i16.to_be_bytes());
		head[42..44].copy_from_slice(&780i16.to_be_bytes());
		// indexToLocFormat at bytes 50..52 = 0 (short loca)

		let mut hhea = vec![0u8; 36];
		hhea[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
		hhea[4..6].copy_from_slice(&800i16.to_be_bytes()); // ascender
		hhea[6..8].copy_from_slice(&(-200i16).to_be_bytes()); // descender
		hhea[34..36].copy_from_slice(&(glyphs.len() as u16).to_be_bytes()); // numberOfHMetrics

		let mut maxp = vec![0u8; 32];
		maxp[0..4].copy_from_slice(&0x0001_0000u32.to_be_bytes());
		maxp[4..6].copy_from_slice(&(glyphs.len() as u16).to_be_bytes()); // numGlyphs
		maxp[6..8].copy_from_slice(&6u16.to_be_bytes()); // maxPoints
		maxp[8..10].copy_from_slice(&1u16.to_be_bytes()); // maxContours

		let mut hmtx = Vec::new();
		for _ in glyphs {
			hmtx.extend_from_slice(&600u16.to_be_bytes());
			hmtx.extend_from_slice(&0i16.to_be_bytes());
		}

		// Table tags sorted ASCII order as required by OpenType.
		let tables: [(&[u8; 4], Vec<u8>); 7] = [
			(b"cmap", cmap_table),
			(b"glyf", glyf),
			(b"head", head),
			(b"hhea", hhea),
			(b"hmtx", hmtx),
			(b"loca", loca),
			(b"maxp", maxp),
		];
		let num_tables = tables.len() as u16;
		let mut ttf = Vec::new();
		ttf.extend_from_slice(&0x0001_0000u32.to_be_bytes());
		ttf.extend_from_slice(&num_tables.to_be_bytes());
		ttf.extend_from_slice(&64u16.to_be_bytes()); // searchRange
		ttf.extend_from_slice(&2u16.to_be_bytes()); // entrySelector
		ttf.extend_from_slice(&48u16.to_be_bytes()); // rangeShift
		let mut offset = 12u32 + u32::from(num_tables) * 16;
		for (tag, data) in &tables {
			ttf.extend_from_slice(*tag);
			ttf.extend_from_slice(&0u32.to_be_bytes()); // checksum
			ttf.extend_from_slice(&offset.to_be_bytes());
			ttf.extend_from_slice(&(data.len() as u32).to_be_bytes());
			offset += ((data.len() as u32) + 3) & !3;
		}
		for (_, data) in tables {
			ttf.extend_from_slice(&data);
			while ttf.len() % 4 != 0 {
				ttf.push(0);
			}
		}
		ttf
	}

	#[test]
	fn glyph_metrics_rejects_out_of_range_cmap_ids_without_panicking() {
		let valid_cmap = build_cmap(&[(0, 3, fmt6_subtable('A' as u16, &[1]))]);
		let font = Font::from_bytes(build_test_ttf(valid_cmap), FontSettings::default())
			.expect("valid synthetic TTF");
		let oob_gid = font.glyph_count();
		let oob_cmap = build_cmap(&[(0, 3, fmt6_subtable('A' as u16, &[oob_gid]))]);
		let subtable = select_unicode_subtable(cmap::Table::parse(&oob_cmap).expect("valid cmap"))
			.expect("unicode subtable");
		assert!(glyph_metrics(&font, subtable, 'A').is_none());
	}

	#[test]
	fn middle_dot_renders_unicode_outline_despite_mac_roman_collision() {
		// Unicode maps 'M' -> 2, '·' (U+00B7) -> 1 (small dot), '∑' (U+2211) -> 2
		// (large box). Trailing Mac Roman aliases 0xB7 to glyph 2 (the Menlo
		// collision).
		let unicode_only = build_cmap(&[(
			0,
			4,
			fmt12_subtable(&[(0x004d, 0x004d, 2), (0x00b7, 0x00b7, 1), (0x2211, 0x2211, 2)]),
		)]);
		let with_mac_roman = build_cmap(&[
			(0, 4, fmt12_subtable(&[(0x004d, 0x004d, 2), (0x00b7, 0x00b7, 1), (0x2211, 0x2211, 2)])),
			(1, 0, fmt6_subtable(0x00b7, &[2])),
		]);
		// Confirm fontdue's merged cmap actually exhibits the Mac Roman overwrite
		// on this fixture.
		let merged =
			Font::from_bytes(build_test_ttf(with_mac_roman.clone()), FontSettings::default())
				.expect("valid Mac Roman colliding TTF");
		assert_eq!(merged.lookup_glyph_index('·'), 2);
		let clean = LoadedFace::parse(build_test_ttf(unicode_only), 0, "·∑".chars().collect())
			.expect("valid Unicode-only TTF");
		let menlo = LoadedFace::parse(build_test_ttf(with_mac_roman), 0, "·∑".chars().collect())
			.expect("valid Mac Roman colliding TTF");

		let grid = Grid { cols: 8, rows: 4, repeat: 1, cell_w: 8, cell_h: 16 };
		let params = RenderParams {
			size:       64,
			grid:       &grid,
			doc:        false,
			black_ink:  true,
			wide_cells: true,
		};
		let dot_clean = render_png_with_face("·", &params, &clean).expect("render clean dot");
		let dot_menlo = render_png_with_face("·", &params, &menlo).expect("render menlo dot");
		let sum_menlo = render_png_with_face("∑", &params, &menlo).expect("render menlo sum");
		assert_eq!(&*dot_menlo, &*dot_clean);
		assert_ne!(&*dot_menlo, &*sum_menlo);
	}
}
