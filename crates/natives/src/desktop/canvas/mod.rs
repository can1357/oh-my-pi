//! Retained annotations in a delivered full screenshot's pixels or an exact
//! window's logical coordinates. Both use a local upper-left origin and an
//! independent transparent raster, never the target's pixels.

mod basis;
mod draw;
mod live;
#[cfg(test)]
mod tests;

use std::{
	collections::{BTreeMap, HashMap},
	sync::Arc,
};

pub use basis::DesktopCanvasBasis;
use draw::{Ink, Look, Mark, Point};
use image::RgbaImage;
pub(in crate::desktop) use live::{Frame, Snapshot, Stage, frame_interval};
use napi::{JsString, Result, bindgen_prelude::Uint8Array};
use napi_derive::napi;
use resvg::tiny_skia::{Pixmap, Transform};
use serde::Deserialize;

use super::{
	CoreResult, DesktopError, DesktopSession, Request, Response, Target, Worker, encode_png,
};
use crate::task;

const MAX_CANVASES: usize = 16;
/// Committed marks per canvas.
const MAX_MARKS: usize = 16_384;
/// Path points per canvas, label glyph outlines included: bounds a scene's
/// memory and the work of each edit however its geometry is split.
const MAX_POINTS: usize = 262_144;
const MAX_PIXELS: u64 = 16 * 1024 * 1024;
const MAX_COMMAND_BYTES: usize = 8 * 1024 * 1024;

fn invalid(message: impl Into<String>) -> DesktopError {
	DesktopError::invalid_coordinate_frame(message)
}

/// A scene ID that is not live for this exact frame: never created, dropped,
/// created for another window or observation, or discarded with a replaced
/// basis. Indistinguishable on purpose; another frame's scene is not revealed.
fn unknown_canvas(id: u32) -> DesktopError {
	DesktopError::stale_ref(format!(
		"unknown canvas {id} for this window and basis/observation ID: it was dropped, belongs to \
		 another ID, or was discarded when the window moved or resized; `win.canvases(id)` lists \
		 the live scenes for this ID, and `win.canvas(id,{{op:\"create\"}})` makes a new one"
	))
}

/// Labels a mark that parsed but cannot be drawn, so it reads as a bad mark,
/// not as a stale basis or observation.
fn invalid_mark(mut error: DesktopError, label: &str) -> DesktopError {
	error
		.message
		.insert_str(0, &format!("invalid {label} (the canvas is unchanged): "));
	error
}

/// Committed mark IDs are listed back-to-front. Selection and the transient
/// preview belong to this canvas; neither is an OS clipboard or OS selection.
#[napi(object)]
pub struct DesktopCanvasInfo {
	pub id:             u32,
	pub target:         String,
	/// The supplied coordinate-space ID (either an observation ID or a canvas
	/// basis ID).
	pub observation_id: String,
	pub width:          u32,
	pub height:         u32,
	pub mark_ids:       Vec<u32>,
	pub selected_ids:   Vec<u32>,
	pub has_preview:    bool,
	/// Shown in the live annotation presentation: edits appear and animate
	/// there as they are made.
	pub presented:      bool,
}

/// The outcome of one scene command.
///
/// `ids` identifies newly created, selected, copied or erased objects. A list
/// returns every canvas in this coordinate space; edits return just the edited
/// one. Render returns transparent PNG or tightly packed straight-alpha RGBA8.
#[napi(object)]
pub struct DesktopCanvasResult {
	pub canvases: Vec<DesktopCanvasInfo>,
	pub ids:      Vec<u32>,
	pub pixels:   Option<Uint8Array>,
	pub format:   Option<String>,
}

#[derive(Clone, Copy, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Format {
	#[default]
	Png,
	Rgba,
}

