//! `SentencePiece` BPE inference over an embedded `ModelProto` (the Gemma
//! family's format): identity normalization with spaces stored as `▁`,
//! frozen `USER_DEFINED` pieces matched leftmost-longest, score-ordered
//! merges and byte fallback. No dummy prefix, trimming or Unicode
//! normalization; callers apply any text rules first. Used by
//! [`super::gemma3`] and [`super::gemini4`].

use std::{
	cmp::Reverse,
	collections::{BinaryHeap, HashMap},
};

use aho_corasick::{AhoCorasick, MatchKind};
use prost::Message;

// Only the inference vocabulary is read; each asset's trainer/normalizer
// flags are fixed by its pinned hash.
#[derive(Message)]
struct ModelProto {
	#[prost(message, repeated, tag = "1")]
	pieces: Vec<Piece>,
}

#[derive(Message)]
struct Piece {
	#[prost(string, tag = "1")]
	text:  String,
	#[prost(float, tag = "2")]
	score: f32,
	#[prost(int32, optional, tag = "3")]
	kind:  Option<i32>, // proto2 default: NORMAL (1)
}

/// A decoded `SentencePiece` BPE vocabulary.
pub(super) struct Spm {
	/// Piece → (merge priority, id). Priority is the dense rank of its score,
	/// so equal scores tie and the leftmost pair merges first.
	normal:      HashMap<Box<str>, (u32, u32)>,
	special:     AhoCorasick,
	special_ids: Vec<u32>,
	bytes:       [u32; 256],
}

impl Spm {
	/// Decode a zstd-compressed `ModelProto`. NORMAL scores must not increase
	/// in ID order, so a min-heap by score rank is `SentencePiece`'s max-heap
	/// by score.
	///
	/// # Panics
	/// On a corrupt asset, unordered scores, an unsupported piece kind or an
	/// incomplete byte-fallback table.
	pub(super) fn load(compressed: &[u8]) -> Self {
		let raw = zstd::decode_all(compressed).expect("invalid compressed SentencePiece model");
		let proto = ModelProto::decode(&*raw).expect("invalid SentencePiece ModelProto");
		drop(raw);
		let mut normal = HashMap::with_capacity(proto.pieces.len());
		let mut special = Vec::new();
		let mut special_ids = Vec::new();
		let mut bytes = [u32::MAX; 256];
		let mut prev_score = f32::INFINITY;
		let mut rank = 0u32;
		for (id, piece) in proto.pieces.into_iter().enumerate() {
			let id = u32::try_from(id).expect("vocabulary fits u32");
			match piece.kind.unwrap_or(1) {
				1 | 4 => {
					// Literal ASCII spaces cannot occur in normalized text. Store ▁
					// as ASCII space in lookup keys instead of expanding spaces on
					// every call.
					if piece.text.contains(' ') {
						continue;
					}
					let key = if piece.text.contains('▁') {
						piece.text.replace('▁', " ")
					} else {
						piece.text
					};
					if piece.kind == Some(4) {
						special.push(key);
						special_ids.push(id);
					} else {
						assert!(piece.score <= prev_score, "unordered BPE scores");
						if piece.score < prev_score {
							rank += 1;
							prev_score = piece.score;
						}
						normal.insert(key.into_boxed_str(), (rank, id));
					}
				},
				2 | 3 | 5 => {}, // UNKNOWN, CONTROL and UNUSED are not ordinary vocabulary.
				6 => {
					let byte = u8::from_str_radix(&piece.text[3..5], 16).expect("invalid byte piece");
					bytes[usize::from(byte)] = id;
				},
				_ => panic!("unsupported SentencePiece piece kind"),
			}
		}
		assert!(!bytes.contains(&u32::MAX), "incomplete byte fallback");
		let special = AhoCorasick::builder()
			.match_kind(MatchKind::LeftmostLongest)
			.build(special)
			.expect("invalid user-defined symbols");
		Self { normal, special, special_ids, bytes }
	}

	/// Emit the ids of `text`, already normalized (spaces as ASCII space).
	pub(super) fn for_each_id(&self, text: &str, mut emit: impl FnMut(u32)) {
		let mut scratch = Scratch::default();
		let mut pos = 0;
		for m in self.special.find_iter(text.as_bytes()) {
			self.ordinary(&text[pos..m.start()], &mut scratch, &mut emit);
			emit(self.special_ids[m.pattern().as_usize()]);
			pos = m.end();
		}
		self.ordinary(&text[pos..], &mut scratch, &mut emit);
	}

	fn ordinary(&self, text: &str, scratch: &mut Scratch, emit: &mut impl FnMut(u32)) {
		if text.is_empty() {
			return;
		}
		let Scratch { symbols, agenda } = scratch;
		symbols.clear();
		symbols.extend(
			text
				.char_indices()
				.enumerate()
				.map(|(i, (start, _))| Symbol { start, prev: i.wrapping_sub(1), next: i + 1 }),
		);
		let end = symbols.len();
		symbols[0].prev = end;
		symbols.push(Symbol { start: text.len(), prev: end, next: end });

		let offer = |symbols: &[Symbol], agenda: &mut BinaryHeap<_>, left: usize| {
			let right = symbols[left].next;
			if right == end {
				return;
			}
			let stop = symbols[symbols[right].next].start;
			if let Some(&(rank, _)) = self.normal.get(&text[symbols[left].start..stop]) {
				agenda.push(Reverse((rank, left, stop)));
			}
		};
		for left in 0..end - 1 {
			offer(symbols, agenda, left);
		}
		while let Some(Reverse((_, left, stop))) = agenda.pop() {
			let right = symbols[left].next;
			if right == end || symbols[symbols[right].next].start != stop {
				continue;
			}
			let next = symbols[right].next;
			symbols[next].prev = left;
			symbols[left].next = next;
			symbols[right].next = end; // retire this symbol and its pending pairs
			offer(symbols, agenda, symbols[left].prev);
			offer(symbols, agenda, left);
		}

		let mut i = 0;
		while i < end {
			let next = symbols[i].next;
			let piece = &text[symbols[i].start..symbols[next].start];
			if let Some(&(_, id)) = self.normal.get(piece) {
				emit(id);
			} else {
				// Unknown unmerged scalars fall back to the bytes of normalized
				// UTF-8.
				let surface = if piece == " " { "▁" } else { piece };
				for &byte in surface.as_bytes() {
					emit(self.bytes[usize::from(byte)]);
				}
			}
			i = next;
		}
	}
}

struct Symbol {
	start: usize,
	prev:  usize,
	next:  usize,
}

// Candidate order: highest score, then leftmost symbol. The end offset
// distinguishes stale candidates if either half was subsequently extended.
#[derive(Default)]
struct Scratch {
	symbols: Vec<Symbol>,
	agenda:  BinaryHeap<Reverse<(u32, usize, usize)>>,
}
