//! Keysym → keycode planning shared by the `XTest`, `XSendEvent`, and MPX
//! virtual-keyboard routes, so every route picks the same keycodes and holds
//! Shift for glyphs that live on the shifted level.

use x11rb::{
	connection::Connection,
	protocol::{xinput::ConnectionExt as _, xproto::ConnectionExt as _},
	rust_connection::RustConnection,
};
use xkeysym::Keysym;
use xutf::graphemes_str;

use crate::desktop::{
	backend::Modifiers,
	control,
	error::{CoreResult, DesktopError},
	keys::KeyName,
};

/// One key transition, addressed by X keycode.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct KeyStep {
	pub keycode: u8,
	pub press:   bool,
}

/// Name Xorg gives the core keyboard's `XTest` slave (`Xi/xtest.c`).
const XTEST_KEYBOARD: &[u8] = b"Virtual core XTEST keyboard";

#[derive(Clone)]
pub(super) struct Keymap {
	pub(super) min_keycode:         u8,
	pub(super) keysyms_per_keycode: u8,
	pub(super) keysyms:             Vec<u32>,
	/// Core modifier mask bit each modifier keycode sets while held.
	modifier_masks:                 Vec<(u8, u16)>,
	pub(super) device:              Option<u8>,
	pub(super) core_mapping:        bool,
	pub(super) master:              Option<u8>,
}

impl Keymap {
	/// The core keyboard map plus its modifier map (the `XTest` and `XSendEvent`
	/// routes both act on the core keyboard).
	pub(super) fn core(conn: &RustConnection) -> CoreResult<Self> {
		let setup = conn.setup();
		let min_keycode = setup.min_keycode;
		let count = setup
			.max_keycode
			.saturating_sub(min_keycode)
			.saturating_add(1);
		let mapping = conn
			.get_keyboard_mapping(min_keycode, count)
			.map_err(keymap_failed)?
			.reply()
			.map_err(keymap_failed)?;
		let modmap = conn
			.get_modifier_mapping()
			.map_err(keymap_failed)?
			.reply()
			.map_err(keymap_failed)?;
		let per_modifier = usize::from(modmap.keycodes_per_modifier()).max(1);
		let modifier_masks = modmap
			.keycodes
			.chunks(per_modifier)
			.take(8)
			.enumerate()
			.flat_map(|(index, keycodes)| {
				keycodes
					.iter()
					.filter(|&&keycode| keycode != 0)
					.map(move |&keycode| (keycode, 1u16 << index))
			})
			.collect();
		Ok(Self::new(min_keycode, mapping.keysyms_per_keycode, mapping.keysyms, modifier_masks))
	}

	/// The map of one `XInput` device. A hot-plugged uinput slave gets the
	/// server's configured layout, which can differ from the session layout the
	/// core keyboard carries, so the virtual keyboard plans against its own map.
	pub(super) fn device(conn: &RustConnection, device_id: u16) -> CoreResult<Self> {
		let device_id = u8::try_from(device_id).map_err(|_| {
			DesktopError::input_failed(format!("XInput device id {device_id} exceeds XI1 range"))
		})?;
		let setup = conn.setup();
		let min_keycode = setup.min_keycode;
		let count = setup
			.max_keycode
			.saturating_sub(min_keycode)
			.saturating_add(1);
		let mapping = conn
			.xinput_get_device_key_mapping(device_id, min_keycode, count)
			.map_err(keymap_failed)?
			.reply()
			.map_err(keymap_failed)?;
		let mut map =
			Self::new(min_keycode, mapping.keysyms_per_keycode, mapping.keysyms, Vec::new());
		map.device = Some(device_id);
		map.core_mapping = false;
		Ok(map)
	}

	pub(super) fn mpx(conn: &RustConnection, slave: u16, master: u16) -> CoreResult<Self> {
		let mut map = Self::device(conn, slave)?;
		map.master = Some(u8::try_from(master).map_err(|_| {
			DesktopError::input_failed(format!("XInput device id {master} exceeds XI1 range"))
		})?);
		Ok(map)
	}

