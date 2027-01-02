//! Golden fixture: `Gemma4` vs the reference HF tokenizer (Gemma 4 E4B-it
//! `tokenizer.json`, `add_special_tokens=False`), byte fallback included.

use super::fixture;
use crate::utok::Encoding;

#[test]
fn gemma4_matches_reference() {
	fixture::check(Encoding::Gemma4, include_str!("../../../fixtures/gemma4.json"));
}
