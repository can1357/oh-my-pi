//! Golden-fixture check shared by the Hugging Face reference fixtures
//! (`{ generator, cases: [{ text, ids, count }] }`, from
//! `tools/gen-hf-fixtures.py`).

use crate::utok::Encoding;

/// Assert `enc` reproduces every case's ids and count from UTF-8, UTF-16 and
/// UTF-32 input alike.
pub fn check(enc: Encoding, json: &str) {
	let fixture: serde_json::Value = serde_json::from_str(json).expect("fixture parses");
	let cases = fixture["cases"].as_array().expect("cases array");
	assert!(!cases.is_empty());
	let mut saw_surrogate_pair = false;
	for case in cases {
		let text = case["text"].as_str().expect("text");
		let want: Vec<u32> = case["ids"]
			.as_array()
			.expect("ids")
			.iter()
			.map(|v| u32::try_from(v.as_u64().expect("id")).expect("id fits u32"))
			.collect();
		let count = u32::try_from(want.len()).expect("count fits u32");
		assert_eq!(
			case["count"].as_u64(),
			Some(u64::from(count)),
			"fixture self-consistency: {text:?}"
		);

		let utf16: Vec<u16> = text.encode_utf16().collect();
		let utf32: Vec<u32> = text.chars().map(u32::from).collect();
		saw_surrogate_pair |= utf16.len() > utf32.len();

		assert_eq!(enc.encode(text).as_deref(), Some(&want[..]), "{enc:?} utf8 ids on {text:?}");
		assert_eq!(enc.count(text), count, "{enc:?} utf8 count on {text:?}");
		assert_eq!(
			enc.encode(&utf16[..]).as_deref(),
			Some(&want[..]),
			"{enc:?} utf16 ids on {text:?}"
		);
		assert_eq!(enc.count(&utf16[..]), count, "{enc:?} utf16 count on {text:?}");
		assert_eq!(
			enc.encode(&utf32[..]).as_deref(),
			Some(&want[..]),
			"{enc:?} utf32 ids on {text:?}"
		);
		assert_eq!(enc.count(&utf32[..]), count, "{enc:?} utf32 count on {text:?}");
	}
	assert!(saw_surrogate_pair, "fixture must exercise a UTF-16 surrogate pair");
}
