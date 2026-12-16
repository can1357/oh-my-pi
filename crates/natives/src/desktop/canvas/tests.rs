use serde_json::{Value, json};

use super::*;
use crate::desktop::ErrorCode;

struct Fixture {
	store:  CanvasStore,
	target: Target,
	size:   (u32, u32),
}

impl Fixture {
	fn new() -> Self {
		Self {
			store:  CanvasStore::default(),
			target: Target::Display("display:screen".into()),
			size:   (16, 16),
		}
	}

	fn apply(&mut self, value: Value) -> CoreResult<DesktopCanvasResult> {
		self.store.apply(
			&self.target,
			"generation-1",
			self.size,
			&serde_json::from_value(value).unwrap(),
		)
	}

	fn create(&mut self) -> u32 {
		self.apply(json!({"op":"create"})).unwrap().ids[0]
	}

	fn add(&mut self, id: u32, x: i32, color: [u8; 4]) -> u32 {
		self
			.apply(json!({"op":"add","canvas":id,"mark":{
				"kind":"fill","x":x,"y":1,"width":4,"height":6,"color":color
			}}))
			.unwrap()
			.ids[0]
	}

	fn rgba(&self, id: u32, preview: bool) -> RgbaImage {
		self
			.store
			.render_rgba(&self.target, "generation-1", self.size, id, preview)
			.unwrap()
	}
}

#[test]
fn clipped_fill_returns_straight_alpha_without_a_screenshot_background() {
	let mut f = Fixture::new();
	let canvas = f.create();
	f.add(canvas, -2, [255, 0, 0, 128]);
	let image = f.rgba(canvas, false);
	for (x, y, p) in image.enumerate_pixels() {
		let expected = if x < 2 && (1..7).contains(&y) {
			[255, 0, 0, 128]
		} else {
			[0; 4]
		};
		assert_eq!(p.0, expected, "pixel {x},{y}");
	}
	let encoded = f
		.apply(json!({"op":"render","canvas":canvas}))
		.unwrap()
		.pixels
		.unwrap();
	assert_eq!(
		image::load_from_memory(encoded.as_ref())
			.unwrap()
			.to_rgba8(),
		image
	);
}

#[test]
fn replacement_preview_and_cancel_never_modify_committed_layer() {
	let mut f = Fixture::new();
	let canvas = f.create();
	let first = f.add(canvas, 0, [255, 0, 0, 255]);
	let baseline = f.rgba(canvas, false);
	let preview = |x| {
		json!({"op":"preview","canvas":canvas,"mark":{
		"kind":"fill","x":x,"y":1,"width":3,"height":3,"color":[0,255,0,255]}})
	};
	f.apply(preview(0)).unwrap();
	assert_eq!(f.rgba(canvas, true).get_pixel(1, 2).0, [0, 255, 0, 255]);
	f.apply(preview(6)).unwrap();
	let composed = f.rgba(canvas, true);
	assert_eq!(composed.get_pixel(1, 2), baseline.get_pixel(1, 2));
	assert_eq!(composed.get_pixel(7, 2).0, [0, 255, 0, 255]);
	assert_eq!(f.rgba(canvas, false), baseline);
	let cancel = f.apply(json!({"op":"cancel","canvas":canvas})).unwrap();
	assert_eq!(cancel.canvases[0].mark_ids, vec![first]);
	assert_eq!(f.rgba(canvas, true), baseline);
	f.apply(preview(6)).unwrap();
	let second = f.apply(json!({"op":"commit","canvas":canvas})).unwrap();
	assert_ne!(second.ids[0], first);
	assert!(!second.canvases[0].has_preview);
	assert_eq!(f.rgba(canvas, false), composed);
}

#[test]
fn stale_generation_resize_and_wrong_target_never_rebind_canvas() {
	let mut f = Fixture::new();
	let id = f.create();
	f.add(id, 0, [255; 4]);
	for (target, generation, size) in [
		(f.target.clone(), "generation-2", (16, 16)),
		(f.target.clone(), "generation-1", (16, 15)),
		(Target::Desktop, "generation-1", (16, 16)),
	] {
		assert_eq!(
			f.store
				.render_rgba(&target, generation, size, id, false)
				.unwrap_err()
				.code,
			ErrorCode::StaleRef
		);
		let clear = Command(Operation::Clear { canvas: id });
		assert!(
			matches!(f.store.apply(&target,generation,size,&clear),Err(e) if e.code==ErrorCode::StaleRef)
		);
	}
	assert_eq!(f.rgba(id, false).get_pixel(1, 2).0, [255; 4]);
	let next = f
		.store
		.apply(&f.target, "generation-2", f.size, &Command(Operation::Create))
		.unwrap();
	assert_ne!(next.ids[0], id);
	assert!(
		f.store
			.render_rgba(&f.target, "generation-2", f.size, id, false)
			.is_err()
	);
}

