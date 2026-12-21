/**
 * Cards as 3D objects in a terminal, for the swipe deck's terminal look: a card is a rounded rectangle in
 * space, posed (moved, scaled, rolled, turned, tipped), seen in perspective and rasterized into character
 * cells. A light in front of the cards shades them with an ASCII ramp: faint characters on the face, dense
 * ones on the rim, fewer at an edge a cell only partly covers. The face shows a {@link Face} of cells (text,
 * pictures as coloured characters) sampled through the pose, and the back a crosshatch.
 *
 * Space is measured in cell widths (a row is {@link ASPECT} of them tall); the screen is the plane `z = 0`,
 * the eye in front of the canvas's centre. A card at rest (no turns, at the screen plane) therefore maps its
 * face one cell to one cell and its text reads as typed.
 *
 * @example
 * const canvas = new CardCanvas(60, 20);
 * canvas.draw(face, { x: 30, y: 10, roll: 12, yaw: -20 }, surface);
 * const rows = canvas.rows("truecolor");
 */
import { FG_DEFAULT, fgSgr, type ColorDepth } from "@oh-my-pi/pi-tui/theme/color";
import { type RGB, rgbToHex } from "@oh-my-pi/pi-utils/color";

/** How many cell widths a row is tall. */
export const ASPECT = 2;
/** A card's corner radius, in cell widths. */
const CORNER = 2.4;
/** Ink ramp, faint to dense. */
const RAMP = " .,:;-~=+*#%@";
/** Samples per cell across and down for an edge's coverage. */
const SUB_X = 2;
const SUB_Y = 3;
const SAMPLES = SUB_X * SUB_Y;
/** Light every surface gets, whatever its angle. */
const AMBIENT = 0.3;
/** How far the eye sits in front of the screen, in canvas sizes: the perspective's strength. */
const FOCAL = 2.2;

/**
 * One cell of a card's face. A letter (text) is drawn whole where its centre lands, so a turning card's words
 * break across rows and line up again as it settles, and a blank letter keeps the surface off the text; any
 * other cell (a picture's) is sampled where the face shows. A wide glyph takes two cells: `ch` in the first,
 * `cont` set on the second.
 */
export interface FaceCell {
	readonly ch: string;
	readonly rgb: RGB;
	readonly bold?: boolean;
	readonly letter?: boolean;
	readonly cont?: boolean;
}

/** A card's face: `width` × `height` cells, row-major; an empty cell shows the lit surface. */
export interface Face {
	readonly width: number;
	readonly height: number;
	readonly cells: readonly (FaceCell | undefined)[];
}

/**
 * Where a card is: its centre (in canvas cells across and rows down), how far behind the screen (cell widths),
 * its size, and its turns in degrees.
 */
export interface Pose {
	readonly x: number;
	readonly y: number;
	readonly z?: number;
	readonly scale?: number;
	/** In the screen's plane, clockwise. */
	readonly roll?: number;
	/** About the vertical axis: the right edge comes toward the eye. */
	readonly yaw?: number;
	/** About the horizontal axis: the top edge comes toward the eye. */
	readonly pitch?: number;
}

/** How a card's surface looks. */
export interface Surface {
	/** What every colour fades to out of the light. */
	readonly shade: RGB;
	readonly face: RGB;
	readonly rim: RGB;
	readonly back: RGB;
	/** A dark terminal: light adds ink. On a light one shade does. */
	readonly dark: boolean;
}

type Vec3 = readonly [number, number, number];

/** `a` toward `b` by `t`, per channel. */
export function mixRgb(a: RGB, b: RGB, t: number): RGB {
	return { r: a.r + (b.r - a.r) * t, g: a.g + (b.g - a.g) * t, b: a.b + (b.b - a.b) * t };
}

/** A 4×4 ordered-dither matrix, scaled to thresholds in `0..1`. */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(level => (level + 0.5) / 16);

/**
 * The ramp's character for `ink` (0 none, 1 densest). With a cell's place (`x`, `y`) an ink between two steps
 * of the ramp dithers between them, so a smooth light reads as a gradient instead of bands.
 */
