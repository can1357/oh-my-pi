//! Golden fixture: `Qwen2` vs the reference HF tokenizer (Qwen2.5-7B-Instruct
//! `tokenizer.json`, shared with Qwen 2 / 3.0 and Xiaomi `MiMo`;
//! `add_special_tokens=False`). Covers the NFC normalizer and the
//! single-codepoint `\p{N}` that separates its split from cl100k's.

use super::fixture;
use crate::utok::Encoding;

#[test]
fn qwen2_matches_reference() {
	fixture::check(Encoding::Qwen2, include_str!("../../../fixtures/qwen2.json"));
}
