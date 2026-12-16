//! Windows HTML Clipboard Format's offsets count bytes from the *header*,
//! not Unicode code points or UTF-16 units. The ending NUL is not HTML.
use std::io::Write as _;

const PREFIX: &str = "<html><body><!--StartFragment-->";
const SUFFIX: &str = "<!--EndFragment--></body></html>";
const HEADER: &str = concat!(
	"Version:1.0\r\n",
	"StartHTML:0000000000\r\n",
	"EndHTML:0000000000\r\n",
	"StartFragment:0000000000\r\n",
	"EndFragment:0000000000\r\n",
);

fn frame(
	fragment_size: usize,
	emit: impl FnOnce(&mut Vec<u8>) -> std::io::Result<()>,
) -> std::io::Result<Vec<u8>> {
	let html = HEADER.len();
	let start = html + PREFIX.len();
	let mut bytes = Vec::with_capacity(start + fragment_size + SUFFIX.len() + 1);
	bytes.extend_from_slice(HEADER.as_bytes());
	bytes.extend_from_slice(PREFIX.as_bytes());
	emit(&mut bytes)?;
	let end = bytes.len();
	bytes.extend_from_slice(SUFFIX.as_bytes());
	let end_html = bytes.len();
	bytes.push(0);
	write!(
		&mut bytes[..html],
		concat!(
			"Version:1.0\r\n",
			"StartHTML:{:010}\r\n",
			"EndHTML:{:010}\r\n",
			"StartFragment:{:010}\r\n",
			"EndFragment:{:010}\r\n",
		),
		html,
		end_html,
		start,
		end,
	)?;
	Ok(bytes)
}

pub(super) fn encode(fragment: &str) -> Vec<u8> {
	frame(fragment.len(), |out| out.write_all(fragment.as_bytes()))
		.expect("bounded CF_HTML header and infallible Vec writer")
}

#[cfg(windows)]
pub(super) fn render_markdown(source: &str) -> super::CoreResult<Vec<u8>> {
	render_markdown_limited(source, 4 * 1024 * 1024).map_err(|_| {
		super::DesktopError::invalid_target(
			"rendered Markdown exceeds the 4 MiB paste limit; nothing was sent",
		)
	})
}

#[cfg(windows)]
fn render_markdown_limited(source: &str, limit: usize) -> std::io::Result<Vec<u8>> {
	use std::io::{self, Write};

	use pulldown_cmark::{Options, Parser, html::write_html_io};

	// A small source can expand quadratically (e.g. many references to one
	// very long link). Bound the *actual output* while streaming into the
	// private CF_HTML payload; never build an intermediate HTML document.
	struct FragmentWriter<'a> {
		bytes:     &'a mut Vec<u8>,
		remaining: usize,
	}
	impl Write for FragmentWriter<'_> {
		fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
			self.remaining = self
				.remaining
				.checked_sub(bytes.len())
				.ok_or_else(|| io::Error::other("rendered Markdown too large"))?;
			self.bytes.extend_from_slice(bytes);
			Ok(bytes.len())
		}

		fn flush(&mut self) -> io::Result<()> {
			Ok(())
		}
	}
	let options = Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS;
	frame(source.len().min(limit), |out| {
		write_html_io(
			FragmentWriter { bytes: out, remaining: limit },
			Parser::new_ext(source, options),
		)
	})
}

#[cfg(test)]
mod tests {
	#[cfg(windows)]
	#[test]
	fn markdown_offers_rendered_formatting_and_refuses_expansion_over_quota() {
		let source = "**bold** and `a < b`";
		let rich = super::render_markdown(source).unwrap();
		assert_eq!(rich, super::encode("<p><strong>bold</strong> and <code>a &lt; b</code></p>\n"));
		let repeated = "[a][link] [b][link]\n\n[link]: https://example.test/a/long/path";
		assert!(super::render_markdown_limited(repeated, repeated.len()).is_err());
	}
	#[test]
	fn cf_html_fragment_and_context_offsets_select_the_original_utf8() {
		let fragment = "<b>東京 🦀</b>\n";
		let bytes = super::encode(fragment);
		let encoded = std::str::from_utf8(&bytes).unwrap();
		let offset = |label: &str| -> usize {
			encoded
				.lines()
				.find_map(|l| l.strip_prefix(label))
				.unwrap()
				.parse()
				.unwrap()
		};
		assert_eq!(&bytes[offset("StartFragment:")..offset("EndFragment:")], fragment.as_bytes());
		assert_eq!(
			&encoded[offset("StartHTML:")..offset("EndHTML:")],
			format!("{}{}{}", super::PREFIX, fragment, super::SUFFIX)
		);
		assert_eq!(&bytes[offset("EndHTML:")..], b"\0");
	}
}
