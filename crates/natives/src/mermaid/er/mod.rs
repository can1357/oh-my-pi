//! Entity-relationship diagram parser and terminal renderer.

mod layout;
pub mod parser;
mod route;

use crate::mermaid::{
	ansi::{CharRole, ColorMode, Theme},
	canvas::{Canvas, Cell, RoleCanvas, to_cells},
	flowchart::{
		AsciiConfig,
		draw::{multi_box_size, set_cell, stamp_multi_box},
	},
	text::split_lines,
};

/// Parsed entity-relationship diagram.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ErDiagram {
	/// Entities in first-declaration order.
	pub entities:      Vec<ErEntity>,
	/// Relationships in source order.
	pub relationships: Vec<ErRelationship>,
}

/// Entity declaration and its attributes.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ErEntity {
	/// Mermaid identifier.
	pub id:         String,
	/// Display label; currently the identifier.
	pub label:      String,
	/// Declared database attributes.
	pub attributes: Vec<ErAttribute>,
}

/// Database attribute shown in an entity box.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ErAttribute {
	/// Mermaid data type.
	pub r#type:  String,
	/// Attribute name.
	pub name:    String,
	/// Primary, foreign, and unique constraints in source order.
	pub keys:    Vec<ErKey>,
	/// Optional normalized attribute comment.
	pub comment: Option<String>,
}

/// Key constraint attached to an entity attribute.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ErKey {
	/// Primary key (`PK`).
	Primary,
	/// Foreign key (`FK`).
	Foreign,
	/// Unique key (`UK`).
	Unique,
}

impl ErKey {
	fn parse(text: &str) -> Option<Self> {
		match text.to_ascii_uppercase().as_str() {
			"PK" => Some(Self::Primary),
			"FK" => Some(Self::Foreign),
			"UK" => Some(Self::Unique),
			_ => None,
		}
	}

	const fn abbreviation(self) -> &'static str {
		match self {
			Self::Primary => "PK",
			Self::Foreign => "FK",
			Self::Unique => "UK",
		}
	}
}

/// Crow's-foot cardinality at one end of a relationship.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Cardinality {
	/// Exactly one (`||`).
	One,
	/// Zero or one (`o|` or `|o`).
	ZeroOne,
	/// One or more (`}|` or `|{`).
	Many,
	/// Zero or more (`o{` or `{o`).
	ZeroMany,
}

/// Relationship between two entities.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ErRelationship {
	/// Entity at the source end.
	pub entity1:      String,
	/// Entity at the target end.
	pub entity2:      String,
	/// Cardinality at `entity1`.
	pub cardinality1: Cardinality,
	/// Cardinality at `entity2`.
	pub cardinality2: Cardinality,
	/// Normalized relationship label.
	pub label:        String,
	/// Solid identifying relationship rather than dashed non-identifying.
	pub identifying:  bool,
}

/// Return no art if the diagram exceeds the layout budget or cannot be routed.
pub fn render(text: &str, config: &AsciiConfig, mode: ColorMode, theme: &Theme) -> Option<String> {
	if text.len() > 64 * 1024 {
		return None;
	}
	let mut diagram = parser::parse_er_diagram(text);
	if diagram.entities.is_empty() {
		return Some(String::new());
	}
	if diagram.entities.len() + diagram.relationships.len() > 128 {
		return None;
	}
	// A blank label needs one connecting cell, even after multiline <br>
	// expansion.
	for relationship in &mut diagram.relationships {
		if relationship.label.trim().is_empty() {
			relationship.label.clear();
		}
	}
	render_components(&diagram, config.use_ascii, mode, theme)
}

fn render_components(
	diagram: &ErDiagram,
	ascii: bool,
	mode: ColorMode,
	theme: &Theme,
) -> Option<String> {
	let components = connected_components(diagram);
	if components.len() == 1 {
		return render_component(diagram, ascii, mode, theme);
	}
	let mut art = Vec::new();
	for members in components {
		let part = ErDiagram {
			entities:      diagram
				.entities
				.iter()
				.enumerate()
				.filter(|(i, _)| members[*i])
				.map(|(_, e)| e.clone())
				.collect(),
			relationships: diagram
				.relationships
				.iter()
				.filter(|r| entity_index(diagram, &r.entity1).is_some_and(|i| members[i]))
				.cloned()
				.collect(),
		};
		art.push(render_component(&part, ascii, mode, theme)?);
	}
	Some(art.join("\n\n"))
}

