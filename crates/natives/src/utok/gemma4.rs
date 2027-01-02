//! The [Google Gen AI SDK](https://github.com/googleapis/python-genai/blob/main/google/genai/_local_tokenizer_loader.py)
//! selects `google/gemma-4-E4B-it` for its `gemma4` local tokenizer.
//! `data/gemma4.bin.zst` is packed by `tools/pack-gemma4.ts` from [Google's tokenizer.json](https://huggingface.co/google/gemma-4-E4B-it/resolve/4ecc2ba63bcac23ba4a767fc87025b1450f84c9c/tokenizer.json)
//! (SHA-256
//! `91d9cf86906f78e197021fda88214d448e5c120665d0243a8e776e046986c6bc`).
//! License: [Apache-2.0](https://ai.google.dev/gemma/docs/gemma_4_license).
//!
//! The tokenizer replaces ASCII spaces with `▁`, does not apply NFC, and uses
//! BPE with byte fallback. Literal added tokens (e.g. `<bos>` or `<|turn>`)
//! retain their IDs. We never insert framing tokens or apply a chat template.
//!
//! Merges are ranked per pair, not per merged piece: two splits of one piece
//! can rank apart, and some splits are not mergeable at all. [`super::spm`]'s
//! score-ordered vocabulary cannot express that, so the table maps ID pairs.
//! No other piece text is needed, so none is stored.

use std::{collections::HashMap, sync::LazyLock};

use aho_corasick::{AhoCorasick, MatchKind};

use super::{
	bpe::{read_token, read_varint},
	spm::Merger,
};
use crate::utils::Fx;

static MODEL: LazyLock<Model> =
	LazyLock::new(|| Model::load(include_bytes!("../../data/gemma4.bin.zst")));

struct Model {
	/// Single-codepoint pieces; ASCII space maps to the id of `▁`.
	chars:       HashMap<char, u32, Fx>,
	/// `(left id, right id)` → `(rank, merged id)`.
	merges:      HashMap<(u32, u32), (u32, u32), Fx>,
	/// Ids standing for the bytes of a codepoint outside `chars`.
	bytes:       [u32; 256],
	special:     AhoCorasick,
	special_ids: Vec<u32>,
}

impl Model {
	/// Decode the zstd-compressed table; `tools/pack-gemma4.ts` documents the
	/// layout.
	///
	/// # Panics
	/// On a corrupt asset.
	fn load(compressed: &[u8]) -> Self {
		let raw = zstd::decode_all(compressed).expect("invalid embedded Gemma 4 zstd frame");
		let mut p = raw
			.strip_prefix(b"UPAIR1\n")
			.expect("invalid embedded Gemma 4 table");
		let p = &mut p;

		let mut special = Vec::new();
		let mut special_ids = Vec::new();
		for _ in 0..read_varint(p) {
			special_ids.push(read_varint(p));
			special.push(read_token(p));
		}
		let special = AhoCorasick::builder()
			.match_kind(MatchKind::LeftmostLongest)
			.build(special)
			.expect("invalid Gemma 4 added tokens");

		let mut bytes = [0; 256];
		bytes.fill_with(|| read_varint(p));

		let n = read_varint(p);
		let mut chars = HashMap::with_capacity_and_hasher(n as usize + 1, Fx::default());
		for _ in 0..n {
			let c = char::from_u32(read_varint(p)).expect("invalid Gemma 4 codepoint");
			chars.insert(c, read_varint(p));
		}
		chars.insert(' ', chars[&'▁']);

		let n = read_varint(p);
		let left: Vec<u32> = (0..n).map(|_| read_varint(p)).collect();
		let right: Vec<u32> = (0..n).map(|_| read_varint(p)).collect();
		let mut merges = HashMap::with_capacity_and_hasher(n as usize, Fx::default());
		let mut id = 0u32;
		for (rank, pair) in (0..n).zip(left.into_iter().zip(right)) {
			let delta = read_varint(p);
			id = id.wrapping_add((delta >> 1) ^ (delta & 1).wrapping_neg());
			merges.insert(pair, (rank, id));
		}
		assert!(p.is_empty(), "trailing bytes in the Gemma 4 table");
		Self { chars, merges, bytes, special, special_ids }
	}

	fn for_each_id(&self, text: &str, mut emit: impl FnMut(u32)) {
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
		let seeds = text.char_indices().flat_map(|(start, c)| {
			let id = self.chars.get(&c).copied();
			let unknown = if id.is_none() {
				&text.as_bytes()[start..start + c.len_utf8()]
			} else {
				&[]
			};
			let fallback = unknown
				.iter()
				.enumerate()
				.map(move |(i, &byte)| (start + i, self.bytes[usize::from(byte)]));
			id.map(|id| (start, id)).into_iter().chain(fallback)
		});
		merger.run(
			seeds,
			text.len(),
			|left, right, _| self.merges.get(&(left, right)).copied(),
			|_, id| emit(id),
		);
	}
}

pub(super) fn count(text: &str) -> u32 {
	let mut n = 0;
	if !text.is_empty() {
		MODEL.for_each_id(text, |_| n += 1);
	}
	n
}

pub(super) fn encode(text: &str) -> Vec<u32> {
	let mut ids = Vec::new();
	if !text.is_empty() {
		MODEL.for_each_id(text, |id| ids.push(id));
	}
	ids
}

#[cfg(test)]
mod tests {
	use super::{count, encode};

	// Python tokenizers 0.23.3: Tokenizer.from_file(<pinned tokenizer.json>)
	// .encode(text, add_special_tokens=False).ids
	#[test]
	fn raw_counts() {
		for (text, expected) in [
			("", 0),
			("Hello, world!", 4),
			("  hello   world \t\r\n\n", 8),
			("é", 1),
			("e\u{301}", 2),
			("Ａ ﬁ \u{a0}", 5),
			("你好，世界！ 👩🏽\u{200d}💻", 9),
			("\0 hi 🫠\u{10ffff}", 8),
			("def f(x):\n    return x**2\n", 12),
			("<bos><eos>", 2),
			("x<|video|>y", 3),
		] {
			assert_eq!(count(text), expected, "{text:?}");
		}
	}

	#[test]
	fn literal_turn_markers_without_added_framing() {
		assert_eq!(encode("x<|turn>user\nhi<turn|>y"), [236_781, 105, 2364, 107, 2202, 106, 236_762]);
	}
}
