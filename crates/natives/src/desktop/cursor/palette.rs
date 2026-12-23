//! The agent cursor's palettes, the one source for every renderer: the
//! desktop overlays draw them, and the Chrome relay's art is exported from
//! them (`agent_cursor_art`). Index 0 is Pass, Main's amber to pink; the
//! others are the gradients subagents wear.

use std::sync::LazyLock;

use super::sprite::{INK, blend, darken};

/// How many palettes an [`super::Appearance`] can name.
pub(super) const COUNT: usize = 7;

/// Everything one palette paints in color. Paper, ink, highlight and the
/// outline are the same for every agent.
pub(super) struct Palette {
	/// The face's gradient: three stops along its diagonal.
	pub stops: [u32; 3],
	/// Darker steps under the gradient: the ring's tick ends, the trail's
	/// embers, and for Pass the dark face's dusk band by column.
	pub caps:  Box<[u32]>,
	/// The ring's glow, inside to outside.
	pub halo:  [u32; 3],
	/// The ring's dots, left to right.
	pub orbit: Box<[u32]>,
	/// The ring's three ticks.
	pub ticks: [u32; 3],
	dusk:      Dusk,
}

/// How the dark face steps from its gradient down to ink.
enum Dusk {
	/// Pass's shades, one per four face columns.
	Columns,
	/// The gradient color itself, darkened.
	Darken,
}

impl Palette {
	/// The dark face's band between gradient `color` and ink in face column `u`.
	pub(super) fn dusk(&self, u: f64, color: u32) -> u32 {
		match self.dusk {
			Dusk::Columns => self.caps[(u as usize / 4).min(self.caps.len() - 1)],
			Dusk::Darken => darken(color),
		}
	}

	/// A subagent's palette: its three stops make the gradient, the glow, the
	/// ticks and the dots.
	fn ramp(stops: [u32; 3]) -> Self {
		Self {
			stops,
			caps: stops.map(darken).into(),
			halo: stops,
			orbit: stops.map(|rgb| blend(rgb, INK, 0.1)).into(),
			ticks: stops,
			dusk: Dusk::Darken,
		}
	}
}

static PALETTES: LazyLock<[Palette; COUNT]> = LazyLock::new(|| {
	[
		Palette {
			stops: [0xffb46e, 0xff929c, 0xff7bef],
			caps:  [0xc65a32, 0xb73c62, 0xb83e8d, 0x7e357d].into(),
			halo:  [0xff852c, 0xff7659, 0xff76b9],
			orbit: [0xf1a461, 0xed8b67, 0xed797c, 0xed7199, 0xed6ab1, 0xdf68cc].into(),
			ticks: [0xffbd71, 0xff78bd, 0xff79e6],
			dusk:  Dusk::Columns,
		},
		Palette::ramp([0xfff782, 0xd0f700, 0x00f672]),
		Palette::ramp([0xc4ff19, 0x00c751, 0x00a38d]),
		Palette::ramp([0x5bffcd, 0x00fdfd, 0x50a9ff]),
		Palette::ramp([0x8ae3ff, 0x44b9ff, 0x5240d5]),
		Palette::ramp([0x00cdea, 0x3041fe, 0xaf21f4]),
		Palette::ramp([0x9786f0, 0xa438cc, 0xec1bae]),
	]
});

/// Palette `index`, which the session boundary has checked is below [`COUNT`].
pub(super) fn palette(index: u8) -> &'static Palette {
	&PALETTES[usize::from(index)]
}