fn render_component(
	diagram: &ErDiagram,
	ascii: bool,
	mode: ColorMode,
	theme: &Theme,
) -> Option<String> {
	if diagram.relationships.is_empty()
		|| (diagram.entities.len() == 2 && diagram.relationships.len() == 1)
	{
		return render_row(diagram, ascii, mode, theme);
	}
	let root = (diagram.entities.len() + diagram.relationships.len()).isqrt();
	let (layout, routes) = (root.max(2)..=root + 1)
		.filter_map(|columns| {
			let layout = layout::plan(diagram, columns)?;
			let routes = route::route(&layout)?;
			Some((layout, routes))
		})
		.min_by_key(|(layout, routes)| {
			(routes.crossings, routes.bends, routes.lines.len(), layout.size.0)
		})?;
	// The outer routing lanes are scratch space, not diagram padding.
	let mut left = layout.size.0;
	let mut top = layout.size.1;
	let mut right = 0;
	let mut bottom = 0;
	for ((x, y), (w, h)) in layout
		.nodes
		.iter()
		.map(|node| (node.origin, node.size))
		.chain(routes.lines.iter().map(|&(point, ..)| (point, (1, 1))))
	{
		left = left.min(x);
		top = top.min(y);
		right = right.max(x + w);
		bottom = bottom.max(y + h);
	}
	let (width, height) = (right - left, bottom - top);
	let mut canvas = Canvas::new(width, height);
	let mut roles = RoleCanvas::new(width, height);
	let n = diagram.entities.len();
	for (i, node) in layout.nodes.iter().enumerate() {
		let (x, y) = (node.origin.0 - left, node.origin.1 - top);
		if i < n {
			stamp_multi_box(&mut canvas, &mut roles, &node.sections, x, y, ascii);
		} else {
			for (row, line) in node.sections[0].iter().enumerate() {
				for (col, cell) in to_cells(line).into_iter().enumerate() {
					set_cell(
						&mut canvas,
						&mut roles,
						x + col as i32,
						y + row as i32,
						cell,
						CharRole::Text,
					);
				}
			}
		}
	}
	for ((x, y), mask, i) in routes.lines {
		let solid = diagram.relationships[i].identifying;
		let ch = match (mask, ascii, solid) {
			(3, true, true) => '-',
			(3, false, true) => '─',
			(3, true, false) => '.',
			(3, false, false) => '╌',
			(12, true, true) => '|',
			(12, false, true) => '│',
			(12, true, false) => ':',
			(12, false, false) => '┊',
			(_, true, _) => '+',
			(5, ..) => '┌',
			(6, ..) => '┐',
			(9, ..) => '└',
			(10, ..) => '┘',
			_ => '┼',
		};
		set_cell(&mut canvas, &mut roles, x - left, y - top, Cell::from(ch), CharRole::Line);
	}
	for (i, r) in diagram.relationships.iter().enumerate() {
		for (port, card) in
			[(layout.links[2 * i][0], r.cardinality1), (layout.links[2 * i + 1][1], r.cardinality2)]
		{
			let (dx, dy) = port.direction;
			let mark = if dx == 0 {
				vertical_marker(card, ascii, dy < 0)
			} else {
				crows_foot(card, ascii, dx < 0)
			};
			let (x, y) = (port.marker.0 - left, port.marker.1 - top);
			draw_marker(
				&mut canvas,
				&mut roles,
				x - if dx > 0 {
					0
				} else {
					mark.chars().count() as i32 - 1
				},
				y,
				mark,
			);
		}
	}
	Some(canvas.render(Some(&roles), mode, theme))
}

// A single entity or pair needs no routing. Leave room for the whole label,
// measured in terminal cells rather than bytes or scalar values.
fn render_row(diagram: &ErDiagram, ascii: bool, mode: ColorMode, theme: &Theme) -> Option<String> {
	let sections: Vec<_> = diagram.entities.iter().map(build_entity_sections).collect();
	let (w, h) = multi_box_size(&sections[0]);
	let (w2, h2) = sections.get(1).map_or((0, 0), |s| multi_box_size(s));
	let rel = diagram.relationships.first();
	let labels: Vec<_> = rel
		.into_iter()
		.flat_map(|r| split_lines(&r.label))
		.map(to_cells)
		.collect();
	let gap = if rel.is_some() {
		labels.iter().map(Vec::len).max().unwrap_or(0).max(6) as i32
	} else {
		0
	};
	let width = w + gap + w2 + 4;
	let y = (h / 2).min(h2.saturating_sub(2));
	let height = (h.max(h2) + 2).max(y + labels.len() as i32 + 2);
	if i64::from(width) * i64::from(height) > 256 * 1024 {
		return None;
	}
	let mut canvas = Canvas::new(width, height);
	let mut roles = RoleCanvas::new(width, height);
	stamp_multi_box(&mut canvas, &mut roles, &sections[0], 0, 0, ascii);
	if let Some(r) = rel {
		stamp_multi_box(&mut canvas, &mut roles, &sections[1], w + gap, 0, ascii);
		let (left, right) = if diagram.entities[0].id == r.entity1 {
			(r.cardinality1, r.cardinality2)
		} else {
			(r.cardinality2, r.cardinality1)
		};
		let line = match (ascii, r.identifying) {
			(true, true) => '-',
			(true, false) => '.',
			(false, true) => '─',
			(false, false) => '╌',
		};
		for x in w..w + gap {
			set_cell(&mut canvas, &mut roles, x, y, Cell::from(line), CharRole::Line);
		}
		draw_marker(&mut canvas, &mut roles, w, y, crows_foot(left, ascii, false));
		let marker = crows_foot(right, ascii, true);
		draw_marker(&mut canvas, &mut roles, w + gap - marker.chars().count() as i32, y, marker);
		for (row, cells) in labels.into_iter().enumerate() {
			let start = w + ((gap - 1) / 2 - cells.len() as i32 / 2).max(0);
			for (col, cell) in cells.into_iter().enumerate() {
				set_cell(
					&mut canvas,
					&mut roles,
					start + col as i32,
					y + 1 + row as i32,
					cell,
					CharRole::Text,
				);
			}
		}
	}
	Some(canvas.render(Some(&roles), mode, theme))
}

