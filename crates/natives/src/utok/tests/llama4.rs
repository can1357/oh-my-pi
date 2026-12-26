//! Golden fixture: `Llama4` vs the reference HF tokenizer (Muse Glimmer 30B
//! `tokenizer.json`, shared with Llama 4 and Muse Spark Open;
//! `add_special_tokens=False`).
//! Unlike `MiniMax`, nothing is normalized: the fixture's decomposed accents
//! keep their separate mark tokens.

use super::fixture;
use crate::utok::Encoding;

#[test]
fn llama4_matches_reference() {
	fixture::check(Encoding::Llama4, include_str!("../../../fixtures/llama4.json"));
}
