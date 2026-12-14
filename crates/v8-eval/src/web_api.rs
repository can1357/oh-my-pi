//! Rust-backed Web API parsers and decoders for `prelude.js`:
//! - WHATWG `URL` parsing, mutation, and `file://` conversion (`url` crate)
//! - WHATWG `TextDecoder` multi-encoding & streaming (`encoding_rs`)

use encoding_rs::Encoding;
use url::Url;

pub const MAX_TEXT_DECODE_OUTPUT_BYTES: usize = 32 * 1024 * 1024;

pub fn parse_url(input: &str, base: Option<&str>) -> Result<Url, String> {
	match base {
		Some(base_str) => {
			let base_url = Url::parse(base_str).map_err(|err| format!("Invalid base URL: {err}"))?;
			base_url
				.join(input)
				.map_err(|err| format!("Invalid URL: {err}"))
		},
		None => Url::parse(input).map_err(|err| format!("Invalid URL: {err}")),
	}
}

pub fn mutate_url(href: &str, field: &str, value: &str) -> Result<Url, String> {
	if field == "href" {
		return parse_url(value, None);
	}
	let mut parsed = Url::parse(href).map_err(|err| format!("Invalid URL: {err}"))?;
	match field {
		"protocol" => {
			let _ = url::quirks::set_protocol(&mut parsed, value);
		},
		"username" => {
			let _ = url::quirks::set_username(&mut parsed, value);
		},
		"password" => {
			let _ = url::quirks::set_password(&mut parsed, value);
		},
		"hostname" => {
			let _ = url::quirks::set_hostname(&mut parsed, value);
		},
		"port" => {
			let _ = url::quirks::set_port(&mut parsed, value);
		},
		"host" => {
			let _ = url::quirks::set_host(&mut parsed, value);
		},
		"pathname" => {
			url::quirks::set_pathname(&mut parsed, value);
		},
		"search" => {
			url::quirks::set_search(&mut parsed, value);
		},
		"hash" => {
			url::quirks::set_hash(&mut parsed, value);
		},
		_ => {},
	}
	Ok(parsed)
}

pub fn resolve_encoding(label: &str) -> Option<&'static Encoding> {
	Encoding::for_label(label.trim().as_bytes())
}

pub fn new_text_decoder(encoding: &'static Encoding, ignore_bom: bool) -> encoding_rs::Decoder {
	if ignore_bom {
		encoding.new_decoder_without_bom_handling()
	} else {
		encoding.new_decoder_with_bom_removal()
	}
}

pub fn decode_chunk_with_decoder(
	decoder: &mut encoding_rs::Decoder,
	input: &[u8],
	fatal: bool,
	last: bool,
) -> Result<String, String> {
	let Some(max_len) = decoder.max_utf8_buffer_length(input.len()) else {
		return Err("TextDecoder output exceeds maximum size".to_string());
	};
	if max_len > MAX_TEXT_DECODE_OUTPUT_BYTES {
		return Err("TextDecoder output exceeds 32 MiB V8 sandbox limit".to_string());
	}
	let mut out = String::with_capacity(max_len);
	if fatal {
		let (res, _read) = decoder.decode_to_string_without_replacement(input, &mut out, last);
		match res {
			encoding_rs::DecoderResult::InputEmpty => Ok(out),
			encoding_rs::DecoderResult::Malformed(..) => {
				Err("The encoded data was not valid for the selected encoding".to_string())
			},
			encoding_rs::DecoderResult::OutputFull => {
				Err("TextDecoder output buffer exhausted".to_string())
			},
		}
	} else {
		let (res, _read, _had_errors) = decoder.decode_to_string(input, &mut out, last);
		match res {
			encoding_rs::CoderResult::InputEmpty => Ok(out),
			encoding_rs::CoderResult::OutputFull => {
				Err("TextDecoder output buffer exhausted".to_string())
			},
		}
	}
}

pub fn file_url_to_path(input: &str) -> Result<String, String> {
	let url = Url::parse(input).map_err(|err| format!("Invalid URL: {err}"))?;
	if url.scheme() != "file" {
		return Err("The URL must be of scheme file".to_string());
	}
	url.to_file_path()
		.map(|p| p.to_string_lossy().into_owned())
		.map_err(|()| "File URL path could not be converted to a local path".to_string())
}

pub fn path_to_file_url(input: &str) -> Result<String, String> {
	Url::from_file_path(input)
		.map(String::from)
		.map_err(|()| format!("The path must be absolute: {input}"))
}
