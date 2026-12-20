/**
 * One recognized drag. Marks stay where the input put them, even through turns, pauses and the drop.
 *
 * Keep the wake and ribbon sampling rules in sync with `crates/natives/src/desktop/cursor/drag.rs`.
 */
import type { OverlayAppearance } from "../messages";
import { el, skipMotion } from "./dom";
import type { Point } from "./motion";
import { dragColors, grain, GRIP_HEIGHT, paintGrip } from "./raster";

const REACH = 128;
const LIFE_MS = 700;
const CLOSE_MS = 70;
const RELEASE_MS = 140;
/** The ribbon has a station every ¾ CSS pixel along the path; every other station can shed a spark. */
const PITCH = 0.75;
/** Room for drift, the arms of a spark and its ink edge. */
const RADIUS = REACH + 10;
/** Opacity of the ink pixel under every mark, below and to its right. */
const EDGE = 0.42;

/** A straight run of the path: where one input took the contact, and in which direction. */
interface Leg extends Point {
	tx: number;
	ty: number;
	/** Distance travelled where the run began and where it ended. */
	from: number;
	to: number;
	/** When the input arrived. */
	at: number;
}

/** A mark before it is painted: page pixel, color, opacity. */
interface Lit extends Point {
	color: string;
	alpha: number;
}

/** Each spark keeps its color, direction and lifetime as it ages. */
function hash(k: number, channel: number): number {
	let h = Math.imul(k ^ 0x9e3779b9, 0x85ebca6b) ^ Math.imul(channel + 0x165667b1, 0xc2b2ae35);
	h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d);
	return ((h ^ (h >>> 12)) >>> 0) / 4294967296;
}

export class Drag {
	readonly #colors;
	#grip: CanvasRenderingContext2D | null;
	readonly #since: number;
	readonly #path: Leg[] = [];
	/** The marks of the frame being painted, the first `#marks` of them. A frame reuses the entries of the last. */
	readonly #lit: Lit[] = [];
	#marks = 0;
	#comet: CanvasRenderingContext2D | null = null;
	#head: Point;
	#distance = 0;
	#released = Infinity;
	#frame: number | undefined;
	#closed = false;

