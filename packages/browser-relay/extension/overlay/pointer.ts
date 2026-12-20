/**
 * The agent arrow with its press ring, drag trail and input symbols. It draws only acknowledged input,
 * so a ring always means “omp pressed here”, and it never waits on or delays that input. Each input carries the
 * appearance of the agent that sent it; one without draws omp's own light arrow.
 */
import type { OverlayAppearance, OverlayInput } from "../messages";
import { el, skipMotion } from "./dom";
import { Drag } from "./drag";
import { type Point, planTrip, TRIP, type Trip, tripPointAt } from "./motion";
import { paintArrow, paintRing, signalPainter } from "./raster";

/** A key or wheel symbol settles after the strike, then fades after the last input in a burst. */
const STRIKE_MS = 90;
const SIGNAL_MS = 700;
/** The arrow parks in its rest pose this long after the last input. */
const REST_AFTER_MS = 1500;
/** Without a working conversation to own it, the arrow removes itself this long after the last input. */
const EXPIRE_AFTER_MS = 30_000;
/** The arrow's fade-out, matching `.cursor`'s transition. */
const FADE_OUT_MS = 200;
/** A multi-click press this soon after a press at the same point belongs to the click that already rang. */
const MULTI_CLICK_MS = 600;
/** A quick click still shows the full downstroke, even if press and release arrive in the same frame. */
const MIN_PRESS_MS = 70;

function translate(point: Point): string {
	return `translate(${point.x.toFixed(2)}px, ${point.y.toFixed(2)}px)`;
}

interface Contact {
	from: Point;
	driver?: number;
	since: number;
	dragging: boolean;
}

const DRAG_SLOP = 3;
type Input = Exclude<OverlayInput, { kind: "cancel" }>;

/** Only a button event or a move's button mask changes the hold. Keys and wheels leave it alone. */
function nextContact(held: Contact | null, input: Input, now: number): Contact | null {
	switch (input.kind) {
		case "press":
			return { from: input, driver: input.driver, since: now, dragging: false };
		case "release":
			return null;
		case "move":
			if (input.buttons === 0) return null;
			// A held move can be the first input seen after mounting or changing drivers.
			if (input.buttons && (!held || input.driver !== held.driver)) {
				return { from: input, driver: input.driver, since: now, dragging: true };
			}
			if (!held) return null;
			if (held.dragging || Math.hypot(input.x - held.from.x, input.y - held.from.y) <= DRAG_SLOP) return held;
			return { ...held, dragging: true };
		default:
			return held;
	}
}

/** The arrow, its symbols and its rings, in one decorative layer. */
export class Pointer {
	/** The layer to place in the overlay stage. */
	readonly layer = el("div", "cursors");
	readonly #cursor = el("div", "cursor");
	readonly #lean = el("div", "lean");
	readonly #arrow = el("canvas", "arrow");
	readonly #signal = el("canvas", "signal");
	readonly #onAim: (point: Point | null) => void;

	/** Faded in, or still fading out. */
	#shown = false;
	/** Kept between actions while a conversation works in the tab. */
	#persistent = false;
	/** Where the tip is, or is travelling to. */
	#at: Point = { x: 0, y: 0 };
	/** Target of the last pointer input; keys are drawn there. */
	#lastAim: Point | null = null;
	#driver?: number;
	#slot?: number;
	#lastPress: (Point & { at: number }) | null = null;
	#held: Contact | null = null;
	#drag: Drag | null = null;
	/** The trip being played, with the animation playing it. */
	#trip: { plan: Trip; run: Animation } | null = null;
	#leaning: Animation | null = null;
	#paintSignal?: (canvas: HTMLCanvasElement, kind: "wheel" | "key", strike: number | null) => void;
	#strikes = 0;
	#signalFrame: number | undefined;
	#strikeTimer: number | undefined;
	#signalTimer: number | undefined;
	/** What the arrow is painted in now: its face, then its agent's fill stops (none for omp's own). */
	#look = "light ";
	#spareRing: HTMLCanvasElement | undefined;
	#releaseTimer: number | undefined;
	#restTimer: number | undefined;
	#expireTimer: number | undefined;
	#clearTimer: number | undefined;