#[test]
fn picking_cut_paste_erase_and_clear_are_local_to_one_canvas() {
	let mut f = Fixture::new();
	let a = f.create();
	let b = f.create();
	let red = [255, 0, 0, 255];
	let blue = [0, 0, 255, 255];
	let bottom = f.add(a, 1, red);
	let top = f.add(a, 2, blue);
	let foreign = f.add(b, 2, blue);
	// Refusing the second ID must not erase the valid first ID.
	assert!(
		f.apply(json!({"op":"erase","canvas":a,"ids":[bottom,foreign]}))
			.is_err()
	);
	assert_eq!(
		f.apply(json!({"op":"pick","canvas":a,"at":[3.5,2]}))
			.unwrap()
			.ids,
		vec![top]
	);
	f.apply(json!({"op":"cut","canvas":a})).unwrap();
	assert_eq!(f.rgba(a, false).get_pixel(3, 2).0, red);
	assert!(
		f.apply(json!({"op":"paste","canvas":b,"dx":4,"dy":0}))
			.is_err()
	);
	let pasted = f
		.apply(json!({"op":"paste","canvas":a,"dx":6,"dy":2}))
		.unwrap()
		.ids[0];
	assert_ne!(pasted, top);
	assert_eq!(f.rgba(a, false).get_pixel(9, 4).0, blue);
	f.apply(json!({"op":"move","canvas":a,"dx":2,"dy":0}))
		.unwrap();
	assert_eq!(f.rgba(a, false).get_pixel(9, 4).0, [0; 4]);
	assert_eq!(
		f.apply(json!({"op":"eraseAt","canvas":a,"at":[11,4]}))
			.unwrap()
			.ids,
		vec![pasted]
	);
	assert_eq!(f.rgba(a, false).get_pixel(11, 4).0, [0; 4]);
	let b_image = f.rgba(b, false);
	f.apply(json!({"op":"clear","canvas":a})).unwrap();
	assert!(f.rgba(a, true).as_raw().iter().all(|&byte| byte == 0));
	assert_eq!(f.rgba(b, false), b_image);
	let listed = f.apply(json!({"op":"list"})).unwrap();
	assert_eq!(listed.canvases.iter().map(|s| s.id).collect::<Vec<_>>(), [a, b]);
	f.apply(json!({"op":"drop","canvas":a})).unwrap();
	assert!(f.apply(json!({"op":"clear","canvas":a})).is_err());
}

#[test]
fn hollow_shapes_hit_only_ink_and_marker_taps_render() {
	let mut f = Fixture::new();
	let id = f.create();
	let ring = f.apply(json!({"op":"add","canvas":id,"mark":{"kind":"circle","center":[7,7],"radius":4,"strokeWidth":2}})).unwrap().ids[0];
	assert!(
		f.apply(json!({"op":"pick","canvas":id,"at":[7,7]}))
			.unwrap()
			.ids
			.is_empty()
	);
	assert_eq!(
		f.apply(json!({"op":"pick","canvas":id,"at":[10,7]}))
			.unwrap()
			.ids,
		[ring]
	);
	f.apply(
		json!({"op":"add","canvas":id,"mark":{"kind":"marker","points":[[6,6]],"strokeWidth":2}}),
	)
	.unwrap();
	let alpha = f.rgba(id, false).get_pixel(6, 6).0[3];
	assert!(alpha > 0 && alpha < 255);
}

#[test]
fn add_many_keeps_stacking_order_and_does_not_apply_a_partial_batch() {
	let mut f = Fixture::new();
	let canvas = f.create();
	let mark =
		|color: [u8; 4]| json!({"kind":"fill","x":1,"y":1,"width":4,"height":6,"color":color});
	let red = mark([255, 0, 0, 255]);
	let blue = mark([0, 0, 255, 255]);
	let batch = f
		.apply(json!({"op":"addMany","canvas":canvas,"marks":[&red,&blue]}))
		.unwrap();
	assert_eq!(batch.ids, batch.canvases[0].mark_ids);
	let before = f.rgba(canvas, false);
	assert_eq!(before.get_pixel(2, 2).0, [0, 0, 255, 255]);
	let bad = json!({"kind":"circle","center":[0,0],"radius":-1});
	assert!(
		f.apply(json!({"op":"addMany","canvas":canvas,"marks":[&red,bad]}))
			.is_err()
	);
	let too_many = vec![&red; MAX_MARKS - 1];
	assert!(
		f.apply(json!({"op":"addMany","canvas":canvas,"marks":too_many}))
			.is_err()
	);
	assert_eq!(f.rgba(canvas, false), before);
	let remaining = vec![&blue; MAX_MARKS - 2];
	let filled = f
		.apply(json!({"op":"addMany","canvas":canvas,"marks":remaining}))
		.unwrap();
	assert_eq!(filled.canvases[0].mark_ids.len(), MAX_MARKS);
	assert!(
		f.apply(json!({"op":"add","canvas":canvas,"mark":red}))
			.is_err()
	);
}