#[derive(Deserialize)]
#[serde(transparent)]
pub(super) struct Command(Operation);

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Operation {
	Create,
	List,
	Drop {
		canvas: u32,
	},
	Clear {
		canvas: u32,
	},
	Add {
		canvas: u32,
		mark:   Mark,
	},
	AddMany {
		canvas: u32,
		marks:  Vec<Mark>,
	},
	Preview {
		canvas: u32,
		mark:   Mark,
	},
	Commit {
		canvas: u32,
	},
	Cancel {
		canvas: u32,
	},
	Erase {
		canvas: u32,
		ids:    Vec<u32>,
	},
	Select {
		canvas: u32,
		ids:    Vec<u32>,
	},
	Pick {
		canvas: u32,
		at:     Point,
	},
	EraseAt {
		canvas: u32,
		at:     Point,
	},
	Copy {
		canvas: u32,
	},
	Cut {
		canvas: u32,
	},
	Paste {
		canvas: u32,
		dx:     f32,
		dy:     f32,
	},
	Move {
		canvas: u32,
		dx:     f32,
		dy:     f32,
	},
	Render {
		canvas:  u32,
		#[serde(default)]
		format:  Format,
		#[serde(default)]
		preview: bool,
	},
}

impl Operation {
	const fn canvas(&self) -> Option<u32> {
		match self {
			Self::Create | Self::List => None,
			Self::Drop { canvas }
			| Self::Clear { canvas }
			| Self::Add { canvas, .. }
			| Self::AddMany { canvas, .. }
			| Self::Preview { canvas, .. }
			| Self::Commit { canvas }
			| Self::Cancel { canvas }
			| Self::Erase { canvas, .. }
			| Self::Select { canvas, .. }
			| Self::Pick { canvas, .. }
			| Self::EraseAt { canvas, .. }
			| Self::Copy { canvas }
			| Self::Cut { canvas }
			| Self::Paste { canvas, .. }
			| Self::Move { canvas, .. }
			| Self::Render { canvas, .. } => Some(*canvas),
		}
	}
}

#[derive(Clone)]
struct Placed {
	id:  u32,
	ink: Arc<Ink>,
	dx:  f32,
	dy:  f32,
}

struct Scene {
	id:          u32,
	target:      Target,
	observation: String,
	size:        (u32, u32),
	/// Back to front, which is also ascending ID order: every new mark takes
	/// a fresh, larger ID.
	marks:       Vec<Placed>,
	preview:     Option<Arc<Ink>>,
	/// Ascending.
	selected:    Vec<u32>,
	clipboard:   Vec<Placed>,
}

impl Scene {
	fn matches(&self, target: &Target, observation: &str, size: (u32, u32)) -> bool {
		self.target == *target && self.observation == observation && self.size == size
	}

	fn info(&self) -> DesktopCanvasInfo {
		DesktopCanvasInfo {
			id:             self.id,
			target:         self.target.key().to_owned(),
			observation_id: self.observation.clone(),
			width:          self.size.0,
			height:         self.size.1,
			mark_ids:       self.marks.iter().map(|m| m.id).collect(),
			selected_ids:   self.selected.clone(),
			has_preview:    self.preview.is_some(),
			presented:      false,
		}
	}

	fn hit(&self, at: Point) -> CoreResult<Option<u32>> {
		let [x, y] = at;
		if !(0.0..self.size.0 as f32).contains(&x) || !(0.0..self.size.1 as f32).contains(&y) {
			return Err(invalid("hit-test point is outside this canvas"));
		}
		let mut pixel = Pixmap::new(1, 1).ok_or_else(|| invalid("cannot allocate hit-test pixel"))?;
		for m in self.marks.iter().rev() {
			let (dx, dy) = (m.dx - x.floor(), m.dy - y.floor());
			if m.ink.area(dx, dy, (1, 1)) != 0 {
				m.ink
					.paint(&mut pixel, Transform::from_translate(dx, dy), Look::FULL);
				if pixel.data()[3] != 0 {
					return Ok(Some(m.id));
				}
			}
		}
		Ok(None)
	}

	/// `ids` sorted ascending, when each names a distinct committed mark.
	fn known(&self, ids: &[u32]) -> CoreResult<Vec<u32>> {
		let unknown = || {
			DesktopError::stale_ref(
				"unknown or duplicate mark ID in this canvas: use the IDs returned by `add`/`addMany` \
				 for this canvas, each once",
			)
		};
		if ids.len() > self.marks.len() {
			return Err(unknown());
		}
		let mut sorted = ids.to_vec();
		sorted.sort_unstable();
		if sorted.array_windows().any(|[a, b]| a == b)
			|| sorted
				.iter()
				.any(|id| self.marks.binary_search_by_key(id, |m| m.id).is_err())
		{
			return Err(unknown());
		}
		Ok(sorted)
	}