	/// The core keyboard's `XTest` device map, plus the core modifier map.
	/// Xorg reads an `XTest` key in that device's keymap, while the core map
	/// follows whichever keyboard typed last, so after the user types on a
	/// keyboard with another layout the core map would plan the wrong keys.
	/// Falls back to the core map when the server lists no such device.
	pub(super) fn xtest(conn: &RustConnection) -> CoreResult<Self> {
		let core = Self::core(conn)?;
		match Self::xtest_device(conn)? {
			Some(device) => Self::xtest_map(conn, device, core.modifier_masks),
			None => Ok(core),
		}
	}

	/// The core map and [`Self::xtest`]'s, reading the core map once.
	pub(super) fn core_and_xtest(conn: &RustConnection) -> CoreResult<(Self, Self)> {
		let core = Self::core(conn)?;
		let xtest = match Self::xtest_device(conn)? {
			Some(device) => Self::xtest_map(conn, device, core.modifier_masks.clone())?,
			None => core.clone(),
		};
		Ok((core, xtest))
	}

	fn xtest_device(conn: &RustConnection) -> CoreResult<Option<u16>> {
		let devices = conn
			.xinput_list_input_devices()
			.map_err(keymap_failed)?
			.reply()
			.map_err(keymap_failed)?;
		Ok(devices
			.devices
			.iter()
			.zip(&devices.names)
			.find(|(_, name)| name.name == XTEST_KEYBOARD)
			.map(|(device, _)| device.device_id.into()))
	}

	fn xtest_map(
		conn: &RustConnection,
		device: u16,
		modifier_masks: Vec<(u8, u16)>,
	) -> CoreResult<Self> {
		Ok(Self { modifier_masks, core_mapping: true, ..Self::device(conn, device)? })
	}

	pub(super) const fn new(
		min_keycode: u8,
		keysyms_per_keycode: u8,
		keysyms: Vec<u32>,
		modifier_masks: Vec<(u8, u16)>,
	) -> Self {
		Self {
			min_keycode,
			keysyms_per_keycode,
			keysyms,
			modifier_masks,
			device: None,
			core_mapping: true,
			master: None,
		}
	}

	/// Keycode emitting `keysym` in the first layout group and whether Shift
	/// must be held for it. The unshifted level wins when a keysym appears on
	/// both.
	pub(super) fn lookup(&self, keysym: u32) -> Option<(u8, bool)> {
		self.lookup_in(0, keysym)
	}

	/// [`Self::lookup`] in the first or the second layout group; the core map
	/// lists each group's first two levels ahead of any other.
	fn lookup_in(&self, group: u8, keysym: u32) -> Option<(u8, bool)> {
		let width = usize::from(self.keysyms_per_keycode);
		if width == 0 {
			return None;
		}
		let find = |level: usize| {
			self
				.keysyms
				.chunks_exact(width)
				.position(|row| row.get(usize::from(group) * 2 + level) == Some(&keysym))
		};
		let (row, shift) = find(0)
			.map(|row| (row, false))
			.or_else(|| find(1).map(|row| (row, true)))?;
		let keycode = self.min_keycode.checked_add(u8::try_from(row).ok()?)?;
		Some((keycode, shift))
	}

	fn resolve(&self, key: KeyName) -> CoreResult<(u8, bool)> {
		self.resolve_in(0, key)
	}

	fn resolve_in(&self, group: u8, key: KeyName) -> CoreResult<(u8, bool)> {
		let keysym = keysym_for_key(key);
		self.lookup_in(group, keysym).ok_or_else(|| {
			DesktopError::input_failed(format!("X11 keymap has no keycode for keysym {keysym:#x}"))
		})
	}

	/// The layout group [`Self::held_keycodes`] plans `keys` in, which has to
	/// be locked while they are down; `None` when they hold no character, whose
	/// keys no layout moves. Shortcuts are named in Latin letters, so it is the
	/// first group typing those and every character of `keys`, else the first.
	pub(super) fn chord_group(&self, keys: &[KeyName]) -> Option<u8> {
		let mut characters = keys
			.iter()
			.filter(|key| matches!(key, KeyName::Char(_)))
			.peekable();
		characters.peek()?;
		let latin = (0..2).find(|&group| {
			matches!(self.lookup_in(group, Keysym::a.raw()), Some((_, false)))
				&& characters
					.clone()
					.all(|&key| self.lookup_in(group, keysym_for_key(key)).is_some())
		});
		Some(latin.unwrap_or(0))
	}

