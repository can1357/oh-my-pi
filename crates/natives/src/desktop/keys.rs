use super::{
	backend::Modifiers,
	error::{CoreResult, DesktopError},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyName {
	Ctrl,
	Alt,
	Shift,
	Meta,
	Enter,
	Escape,
	Tab,
	Space,
	Backspace,
	Delete,
	Insert,
	Home,
	End,
	PageUp,
	PageDown,
	Up,
	Down,
	Left,
	Right,
	CapsLock,
	NumLock,
	PrintScreen,
	F1,
	F2,
	F3,
	F4,
	F5,
	F6,
	F7,
	F8,
	F9,
	F10,
	F11,
	F12,
	F13,
	F14,
	F15,
	F16,
	F17,
	F18,
	F19,
	F20,
	F21,
	F22,
	F23,
	F24,
	Char(char),
}

impl KeyName {
	#[cfg(any(target_os = "windows", target_os = "macos", target_os = "linux"))]
	pub(crate) const fn is_modifier(self) -> bool {
		matches!(self, Self::Ctrl | Self::Alt | Self::Shift | Self::Meta)
	}
}

/// Every accepted key name (matched case-insensitively) with the key it
/// names. Punctuation names are the unshifted main-keyboard key, never the
/// keypad one: `minus` is the `-` key beside `0`, not keypad subtract.
const KEY_NAMES: &[(&str, KeyName)] = &[
	("ctrl", KeyName::Ctrl),
	("control", KeyName::Ctrl),
	("shift", KeyName::Shift),
	("alt", KeyName::Alt),
	("option", KeyName::Alt),
	("meta", KeyName::Meta),
	("cmd", KeyName::Meta),
	("command", KeyName::Meta),
	("super", KeyName::Meta),
	("win", KeyName::Meta),
	("windows", KeyName::Meta),
	("enter", KeyName::Enter),
	("return", KeyName::Enter),
	("esc", KeyName::Escape),
	("escape", KeyName::Escape),
	("tab", KeyName::Tab),
	("space", KeyName::Space),
	("backspace", KeyName::Backspace),
	("delete", KeyName::Delete),
	("del", KeyName::Delete),
	("insert", KeyName::Insert),
	("home", KeyName::Home),
	("end", KeyName::End),
	("pageup", KeyName::PageUp),
	("pgup", KeyName::PageUp),
	("pagedown", KeyName::PageDown),
	("pgdn", KeyName::PageDown),
	("up", KeyName::Up),
	("arrowup", KeyName::Up),
	("down", KeyName::Down),
	("arrowdown", KeyName::Down),
	("left", KeyName::Left),
	("arrowleft", KeyName::Left),
	("right", KeyName::Right),
	("arrowright", KeyName::Right),
	("capslock", KeyName::CapsLock),
	("numlock", KeyName::NumLock),
	("printscreen", KeyName::PrintScreen),
	("printscr", KeyName::PrintScreen),
	("f1", KeyName::F1),
	("f2", KeyName::F2),
	("f3", KeyName::F3),
	("f4", KeyName::F4),
	("f5", KeyName::F5),
	("f6", KeyName::F6),
	("f7", KeyName::F7),
	("f8", KeyName::F8),
	("f9", KeyName::F9),
	("f10", KeyName::F10),
	("f11", KeyName::F11),
	("f12", KeyName::F12),
	("f13", KeyName::F13),
	("f14", KeyName::F14),
	("f15", KeyName::F15),
	("f16", KeyName::F16),
	("f17", KeyName::F17),
	("f18", KeyName::F18),
	("f19", KeyName::F19),
	("f20", KeyName::F20),
	("f21", KeyName::F21),
	("f22", KeyName::F22),
	("f23", KeyName::F23),
	("f24", KeyName::F24),
	("minus", KeyName::Char('-')),
	("hyphen", KeyName::Char('-')),
	("equal", KeyName::Char('=')),
	("equals", KeyName::Char('=')),
	("comma", KeyName::Char(',')),
	("period", KeyName::Char('.')),
	("dot", KeyName::Char('.')),
	("slash", KeyName::Char('/')),
	("backslash", KeyName::Char('\\')),
	("semicolon", KeyName::Char(';')),
	("quote", KeyName::Char('\'')),
	("apostrophe", KeyName::Char('\'')),
	("backquote", KeyName::Char('`')),
	("backtick", KeyName::Char('`')),
	("grave", KeyName::Char('`')),
	("bracketleft", KeyName::Char('[')),
	("leftbracket", KeyName::Char('[')),
	("bracketright", KeyName::Char(']')),
	("rightbracket", KeyName::Char(']')),
];

pub fn parse_key(value: &str) -> CoreResult<KeyName> {
	let trimmed = value.trim();
	if let Some(&(_, key)) = KEY_NAMES
		.iter()
		.find(|(name, _)| name.eq_ignore_ascii_case(trimmed))
	{
		return Ok(key);
	}
	let mut chars = trimmed.chars();
	match (chars.next(), chars.next()) {
		(Some(character), None) => {
			Ok(KeyName::Char(character.to_lowercase().next().unwrap_or(character)))
		},
		_ => Err(DesktopError::invalid_key(unknown_key_message(value))),
	}
}

/// Names the closest accepted key names so a near miss (`cmdd`, `pgup`,
/// `minsu`) is one edit away from working.
fn unknown_key_message(value: &str) -> String {
	let wanted = value.trim().to_ascii_lowercase();
	if wanted == "plus" {
		return format!(
			"unsupported key `{value}`: `+` is shifted, so press `shift+equal`; `numpad_add` is the \
			 keypad key"
		);
	}
	let mut close: Vec<(usize, &str)> = KEY_NAMES
		.iter()
		.map(|&(name, _)| (edit_distance(&wanted, name), name))
		.filter(|&(distance, name)| distance <= (name.len() / 3).max(1))
		.collect();
	close.sort_by_key(|&(distance, _)| distance);
	let names: Vec<String> = close
		.iter()
		.take(4)
		.map(|(_, name)| format!("`{name}`"))
		.collect();
	if names.is_empty() {
		format!(
			"unsupported key `{value}`: use a single character or a named key such as `enter`, \
			 `tab`, `esc`, `pageup`, `f5`, `minus`, `equal`, `comma`, `slash`, `bracketleft`"
		)
	} else {
		format!("unsupported key `{value}`; did you mean {}?", names.join(", "))
	}
}

/// Levenshtein distance between two short ASCII-ish names.
fn edit_distance(a: &str, b: &str) -> usize {
	let b: Vec<char> = b.chars().collect();
	let mut row: Vec<usize> = (0..=b.len()).collect();
	for (i, ca) in a.chars().enumerate() {
		let mut diagonal = row[0];
		row[0] = i + 1;
		for (j, &cb) in b.iter().enumerate() {
			let above = row[j + 1];
			row[j + 1] = (above + 1)
				.min(row[j] + 1)
				.min(diagonal + usize::from(ca != cb));
			diagonal = above;
		}
	}
	row[b.len()]
}

/// A physical key, not text. A named side or keypad key must never silently
/// become its main-keyboard counterpart on a backend without that route.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PhysicalKey {
	Standard(KeyName),
	Side(KeyName, bool), // true = right
	Pad(PadKey),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum PadKey {
	Digit(u8),
	Enter,
	Add,
	Subtract,
	Multiply,
	Divide,
	Decimal,
	Equal,
}

pub(crate) fn physical_key(value: &str) -> CoreResult<PhysicalKey> {
	let name = value.trim().to_ascii_lowercase();
	for (side, right) in [("left", false), ("right", true)] {
		if let Some(base) = name.strip_prefix(side).or_else(|| name.strip_suffix(side)) {
			let base = base.trim_matches(['-', '_', ' ']);
			let modifier = match base {
				"ctrl" | "control" => KeyName::Ctrl,
				"shift" => KeyName::Shift,
				"alt" | "option" => KeyName::Alt,
				"cmd" | "command" | "meta" | "super" | "win" => KeyName::Meta,
				_ => continue,
			};
			return Ok(PhysicalKey::Side(modifier, right));
		}
	}
	if let Some(tail) = ["numpad", "keypad", "kp"]
		.iter()
		.find_map(|p| name.strip_prefix(p))
	{
		let pad = match tail.trim_start_matches(['_', ' ']) {
			d if d.len() == 1 && d.as_bytes()[0].is_ascii_digit() => {
				PadKey::Digit(d.as_bytes()[0] - b'0')
			},
			"enter" | "return" => PadKey::Enter,
			"add" | "plus" | "+" => PadKey::Add,
			"subtract" | "minus" | "-" => PadKey::Subtract,
			"multiply" | "*" => PadKey::Multiply,
			"divide" | "/" => PadKey::Divide,
			"decimal" | "period" | "." => PadKey::Decimal,
			"equal" | "=" => PadKey::Equal,
			_ => return Err(DesktopError::invalid_key(format!("unknown keypad key `{value}`"))),
		};
		return Ok(PhysicalKey::Pad(pad));
	}
	parse_key(value).map(PhysicalKey::Standard)
}

pub fn parse_keys(keys: &[String]) -> CoreResult<Vec<KeyName>> {
	let mut parsed = Vec::new();
	for keypress in keys {
		for component in keypress.split('+') {
			if component.trim().is_empty() {
				return Err(DesktopError::invalid_key(format!(
					"invalid empty component in keypress `{keypress}`: `+` separates keys; for the `+` \
					 key press `shift+equal`"
				)));
			}
			parsed.push(parse_key(component)?);
		}
	}
	Ok(parsed)
}

pub fn parse_modifiers(mods: &[String]) -> CoreResult<Modifiers> {
	let mut result = Modifiers::default();
	for key in parse_keys(mods)? {
		let slot = match key {
			KeyName::Ctrl => &mut result.ctrl,
			KeyName::Alt => &mut result.alt,
			KeyName::Shift => &mut result.shift,
			KeyName::Meta => &mut result.meta,
			_ => {
				return Err(DesktopError::invalid_key(
					"mouse modifiers may contain modifier keys only",
				));
			},
		};
		if *slot {
			return Err(DesktopError::invalid_key("mouse modifiers contain a duplicate key"));
		}
		*slot = true;
	}
	Ok(result)
}

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyDirection {
	Press,
	Release,
}

/// Presses `keys` in order, runs `operation` while they are held, then
/// releases them in reverse order, even when a press or `operation` fails.
///
/// A failed press releases only the keys already down, never the failed one.
/// `merge(primary, cleanup)` folds each release result into the cleanup
/// result and that into the primary result, so each backend keeps its own
/// policy for reporting cleanup failures next to the delivery failure.
#[cfg(any(target_os = "windows", test))]
pub(crate) fn hold_keys<C, E>(
	ctx: &mut C,
	keys: impl IntoIterator<Item = KeyName>,
	mut emit: impl FnMut(&mut C, KeyName, KeyDirection) -> Result<(), E>,
	operation: impl FnOnce(&mut C) -> Result<(), E>,
	mut merge: impl FnMut(Result<(), E>, Result<(), E>) -> Result<(), E>,
) -> Result<(), E> {
	let keys = keys.into_iter();
	let mut pressed = Vec::with_capacity(keys.size_hint().0);
	let mut result = Ok(());
	for key in keys {
		if let Err(error) = emit(ctx, key, KeyDirection::Press) {
			result = Err(error);
			break;
		}
		pressed.push(key);
	}
	if result.is_ok() {
		result = operation(ctx);
	}
	let mut cleanup = Ok(());
	for &key in pressed.iter().rev() {
		let release = emit(ctx, key, KeyDirection::Release);
		cleanup = merge(cleanup, release);
	}
	merge(result, cleanup)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn physical_names_preserve_keypad_and_modifier_side() {
		assert_eq!(physical_key("ControlRight").unwrap(), PhysicalKey::Side(KeyName::Ctrl, true));
		assert_eq!(physical_key("Left-Option").unwrap(), PhysicalKey::Side(KeyName::Alt, false));
		assert_eq!(physical_key("KP_Enter").unwrap(), PhysicalKey::Pad(PadKey::Enter));
		assert_ne!(physical_key("numpad2").unwrap(), physical_key("2").unwrap());
		assert!(physical_key("keypad10").is_err());
	}

	#[test]
	fn parses_full_alias_table() {
		let cases = [
			(&["cmd", "META", "super", "win", "windows", "command"][..], KeyName::Meta),
			(&["option", "alt"][..], KeyName::Alt),
			(&["control", "ctrl"][..], KeyName::Ctrl),
			(&["enter", "return"][..], KeyName::Enter),
			(&["esc", "escape"][..], KeyName::Escape),
			(&["delete", "del"][..], KeyName::Delete),
			(&["up", "arrowup"][..], KeyName::Up),
			(&["down", "arrowdown"][..], KeyName::Down),
			(&["left", "arrowleft"][..], KeyName::Left),
			(&["right", "arrowright"][..], KeyName::Right),
			(&["printscreen", "printscr"][..], KeyName::PrintScreen),
		];
		for (aliases, expected) in cases {
			for alias in aliases {
				assert_eq!(parse_key(alias).unwrap(), expected);
			}
		}
		assert_eq!(parse_keys(&["cmd+shift+p".into()]).unwrap(), [
			KeyName::Meta,
			KeyName::Shift,
			KeyName::Char('p')
		]);
		assert_eq!(
			parse_key("garbage").unwrap_err().code,
			super::super::error::ErrorCode::InvalidKey
		);
	}

	#[test]
	fn named_punctuation_is_the_main_key_never_keypad() {
		assert_eq!(parse_keys(&["cmd+minus".into()]).unwrap(), [KeyName::Meta, KeyName::Char('-')]);
		assert_eq!(parse_keys(&["Ctrl+Equal".into()]).unwrap(), [KeyName::Ctrl, KeyName::Char('=')]);
		for (name, glyph) in [
			("comma", ','),
			("period", '.'),
			("slash", '/'),
			("backslash", '\\'),
			("semicolon", ';'),
			("quote", '\''),
			("backquote", '`'),
			("grave", '`'),
			("BracketLeft", '['),
			("bracketright", ']'),
		] {
			assert_eq!(parse_key(name).unwrap(), KeyName::Char(glyph), "{name}");
			assert_eq!(parse_key(name).unwrap(), parse_key(&glyph.to_string()).unwrap());
			assert_eq!(physical_key(name).unwrap(), PhysicalKey::Standard(KeyName::Char(glyph)));
		}
		assert_eq!(physical_key("minus").unwrap(), PhysicalKey::Standard(KeyName::Char('-')));
		assert_eq!(physical_key("numpad_minus").unwrap(), PhysicalKey::Pad(PadKey::Subtract));
	}

	#[test]
	fn unknown_keys_name_close_matches() {
		let message = parse_key("minsu").unwrap_err().message;
		assert!(message.contains("`minus`"), "{message}");
		let message = parse_key("cmdd").unwrap_err().message;
		assert!(message.contains("`cmd`"), "{message}");
		let message = parse_key("plus").unwrap_err().message;
		assert!(message.contains("shift+equal"), "{message}");
		let message = parse_keys(&["cmd++".into()]).unwrap_err().message;
		assert!(message.contains("shift+equal"), "{message}");
		let message = parse_key("zzzzzzzz").unwrap_err().message;
		assert!(message.contains("minus"), "{message}");
	}

	#[test]
	fn presses_in_order_and_releases_in_reverse_even_after_errors() {
		let keys = [KeyName::Ctrl, KeyName::Shift, KeyName::Char('p')];
		let record = |events: &mut Vec<(KeyName, KeyDirection)>, key, direction| {
			events.push((key, direction));
			Ok::<_, &str>(())
		};
		let mut events = Vec::new();
		hold_keys(
			&mut events,
			keys,
			record,
			|events| {
				events.push((KeyName::Space, KeyDirection::Press));
				Ok(())
			},
			Result::and,
		)
		.unwrap();
		assert_eq!(events, [
			(KeyName::Ctrl, KeyDirection::Press),
			(KeyName::Shift, KeyDirection::Press),
			(KeyName::Char('p'), KeyDirection::Press),
			(KeyName::Space, KeyDirection::Press),
			(KeyName::Char('p'), KeyDirection::Release),
			(KeyName::Shift, KeyDirection::Release),
			(KeyName::Ctrl, KeyDirection::Release)
		]);

		let mut events = Vec::new();
		let result = hold_keys(
			&mut events,
			keys,
			|events, key, direction| {
				events.push((key, direction));
				match (key, direction) {
					(KeyName::Char('p'), KeyDirection::Press) => Err("press"),
					(KeyName::Ctrl, KeyDirection::Release) => Err("release"),
					_ => Ok(()),
				}
			},
			|_| unreachable!("operation must not run after a failed press"),
			Result::and,
		);
		assert_eq!(result, Err("press"));
		assert_eq!(events[3..], [
			(KeyName::Shift, KeyDirection::Release),
			(KeyName::Ctrl, KeyDirection::Release)
		]);

		let mut events = Vec::new();
		let result = hold_keys(&mut events, keys, record, |_| Err("operation"), Result::and);
		assert_eq!(result, Err("operation"));
		assert_eq!(events.len(), 6);
	}
}