	/// `ids` must be sorted ascending.
	fn erase(&mut self, ids: &[u32]) {
		self.marks.retain(|m| ids.binary_search(&m.id).is_err());
		self.selected.retain(|id| ids.binary_search(id).is_err());
	}

	/// Whether `marks` more committed marks holding `points` path points fit
	/// this canvas.
	fn capacity(&self, marks: usize, points: usize) -> CoreResult<()> {
		let marks = self.marks.len() + marks;
		let points = points + self.marks.iter().map(|m| m.ink.points()).sum::<usize>();
		if marks > MAX_MARKS || points > MAX_POINTS {
			return Err(invalid(format!(
				"a canvas holds at most {MAX_MARKS} marks and {MAX_POINTS} path points (label glyph \
				 outlines included); this edit needs {marks} marks and {points} points. Erase or \
				 clear marks, or draw on another canvas"
			)));
		}
		Ok(())
	}

	fn inks(&self, preview: bool) -> impl Iterator<Item = (&Ink, f32, f32)> + Clone {
		self.marks.iter().map(|m| (&*m.ink, m.dx, m.dy)).chain(
			self
				.preview
				.as_deref()
				.filter(|_| preview)
				.map(|ink| (ink, 0.0, 0.0)),
		)
	}

	fn budget(&self, preview: bool) -> CoreResult<()> {
		let area = self
			.inks(preview)
			.map(|(ink, x, y)| ink.area(x, y, self.size))
			.sum::<u64>();
		if area > MAX_PIXELS * 8 {
			return Err(invalid(format!(
				"canvas overdraw exceeds the render budget: mark bounds cover {area} px, at most {} \
				 render",
				MAX_PIXELS * 8
			)));
		}
		Ok(())
	}

	fn paint(&self, preview: bool) -> CoreResult<RgbaImage> {
		self.budget(preview)?;
		let inks = self.inks(preview);
		let (w, h) = self.size;
		let mut pixmap =
			Pixmap::new(w, h).ok_or_else(|| invalid("cannot allocate transparent overlay"))?;
		for (ink, x, y) in inks {
			if ink.area(x, y, self.size) > 0 {
				ink.paint(&mut pixmap, Transform::from_translate(x, y), Look::FULL);
			}
		}
		// tiny-skia blends in premultiplied RGBA. The display adapter and PNG
		// use straight RGBA; demultiply in place, retaining the same allocation.
		let mut bytes = pixmap.take();
		for p in bytes.as_chunks_mut::<4>().0 {
			let a = u16::from(p[3]);
			if a != 0 && a != 255 {
				for c in &mut p[..3] {
					*c = ((u16::from(*c) * 255 + a / 2) / a) as u8;
				}
			}
		}
		RgbaImage::from_raw(w, h, bytes)
			.ok_or_else(|| DesktopError::internal("overlay extent mismatch"))
	}
}

#[derive(Default)]
pub(super) struct CanvasStore {
	scenes:        BTreeMap<u32, Scene>,
	bases:         HashMap<String, basis::Binding>,
	pending_basis: Option<basis::Binding>,
	last_id:       u32,
}

fn reserve_ids(last: &mut u32, count: usize) -> CoreResult<std::ops::RangeInclusive<u32>> {
	let first = last
		.checked_add(1)
		.ok_or_else(|| invalid("canvas ID space exhausted"))?;
	*last = last
		.checked_add(count as u32)
		.ok_or_else(|| invalid("canvas ID space exhausted"))?;
	Ok(first..=*last)
}

impl CanvasStore {
	fn scene(
		&self,
		target: &Target,
		observation: &str,
		size: (u32, u32),
		id: u32,
	) -> CoreResult<&Scene> {
		self
			.scenes
			.get(&id)
			.filter(|s| s.matches(target, observation, size))
			.ok_or_else(|| unknown_canvas(id))
	}

	#[cfg(test)]
	pub(super) fn render_rgba(
		&self,
		target: &Target,
		observation: &str,
		size: (u32, u32),
		canvas: u32,
		preview: bool,
	) -> CoreResult<RgbaImage> {
		self
			.scene(target, observation, size, canvas)?
			.paint(preview)
	}

