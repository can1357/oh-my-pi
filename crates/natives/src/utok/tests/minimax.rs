//! Golden fixture: `MiniMax` vs the reference HF tokenizer (MiniMax-M1-80k
//! `tokenizer.json`, unchanged through M3.1; `add_special_tokens=False`).
//! Covers the NFC normalizer (decomposed accents, Hangul jamo, the Ångström
//! sign) and the o200k scanner alias against HF's own regex engine.

use super::fixture;
use crate::utok::Encoding;

#[test]
fn minimax_matches_reference() {
	fixture::check(Encoding::MiniMax, include_str!("../../../fixtures/minimax.json"));
}