export function inkChar(ink: number, x?: number, y?: number): string {
	const level = Math.max(0, Math.min(1, ink)) * (RAMP.length - 1);
	if (x === undefined || y === undefined) return RAMP[Math.round(level)]!;
	const step = Math.floor(level);
	const up = level - step > BAYER[(y & 3) * 4 + (x & 3)]! ? 1 : 0;
	return RAMP[Math.min(RAMP.length - 1, step + up)]!;
}

/** A card's face, across, down and out (toward the eye) as unit vectors once posed. */
function axes(pose: Pose): { u: Vec3; v: Vec3; n: Vec3 } {
	const rad = Math.PI / 180;
	const [sp, cp] = [Math.sin((pose.pitch ?? 0) * rad), Math.cos((pose.pitch ?? 0) * rad)];
	const [sy, cy] = [Math.sin((pose.yaw ?? 0) * rad), Math.cos((pose.yaw ?? 0) * rad)];
	const [sr, cr] = [Math.sin((pose.roll ?? 0) * rad), Math.cos((pose.roll ?? 0) * rad)];
	// Tip about x, then turn about y, then roll about z (y points down the screen, z into it).
	const turn = ([x, y, z]: Vec3): Vec3 => {
		const y1 = y * cp - z * sp;
		const z1 = y * sp + z * cp;
		const x2 = x * cy + z1 * sy;
		const z2 = -x * sy + z1 * cy;
		return [x2 * cr - y1 * sr, x2 * sr + y1 * cr, z2];
	};
	return { u: turn([1, 0, 0]), v: turn([0, 1, 0]), n: turn([0, 0, -1]) };
}

/** Whether (`u`, `v`) lies in the rounded rectangle of half sizes `a` × `b` and corner radius `r`. */
function inside(u: number, v: number, a: number, b: number, r: number): boolean {
	const qx = Math.abs(u) - (a - r);
	const qy = Math.abs(v) - (b - r);
	if (qx <= 0 || qy <= 0) return qx <= r && qy <= r;
	return qx * qx + qy * qy <= r * r;
}

/** A drawn cell. A wide glyph's lead is `wide`; the cell after it is `cont` when it shows the glyph's rest. */
interface Cell {
	readonly ch: string;
	readonly rgb: RGB;
	readonly bold: boolean;
	readonly wide?: boolean;
	readonly cont?: boolean;
}

/** A grid of character cells the cards draw into, back to front. */
export class CardCanvas {
	readonly width: number;
	readonly height: number;
	readonly #cells: (Cell | undefined)[];
	readonly #eye: Vec3;
	readonly #light: Vec3;

	constructor(width: number, height: number) {
		this.width = width;
		this.height = height;
		this.#cells = Array.from<Cell | undefined>({ length: width * height });
		const across = width;
		const down = height * ASPECT;
		this.#eye = [across / 2, down / 2, -FOCAL * Math.max(across, down)];
		// Up and to the left, close in front of the screen: a flat face catches it unevenly, brightest top left.
		this.#light = [across * 0.3, down * 0.1, -0.45 * Math.max(across, down)];
	}