	/** `onAim` hears where each input points, and null once the arrow parks or leaves. */
	constructor(onAim: (point: Point | null) => void) {
		this.#onAim = onAim;
		this.layer.setAttribute("aria-hidden", "true");
		paintArrow(this.#arrow);
		this.#lean.append(this.#arrow);
		this.#cursor.append(this.#signal, this.#lean);
		this.layer.append(this.#cursor);
	}

	/** Keep the arrow parked between actions (a conversation is working here) instead of expiring it. */
	setPersistent(persistent: boolean): void {
		this.#persistent = persistent;
	}

	/** Draw one acknowledged input. */
	input(input: OverlayInput): void {
		if (input.kind === "cancel") {
			if (this.#held?.driver === input.driver) this.clear();
			return;
		}
		const now = performance.now();
		const handoff = input.driver !== this.#driver || input.slot !== this.#slot;
		this.#driver = input.driver;
		this.#slot = input.slot;
		if (handoff) this.#lastPress = null;

		const look = `${input.appearance?.dark === true ? "dark" : "light"} ${input.appearance?.fill?.join() ?? ""}`;
		const changed = look !== this.#look;
		if (changed) {
			this.#look = look;
			this.#paintSignal = undefined;
			paintArrow(this.#arrow, input.appearance);
		}
		const target = input.kind === "key" ? this.#lastAim : input;
		this.#updateContact(input, target, now, handoff || changed);
		this.#appear();

		if (target) {
			this.#lastAim = target;
			this.#cursor.classList.remove("rest");
			// Contact (a press, its release, a move with a button held) interrupts even a trip already headed there.
			if (this.#held || input.kind === "release") this.#place(target);
			else this.#travel(target);
		}
		if (input.kind === "press") {
			const last = this.#lastPress;
			const repeat =
				input.clickCount > 1 &&
				last !== null &&
				now - last.at < MULTI_CLICK_MS &&
				Math.hypot(input.x - last.x, input.y - last.y) < 2;
			this.#lastPress = { x: input.x, y: input.y, at: now };
			if (!repeat) this.#ring(input, input.appearance);
		}
		if (input.kind === "key" || input.kind === "wheel") this.#showSignal(input.kind, input.appearance);
		else this.#hideSignal();
		this.#onAim(target);

		clearTimeout(this.#restTimer);
		clearTimeout(this.#expireTimer);
		// A quiet drag isn't a release. Current relays explicitly cancel an interrupted driver.
		if (this.#held?.driver !== undefined) return;
		if (!this.#held) this.#restTimer = window.setTimeout(() => this.#rest(), REST_AFTER_MS);
		this.#expireTimer = window.setTimeout(() => {
			// An older relay can't report off-page cancellation. Bound a stranded hold there.
			if (!this.#persistent || this.#held) this.clear();
		}, EXPIRE_AFTER_MS);
	}

	#updateContact(input: Input, target: Point | null, now: number, restart: boolean): void {
		const previous = this.#held;
		const held = nextContact(previous, input, now);
		this.#held = held;

		// A drop keeps its fading trail until the next motion. A new owner never inherits it.
		if (restart || input.kind === "press" || (input.kind === "move" && (!previous || !held))) this.#stopDrag();
		if (held?.dragging && target) {
			const from = restart || previous?.dragging ? target : held.from;
			this.#drag ??= new Drag(this.#lean, from, now, input.appearance?.fill);
			if (input.kind === "move") this.#drag.move(target, now);
		} else if (input.kind === "release" && previous?.dragging) {
			this.#drag?.move(input, now);
		}

		if (held && (!previous || input.kind === "press")) {
			clearTimeout(this.#releaseTimer);
			this.#arrow.classList.remove("released");
			this.#arrow.classList.add("pressed");
		} else if (!held && previous) {
			const remaining = MIN_PRESS_MS - (now - previous.since);
			if (remaining > 0 && !skipMotion()) this.#releaseTimer = window.setTimeout(() => this.#release(), remaining);
			else this.#release();
		}
	}

	/** Fade the arrow out and forget the gesture. */
	clear(): void {
		this.#hideSignal();
		clearTimeout(this.#restTimer);
		clearTimeout(this.#expireTimer);
		clearTimeout(this.#clearTimer);
		clearTimeout(this.#releaseTimer);
		this.#arrow.classList.remove("pressed", "released");
		this.#stopDrag();
		this.#held = null;
		this.#lastAim = null;
		this.#lastPress = null;
		this.#cursor.classList.remove("on");
		this.#onAim(null);
		if (!this.#shown) return;
		this.#clearTimer = window.setTimeout(() => {
			this.#shown = false;
			this.#land();
			this.#cursor.classList.remove("rest");
		}, FADE_OUT_MS);
	}

	/** The layer is leaving the document; don't let a release, flight or fade outlive it. */
	dispose(): void {
		this.#shown = false;
		this.clear();
		this.#land();
	}

	/** The viewport changed size: follow the rest corner and keep a visible symbol in bounds. */
	relayout(): void {
		if (!this.#shown) return;
		if (this.#cursor.classList.contains("rest")) this.#place(this.#restPoint());
		if (this.#signalTimer !== undefined) this.#positionSignal();
	}

	#restPoint(): Point {
		return { x: 18, y: window.innerHeight - 35 };
	}

	#appear(): void {
		clearTimeout(this.#clearTimer);
		if (!this.#shown) {
			// A fresh arrow starts from the rest corner, so its first trip reads as arriving.
			this.#shown = true;
			this.#place(this.#restPoint());
		}
		this.#cursor.classList.add("on");
	}

	/** Dim the parked arrow without shrinking away its one-pixel outline. */
	#rest(): void {
		this.#stopDrag();
		this.#arrow.classList.remove("pressed", "released");
		this.#cursor.classList.add("rest");
		this.#travel(this.#restPoint());
		this.#onAim(null);
	}

	/** Where the tip is drawn right now, mid-trip included. */
	#tip(): Point {
		if (!this.#trip) return this.#at;
		const elapsed = this.#trip.run.currentTime;
		return tripPointAt(this.#trip.plan, typeof elapsed === "number" ? elapsed : 0);
	}

	#place(to: Point): void {
		this.#land();
		this.#at = to;
		this.#cursor.style.setProperty("transform", translate(to));
	}

	/** Move the tip to `to` along a planned trip, from wherever it is drawn now. */
	#travel(to: Point): void {
		if (Math.hypot(to.x - this.#at.x, to.y - this.#at.y) < TRIP.snapPx) return;
		const from = this.#tip();
		this.#place(to);
		const plan = planTrip(from, to);
		if (plan.durationMs === 0 || skipMotion()) return;
		const timing = { duration: plan.durationMs, easing: "linear" };
		this.#leaning = this.#lean.animate(
			plan.leanDeg.map(degrees => ({ transform: `rotate(${degrees.toFixed(2)}deg)` })),
			timing,
		);
		const run = this.#cursor.animate(
			plan.points.map(point => ({ transform: translate(point) })),
			timing,
		);
		this.#trip = { plan, run };
		run.onfinish = () => {
			if (this.#trip?.run === run) this.#land();
		};
	}

	/** End the running trip, if any. */
	#land(): void {
		this.#trip?.run.cancel();
		this.#leaning?.cancel();
		this.#trip = null;
		this.#leaning = null;
	}

	#stopDrag(): void {
		this.#drag?.stop();
		this.#drag = null;
	}

	#release(): void {
		this.#arrow.classList.remove("pressed");
		this.#arrow.classList.add("released");
		this.#drag?.release();
	}

	/** Ring the press at `point` in the colors of the agent that pressed; rings still fading keep theirs. */
	#ring(point: Point, appearance: OverlayAppearance | undefined): void {
		const ring = this.#spareRing ?? this.#makeRing();
		this.#spareRing = undefined;
		const colors = appearance?.fill?.join() ?? "";
		if (ring.dataset.colors !== colors) {
			ring.dataset.colors = colors;
			paintRing(ring, appearance?.fill);
		}
		ring.style.setProperty("translate", `${point.x.toFixed(2)}px ${point.y.toFixed(2)}px`);
		this.layer.prepend(ring);
	}

	#makeRing(): HTMLCanvasElement {
		const ring = el("canvas", "ring");
		const remove = () => {
			ring.remove();
			this.#spareRing = ring;
		};
		ring.addEventListener("animationend", remove);
		ring.addEventListener("animationcancel", remove);
		return ring;
	}

	#showSignal(kind: "key" | "wheel", appearance: OverlayAppearance | undefined): void {
		clearTimeout(this.#strikeTimer);
		clearTimeout(this.#signalTimer);
		const paint = (this.#paintSignal ??= signalPainter(appearance));
		const strike = (Math.imul(++this.#strikes ^ 0x9e3779b9, 0x85ebca6b) >>> 13) % 3;
		paint(this.#signal, kind, strike);
		this.#positionSignal();
		this.#signal.classList.add("on");
		if (!skipMotion()) this.#strikeTimer = window.setTimeout(() => paint(this.#signal, kind, null), STRIKE_MS);
		this.#signalTimer = window.setTimeout(() => this.#hideSignal(), SIGNAL_MS);
	}

	#hideSignal(): void {
		if (this.#signalTimer === undefined) return;
		clearTimeout(this.#signalTimer);
		clearTimeout(this.#strikeTimer);
		this.#signalTimer = undefined;
		if (this.#signalFrame !== undefined) cancelAnimationFrame(this.#signalFrame);
		this.#signalFrame = undefined;
		this.#signal.classList.remove("on");
	}

	/** Tuck beside the stem, switching sides as the tip approaches a viewport edge, even mid-glide. */
	#positionSignal(): void {
		const tip = this.#tip();
		const { width, height } = this.#signal;
		const gap = 3;
		const right = window.innerWidth - gap - width - tip.x;
		const bottom = window.innerHeight - gap - height - tip.y;
		const low = bottom < 16;
		const side = low ? 22 : 16;
		const flip = right < side;
		const x = Math.max(gap - tip.x, Math.min(right, flip ? -4 - width : side));
		const y = Math.max(gap - tip.y, Math.min(bottom, low ? 0 : flip ? 9 : 16));
		this.#signal.style.setProperty("transform", `translate(${x}px, ${y}px)`);
		if (this.#trip && this.#signalFrame === undefined) {
			this.#signalFrame = requestAnimationFrame(() => {
				this.#signalFrame = undefined;
				this.#positionSignal();
			});
		}
	}
}
