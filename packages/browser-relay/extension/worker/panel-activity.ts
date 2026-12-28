/**
 * The page-overlay activity side panels ask for. An open panel takes back what it showed once its session goes idle;
 * a closed one cannot, so once the last panel showing a tab closed the worker does: when the session settles, or at
 * once for a session with no work running here (a terminal's session, which the worker never hears from).
 */
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import type { PanelRequestMap, WorkerContext } from "../messages";

/** Activity panels show in a tab. */
interface Shown {
	/** The open panels that show it. */
	panels: Set<chrome.runtime.Port>;
	/** The worker's rpc session it is about; absent for a terminal's. */
	sessionKey: string | undefined;
	/** The session waits for an answer, which needs no running turn. */
	waiting: boolean;
}

/** Tracks which panels show activity in which tab, and which rpc sessions still have work to do. */
export class PanelActivity {
	readonly #shown = new Map<number, Shown>();
	readonly #running = new Set<string>();
	readonly #setActivity: WorkerContext["setActivity"];

	constructor(ctx: Pick<WorkerContext, "setActivity" | "onRpcLine">) {
		this.#setActivity = ctx.setActivity;
		ctx.onRpcLine((sessionKey, line) => this.#line(sessionKey, line));
	}

	/** Show `activity` in a tab for `panel`. */
	set(panel: chrome.runtime.Port, { tabId, activity, sessionKey }: PanelRequestMap["setActivity"][0]): Promise<void> {
		const shown = this.#shown.get(tabId);
		if (activity.state === "idle") this.#shown.delete(tabId);
		else {
			const panels = shown && shown.sessionKey === sessionKey ? shown.panels.add(panel) : new Set([panel]);
			this.#shown.set(tabId, { panels, sessionKey, waiting: activity.state === "waiting" });
		}
		return this.#setActivity(tabId, activity);
	}

	/** `panel` closed: clear the tabs only it showed, except where a session of the worker still works or waits. */
	panelClosed(panel: chrome.runtime.Port): void {
		for (const [tabId, { panels, sessionKey, waiting }] of this.#shown) {
			if (!panels.delete(panel) || panels.size > 0) continue;
			if (sessionKey === undefined || !(waiting || this.#running.has(sessionKey))) this.#clear(tabId);
		}
	}

	#line(sessionKey: string, line: string): void {
		if (!line.includes('"agent_start"') && !line.includes('"session_settled"') && !line.includes('"rpc_exit"')) return;
		let frame: unknown;
		try {
			frame = JSON.parse(line);
		} catch {
			return;
		}
		if (!isRecord(frame)) return;
		if (frame.type === "agent_start") this.#running.add(sessionKey);
		// An `agent_end` alone is no end: a loop or goal starts its next turn right after one.
		else if (frame.type === "session_settled" || frame.type === "rpc_exit") {
			this.#running.delete(sessionKey);
			for (const [tabId, shown] of this.#shown) {
				if (shown.panels.size === 0 && shown.sessionKey === sessionKey) this.#clear(tabId);
			}
		}
	}

	#clear(tabId: number): void {
		this.#shown.delete(tabId);
		void this.#setActivity(tabId, { state: "idle" }).catch(() => {
			// The tab closed, and its activity with it.
		});
	}
}
