/**
 * One recognized drag. Marks stay where the input put them, even through turns, pauses and the drop.
 *
 * {@link Trail} ports the comet of `crates/natives/src/desktop/cursor/drag.rs` for a contact that jumps straight to
 * each input, in the same order of operations so it lays the same marks (only `pow` may differ in its last bit);
 * `test/fixtures/cursor-trail.generated.json` checks it against the native one. The constants, colors and Grip's rim
 * come from the native art export.
 */
import type { OverlayAppearance } from "../messages";
import {
	ART,
	GRIP_HEIGHT,
	GRIP_WIDTH,
	grain,
	HIGHLIGHT,
	INK,
	paintGrip,
	paletteOf,
	type Ramps,
	rampsOf,
	step,
} from "./art";
import { el, skipMotion } from "./dom";
import type { Point } from "./motion";

/** Path corners kept; a denser path loses its far end first. */
const CORNERS = 64;
/** Room for drift, the arms of a spark and its ink edge. */
const RADIUS = ART.reach + 10;

/** A corner of the path: where the contact was, the distance travelled there, when it arrived and when it left. */
interface Corner extends Point {
	s: number;
	arrived: number;
	left: number;
}

/** A mark before it is painted: page pixel, color and opacity. */
export interface Lit extends Point {
	css: string;
	alpha: number;
}

