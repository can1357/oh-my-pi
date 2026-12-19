/** One recognized drag. Marks stay where the input put them, even through turns, pauses and the drop. */
import type { OverlayAppearance } from "../messages";
import { el, skipMotion } from "./dom";
import type { Point } from "./motion";
import { dragColors, grain, GRIP_HEIGHT, paintGrip } from "./raster";

const REACH = 128;
const LIFE_MS = 700;
const CLOSE_MS = 70;
const RELEASE_MS = 140;
/** One station every ¾ CSS pixel along the path; every other station can shed a spark. */
const PITCH = 0.75;
/** Room for drift, the arms of a spark and its ink edge. */
const RADIUS = REACH + 10;

interface Station extends Point {
	k: number;
	at: number;
	tx: number;
	ty: number;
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
	readonly #path: Station[] = [];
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

	/** A sparse jump lays only the part still in reach. A stationary report never refreshes existing marks. */
	move(to: Point, now: number): void {
		if (!this.#comet) return;
		const dx = to.x - this.#head.x;
		const dy = to.y - this.#head.y;
		const run = Math.hypot(dx, dy);
		if (!run) return;
		const tx = dx / run;
		const ty = dy / run;
		const next = Math.floor(this.#distance / PITCH) + 1;
		this.#head = to;
		// The cursor follows fractional input, but the marks are sampled on
		// the page's integer grid. Keep old specks still as the fraction changes.
		const sx = Math.round(to.x) - to.x;
		const sy = Math.round(to.y) - to.y;
		this.#comet.canvas.style.setProperty("transform", sx || sy ? `translate(${sx}px,${sy}px)` : "");
		this.#distance += run;
		const first = Math.ceil((this.#distance - REACH) / PITCH);
		let expired = 0;
		while (expired < this.#path.length && this.#path[expired].k < first) expired++;
		if (expired) this.#path.splice(0, expired);
		const start = Math.max(first, next);
		const count = Math.floor(this.#distance / PITCH) - start + 1;
		for (let i = 0; i < count; i++) {
			const k = start + i;
			const back = this.#distance - k * PITCH;
			this.#path.push({ k, at: now, x: to.x - tx * back, y: to.y - ty * back, tx, ty });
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
			else {
				// All ink goes under all color, including where the path crosses itself.
				this.#paint(this.#comet, now, true);
				this.#paint(this.#comet, now, false);
			}
		}
		if (reduced || (out >= RELEASE_MS && !this.#path.length)) {
			this.#comet?.canvas.remove();
			this.#comet = null;
		} else if (!this.#closed || (out >= 0 && out < RELEASE_MS) || this.#path.length) {
			this.#frame = requestAnimationFrame(this.#draw);
		}
	};

	#paint(ctx: CanvasRenderingContext2D, now: number, edge: boolean): void {
		const offset = RADIUS + Number(edge);
		const ox = offset - Math.round(this.#head.x);
		const oy = offset - Math.round(this.#head.y);
		const colors = this.#colors;
		if (edge) ctx.fillStyle = colors.ink;
		for (let i = this.#path.length - 1; i >= 0; i--) {
			const { k, at, x, y, tx, ty } = this.#path[i];
			if (k % 2) continue;
			const n = k / 2;
			const far = (this.#distance - k * PITCH) / REACH;
			const left = 1 - far - (now - at) / (LIFE_MS * (0.5 + 0.5 * hash(n, 1)));
			if (left <= 0 || left > 0.78 || hash(n, 2) > 0.4 + left) continue;
			const side = 2 * hash(n, 3) - 1;
			const drift = side * (1 + 5 * Math.abs(side)) * (1.25 - 0.45 * left);
			const px = Math.round(x - ty * drift) + ox;
			const py = Math.round(y + tx * drift) + oy;
			if (!edge) {
				const tint = hash(n, 4);
				ctx.fillStyle =
					tint < 0.25 ? colors.highlight : tint < 0.65 ? colors.hot(hash(n, 5)) : colors.deep(hash(n, 5));
			}
			ctx.globalAlpha = Math.min(1, 0.35 + left) * (edge ? 0.42 : 1);
			ctx.fillRect(px, py, 1, 1);
			if (hash(n, 6) > 0.86 && left > 0.5) {
				ctx.fillRect(px - 1, py, 1, 1);
				ctx.fillRect(px + 1, py, 1, 1);
				ctx.fillRect(px, py - 1, 1, 1);
				ctx.fillRect(px, py + 1, 1, 1);
			}
		}
		// A solid ribbon at the contact thins to ordered grain over the first half of the trail.
		ctx.globalAlpha = edge ? 0.42 : 1;
		for (let i = this.#path.length - 1; i >= 0; i--) {
			const { k, at, x, y, tx, ty } = this.#path[i];
			const far = (this.#distance - k * PITCH) / REACH;
			const left = 1 - 2 * (far + (now - at) / LIFE_MS);
			if (left <= 0) break;
			const steep = Math.abs(ty) > Math.abs(tx);
			const density = 1.12 * left ** 1.2;
			if (!edge) ctx.fillStyle = colors.cool(1 - left);
			for (let v = -2; v <= 2; v++) {
				const px = Math.round(x) + (steep ? v : 0);
				const py = Math.round(y) + (steep ? 0 : v);
				if (grain(px, py) < density * (1 - Math.abs(v) / 3.3)) ctx.fillRect(px + ox, py + oy, 1, 1);
			}
		}
	}
}