	fn shift_keycode(&self) -> CoreResult<u8> {
		self
			.lookup(Keysym::Shift_L.raw())
			.or_else(|| self.lookup(Keysym::Shift_R.raw()))
			.map(|(keycode, _)| keycode)
			.ok_or_else(|| DesktopError::input_failed("X11 keymap has no Shift key"))
	}

	pub(super) fn empty_row(&self, code: u8) -> bool {
		let width = usize::from(self.keysyms_per_keycode);
		let Some(index) = code.checked_sub(self.min_keycode).map(usize::from) else {
			return false;
		};
		width != 0
			&& self
				.keysyms
				.get(index * width..(index + 1) * width)
				.is_some_and(|row| row.iter().all(|&symbol| symbol == 0))
	}

	pub(super) fn refresh(&self, conn: &RustConnection) -> CoreResult<Self> {
		if self.core_mapping {
			if self.device.is_some() {
				Self::xtest(conn)
			} else {
				Self::core(conn)
			}
		} else if let Some(master) = self.master {
			Self::mpx(conn, self.device.expect("device map").into(), master.into())
		} else {
			Self::device(conn, self.device.expect("device map").into())
		}
	}

	/// Press/release steps typing `text`; shifted glyphs are wrapped in Shift.
	/// Fails before planning anything when a character has no keycode.
	pub(super) fn plan_text(&self, text: &str) -> CoreResult<Vec<KeyStep>> {
		let mut steps = Vec::with_capacity(text.len() * 2);
		for ch in graphemes_str(text).flat_map(str::chars) {
			control::check()?;
			let (keycode, needs_shift) = self.resolve(KeyName::Char(ch))?;
			let shift = if needs_shift {
				Some(self.shift_keycode()?)
			} else {
				None
			};
			if let Some(shift) = shift {
				steps.push(KeyStep { keycode: shift, press: true });
			}
			steps.push(KeyStep { keycode, press: true });
			steps.push(KeyStep { keycode, press: false });
			if let Some(shift) = shift {
				steps.push(KeyStep { keycode: shift, press: false });
			}
		}
		Ok(steps)
	}

	/// Keys pressed in order and released in reverse, with Shift added once
	/// ahead of the first shifted glyph unless the chord already holds it.
	pub(super) fn held_keycodes(&self, keys: &[KeyName]) -> CoreResult<Vec<u8>> {
		let shift_requested = keys.contains(&KeyName::Shift);
		let group = self.chord_group(keys).unwrap_or(0);
		let mut held: Vec<u8> = Vec::with_capacity(keys.len() + 1);
		for &key in keys {
			control::check()?;
			let (keycode, needs_shift) = match key {
				KeyName::Char(_) => self.resolve_in(group, key)?,
				_ => self.resolve(key)?,
			};
			if needs_shift && !shift_requested {
				let shift = self.shift_keycode()?;
				if !held.contains(&shift) {
					held.push(shift);
				}
			}
			if !held.contains(&keycode) {
				held.push(keycode);
			}
		}
		Ok(held)
	}

	pub(super) fn plan_chord(&self, keys: &[KeyName]) -> CoreResult<Vec<KeyStep>> {
		let held = self.held_keycodes(keys)?;
		Ok(held
			.iter()
			.map(|&keycode| KeyStep { keycode, press: true })
			.chain(
				held
					.iter()
					.rev()
					.map(|&keycode| KeyStep { keycode, press: false }),
			)
			.collect())
	}

