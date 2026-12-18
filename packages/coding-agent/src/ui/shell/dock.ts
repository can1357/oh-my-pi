/**
 * The dock: live chrome under the transcript, as named slots.
 *
 * Both renderers show the same slots in different orders. In a plain
 * terminal everything stacks above the composer, most transient last, so it
 * reads next to the prompt; the draft's attachments go above the status row,
 * so the working row and its idle trailer stay put on the composer as cards
 * come and go. Tern leads with the HUD pills, shows queued messages above
 * the activity rows (progress, working row, jobs) so those stay on the
 * tray and composer, and flows the deferred shell runs, running tangents and
 * a waiting ask at the transcript's end instead (see {@link NATIVE_TAIL}).
 */
import { type Accessor, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { Slot } from "./views";

/** Every dock position. */
export type DockSlot =
	/** `!`/`$` runs started while the agent streams, until they move into the transcript. */
	| "pendingShell"
	| "pendingMessages"
	/** The latest mid-turn /btw answer (`steeringTarget: aside`), held at the transcript's end until main yields. */
	| "btwAside"
	| "todo"
	| "subagents"
	| "btw"
	/** A docked command report (`/changelog`, …); Esc clears it. */
	| "report"
	| "omfg"
	| "cleanse"
	| "errorBanner"
	| "modelCycle"
	| "deferredCommand"
	/** Judge batches and downloads, above the working row. */
	| "progress"
	/** Native only: running `/tan` tangents' cards, at the transcript's end. */
	| "tangents"
	/** The ask waiting for answers, over the working row and the composer. */
	| "ask"
	/** Working loader / transient status row. */
	| "status"
	/** The main session's background jobs, one live line each, under the working row. */
	| "jobs"
	| "attachments"
	| "editorGap"
	| "widgetsAbove"
	/** The tool-approval prompt: no dock position of its own, the composer's column leads with it. */
	| "approval"
	/** The composer: editor, its chrome and the status line. */
	| "composer"
	| "widgetsBelow"
	/** Native only: the HUD pills row. */
	| "pills"
	/** Native only: the tray. */
	| "tray";

/** Long-lived output slots that share a bounded preview in the plain terminal. */
const PREVIEWS: readonly DockSlot[] = ["pendingShell", "btwAside"];

/** Terminal order, top to bottom. */
export const TERMINAL_DOCK: readonly DockSlot[] = [
	...PREVIEWS,
	"pendingMessages",
	"todo",
	"subagents",
	"btw",
	"report",
	"omfg",
	"cleanse",
	"errorBanner",
	"modelCycle",
	"deferredCommand",
	"progress",
	"ask",
	"attachments",
	"status",
	"jobs",
	"editorGap",
	"widgetsAbove",
	"composer",
	"widgetsBelow",
];

/** Tern order, top to bottom. */
export const NATIVE_DOCK: readonly DockSlot[] = [
	"pills",
	"btw",
	"omfg",
	"cleanse",
	"errorBanner",
	"modelCycle",
	"deferredCommand",
	"pendingMessages",
	"progress",
	"widgetsAbove",
	"status",
	"jobs",
	"tray",
	"composer",
	"widgetsBelow",
];

/** Slots Tern shows at the transcript's end rather than in the dock. */
export const NATIVE_TAIL: readonly DockSlot[] = ["pendingShell", "btwAside", "tangents", "ask"];

/**
 * Slots drawn over the live transcript in a plain terminal. The live rows they
 * push off the top are neither on screen nor in history until the slot
 * empties, so only blocks the user opens and dismisses belong here, not an ask
 * answered by reading the transcript above it.
 */
export const COVERING: readonly DockSlot[] = ["report"];

/** The dock's slots. */
export class Dock {
	readonly #slots = new Map<DockSlot, Slot>();
	/**
	 * Whether a plain terminal's dock, once at the screen bottom, keeps its rows while the content
	 * above it shrinks (`SurfaceTemplate.holdDock`). The frame holds it while work runs, so the composer
	 * stays put under streaming output; idle, it rises under the transcript instead of leaving a gap.
	 */
	held: Accessor<boolean> = () => true;

	/** The slot at `name`. */
	slot(name: DockSlot): Slot {
		let slot = this.#slots.get(name);
		if (!slot) {
			slot = new Slot();
			this.#slots.set(name, slot);
		}
		return slot;
	}

	/** The views of `order`'s slots, as a region template. */
	views(order: readonly DockSlot[]): JSXNode {
		return order.map(name => this.slot(name).view);
	}

	/** The terminal dock, with its bounded previews and {@link COVERING} slots. */
	terminalViews(): JSXNode {
		return [
			jsx("col", { role: "omp.dock.transient", children: this.views(PREVIEWS) }, "previews"),
			...TERMINAL_DOCK.slice(PREVIEWS.length).map(name =>
				COVERING.includes(name)
					? jsx("col", { role: "omp.dock.covering", children: this.slot(name).view }, name)
					: this.slot(name).view,
			),
		];
	}
}
