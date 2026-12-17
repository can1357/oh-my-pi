//! Wayland `wlr-layer-shell` agent cursor overlay.

use super::super::{CoreResult, Frame, Surface, sprite};
use crate::desktop::linux::wayland::layer::{self, LayerWindow};

pub(super) fn available(backend: Option<&str>) -> bool {
	backend.is_none_or(|b| b == "wayland") && layer::available()
}

pub(super) fn open() -> CoreResult<Box<dyn Surface>> {
	let side = sprite::side(1.0);
	let window = LayerWindow::open(0, 0, side, side, "omp-agent-cursor")?;
	Ok(Box::new(Overlay {
		window,
		pixels: vec![0u8; side as usize * side as usize * 4],
		drawn: None,
		shown: false,
		last_pos: None,
	}))
}

struct Overlay {
	window:   LayerWindow,
	pixels:   Vec<u8>,
	drawn:    Option<Frame>,
	shown:    bool,
	last_pos: Option<(i32, i32)>,
}

impl Surface for Overlay {
	fn show(&mut self, frame: &Frame) -> CoreResult<()> {
		let x = (frame.x - sprite::HOTSPOT).round() as i32;
		let y = (frame.y - sprite::HOTSPOT).round() as i32;
		if !self.shown || self.last_pos != Some((x, y)) {
			self.window.move_to(x, y)?;
			self.last_pos = Some((x, y));
		}
		let unchanged = self.shown
			&& self.window.is_visible()
			&& self.drawn.is_some_and(|drawn| {
				drawn.press == frame.press
					&& drawn.ripples == frame.ripples
					&& drawn.opacity == frame.opacity
			});
		if !unchanged {
			sprite::render(frame, 1.0, &mut self.pixels);
			self.window.present_full(&self.pixels)?;
			self.drawn = Some(*frame);
			self.shown = true;
		}
		Ok(())
	}

	fn hide(&mut self) -> CoreResult<()> {
		if !self.shown {
			return Ok(());
		}
		self.window.hide();
		self.shown = false;
		self.drawn = None;
		Ok(())
	}

	fn reduced_motion(&self) -> bool {
		false
	}

	fn capture_excluded(&self) -> bool {
		false
	}

	fn pump(&mut self) {
		let _ = self.window.pump();
	}
}