	/** Paint a card showing `face`, posed at `pose`, over what is drawn. */
	draw(face: Face, pose: Pose, surface: Surface): void {
		const scale = pose.scale ?? 1;
		const a = (face.width * scale) / 2;
		const b = (face.height * ASPECT * scale) / 2;
		const r = Math.min(CORNER * scale, a, b);
		const { u, v, n } = axes(pose);
		const [ux, uy, uz] = u;
		const [vx, vy, vz] = v;
		const [nx, ny, nz] = n;
		const [ox, oy, oz] = [pose.x, pose.y * ASPECT, pose.z ?? 0];
		const [ex, ey, ez] = this.#eye;
		const [lx, ly, lz] = this.#light;
		const reach = (ox - ex) * nx + (oy - ey) * ny + (oz - ez) * nz;
		// Where the last ray `locate` cast met the card: the point, its face cell coordinates, and its side.
		let hx = 0;
		let hy = 0;
		let hz = 0;
		let hi = 0;
		let hj = 0;
		let front = true;
		const locate = (sx: number, sy: number): boolean => {
			const rx = sx - ex;
			const ry = sy - ey;
			const rz = -ez;
			const facing = rx * nx + ry * ny + rz * nz;
			if (Math.abs(facing) < 1e-9) return false;
			const t = reach / facing;
			if (t <= 0) return false;
			const px = ex + t * rx - ox;
			const py = ey + t * ry - oy;
			const pz = ez + t * rz - oz;
			const du = px * ux + py * uy + pz * uz;
			const dv = px * vx + py * vy + pz * vz;
			if (!inside(du, dv, a, b, r)) return false;
			hx = px + ox;
			hy = py + oy;
			hz = pz + oz;
			hi = (du + a) / scale;
			hj = (dv + b) / (scale * ASPECT);
			front = facing < 0;
			return true;
		};
		const box = this.#bounds([ox, oy, oz], u, v, a, b);
		// The light on the point last given to `shine`, and `rgb` in it: faded toward the shade, never below `floor`.
		let light = 0;
		const shine = (px: number, py: number, pz: number, sign: number): void => {
			const tx = lx - px;
			const ty = ly - py;
			const tz = lz - pz;
			const toward = (sign * (nx * tx + ny * ty + nz * tz)) / (Math.hypot(tx, ty, tz) || 1);
			light = AMBIENT + (1 - AMBIENT) * Math.max(0, toward);
		};
		const lit = (rgb: RGB, floor: number): RGB => mixRgb(surface.shade, rgb, floor + (1 - floor) * light);
		// The surface, sampled cell by cell: rim, fill, back, pictures, the clearing under letters.
		for (let y = box.top; y < box.bottom; y++) {
			for (let x = box.left; x < box.right; x++) {
				let covered = 0;
				// The first sample on the card, for an edge its centre misses.
				let firstX = -1;
				let firstY = 0;
				for (let sy = 0; sy < SUB_Y; sy++) {
					for (let sx = 0; sx < SUB_X; sx++) {
						const px = x + (sx + 0.5) / SUB_X;
						const py = (y + (sy + 0.5) / SUB_Y) * ASPECT;
						if (!locate(px, py)) continue;
						if (covered++ === 0) {
							firstX = px;
							firstY = py;
						}
					}
				}
				if (covered === 0) continue;
				if (!locate(x + 0.5, (y + 0.5) * ASPECT)) locate(firstX, firstY);
				shine(hx, hy, hz, front ? 1 : -1);
				const tone = surface.dark ? light : 1 - light;
				const i = Math.min(face.width - 1, Math.max(0, Math.floor(hi)));
				const j = Math.min(face.height - 1, Math.max(0, Math.floor(hj)));
				const rim = i === 0 || j === 0 || i === face.width - 1 || j === face.height - 1;
				const glyph = face.cells[j * face.width + i];
				let cell: Cell;
				if (covered < SAMPLES || rim) {
					const ink = (0.45 + 0.45 * tone) * (covered / SAMPLES);
					cell = { ch: inkChar(ink, x, y), rgb: lit(surface.rim, 0.45), bold: false };
				} else if (!front) {
					cell = { ch: (i + j) % 2 === 0 ? "/" : "\\", rgb: lit(surface.back, 0.35), bold: false };
				} else if (!glyph) {
					cell = { ch: inkChar(0.12 * tone ** 2, x, y), rgb: lit(surface.face, 0.3), bold: false };
				} else {
					cell = { ch: glyph.letter ? " " : glyph.ch, rgb: lit(glyph.rgb, 0.7), bold: false };
				}
				this.#cells[y * this.width + x] = cell;
			}
		}
		// The letters, each drawn whole in the cell its centre projects to (the next free one beside it when
		// another letter got there first, so a turn never loses one); none on the back.
		if (reach >= 0) return;
		const taken = new Uint8Array(this.width * this.height);
		for (let j = 0; j < face.height; j++) {
			for (let i = 0; i < face.width; i++) {
				const glyph = face.cells[j * face.width + i];
				if (!glyph?.letter || glyph.cont || glyph.ch === " ") continue;
				const du = (i + 0.5) * scale - a;
				const dv = (j + 0.5) * ASPECT * scale - b;
				const px = ox + du * ux + dv * vx;
				const py = oy + du * uy + dv * vy;
				const pz = oz + du * uz + dv * vz;
				const depth = pz - ez;
				if (depth <= 0) continue;
				const t = -ez / depth;
				const y = Math.floor((ey + (py - ey) * t) / ASPECT);
				const wide = face.cells[j * face.width + i + 1]?.cont === true;
				const x = this.#free(taken, Math.floor(ex + (px - ex) * t), y, wide ? 2 : 1);
				if (x === undefined) continue;
				taken.fill(1, y * this.width + x, y * this.width + x + (wide ? 2 : 1));
				shine(px, py, pz, 1);
				const rgb = lit(glyph.rgb, 0.7);
				this.#cells[y * this.width + x] = { ch: glyph.ch, rgb, bold: glyph.bold === true, wide };
				if (wide && x + 1 < this.width)
					this.#cells[y * this.width + x + 1] = { ch: "", rgb, bold: false, cont: true };
			}
		}
	}

