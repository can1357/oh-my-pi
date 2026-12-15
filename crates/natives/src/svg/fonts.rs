//! The system font database is shared by SVG and snapcompact. Keep one lazy
//! copy of each face's character map, not its outlines or a mapping of a
//! user-writable font file. Missing glyphs can probe hundreds of faces.

use std::{
	collections::HashMap,
	fs::File,
	io::{Read, Seek, SeekFrom},
	path::Path,
	sync::{LazyLock, OnceLock},
};

use resvg::usvg::fontdb::{ID, Source};
use ttf_parser::{PlatformId, RawFace, Tag, cmap};

use super::system_font_db;

type Tables = HashMap<ID, OnceLock<Option<Box<[u8]>>>>;

/// `id` must come from [`system_font_db`]. Last Resort faces report no
/// coverage.
pub(crate) fn system_cmap(id: ID) -> Option<cmap::Subtable<'static>> {
	static TABLES: LazyLock<Tables> = LazyLock::new(|| {
		system_font_db()
			.faces()
			.map(|face| (face.id, OnceLock::new()))
			.collect()
	});
	let bytes = TABLES.get(&id)?.get_or_init(|| read_cmap(id)).as_deref()?;
	select_unicode_subtable(cmap::Table::parse(bytes)?)
}

// OpenType head.flags bit 14: these glyphs are range placeholders, not
// actual coverage. They must never win a fallback for the whole string.
const fn last_resort(flags: [u8; 2]) -> bool {
	u16::from_be_bytes(flags) & (1 << 14) != 0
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
	db.with_face_data(id, |data, index| {
		let face = RawFace::parse(data, index).ok()?;
		let head = face.table(Tag::from_bytes(b"head"))?;
		if last_resort(*head.get(16..18)?.as_array()?) {
			return None;
		}
		face.table(Tag::from_bytes(b"cmap")).map(Box::from)
	})?
}

/// Read the `cmap` table of face `index` in an sfnt file or collection.
pub(crate) fn read_file_cmap(path: &Path, index: u32) -> Option<Box<[u8]>> {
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
	let head = records.iter().find(|record| record.starts_with(b"head"))?;
	let mut flags = [0; 2];
	read_at(be32(head[8..12].as_array()?) + 16, &mut flags)?;
	if last_resort(flags) {
		return None;
	}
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

/// Select the single preferred base Unicode `cmap` subtable per OpenType
/// guidance: full-repertoire Unicode `(0,4)` / Windows `(3,10)` before BMP
/// `(0,3)` / `(3,1)`, before other Unicode subtables, ignoring Format 14
/// variation-sequence tables and non-Unicode (e.g. Mac Roman) tables.
pub(crate) fn select_unicode_subtable(table: cmap::Table<'_>) -> Option<cmap::Subtable<'_>> {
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

pub(crate) fn unicode_glyph_index(subtable: cmap::Subtable<'_>, ch: char) -> Option<u16> {
	// Look up glyph IDs from the selected Unicode subtable rather than
	// `fontdue::Font::lookup_glyph_index`, which merges every cmap subtable in
	// order and lets trailing Mac Roman tables overwrite U+0080..=U+00FF.
	subtable
		.glyph_index(ch as u32)
		.map(|gid| gid.0)
		.filter(|&index| index != 0)
}