	constructor(layer: HTMLElement, from: Point, now: number, fill: OverlayAppearance["fill"]) {
		this.#head = from;
		this.#since = now;
		this.#colors = dragColors(fill);
		const grip = el("canvas", "grip");
		grip.width = 22;
		grip.height = GRIP_HEIGHT;
		this.#grip = grip.getContext("2d");
		if (!this.#grip) return;
		layer.prepend(grip);
		if (skipMotion()) {
			paintGrip(this.#grip, this.#colors.mid, 1, 1);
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
		const dx = to.x - this.#head.x;
		const dy = to.y - this.#head.y;
		const run = Math.hypot(dx, dy);
		if (!run) return;
		const from = this.#distance;
		this.#head = to;
		// The cursor follows fractional input, but the marks are sampled on
		// the page's integer grid. Keep old specks still as the fraction changes.
		const sx = Math.round(to.x) - to.x;
		const sy = Math.round(to.y) - to.y;
		this.#comet.canvas.style.setProperty("transform", sx || sy ? `translate(${sx}px,${sy}px)` : "");
		this.#distance += run;
		const first = Math.ceil((this.#distance - REACH) / PITCH);
		let expired = 0;
		while (expired < this.#path.length && Math.floor(this.#path[expired].to / PITCH) < first) expired++;
		if (expired) this.#path.splice(0, expired);
		// A run that crosses no station adds nothing to draw, and nothing that keeps the trail alive.
		if (Math.floor(this.#distance / PITCH) > Math.floor(from / PITCH)) {
			this.#path.push({ x: to.x, y: to.y, tx: dx / run, ty: dy / run, from, to: this.#distance, at: now });
		}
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
		const closed = reduced ? 1 : Math.min(1, (now - this.#since) / CLOSE_MS);
		const out = now - this.#released;
		if (this.#grip && (!this.#closed || out >= 0)) {
			if (out >= RELEASE_MS || (reduced && out >= 0)) {
				this.#grip.canvas.remove();
				this.#grip = null;
			} else paintGrip(this.#grip, this.#colors.mid, closed, (1 - Math.max(0, out) / RELEASE_MS) ** 3);
			this.#closed = closed === 1;
		}
		const last = this.#path.at(-1);
		if (this.#comet) {
			this.#comet.clearRect(0, 0, 2 * RADIUS, 2 * RADIUS);
			if (reduced || !last || now - last.at >= LIFE_MS) this.#path.length = 0;
			else this.#paint(this.#comet, now);
		}
		if (reduced || (out >= RELEASE_MS && !this.#path.length)) {
			this.#comet?.canvas.remove();
			this.#comet = null;
		} else if (!this.#closed || (out >= 0 && out < RELEASE_MS) || this.#path.length) {
			this.#frame = requestAnimationFrame(this.#draw);
		}
	};

	/** All ink goes under all color, including where the path crosses itself. */
	#paint(ctx: CanvasRenderingContext2D, now: number): void {
		this.#marks = 0;
		this.#wake(now);
		this.#ribbon(now);
		const ox = RADIUS - Math.round(this.#head.x);
		const oy = RADIUS - Math.round(this.#head.y);
		ctx.fillStyle = this.#colors.ink;
		for (let i = 0; i < this.#marks; i++) {
			const { x, y, alpha } = this.#lit[i];
			ctx.globalAlpha = EDGE * alpha;
			ctx.fillRect(x + 1 + ox, y + 1 + oy, 1, 1);
		}
		for (let i = 0; i < this.#marks; i++) {
			const { x, y, color, alpha } = this.#lit[i];
			ctx.fillStyle = color;
			ctx.globalAlpha = alpha;
			ctx.fillRect(x + ox, y + oy, 1, 1);
		}
	}

	/** Reuse the previous frame's marks until the buffer needs to grow. */
	#light(x: number, y: number, color: string, alpha: number): void {
		const mark = this.#lit[this.#marks++];
		if (!mark) this.#lit.push({ x, y, color, alpha });
		else {
			mark.x = x;
			mark.y = y;
			mark.color = color;
			mark.alpha = alpha;
		}
	}

	/**
	 * Stations every `pitch` CSS pixels from the contact back to {@link REACH}, each pinned to the distance travelled
	 * where it lies: its number, how far back it is (0 at the contact, 1 at the reach) and its place on `leg`.
	 * `visit` returns false to stop.
	 */
	#walk(pitch: number, visit: (k: number, far: number, x: number, y: number, leg: Leg) => boolean): void {
		const first = Math.ceil((this.#distance - REACH) / pitch);
		for (let i = this.#path.length - 1; i >= 0; i--) {
			const leg = this.#path[i];
			// Stations strictly after the leg's start, up to its end.
			const start = Math.max(first, Math.floor(leg.from / pitch) + 1);
			for (let k = Math.floor(leg.to / pitch); k >= start; k--) {
				const back = leg.to - k * pitch;
				const far = (this.#distance - k * pitch) / REACH;
				if (!visit(k, far, leg.x - leg.tx * back, leg.y - leg.ty * back, leg)) return;
			}
		}
	}

	/** Sparks shed on the path. Each drifts off the line as it ages and goes out on its own clock. */
	#wake(now: number): void {
		const colors = this.#colors;
		this.#walk(2 * PITCH, (k, far, sx, sy, leg) => {
			const left = 1 - far - (now - leg.at) / (LIFE_MS * (0.5 + 0.5 * hash(k, 1)));
			if (left <= 0 || left > 0.78 || hash(k, 2) > 0.4 + left) return true;
			const side = 2 * hash(k, 3) - 1;
			const drift = side * (1 + 5 * Math.abs(side)) * (1.25 - 0.45 * left);
			const x = Math.round(sx - leg.ty * drift);
			const y = Math.round(sy + leg.tx * drift);
			const tint = hash(k, 4);
			const color = tint < 0.25 ? colors.highlight : tint < 0.65 ? colors.hot(hash(k, 5)) : colors.deep(hash(k, 5));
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
	#ribbon(now: number): void {
		const colors = this.#colors;
		this.#walk(PITCH, (_, far, sx, sy, leg) => {
			const left = 1 - 2 * (far + (now - leg.at) / LIFE_MS);
			if (left <= 0) return false;
			const steep = Math.abs(leg.ty) > Math.abs(leg.tx);
			const density = 1.12 * left ** 1.2;
			const color = colors.cool(1 - left);
			for (let v = -2; v <= 2; v++) {
				const x = Math.round(sx) + (steep ? v : 0);
				const y = Math.round(sy) + (steep ? 0 : v);
				if (grain(x, y) < density * (1 - Math.abs(v) / 3.3)) this.#light(x, y, color, 1);
			}
			return true;
		});
	}
}
