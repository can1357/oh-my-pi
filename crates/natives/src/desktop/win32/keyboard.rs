use crate::desktop::keys::KeyName;

/// Window input uses the receiving thread's layout; desktop input uses the
/// foreground thread.
pub(super) fn target_layout<W, L>(
	target: Option<W>,
	foreground: impl FnOnce() -> W,
	layout: impl FnOnce(W) -> Option<L>,
	fallback: impl FnOnce() -> L,
) -> L {
	layout(target.unwrap_or_else(foreground)).unwrap_or_else(fallback)
}

/// Decide whether posted keys lose modifiers using the same layout as emission.
pub(super) fn posted_keys_dropped<L: Copy>(
	keys: impl IntoIterator<Item = KeyName>,
	layout: L,
	mut implicit_modifiers: impl FnMut(KeyName, L) -> u8,
) -> Option<&'static str> {
	super::delivery::posted_modifiers_dropped(
		keys
			.into_iter()
			.map(|key| (key, implicit_modifiers(key, layout))),
	)
}

/// `VkKeyScanExW`'s Shift bit.
const SHIFT: u8 = 1;

/// The virtual key, and the modifiers to add, that press `character` in a
/// chord holding Ctrl, Alt or the Windows key. `typed` is what the receiving
/// layout types a character with.
///
/// An app matches a shortcut by virtual key and exact modifiers. Windows gives
/// letters, digits, `=`, `-`, `,` and `.` one virtual key for every country, so
/// these always press it, wherever the layout types them. Other punctuation
/// presses the layout's own key, as a person there does, though apps can know
/// that key by another US name: AZERTY `;` is `VK_OEM_PERIOD`. It presses the
/// US key instead:
/// - on a layout without Latin letters, whose users press the US positions
///   (Hebrew types `/` with the Q key);
/// - when the layout's key needs a modifier the US key does not (German `[` is
///   AltGr+8);
/// - when the layout's key is a bare digit (AZERTY types `'` with 4) or on the
///   keypad.
pub(super) fn shortcut_key<E>(
	character: char,
	typed: impl Fn(char) -> Result<(u16, u8), E>,
) -> Result<(u16, u8), E> {
	let Some((us, added)) = us_key(character) else {
		return typed(character);
	};
	if matches!(character, 'a'..='z' | '0'..='9' | '=' | '-' | ',' | '.')
		|| !matches!(typed('a'), Ok((_, 0)))
	{
		return Ok((us, added));
	}
	Ok(match typed(character) {
		Ok(own) if own.1 & !added == 0 && !matches!(own, (0x30..=0x39, 0) | (0x60..=0x6f, _)) => own,
		_ => (us, added),
	})
}

/// The virtual key a US keyboard types `character` with, and the Shift it
/// holds for it. A letter's or digit's is its ASCII code; the rest are the
/// `VK_OEM_*` codes.
const fn us_key(character: char) -> Option<(u16, u8)> {
	Some(match character {
		'a'..='z' => (character.to_ascii_uppercase() as u16, 0),
		'0'..='9' => (character as u16, 0),
		')' => (0x30, SHIFT),
		'!' => (0x31, SHIFT),
		'@' => (0x32, SHIFT),
		'#' => (0x33, SHIFT),
		'$' => (0x34, SHIFT),
		'%' => (0x35, SHIFT),
		'^' => (0x36, SHIFT),
		'&' => (0x37, SHIFT),
		'*' => (0x38, SHIFT),
		'(' => (0x39, SHIFT),
		';' => (0xba, 0),
		':' => (0xba, SHIFT),
		'=' => (0xbb, 0),
		'+' => (0xbb, SHIFT),
		',' => (0xbc, 0),
		'<' => (0xbc, SHIFT),
		'-' => (0xbd, 0),
		'_' => (0xbd, SHIFT),
		'.' => (0xbe, 0),
		'>' => (0xbe, SHIFT),
		'/' => (0xbf, 0),
		'?' => (0xbf, SHIFT),
		'`' => (0xc0, 0),
		'~' => (0xc0, SHIFT),
		'[' => (0xdb, 0),
		'{' => (0xdb, SHIFT),
		'\\' => (0xdc, 0),
		'|' => (0xdc, SHIFT),
		']' => (0xdd, 0),
		'}' => (0xdd, SHIFT),
		'\'' => (0xde, 0),
		'"' => (0xde, SHIFT),
		_ => return None,
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn keyboard_mapping_uses_the_receiving_windows_layout() {
		let foreground = || 1;
		let layout = |window| match window {
			1 => Some(0x040c),
			2 => Some(0x0407),
			_ => None,
		};
		let fallback = || 0x0409;
		assert_eq!(target_layout(Some(2), foreground, layout, fallback), 0x0407);
		assert_eq!(target_layout(None, foreground, layout, fallback), 0x040c);
		assert_eq!(target_layout(Some(3), foreground, layout, fallback), 0x0409);
	}

	#[test]
	fn posted_modifier_refusal_uses_the_receiving_windows_layout() {
		// VkKeyScanExW's high byte: French AZERTY needs Shift for '1',
		// en-US does not; French '&' needs none and AltGr supplies Ctrl+Alt.
		let map = |key, layout| match (key, layout) {
			(KeyName::Char('1'), 0x040c) => 1,
			(KeyName::Char('&'), 0x0409) => 1,
			(KeyName::Char('€'), 0x040c) => 6,
			_ => 0,
		};
		for (key, layout, refused) in [
			('1', 0x040c, true),
			('1', 0x0409, false),
			('&', 0x040c, false),
			('&', 0x0409, true),
			('€', 0x040c, true),
		] {
			let mut posted = Vec::new();
			let keys = [KeyName::Char(key)];
			if posted_keys_dropped(keys, layout, map).is_none() {
				posted.extend(keys);
			}
			assert_eq!(posted.is_empty(), refused, "{key} on layout {layout:#06x}");
		}
	}

	#[test]
	fn a_shortcut_presses_the_named_key_on_every_layout() {
		// What VkKeyScanExW returns on each Windows 11 layout: `a`, then the
		// character pressed.
		for (layout, a, character, typed, pressed) in [
			("Russian", None, 'c', None, (0x43, 0)),
			("Russian", None, '/', Some((0xdc, 1)), (0xbf, 0)),
			("Hebrew", None, '/', Some((0x51, 0)), (0xbf, 0)),
			("German", Some((0x41, 0)), 'z', Some((0x5a, 0)), (0x5a, 0)),
			("German", Some((0x41, 0)), '[', Some((0x38, 6)), (0xdb, 0)),
			("German", Some((0x41, 0)), '?', Some((0xdb, 1)), (0xdb, 1)),
			("French", Some((0x41, 0)), '1', Some((0x31, 1)), (0x31, 0)),
			("French", Some((0x41, 0)), ';', Some((0xbe, 0)), (0xbe, 0)),
			("French", Some((0x41, 0)), '\'', Some((0x34, 0)), (0xde, 0)),
			("Slovak (QWERTY)", Some((0x41, 0)), '=', Some((0xbd, 0)), (0xbb, 0)),
			("Turkish", Some((0x41, 0)), 'i', Some((0x49, 6)), (0x49, 0)),
		] {
			let lookup = |wanted| if wanted == 'a' { a } else { typed }.ok_or("absent");
			assert_eq!(shortcut_key(character, lookup), Ok(pressed), "{character} on {layout}");
		}
	}
}