/** Each spark keeps its color, direction and lifetime as it ages. */
function hash(k: number, channel: number): number {
	let h = Math.imul(k ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(channel + 0x165667b1, 0xc2b2ae35);
	h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
	return ((h ^ (h >>> 12)) >>> 0) / 4294967296;
}

/** A correctly rounded square root, as the native trail measures. */
function length(dx: number, dy: number): number {
	return Math.sqrt(dx * dx + dy * dy);
}

/** The comet's path and the marks it shows at a given time. */
export class Trail {
	readonly #path: Corner[];
	readonly #ramps: Ramps;
	/** The marks of the frame being painted, the first {@link count} of them. A frame reuses the entries of the last. */
	readonly lit: Lit[] = [];
	count = 0;

	constructor(from: Point, now: number, palette: number) {
		this.#path = [{ x: from.x, y: from.y, s: 0, arrived: now, left: now }];
		this.#ramps = rampsOf(palette);
	}

	/** The contact left `from` for `to` at `now`. Runs under half a pixel accumulate from the last corner. */
	travel(from: Point, to: Point, now: number): void {
		const last = this.#path.at(-1)!;
		const gap = length(from.x - last.x, from.y - last.y);
		const start = gap < 0.5 ? last : from;
		const run = length(to.x - start.x, to.y - start.y);
		if (run < 0.5) return;
		last.left = now;
		let s = last.s;
		if (gap >= 0.5) {
			s += gap;
			this.#push({ x: from.x, y: from.y, s, arrived: now, left: now });
		}
		this.#push({ x: to.x, y: to.y, s: s + run, arrived: now, left: now });
	}

	#push(corner: Corner): void {
		if (this.#path.length === CORNERS) this.#path.shift();
		this.#path.push(corner);
	}

	/** When the newest corner arrived: the trail is spent {@link ART.lifeMs} after it. */
	get moved(): number {
		return this.#path.at(-1)!.arrived;
	}

	/** Drop corners whose whole segment lies past the trail's reach or life. */
	prune(now: number): void {
		const head = this.#path.at(-1)!.s;
		while (this.#path.length > 1) {
			const next = this.#path[1]!;
			if (next.arrived > now || (now - next.arrived <= ART.lifeMs && head - next.s <= ART.reach)) break;
			this.#path.shift();
		}
	}

	/** Lay the marks at `now` for a contact at `at`: the wake's sparks, then the ribbon. */
	mark(at: Point, now: number): void {
		this.count = 0;
		this.#wake(at, now);
		this.#ribbon(at, now);
	}

	#light(x: number, y: number, css: string, alpha: number): void {
		const mark = this.lit[this.count++];
		if (!mark) this.lit.push({ x, y, css, alpha });
		else {
			mark.x = x;
			mark.y = y;
			mark.css = css;
			mark.alpha = alpha;
		}
	}

	/**
	 * Stations every `pitch` pixels from the newest corner back to the reach: number `k`, how far back (0 at the
	 * contact, 1 at the reach), the point, the direction of its segment and its age. `visit` returns false to stop.
	 */
	#walk(
		at: Point,
		now: number,
		pitch: number,
		visit: (k: number, far: number, x: number, y: number, tx: number, ty: number, age: number) => boolean,
	): void {
		const path = this.#path;
		const head = path.at(-1)!.s;
		for (let i = path.length - 1; i > 0; i--) {
			const newer = path[i]!;
			const older = path[i - 1]!;
			const run = newer.s - older.s;
			const dx = newer.x - older.x;
			const dy = newer.y - older.y;
			const chord = length(dx, dy);
			if (run <= 0 || chord === 0) continue;
			const tx = dx / chord;
			const ty = dy / chord;
			const arrived = now - newer.arrived;
			const left = now - older.left;
			const first = Math.floor(older.s / pitch) + 1;
			for (let k = Math.floor(newer.s / pitch); k >= first; k--) {
				const back = head - k * pitch;
				if (back > ART.reach) return;
				const u = (k * pitch - older.s) / run;
				const x = older.x + dx * u;
				const y = older.y + dy * u;
				const far = Math.max(back, length(x - at.x, y - at.y)) / ART.reach;
				const age = left + (arrived - left) * u;
				if (!visit(k, far, x, y, tx, ty, age)) return;
			}
		}
	}

	/** Sparks shed on the path. Each drifts off the line as it ages and goes out on its own clock. */
	#wake(at: Point, now: number): void {
		const { hot, deep } = this.#ramps;
		this.#walk(at, now, 2 * ART.pitch, (k, far, sx, sy, tx, ty, age) => {
			const left = 1 - far - age / (ART.lifeMs * (0.5 * hash(k, 1) + 0.5));
			if (left <= 0 || left > 1 - 0.22 || hash(k, 2) > 0.4 + left) return true;
			const side = 2 * hash(k, 3) - 1;
			const drift = side * (5 * Math.abs(side) + 1) * (1.25 - 0.45 * left);
			const x = Math.floor(sx - ty * drift + 0.5);
			const y = Math.floor(sy + tx * drift + 0.5);
			const tint = hash(k, 4);
			const color =
				tint < 0.25 ? HIGHLIGHT : (tint < 0.65 ? hot : deep)[step(hash(k, 5))]!;
			const alpha = Math.min(1, 0.35 + left);
			this.#light(x, y, color, alpha);
			if (hash(k, 6) > 0.86 && left > 0.5) {
				this.#light(x - 1, y, color, alpha);
				this.#light(x + 1, y, color, alpha);
				this.#light(x, y - 1, color, alpha);
				this.#light(x, y + 1, color, alpha);
			}
			return true;
		});
	}

	/** A solid ribbon at the contact thins to ordered grain over the first half of the trail. */
	#ribbon(at: Point, now: number): void {
		const { cool } = this.#ramps;
		this.#walk(at, now, ART.pitch, (_, far, sx, sy, tx, ty, age) => {
			const left = 1 - (far + age / ART.lifeMs) / 0.5;
			if (left <= 0) return false;
			const steep = Math.abs(ty) > Math.abs(tx);
			const x = Math.floor(sx + 0.5);
			const y = Math.floor(sy + 0.5);
			const color = cool[step(1 - left)]!;
			const body = 1.12 * left ** 1.2;
			for (let v = -2; v <= 2; v++) {
				const px = steep ? x + v : x;
				const py = steep ? y : y + v;
				if (grain(px, py) < body * (1 - Math.abs(v) / 3.3)) this.#light(px, py, color, 1);
			}
			return true;
		});
	}
}

export class Drag {
	readonly #ramps: Ramps;
	readonly #trail: Trail;
	#grip: CanvasRenderingContext2D | null;
	readonly #since: number;
	#comet: CanvasRenderingContext2D | null = null;
	#head: Point;
	#released = Infinity;
	#frame: number | undefined;
	#closed = false;