	/// The initial state of a live presentation of this exact canvas.
	pub(in crate::desktop) fn presented_snapshot(
		&self,
		target: &Target,
		observation: &str,
		size: (u32, u32),
		canvas: u32,
		preview: bool,
	) -> CoreResult<Snapshot> {
		let scene = self.scene(target, observation, size, canvas)?;
		scene.budget(preview)?;
		Ok(scene.snapshot(preview))
	}

	/// What a live presentation of `canvas` shows; `None` once it is gone.
	pub(in crate::desktop) fn snapshot(&self, canvas: u32, preview: bool) -> Option<Snapshot> {
		self
			.scenes
			.get(&canvas)
			.map(|scene| scene.snapshot(preview))
	}

	/// The caller must resolve this exact, current canvas coordinate space.
	/// Never rebind marks to a fresh observation or window basis.
	pub(super) fn apply(
		&mut self,
		target: &Target,
		observation: &str,
		size: (u32, u32),
		command: &Command,
	) -> CoreResult<DesktopCanvasResult> {
		use Operation as C;
		let command = &command.0;
		let mut result = DesktopCanvasResult {
			canvases: Vec::new(),
			ids:      Vec::new(),
			pixels:   None,
			format:   None,
		};
		let Some(id) = command.canvas() else {
			// Superseded pixel frames expire independently of logical window
			// bases. The latter are purged when their metadata is invalidated.
			if !basis::is_basis(observation) {
				self.scenes.retain(|_, s| {
					s.target != *target
						|| basis::is_basis(&s.observation)
						|| s.matches(target, observation, size)
				});
			}
			if matches!(command, C::Create) {
				if size.0 == 0
					|| size.1 == 0
					|| size.0.max(size.1) > 16384
					|| u64::from(size.0) * u64::from(size.1) > MAX_PIXELS
				{
					return Err(invalid("canvas exceeds bounded pixel dimensions"));
				}
				if self.scenes.len() == MAX_CANVASES {
					return Err(invalid(format!(
						"a session holds at most {MAX_CANVASES} canvases; drop one with `op:\"drop\"` \
						 (`win.canvases(id)` lists them)"
					)));
				}
				reserve_ids(&mut self.last_id, 1)?;
				let id = self.last_id;
				let scene = Scene {
					id,
					target: target.clone(),
					observation: observation.to_owned(),
					size,
					marks: Vec::new(),
					preview: None,
					selected: Vec::new(),
					clipboard: Vec::new(),
				};
				result.ids.push(id);
				result.canvases.push(scene.info());
				self.scenes.insert(id, scene);
			} else {
				result.canvases.extend(
					self
						.scenes
						.values()
						.filter(|s| s.matches(target, observation, size))
						.map(Scene::info),
				);
			}
			return Ok(result);
		};
		let std::collections::btree_map::Entry::Occupied(entry) = self.scenes.entry(id) else {
			return Err(unknown_canvas(id));
		};
		if !entry.get().matches(target, observation, size) {
			return Err(unknown_canvas(id));
		}
		if matches!(command, C::Drop { .. }) {
			entry.remove();
			result.ids.push(id);
			return Ok(result);
		}
		let scene = entry.into_mut();
		match command {
			C::Clear { .. } => {
				scene.marks.clear();
				scene.preview = None;
				scene.selected.clear();
				scene.clipboard.clear();
			},
			C::Add { mark, .. } | C::Preview { mark, .. } => {
				let ink = Arc::new(mark.compile().map_err(|e| invalid_mark(e, "mark"))?);
				scene.capacity(1, ink.points())?;
				if matches!(command, C::Preview { .. }) {
					scene.preview = Some(ink);
				} else {
					reserve_ids(&mut self.last_id, 1)?;
					scene
						.marks
						.push(Placed { id: self.last_id, ink, dx: 0., dy: 0. });
					result.ids.push(self.last_id);
				}
			},
			C::AddMany { marks, .. } if !marks.is_empty() => {
				// Refuse an oversized batch before shaping any of it.
				scene.capacity(marks.len(), 0)?;
				// Validate the entire batch before allocating IDs or changing the
				// scene.
				let inks = marks
					.iter()
					.enumerate()
					.map(|(i, mark)| {
						mark
							.compile()
							.map(Arc::new)
							.map_err(|e| invalid_mark(e, &format!("marks[{i}]")))
					})
					.collect::<CoreResult<Vec<_>>>()?;
				scene.capacity(inks.len(), inks.iter().map(|ink| ink.points()).sum())?;
				let ids = reserve_ids(&mut self.last_id, inks.len())?;
				result.ids.extend(ids.clone());
				scene
					.marks
					.extend(inks.into_iter().zip(ids).map(|(ink, id)| Placed {
						id,
						ink,
						dx: 0.,
						dy: 0.,
					}));
			},
			C::AddMany { .. } => {},
			C::Commit { .. } => {
				let Some(ink) = scene.preview.as_deref() else {
					return Err(invalid("no canvas preview to commit"));
				};
				scene.capacity(1, ink.points())?;
				reserve_ids(&mut self.last_id, 1)?;
				let ink = scene.preview.take().expect("checked preview");
				scene
					.marks
					.push(Placed { id: self.last_id, ink, dx: 0., dy: 0. });
				result.ids.push(self.last_id);
			},
			C::Cancel { .. } => scene.preview = None,
			C::Erase { ids, .. } | C::Select { ids, .. } => {
				let sorted = scene.known(ids)?;
				if matches!(command, C::Select { .. }) {
					scene.selected = sorted;
				} else {
					scene.erase(&sorted);
				}
				result.ids.clone_from(ids);
			},
			C::Pick { at, .. } | C::EraseAt { at, .. } => {
				result.ids.extend(scene.hit(*at)?);
				if matches!(command, C::Pick { .. }) {
					scene.selected.clone_from(&result.ids);
				} else {
					scene.erase(&result.ids);
				}
			},
			C::Copy { .. } | C::Cut { .. } => {
				if scene.selected.is_empty() {
					return Err(invalid("nothing selected"));
				}
				scene.clipboard.clear();
				scene.clipboard.extend(
					scene
						.marks
						.iter()
						.filter(|m| scene.selected.binary_search(&m.id).is_ok())
						.cloned(),
				);
				result.ids.clone_from(&scene.selected);
				if matches!(command, C::Cut { .. }) {
					scene.erase(&result.ids);
				}
			},
			C::Paste { dx, dy, .. } | C::Move { dx, dy, .. } => {
				let paste = matches!(command, C::Paste { .. });
				let source = if paste {
					&scene.clipboard
				} else {
					&scene.marks
				};
				if (paste && source.is_empty()) || (!paste && scene.selected.is_empty()) {
					return Err(invalid("nothing to translate"));
				}
				draw::point([*dx, *dy])?;
				for m in source
					.iter()
					.filter(|m| paste || scene.selected.binary_search(&m.id).is_ok())
				{
					draw::point([m.dx + dx, m.dy + dy])?;
				}
				if paste {
					scene.capacity(
						scene.clipboard.len(),
						scene.clipboard.iter().map(|m| m.ink.points()).sum(),
					)?;
					for (m, id) in scene
						.clipboard
						.iter()
						.zip(reserve_ids(&mut self.last_id, scene.clipboard.len())?)
					{
						scene.marks.push(Placed {
							id,
							ink: Arc::clone(&m.ink),
							dx: m.dx + dx,
							dy: m.dy + dy,
						});
						result.ids.push(id);
					}
					scene.selected.clone_from(&result.ids);
				} else {
					for m in scene
						.marks
						.iter_mut()
						.filter(|m| scene.selected.binary_search(&m.id).is_ok())
					{
						m.dx += dx;
						m.dy += dy;
					}
					result.ids.clone_from(&scene.selected);
				}
			},
			C::Render { format, preview, .. } => {
				let image = scene.paint(*preview)?;
				let (format, bytes) = match format {
					Format::Rgba => ("rgba", image.into_raw()),
					Format::Png => ("png", encode_png(image)?),
				};
				result.format = Some(format.to_owned());
				result.pixels = Some(bytes.into());
			},
			C::Drop { .. } | C::Create | C::List => unreachable!("handled above"),
		}
		result.canvases.push(scene.info());
		Ok(result)
	}
}