fn format_attribute(attribute: &ErAttribute) -> String {
	let keys = if attribute.keys.is_empty() {
		"   ".to_owned()
	} else {
		let mut text = attribute
			.keys
			.iter()
			.map(|key| key.abbreviation())
			.collect::<Vec<_>>()
			.join(",");
		text.push(' ');
		text
	};
	format!("{keys}{} {}", attribute.r#type, attribute.name)
}

fn build_entity_sections(entity: &ErEntity) -> Vec<Vec<String>> {
	let header = split_lines(&entity.label).map(str::to_owned).collect();
	let attributes: Vec<String> = entity.attributes.iter().map(format_attribute).collect();
	if attributes.is_empty() {
		vec![header]
	} else {
		vec![header, attributes]
	}
}

// A one-marker must be transverse to the route, not indistinguishable from it.
const fn vertical_marker(card: Cardinality, ascii: bool, above: bool) -> &'static str {
	match (card, ascii, above) {
		(Cardinality::One, true, _) => "-",
		(Cardinality::One, false, _) => "─",
		(Cardinality::ZeroOne, true, _) => "o-",
		(Cardinality::ZeroOne, false, _) => "○─",
		(Cardinality::Many, true, true) => "^",
		(Cardinality::Many, true, false) => "v",
		(Cardinality::Many, false, true) => "╧",
		(Cardinality::Many, false, false) => "╤",
		(Cardinality::ZeroMany, true, true) => "o^",
		(Cardinality::ZeroMany, true, false) => "ov",
		(Cardinality::ZeroMany, false, true) => "○╧",
		(Cardinality::ZeroMany, false, false) => "○╤",
	}
}

const fn crows_foot(cardinality: Cardinality, use_ascii: bool, is_right: bool) -> &'static str {
	match (use_ascii, cardinality, is_right) {
		(true, Cardinality::One, _) => "|",
		(true, Cardinality::ZeroOne, false) => "|o",
		(true, Cardinality::ZeroOne, true) => "o|",
		(true, Cardinality::Many, true) => "<",
		(true, Cardinality::Many, false) => ">",
		(true, Cardinality::ZeroMany, true) => "o<",
		(true, Cardinality::ZeroMany, false) => ">o",
		(false, Cardinality::One, _) => "│",
		(false, Cardinality::ZeroOne, false) => "│○",
		(false, Cardinality::ZeroOne, true) => "○│",
		(false, Cardinality::Many, true) => "╟",
		(false, Cardinality::Many, false) => "╢",
		(false, Cardinality::ZeroMany, true) => "○╟",
		(false, Cardinality::ZeroMany, false) => "╢○",
	}
}

fn connected_components(diagram: &ErDiagram) -> Vec<Vec<bool>> {
	let entity_count = diagram.entities.len();
	let mut neighbors = vec![Vec::new(); entity_count];
	for relationship in &diagram.relationships {
		let Some(first) = entity_index(diagram, &relationship.entity1) else {
			continue;
		};
		let Some(second) = entity_index(diagram, &relationship.entity2) else {
			continue;
		};
		if !neighbors[first].contains(&second) {
			neighbors[first].push(second);
		}
		if !neighbors[second].contains(&first) {
			neighbors[second].push(first);
		}
	}

	let mut visited = vec![false; entity_count];
	let mut components = Vec::new();
	for start in 0..entity_count {
		if visited[start] {
			continue;
		}
		let mut component = vec![false; entity_count];
		let mut stack = vec![start];
		while let Some(entity) = stack.pop() {
			if visited[entity] {
				continue;
			}
			visited[entity] = true;
			component[entity] = true;
			for &neighbor in &neighbors[entity] {
				if !visited[neighbor] {
					stack.push(neighbor);
				}
			}
		}
		components.push(component);
	}
	components
}

fn entity_index(diagram: &ErDiagram, id: &str) -> Option<usize> {
	diagram.entities.iter().position(|entity| entity.id == id)
}

fn draw_marker(canvas: &mut Canvas, roles: &mut RoleCanvas, start_x: i32, y: i32, marker: &str) {
	for (offset, character) in marker.chars().enumerate() {
		set_cell(canvas, roles, start_x + offset as i32, y, Cell::from(character), CharRole::Arrow);
	}
}