	/**
	 * Where a letter `span` cells wide goes on row `y` near column `x`: there, else the next free place to its
	 * right, then left; undefined off the canvas or with no room.
	 */
	#free(taken: Uint8Array, x: number, y: number, span: number): number | undefined {
		if (y < 0 || y >= this.height) return undefined;
		for (const at of [x, x + 1, x - 1, x + 2]) {
			if (at < 0 || at + span > this.width) continue;
			let clear = true;
			for (let k = 0; k < span; k++) if (taken[y * this.width + at + k]) clear = false;
			if (clear) return at;
		}
		return undefined;
	}

	/** The cells a card can cover: its corners projected, a cell of margin around, clipped to the canvas. */
	#bounds(origin: Vec3, u: Vec3, v: Vec3, a: number, b: number) {
		const eye = this.#eye;
		let [left, right, top, bottom] = [Infinity, -Infinity, Infinity, -Infinity];
		for (const [su, sv] of [
			[-a, -b],
			[a, -b],
			[a, b],
			[-a, b],
		] as const) {
			const corner: Vec3 = [
				origin[0] + su * u[0] + sv * v[0],
				origin[1] + su * u[1] + sv * v[1],
				origin[2] + su * u[2] + sv * v[2],
			];
			const depth = corner[2] - eye[2];
			// A corner at or behind the eye: anything on the canvas may show the card.
			if (depth <= 0) return { left: 0, right: this.width, top: 0, bottom: this.height };
			const t = -eye[2] / depth;
			const x = eye[0] + (corner[0] - eye[0]) * t;
			const y = (eye[1] + (corner[1] - eye[1]) * t) / ASPECT;
			[left, right, top, bottom] = [Math.min(left, x), Math.max(right, x), Math.min(top, y), Math.max(bottom, y)];
		}
		return {
			left: Math.max(0, Math.floor(left) - 1),
			right: Math.min(this.width, Math.ceil(right) + 1),
			top: Math.max(0, Math.floor(top) - 1),
			bottom: Math.min(this.height, Math.ceil(bottom) + 1),
		};
	}

	/** The canvas as styled rows at `depth`; cells no card covers are blank. */
	rows(depth: ColorDepth): string[] {
		const out: string[] = [];
		for (let y = 0; y < this.height; y++) {
			let row = "";
			let color = "";
			let bold = false;
			for (let x = 0; x < this.width; x++) {
				const cell = this.#cells[y * this.width + x];
				if (!cell) {
					row += " ";
					continue;
				}
				const before = x > 0 ? this.#cells[y * this.width + x - 1] : undefined;
				// A wide glyph's rest: nothing to write after its glyph, a blank when the glyph did not show.
				if (cell.cont) {
					if (!before?.wide) row += " ";
					continue;
				}
				const next = x + 1 < this.width ? this.#cells[y * this.width + x + 1] : undefined;
				const ch = cell.wide && !next?.cont ? " " : cell.ch;
				if (cell.bold !== bold) {
					row += cell.bold ? "\x1b[1m" : "\x1b[22m";
					bold = cell.bold;
				}
				const sgr = rgbSgr(cell.rgb, depth);
				if (sgr !== color) {
					row += sgr;
					color = sgr;
				}
				row += ch;
			}
			if (bold) row += "\x1b[22m";
			if (color) row += FG_DEFAULT;
			out.push(row);
		}
		return out;
	}
}

/** Foreground SGR of `rgb` at `depth`. */
function rgbSgr(rgb: RGB, depth: ColorDepth): string {
	const r = Math.round(rgb.r);
	const g = Math.round(rgb.g);
	const b = Math.round(rgb.b);
	return depth === "truecolor" ? `\x1b[38;2;${r};${g};${b}m` : fgSgr(rgbToHex({ r, g, b }), depth);
}