	/// Keycodes to hold for a modifier-qualified pointer gesture.
	pub(super) fn modifier_keycodes(&self, modifiers: Modifiers) -> CoreResult<Vec<u8>> {
		[
			(modifiers.ctrl, KeyName::Ctrl),
			(modifiers.alt, KeyName::Alt),
			(modifiers.shift, KeyName::Shift),
			(modifiers.meta, KeyName::Meta),
		]
		.into_iter()
		.filter(|&(enabled, _)| enabled)
		.map(|(_, key)| self.resolve(key).map(|(keycode, _)| keycode))
		.collect()
	}

	/// Core state bits `keycode` contributes while held (0 for non-modifiers).
	pub(super) fn modifier_mask(&self, keycode: u8) -> u16 {
		self
			.modifier_masks
			.iter()
			.filter(|&&(candidate, _)| candidate == keycode)
			.fold(0, |mask, &(_, bit)| mask | bit)
	}

	/// Core state bits Num Lock's key sets, 0 when the map has no Num Lock.
	pub(super) fn num_lock_mask(&self) -> u16 {
		self
			.lookup(Keysym::Num_Lock.raw())
			.map_or(0, |(keycode, _)| self.modifier_mask(keycode))
	}
}

/// Emits `steps` in order. When one fails, the keys this run still holds are
/// released in reverse so no modifier is left chording later input. Once the
/// last press is out the input has gone out, so a cancel no longer stops the
/// releases after it.
pub(super) fn run_steps(
	steps: &[KeyStep],
	mut emit: impl FnMut(KeyStep) -> CoreResult<()>,
) -> CoreResult<()> {
	let last_press = steps.iter().rposition(|step| step.press);
	let mut held: Vec<u8> = Vec::new();
	for (index, &step) in steps.iter().enumerate() {
		let sent = last_press.is_none_or(|last| index > last);
		// An emitter can fail after the press was queued (e.g. SYN_REPORT
		// failed after EV_KEY). Include the attempted press in cleanup.
		let result = (if sent { Ok(()) } else { control::check() }).and_then(|()| {
			if step.press && !held.contains(&step.keycode) {
				held.push(step.keycode);
			}
			emit(step)
		});
		if let Err(error) = result {
			control::cleanup(|| {
				for &keycode in held.iter().rev() {
					let _ = emit(KeyStep { keycode, press: false });
				}
			});
			return Err(error);
		}
		if !step.press {
			held.retain(|&keycode| keycode != step.keycode);
		}
	}
	Ok(())
}

pub(super) fn run_steps_with_hold(
	steps: &[KeyStep],
	duration: std::time::Duration,
	mut emit: impl FnMut(KeyStep) -> CoreResult<()>,
) -> CoreResult<()> {
	let mut waiting = !duration.is_zero();
	run_steps(steps, |step| {
		if !step.press && waiting {
			waiting = false;
			// run_steps may call this emitter directly during cancellation
			// cleanup, before the first ordinary release reached us.
			if !control::is_cleaning_up() {
				control::wait(duration)?;
			}
		}
		emit(step)
	})
}

/// Unlike `run_steps`, this owns the complete bounded hold: no pressed state
/// can escape to a subsequent operation, even when the body or one release
/// fails.
pub(super) fn with_held_codes(
	codes: &[u8],
	mut emit: impl FnMut(KeyStep) -> CoreResult<()>,
	body: impl FnOnce() -> CoreResult<()>,
) -> CoreResult<()> {
	let mut held = 0;
	let mut result = (|| {
		for &keycode in codes {
			control::check()?;
			held += 1;
			emit(KeyStep { keycode, press: true })?;
		}
		body()
	})();
	control::cleanup(|| {
		for &keycode in codes[..held].iter().rev() {
			if let Err(release) = emit(KeyStep { keycode, press: false }) {
				if let Err(error) = &mut result {
					error.message.push_str("; key release also failed: ");
					error.message.push_str(&release.message);
				} else {
					result = Err(release);
				}
			}
		}
	});
	result
}

fn keymap_failed(error: impl std::fmt::Display) -> DesktopError {
	DesktopError::input_failed(format!("X11 keymap request failed: {error}"))
}