	constructor(layer: HTMLElement, from: Point, now: number, appearance: OverlayAppearance) {
		const palette = paletteOf(appearance);
		this.#head = from;
		this.#since = now;
		this.#ramps = rampsOf(palette);
		this.#trail = new Trail(from, now, palette);
		const grip = el("canvas", "grip");
		grip.width = GRIP_WIDTH;
		grip.height = GRIP_HEIGHT;
		this.#grip = grip.getContext("2d");
		if (!this.#grip) return;
		layer.prepend(grip);
		if (skipMotion()) {
			paintGrip(this.#grip, this.#ramps.mid, 1, 1);
			return;
		}
		const comet = el("canvas", "comet");
		comet.width = comet.height = 2 * RADIUS;
		this.#comet = comet.getContext("2d");
		layer.prepend(comet);
		this.#frame = requestAnimationFrame(this.#draw);
	}

	/** A sparse jump shows only the part still in reach. A stationary report never refreshes existing marks. */
	move(to: Point, now: number): void {
		if (!this.#comet) return;
		this.#trail.travel(this.#head, to, now);
		this.#head = to;
		// The cursor follows fractional input, but the marks are sampled on
		// the page's integer grid. Keep old specks still as the fraction changes.
		const sx = Math.round(to.x) - to.x;
		const sy = Math.round(to.y) - to.y;
		this.#comet.canvas.style.setProperty("transform", sx || sy ? `translate(${sx}px,${sy}px)` : "");
		this.#frame ??= requestAnimationFrame(this.#draw);
	}

	release(): void {
		if (!this.#comet) return this.stop();
		this.#released = performance.now();
		this.#frame ??= requestAnimationFrame(this.#draw);
	}

	stop(): void {
		if (this.#frame !== undefined) cancelAnimationFrame(this.#frame);
		this.#grip?.canvas.remove();
		this.#comet?.canvas.remove();
	}

	readonly #draw = (): void => {
		this.#frame = undefined;
		const now = performance.now();
		const reduced = skipMotion();
		const closed = reduced ? 1 : Math.min(1, (now - this.#since) / ART.gripCloseMs);
		const out = now - this.#released;
		if (this.#grip && (!this.#closed || out >= 0)) {
			if (out >= ART.releaseMs || (reduced && out >= 0)) {
				this.#grip.canvas.remove();
				this.#grip = null;
			} else paintGrip(this.#grip, this.#ramps.mid, closed, (1 - Math.max(0, out) / ART.releaseMs) ** 3);
			this.#closed = closed === 1;
		}
		const live = !reduced && now - this.#trail.moved < ART.lifeMs;
		if (this.#comet) {
			this.#comet.clearRect(0, 0, 2 * RADIUS, 2 * RADIUS);
			if (live) {
				this.#trail.prune(now);
				this.#trail.mark(this.#head, now);
				this.#paint(this.#comet);
			}
		}
		if (reduced || (out >= ART.releaseMs && !live)) {
			this.#comet?.canvas.remove();
			this.#comet = null;
		} else if (!this.#closed || (out >= 0 && out < ART.releaseMs) || live) {
			this.#frame = requestAnimationFrame(this.#draw);
		}
	};

	/** All ink goes under all color, including where the path crosses itself. */
	#paint(ctx: CanvasRenderingContext2D): void {
		const { lit, count } = this.#trail;
		const ox = RADIUS - Math.round(this.#head.x);
		const oy = RADIUS - Math.round(this.#head.y);
		ctx.fillStyle = INK;
		for (let i = 0; i < count; i++) {
			const { x, y, alpha } = lit[i]!;
			ctx.globalAlpha = ART.edge * alpha;
			ctx.fillRect(x + 1 + ox, y + 1 + oy, 1, 1);
		}
		for (let i = 0; i < count; i++) {
			const { x, y, css, alpha } = lit[i]!;
			ctx.fillStyle = css;
			ctx.globalAlpha = alpha;
			ctx.fillRect(x + ox, y + oy, 1, 1);
		}
	}
}
