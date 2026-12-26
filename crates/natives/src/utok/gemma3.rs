//! Google's cleaned Gemma 3 `SentencePiece` BPE model, as used by the Gen AI
//! SDK. The model's identity normalizer escapes ASCII spaces, without trimming,
//! adding a dummy prefix, or performing Unicode normalization. `USER_DEFINED`
//! pieces are frozen; CONTROL pieces such as `<bos>` are not recognized in
//! text. No BOS/EOS or chat framing is added. See `data/gemma3-NOTICE.txt`.

use std::{borrow::Cow, sync::LazyLock};

use super::spm::Spm;

static MODEL: LazyLock<Spm> =
	LazyLock::new(|| Spm::load(include_bytes!("../../data/gemma3.bin.zst")));

fn for_each_id(text: &str, emit: impl FnMut(u32)) {
	if text.is_empty() {
		return;
	}
	// Literal ▁ and ASCII space have identical normalized representations.
	let text = if text.contains('▁') {
		Cow::Owned(text.replace('▁', " "))
	} else {
		Cow::Borrowed(text)
	};
	MODEL.for_each_id(&text, emit);
}

pub(super) fn encode(text: &str) -> Vec<u32> {
	let mut ids = Vec::new();
	for_each_id(text, |id| ids.push(id));
	ids
}

pub(super) fn count(text: &str) -> u32 {
	let mut n = 0;
	for_each_id(text, |_| n += 1);
	n
}

#[cfg(test)]
mod tests {
	use serde::Deserialize;

	use super::{count, encode};

	#[derive(Deserialize)]
	struct Fixture {
		cases: Vec<Case>,
	}

	#[derive(Deserialize)]
	struct Case {
		text: String,
		ids:  Vec<u32>,
	}

	#[test]
	fn matches_pinned_sentencepiece_model() {
		let fixture: Fixture =
			serde_json::from_str(include_str!("../../fixtures/gemma3.json")).unwrap();
		for Case { text, ids } in fixture.cases {
			assert_eq!(encode(&text), ids, "ids for {text:?}");
			assert_eq!(count(&text) as usize, ids.len(), "count for {text:?}");
		}
	}
}