pub(super) fn keysym_for_key(key: KeyName) -> u32 {
	let keysym = match key {
		KeyName::Ctrl => Keysym::Control_L,
		KeyName::Alt => Keysym::Alt_L,
		KeyName::Shift => Keysym::Shift_L,
		KeyName::Meta => Keysym::Super_L,
		KeyName::Enter => Keysym::Return,
		KeyName::Escape => Keysym::Escape,
		KeyName::Tab => Keysym::Tab,
		KeyName::Space => Keysym::space,
		KeyName::Backspace => Keysym::BackSpace,
		KeyName::Delete => Keysym::Delete,
		KeyName::Insert => Keysym::Insert,
		KeyName::Home => Keysym::Home,
		KeyName::End => Keysym::End,
		KeyName::PageUp => Keysym::Prior,
		KeyName::PageDown => Keysym::Next,
		KeyName::Up => Keysym::Up,
		KeyName::Down => Keysym::Down,
		KeyName::Left => Keysym::Left,
		KeyName::Right => Keysym::Right,
		KeyName::CapsLock => Keysym::Caps_Lock,
		KeyName::NumLock => Keysym::Num_Lock,
		KeyName::PrintScreen => Keysym::Print,
		KeyName::F1 => Keysym::F1,
		KeyName::F2 => Keysym::F2,
		KeyName::F3 => Keysym::F3,
		KeyName::F4 => Keysym::F4,
		KeyName::F5 => Keysym::F5,
		KeyName::F6 => Keysym::F6,
		KeyName::F7 => Keysym::F7,
		KeyName::F8 => Keysym::F8,
		KeyName::F9 => Keysym::F9,
		KeyName::F10 => Keysym::F10,
		KeyName::F11 => Keysym::F11,
		KeyName::F12 => Keysym::F12,
		KeyName::F13 => Keysym::F13,
		KeyName::F14 => Keysym::F14,
		KeyName::F15 => Keysym::F15,
		KeyName::F16 => Keysym::F16,
		KeyName::F17 => Keysym::F17,
		KeyName::F18 => Keysym::F18,
		KeyName::F19 => Keysym::F19,
		KeyName::F20 => Keysym::F20,
		KeyName::F21 => Keysym::F21,
		KeyName::F22 => Keysym::F22,
		KeyName::F23 => Keysym::F23,
		KeyName::F24 => Keysym::F24,
		KeyName::Char(ch) => {
			return match ch {
				'\n' | '\r' => Keysym::Return.raw(),
				'\t' => Keysym::Tab.raw(),
				_ => Keysym::from_char(ch).raw(),
			};
		},
	};
	keysym.raw()
}

#[cfg(test)]
mod tests {
	use super::*;

	const A: u8 = 38;
	const ONE: u8 = 10;
	const RETURN: u8 = 36;
	const SHIFT: u8 = 50;
	const CTRL: u8 = 37;

	/// US-like two-level map: a/A, 1/!, Return, `Shift_L`, `Control_L`.
	fn keymap() -> Keymap {
		let mut keysyms = vec![0u32; (255 - 8 + 1) * 2];
		let mut set = |keycode: u8, syms: [u32; 2]| {
			let index = usize::from(keycode - 8) * 2;
			keysyms[index..index + 2].copy_from_slice(&syms);
		};
		set(A, [0x61, 0x41]);
		set(ONE, [0x31, 0x21]);
		set(RETURN, [0xff0d, 0xff0d]);
		set(SHIFT, [0xffe1, 0xffe1]);
		set(CTRL, [0xffe3, 0xffe3]);
		Keymap::new(8, 2, keysyms, vec![(SHIFT, 1), (CTRL, 4)])
	}

	fn press(keycode: u8) -> KeyStep {
		KeyStep { keycode, press: true }
	}

	fn release(keycode: u8) -> KeyStep {
		KeyStep { keycode, press: false }
	}

	#[test]
	fn cancellation_before_first_release_never_waits_out_the_hold_in_cleanup() {
		let source = control::CancellationSource::default();
		let token = source.token();
		let mut events = Vec::new();
		let result = control::with_token_for_test(&token, || {
			run_steps_with_hold(
				&[press(CTRL), press(A), release(A), release(CTRL)],
				std::time::Duration::from_secs(100),
				|step| {
					events.push(step);
					if step == press(A) {
						source.cancel();
					}
					Ok(())
				},
			)
		});
		assert!(result.is_err());
		assert_eq!(events, vec![press(CTRL), press(A), release(A), release(CTRL)]);
	}

