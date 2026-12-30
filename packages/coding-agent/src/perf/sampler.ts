/**
 * Unattended CPU sampling of this omp process (`dev.perfSampling`), to find what burns CPU and
 * what stalls event loops in real use.
 *
 * Windows open after exponentially distributed gaps of active time (mean {@link MEAN_GAP_MS}): a
 * Poisson process, so every moment of activity is equally likely to be sampled and long-run
 * aggregates estimate true time shares. Each window lasts a uniform 5-20 s and profiles the main
 * thread plus, over {@link PERF_CHANNEL}, every worker thread (`./thread-listener`); each thread's
 * window is appended to this process's WAL under `getPerfDir()`. Before a window opens the daemon's
 * `perf` module is pinged, at most every {@link PING_INTERVAL_MS}, so it drains the WALs.
 *
 * Sampling runs only while a tracked session has an open run (`isRunActive`: from the first
 * `agent_start` to the run's `agent_end`, so a yielded session is idle) that is neither paused
 * (`/pause`) nor blocked on an `ask` for over {@link ASK_IDLE_MS}. Going idle ends the open
 * window early; its partial profile is still recorded.
 */
import { agentPauseGate } from "@oh-my-pi/pi-agent-core";
import { getPerfDir, logger } from "@oh-my-pi/pi-utils";
import { effect, effectsSettings } from "../config/registry";
import { pingPerfDaemon } from "../daemon/modules/perf";
import type { AgentSessionEvent } from "../session/agent-session-events";
import { captureWindow } from "./capture";
import { perfPushTarget } from "./digest";
import { PERF_CHANNEL, type PerfChannelMessage, type PerfWindow } from "./protocol";
import { cfgDevPerfSampling } from "./settings";
import { appendWal, walPath } from "./wal";

/** Mean active time between windows. */
const MEAN_GAP_MS = 2 * 60_000;
const MIN_WINDOW_MS = 5_000;
const MAX_WINDOW_MS = 20_000;
/** Least time between two daemon pings. */
const PING_INTERVAL_MS = 10 * 60_000;
/** An `ask` open this long means the user walked away: the session counts as idle. */
const ASK_IDLE_MS = 10 * 60_000;

/** The session surface the sampler watches for activity. */
export interface PerfSession {
	readonly isRunActive: boolean;
	subscribe(listener: (event: AgentSessionEvent) => void): () => void;
}

class PerfSampler {
	#enabled = false;
	/** Scheduling: a gap timer or an open window, never both. */
	#active = false;
	/** Tracked sessions → start time of each open `ask` call, by tool call id. */
	readonly #sessions = new Map<PerfSession, Map<string, number>>();
	#channel: BroadcastChannel | undefined;
	#unsubscribePause: (() => void) | undefined;
	#gap: NodeJS.Timeout | undefined;
	#window: { id: string; controller: AbortController } | undefined;
	#wal: string | undefined;
	#lastPingAt = Number.NEGATIVE_INFINITY;
	#writes = Promise.resolve();