#[test]
fn the_point_budget_admits_a_canvas_up_to_its_exact_limit() {
	let mut f = Fixture::new();
	let canvas = f.create();
	let points: Vec<_> = (0..2048).map(|i| [i as f32 / 128., 8.]).collect();
	let long = json!({"kind":"polyline","points":points,"strokeWidth":1});
	let full = f
		.apply(json!({"op":"addMany","canvas":canvas,"marks":vec![&long; MAX_POINTS / 2048]}))
		.unwrap();
	let line = json!({"op":"add","canvas":canvas,"mark":{"kind":"line","points":[[0,0],[4,4]]}});
	assert!(f.apply(line.clone()).is_err());
	assert_eq!(f.apply(json!({"op":"list"})).unwrap().canvases[0].mark_ids, full.ids);
	f.apply(json!({"op":"erase","canvas":canvas,"ids":[full.ids[0]]}))
		.unwrap();
	f.apply(line).unwrap();
}

#[test]
fn stroke_width_zero_leaves_a_closed_shape_filled_without_an_outline() {
	let mut f = Fixture::new();
	let canvas = f.create();
	for mark in [
		json!({"kind":"circle","center":[8,8],"radius":6,"color":[255,0,0,255],"fillColor":[0,0,255,255],"strokeWidth":0}),
		json!({"kind":"rect","x":2,"y":2,"width":12,"height":12,"color":[255,0,0,255],"fillColor":[0,0,255,128],"strokeWidth":0}),
	] {
		f.apply(json!({"op":"add","canvas":canvas,"mark":mark}))
			.unwrap();
	}
	let image = f.rgba(canvas, false);
	assert_eq!(image.get_pixel(8, 8).0[..3], [0, 0, 255]);
	assert!(image.pixels().all(|p| p.0[0] == 0), "no outline ink");
	for mark in [
		json!({"kind":"circle","center":[8,8],"radius":6,"strokeWidth":0}),
		json!({"kind":"line","points":[[0,0],[4,4]],"strokeWidth":0}),
	] {
		assert!(
			f.apply(json!({"op":"add","canvas":canvas,"mark":mark}))
				.is_err()
		);
	}
}

#[test]
fn a_long_polyline_renders_with_its_endpoint_intact() {
	let mut f = Fixture::new();
	let canvas = f.create();
	let points: Vec<_> = (0..585).map(|i| [2. + 12. * i as f32 / 584., 7.]).collect();
	f.apply(json!({"op":"add","canvas":canvas,"mark":{
		"kind":"polyline","points":points,"color":[255,0,0,255],"strokeWidth":2
	}}))
	.unwrap();
	assert_eq!(f.rgba(canvas, false).get_pixel(13, 7).0, [255, 0, 0, 255]);
}

#[test]
fn invalid_or_oversized_geometry_cannot_replace_pending_mark() {
	let mut f = Fixture::new();
	let id = f.create();
	f.apply(json!({"op":"preview","canvas":id,"mark":{"kind":"line","points":[[1,2],[9,2]]}}))
		.unwrap();
	let before = f.rgba(id, true);
	for mark in [
		json!({"kind":"arc","center":[2,3],"radius":2,"start":0,"sweep":361}),
		json!({"kind":"fill","x":0,"y":0,"width":-1,"height":3}),
		json!({"kind":"polyline","points":vec![[0,0];2049]}),
		json!({"kind":"circle","center":[32768,0],"radius":2}),
	] {
		assert!(
			f.apply(json!({"op":"preview","canvas":id,"mark":mark}))
				.is_err()
		);
	}
	assert_eq!(f.rgba(id, true), before);
	assert!(
		f.store
			.apply(&f.target, "generation-2", (8000, 8000), &Command(Operation::Create))
			.is_err()
	);
}

#[test]
fn canvas_errors_name_the_recovery_and_tell_bad_marks_from_stale_scenes() {
	let mut f = Fixture::new();
	let canvas = f.create();
	let bad = json!({"kind":"circle","center":[0,0],"radius":-1});
	let error = f
		.apply(json!({"op":"add","canvas":canvas,"mark":&bad}))
		.err()
		.expect("invalid mark");
	assert_eq!(error.code, ErrorCode::InvalidCoordinateFrame);
	assert!(
		error
			.message
			.starts_with("invalid mark (the canvas is unchanged): "),
		"{}",
		error.message
	);
	let error = f
		.apply(json!({"op":"addMany","canvas":canvas,"marks":[&bad]}))
		.err()
		.expect("invalid mark");
	assert!(error.message.starts_with("invalid marks[0] "), "{}", error.message);
	f.apply(json!({"op":"drop","canvas":canvas})).unwrap();
	for error in [
		f.apply(json!({"op":"clear","canvas":canvas}))
			.err()
			.expect("dropped canvas"),
		f.store
			.render_rgba(&f.target, "generation-2", f.size, canvas, false)
			.unwrap_err(),
	] {
		assert_eq!(error.code, ErrorCode::StaleRef);
		assert!(error.message.contains("`win.canvases(id)`"), "{}", error.message);
	}
}