	#[test]
	fn cancelled_hold_releases_all_pressed_keys_in_reverse() {
		let source = control::CancellationSource::default();
		let token = source.token();
		let mut events = Vec::new();
		let result = control::with_token_for_test(&token, || {
			with_held_codes(
				&[CTRL, A],
				|step| {
					events.push(step);
					Ok(())
				},
				|| {
					source.cancel();
					control::wait(std::time::Duration::from_secs(100))
				},
			)
		});
		assert!(result.is_err());
		assert_eq!(events, vec![press(CTRL), press(A), release(A), release(CTRL)]);
		assert!(token.check().is_err());
	}

	#[test]
	fn partially_delivered_press_and_failed_release_do_not_strand_earlier_keys() {
		let mut events = Vec::new();
		let result = with_held_codes(
			&[CTRL, A, ONE],
			|step| {
				events.push(step);
				if step.keycode == A {
					Err(DesktopError::input_failed("partial transport failure"))
				} else {
					Ok(())
				}
			},
			|| panic!("failed press cannot execute the hold body"),
		);
		assert!(
			result
				.unwrap_err()
				.message
				.contains("key release also failed")
		);
		assert_eq!(events, vec![press(CTRL), press(A), release(A), release(CTRL)]);
	}

	#[test]
	fn successful_hold_releases_before_returning() {
		let mut events = Vec::new();
		with_held_codes(
			&[CTRL, A],
			|step| {
				events.push(step);
				Ok(())
			},
			|| Ok(()),
		)
		.unwrap();
		assert_eq!(events, vec![press(CTRL), press(A), release(A), release(CTRL)]);
	}

	#[test]
	fn text_wraps_shifted_glyphs_in_shift() {
		let steps = keymap().plan_text("aA!\n").unwrap();
		assert_eq!(steps, vec![
			press(A),
			release(A),
			press(SHIFT),
			press(A),
			release(A),
			release(SHIFT),
			press(SHIFT),
			press(ONE),
			release(ONE),
			release(SHIFT),
			press(RETURN),
			release(RETURN),
		]);
	}

	#[test]
	fn chord_adds_shift_once_unless_requested() {
		let map = keymap();
		assert_eq!(
			map.plan_chord(&[KeyName::Ctrl, KeyName::Char('A')])
				.unwrap(),
			vec![press(CTRL), press(SHIFT), press(A), release(A), release(SHIFT), release(CTRL),]
		);
		assert_eq!(
			map.plan_chord(&[KeyName::Ctrl, KeyName::Shift, KeyName::Char('A')])
				.unwrap(),
			vec![press(CTRL), press(SHIFT), press(A), release(A), release(SHIFT), release(CTRL)]
		);
	}

	#[test]
	fn a_chord_uses_the_layout_with_latin_letters() {
		const SLASH: u8 = 61;
		const LSGT: u8 = 94;
		// `ru,us`: Russian types `/` with the key beside left Shift and `.`
		// with the US `/` key.
		let rows: [(u8, [u32; 4]); 4] = [
			(CTRL, [0xffe3; 4]),
			(A, [0x6c6, 0x6e6, 0x61, 0x41]),
			(SLASH, [0x2e, 0x2c, 0x2f, 0x3f]),
			(LSGT, [0x2f, 0x7c, 0x3c, 0x3e]),
		];
		for latin in [1, 0] {
			let mut keysyms = vec![0u32; (255 - 8 + 1) * 4];
			for (keycode, mut row) in rows {
				if latin == 0 {
					row.rotate_left(2);
				}
				let index = usize::from(keycode - 8) * 4;
				keysyms[index..index + 4].copy_from_slice(&row);
			}
			let map = Keymap::new(8, 4, keysyms, vec![(CTRL, 4)]);
			for (character, keycode) in [('a', A), ('/', SLASH)] {
				let keys = [KeyName::Ctrl, KeyName::Char(character)];
				assert_eq!(map.chord_group(&keys), Some(latin));
				assert_eq!(map.held_keycodes(&keys).unwrap(), [CTRL, keycode], "{character}");
			}
			assert_eq!(map.chord_group(&[KeyName::Ctrl]), None);
			if latin == 1 {
				// No Latin layout types `ф`, so it stays on the first one.
				let keys = [KeyName::Char('ф')];
				assert_eq!(map.chord_group(&keys), Some(0));
				assert_eq!(map.held_keycodes(&keys).unwrap(), [A]);
			}
		}
	}

