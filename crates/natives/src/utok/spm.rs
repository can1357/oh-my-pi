//! `SentencePiece` BPE inference over an embedded `ModelProto` (the Gemma
//! family's format): identity normalization with spaces stored as `▁`,
//! frozen `USER_DEFINED` pieces matched leftmost-longest, score-ordered
//! merges and byte fallback. No dummy prefix, trimming or Unicode
//! normalization; callers apply any text rules first. Used by
//! [`super::gemma3`] and [`super::gemini4`]; [`super::gemma4`] shares only
//! the [`Merger`].

use std::{
	cmp::Reverse,
	collections::{BinaryHeap, HashMap},
	mem,
	ops::Range,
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
		let mut merger = Merger::default();
		let mut pos = 0;
		for m in self.special.find_iter(text.as_bytes()) {
			self.ordinary(&text[pos..m.start()], &mut merger, &mut emit);
			emit(self.special_ids[m.pattern().as_usize()]);
			pos = m.end();
		}
		self.ordinary(&text[pos..], &mut merger, &mut emit);
	}

	fn ordinary(&self, text: &str, merger: &mut Merger, emit: &mut impl FnMut(u32)) {
		// Pieces are looked up by text, so an unmerged scalar needs no id until
		// it is emitted.
		const UNMERGED: u32 = u32::MAX;
		merger.run(
			text.char_indices().map(|(start, _)| (start, UNMERGED)),
			text.len(),
			|_, _, span| self.normal.get(&text[span]).copied(),
			|span, id| {
				let piece = &text[span];
				if id != UNMERGED {
					emit(id);
				} else if let Some(&(_, id)) = self.normal.get(piece) {
					emit(id);
				} else {
					// Unknown unmerged scalars fall back to the bytes of normalized
					// UTF-8.
					let surface = if piece == " " { "▁" } else { piece };
					for &byte in surface.as_bytes() {
						emit(self.bytes[usize::from(byte)]);
					}
				}
			},
		);
	}
}

/// Offsets and links are `u32` to keep a symbol at 16 bytes.
struct Symbol {
	start: u32,
	prev:  u32,
	next:  u32,
	id:    u32,
}

/// Candidate order: lowest rank, then leftmost symbol. The end offset
/// distinguishes stale candidates if either half was subsequently extended.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
struct Candidate {
	rank: u32,
	left: u32,
	stop: u32,
	id:   u32,
}

/// Reusable buffers of the priority-ordered pair merge.
#[derive(Default)]
pub(super) struct Merger {
	symbols: Vec<Symbol>,
	agenda:  BinaryHeap<Reverse<Candidate>>,
}

impl Merger {
	/// Merge the initial symbols `seeds` (`(start offset, id)`, contiguous up
	/// to `len`) and pass each surviving `(span, id)` to `emit` in order.
	/// `pair(left id, right id, joined span)` returns the `(rank, id)` of
	/// merging two neighbors.
	///
	/// # Panics
	/// When `len` exceeds `u32::MAX`.
	pub(super) fn run(
		&mut self,
		seeds: impl Iterator<Item = (usize, u32)>,
		len: usize,
		pair: impl Fn(u32, u32, Range<usize>) -> Option<(u32, u32)>,
		mut emit: impl FnMut(Range<usize>, u32),
	) {
		let len = u32::try_from(len).expect("text exceeds u32 offsets");
		let symbols = &mut self.symbols;
		symbols.clear();
		symbols.extend((0u32..).zip(seeds).map(|(i, (start, id))| Symbol {
			start: start as u32,
			prev: i.wrapping_sub(1),
			next: i + 1,
			id,
		}));
		if symbols.is_empty() {
			return;
		}
		let end = symbols.len() as u32;
		symbols[0].prev = end;
		symbols.push(Symbol { start: len, prev: end, next: end, id: 0 });

		let candidate = |symbols: &[Symbol], left: u32| {
			let first = &symbols[left as usize];
			if first.next == end {
				return None;
			}
			let second = &symbols[first.next as usize];
			let stop = symbols[second.next as usize].start;
			let (rank, id) = pair(first.id, second.id, first.start as usize..stop as usize)?;
			Some(Reverse(Candidate { rank, left, stop, id }))
		};
		// Heapify the initial pairs at once: cheaper than a push each.
		let mut initial = mem::take(&mut self.agenda).into_vec();
		initial.extend((0..end - 1).filter_map(|left| candidate(symbols, left)));
		let mut agenda = BinaryHeap::from(initial);

		while let Some(Reverse(Candidate { left, stop, id, .. })) = agenda.pop() {
			let right = symbols[left as usize].next;
			if right == end {
				continue;
			}
			let next = symbols[right as usize].next;
			if symbols[next as usize].start != stop {
				continue;
			}
			symbols[next as usize].prev = left;
			symbols[left as usize].next = next;
			symbols[left as usize].id = id;
			symbols[right as usize].next = end; // retire this symbol and its pending pairs
			agenda.extend(candidate(symbols, symbols[left as usize].prev));
			agenda.extend(candidate(symbols, left));
		}
		self.agenda = agenda;

		let mut i = 0;
		while i < end {
			let Symbol { start, next, id, .. } = symbols[i as usize];
			emit(start as usize..symbols[next as usize].start as usize, id);
			i = next;
		}
	}
}