impl Worker {
	/// Apply a scene command, then carry the presented canvas's new state to
	/// its live overlay. A presented canvas that no longer exists (dropped,
	/// superseded or revoked) ends the presentation.
	pub(in crate::desktop) fn canvas_edit(
		&mut self,
		target: &Target,
		observation: &str,
		size: (u32, u32),
		command: &Command,
	) -> CoreResult<DesktopCanvasResult> {
		let mut result = self.canvases.apply(target, observation, size, command)?;
		if let Some((canvas, preview)) = self.presenter.presented() {
			match self.canvases.snapshot(canvas, preview) {
				Some(snapshot) => {
					if self.presenter.sync(snapshot).is_err() {
						self.presenter.close();
					}
				},
				None => self.presenter.close(),
			}
		}
		if let Some((canvas, _)) = self.presenter.presented() {
			for info in &mut result.canvases {
				info.presented = info.id == canvas;
			}
		}
		Ok(result)
	}
}

#[napi]
impl DesktopSession {
	/// Apply a tagged scene command in a current observation or canvas basis.
	/// JSON is bounded before decoding arrays of coordinates or mark IDs. Render
	/// produces a transparent derivative; it does not display or capture it.
	///
	/// `{"op":"create"}` returns a new canvas ID; `list` enumerates only
	/// this coordinate space. Every remaining op takes `canvas` (that ID).
	/// `add` retains `mark`; `addMany` appends `marks` atomically in order.
	/// `preview` replaces the uncommitted mark;
	/// `commit` promotes it to a stable ID and `cancel` rolls it back.
	/// `clear` resets one canvas; `drop` disposes it.
	///
	/// Edits to the canvas a live `presentCanvas` shows appear there at once
	/// and animate: new marks draw on, labels type in, fills fade in, erased
	/// marks fade out, moves glide and a growing preview continues its stroke.
	/// Dropping that canvas ends the presentation.
	///
	/// Marks have a `kind`. `rect`/`box`/`fill` take x,y,width,height;
	/// `line`/`polyline`/`angle`/`freehand`/`marker` take `[x,y]` points
	/// (the middle of an angle's three points is its vertex). `circle`/`arc`
	/// take center and radius, plus clockwise start/sweep degrees for `arc`.
	/// `text`/`label`/`platter` take `at`, `text`, and optional size, padding,
	/// background, bold and italic. Colors are `[red,green,blue,alpha]` bytes.
	/// Vector style uses `color`, `strokeWidth` in pixels and optional
	/// `fillColor` on closed shapes; `strokeWidth: 0` leaves a filled
	/// `rect`/`box`/`circle` without an outline.
	///
	/// A canvas holds at most 16,384 committed marks and 262,144 path points,
	/// label glyph outlines included; a path takes at most 2,048 points and a
	/// command at most 8 MiB of JSON.
	///
	/// `select` and `erase` take mark `ids`; `pick` and `eraseAt` take an
	/// `at` point and operate on the frontmost inked pixel. `move` translates
	/// selected marks by `dx,dy`. `copy`/`cut` retain a private canvas-local
	/// clipboard; `paste` duplicates it with new IDs at the given `dx,dy`.
	/// `render` takes `format` (`png` by default, or `rgba`) and `preview`
	/// (false by default).
	#[napi]
	pub fn canvas_scene(
		&self,
		target: JsString,
		observation_id: JsString,
		command_json: JsString,
	) -> Result<task::Promise<DesktopCanvasResult>> {
		if target.utf8_len()? > 4096 || observation_id.utf8_len()? > 4096 {
			return Err(
				DesktopError::invalid_target("canvas target or observation ID exceeds size limit")
					.into(),
			);
		}
		if command_json.utf8_len()? > MAX_COMMAND_BYTES {
			return Err(
				invalid(format!(
					"canvas command exceeds {MAX_COMMAND_BYTES} UTF-8 bytes; split large addMany \
					 batches"
				))
				.into(),
			);
		}
		let json = command_json.into_utf8()?;
		let command = serde_json::from_slice(json.as_slice()).map_err(|e| {
			invalid(format!(
				"invalid canvas command or mark JSON (the basis and canvases are unchanged; fix the \
				 command): {e}"
			))
		})?;
		let core = Arc::clone(&self.core);
		let token = core.cancellation.token();
		let target = Target::parse(target.into_utf8()?.as_str()?);
		let observation_id = observation_id.into_utf8()?.into_owned()?;
		Ok(task::blocking("desktop.canvasScene", (), move |_| {
			match core.call(token, |reply| Request::Canvas {
				target,
				observation_id,
				command,
				reply,
			})? {
				Response::Canvas(v) => Ok(v),
				_ => Err(DesktopError::internal("unexpected canvas response").into()),
			}
		}))
	}
}