	#[test]
	fn unshifted_level_wins_over_an_earlier_shifted_match() {
		let mut map = keymap();
		let index = usize::from(ONE - 8) * 2;
		map.keysyms[index + 1] = 0x61;
		assert_eq!(map.lookup(0x61), Some((A, false)));
	}

	#[test]
	fn partially_failed_press_is_released_before_earlier_modifiers() {
		let mut emitted = Vec::new();
		let result = run_steps(&[press(CTRL), press(A)], |step| {
			emitted.push(step);
			if step == press(A) {
				Err(DesktopError::input_failed("failed after enqueue"))
			} else {
				Ok(())
			}
		});
		assert!(result.is_err());
		assert_eq!(emitted, vec![press(CTRL), press(A), release(A), release(CTRL)]);
	}

	#[test]
	fn cancellation_releases_held_keys_and_does_not_poison_later_input() {
		let source = control::CancellationSource::default();
		let token = source.token();
		let mut emitted = Vec::new();
		let result = control::with_token_for_test(&token, || {
			run_steps(&[press(CTRL), press(A), release(A), release(CTRL)], |step| {
				control::check()?;
				emitted.push(step);
				if step == press(A) {
					source.cancel();
				}
				Ok(())
			})
		});
		assert!(result.is_err());
		assert_eq!(emitted, vec![press(CTRL), press(A), release(A), release(CTRL)]);
		let later = control::CancellationSource::default().token();
		control::with_token_for_test(&later, || {
			run_steps(&[press(A), release(A)], |step| {
				control::check()?;
				emitted.push(step);
				Ok(())
			})
		})
		.unwrap();
		assert_eq!(&emitted[4..], &[press(A), release(A)]);
	}

	#[test]
	fn already_cancelled_delivery_does_not_release_unpressed_keys() {
		let source = control::CancellationSource::default();
		let token = source.token();
		source.cancel();
		let mut emitted = Vec::new();
		let result = control::with_token_for_test(&token, || {
			run_steps(&[press(CTRL)], |step| {
				emitted.push(step);
				Ok(())
			})
		});
		assert!(result.is_err());
		assert!(emitted.is_empty());
	}

	#[test]
	fn text_with_an_unmapped_glyph_is_refused_whole() {
		assert!(keymap().plan_text("a€").is_err());
	}

	#[test]
	fn a_cancel_once_the_last_press_is_out_still_releases_and_succeeds() {
		let source = control::CancellationSource::default();
		let token = source.token();
		let mut emitted = Vec::new();
		let result = control::with_token_for_test(&token, || {
			run_steps(&[press(CTRL), press(A), release(A), release(CTRL)], |step| {
				emitted.push(step);
				if step == press(A) {
					source.cancel();
				}
				Ok(())
			})
		});
		assert!(result.is_ok());
		assert_eq!(emitted, vec![press(CTRL), press(A), release(A), release(CTRL)]);
		// A cancel before the last press still stops it.
		let source = control::CancellationSource::default();
		let token = source.token();
		let mut emitted = Vec::new();
		let result = control::with_token_for_test(&token, || {
			run_steps(&[press(CTRL), press(A), release(A), release(CTRL)], |step| {
				emitted.push(step);
				if step == press(CTRL) {
					source.cancel();
				}
				Ok(())
			})
		});
		assert!(result.is_err());
		assert_eq!(emitted, vec![press(CTRL), release(CTRL)]);
	}
}