	setEnabled(enabled: boolean): void {
		if (enabled === this.#enabled) return;
		this.#enabled = enabled;
		if (enabled) {
			this.#wal ??= walPath(getPerfDir(), process.pid, Date.now());
			const channel = new BroadcastChannel(PERF_CHANNEL);
			channel.unref();
			channel.addEventListener("message", event => {
				const message = event.data as PerfChannelMessage;
				if (message.t === "window") this.#record(message.window);
			});
			this.#channel = channel;
			this.#unsubscribePause = agentPauseGate.onChange(() => this.#refresh());
			this.#refresh();
			return;
		}
		this.#unsubscribePause?.();
		this.#unsubscribePause = undefined;
		// Ends the open window (telling the workers) before the channel closes.
		this.#refresh();
		this.#channel?.close();
		this.#channel = undefined;
	}

	track(session: PerfSession): () => void {
		const asks = new Map<string, number>();
		this.#sessions.set(session, asks);
		const unsubscribe = session.subscribe(event => {
			if (event.type === "tool_execution_start" && event.toolName === "ask") {
				asks.set(event.toolCallId, Date.now());
				setTimeout(() => this.#refresh(), ASK_IDLE_MS).unref();
			} else if (event.type === "tool_execution_end") {
				asks.delete(event.toolCallId);
			}
			this.#refresh();
		});
		this.#refresh();
		return () => {
			unsubscribe();
			this.#sessions.delete(session);
			this.#refresh();
		};
	}

	#isActive(): boolean {
		if (!this.#enabled || agentPauseGate.paused) return false;
		const now = Date.now();
		for (const [session, asks] of this.#sessions) {
			if (!session.isRunActive) continue;
			let blocked = false;
			for (const since of asks.values()) {
				if (now - since >= ASK_IDLE_MS) {
					blocked = true;
					break;
				}
			}
			if (!blocked) return true;
		}
		return false;
	}

	#refresh(): void {
		const active = this.#isActive();
		if (active === this.#active) return;
		this.#active = active;
		if (active) {
			// An open window (ended early by an idle spell) schedules the next gap when it finishes.
			if (!this.#window) this.#scheduleGap();
			return;
		}
		clearTimeout(this.#gap);
		this.#gap = undefined;
		const window = this.#window;
		if (!window) return;
		window.controller.abort();
		this.#channel?.postMessage({ t: "stop", id: window.id } satisfies PerfChannelMessage);
	}

	#scheduleGap(): void {
		const delay = -Math.log(1 - Math.random()) * MEAN_GAP_MS;
		this.#gap = setTimeout(() => {
			this.#gap = undefined;
			void this.#runWindow();
		}, delay);
		this.#gap.unref();
	}

	async #runWindow(): Promise<void> {
		// Events can miss a transition (a session switch abandons its run silently): re-check.
		if (!this.#isActive()) {
			this.#active = false;
			return;
		}
		this.#ping();
		const id = Bun.randomUUIDv7();
		const controller = new AbortController();
		const ms = MIN_WINDOW_MS + Math.random() * (MAX_WINDOW_MS - MIN_WINDOW_MS);
		this.#window = { id, controller };
		this.#channel?.postMessage({ t: "start", id, ms } satisfies PerfChannelMessage);
		try {
			const window = await captureWindow("main", ms, controller.signal);
			if (window) this.#record(window);
		} finally {
			this.#window = undefined;
			if (this.#active && this.#isActive()) this.#scheduleGap();
			else this.#active = false;
		}
	}

	#ping(): void {
		const now = Date.now();
		if (now - this.#lastPingAt < PING_INTERVAL_MS) return;
		this.#lastPingAt = now;
		const settings = effectsSettings();
		pingPerfDaemon(getPerfDir(), settings && perfPushTarget(settings)).catch(error =>
			logger.debug("perf: daemon ping failed", { error: String(error) }),
		);
	}

	#record(window: PerfWindow): void {
		const wal = this.#wal;
		if (!wal) return;
		const line = `${JSON.stringify(window)}\n`;
		this.#writes = this.#writes
			.then(async () => {
				if (!(await appendWal(wal, line))) logger.debug("perf: WAL stayed locked; dropped a window", { wal });
			})
			.catch(error => logger.debug("perf: WAL append failed", { wal, error: String(error) }));
	}
}

const sampler = new PerfSampler();
// Worker threads join windows through `./thread-listener`; only the main thread schedules them.
if (Bun.isMainThread) effect(cfgDevPerfSampling, enabled => sampler.setEnabled(enabled));

/**
 * Count `session`'s runs as activity that keeps sampling on; returns the function that stops.
 * `createAgentSession` tracks every session that binds process state.
 */
export function trackPerfSession(session: PerfSession): () => void {
	return sampler.track(session);
}
