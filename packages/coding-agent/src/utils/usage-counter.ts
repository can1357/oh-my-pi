/**
 * In-memory usage stats mirrored into agent.db's `<kind>_usage` tables (see
 * {@link AgentStorage.recordUsage}), read synchronously on hot UI paths.
 *
 * - {@link commandUsage}: keyed by canonical slash-command name (builtin primary
 *   name, `skill:<name>`, custom/file/template name). {@link InputController}
 *   records every submitted known command; `CombinedAutocompleteProvider` uses
 *   the frecency to break text-match-score ties.
 * - {@link hintUsage}: keyed by composer hint id; a hint retires once its
 *   gesture has been used often enough (see `COMPOSER_HINTS`).
 *
 * Until {@link UsageCounter.load} resolves, hits stay in memory only —
 * headless paths and tests that never load a counter never open agent.db.
 */

import { logger } from "@oh-my-pi/pi-utils";
import type { ComposerHintId } from "../modes/view-model/prompt/composer-hints";
import { AgentStorage, decayFrecency, type UsageKind, type UsageStat } from "../session/agent-storage";

/** Process-wide usage stats for one {@link UsageKind}, keyed by `Name`. */
export class UsageCounter<Name extends string = string> {
	// A Map, not an object: command names come from extensions, and `__proto__` must stay an ordinary key.
	#stats = new Map<string, UsageStat>();
	#storage: AgentStorage | undefined;
	#loadPromise: Promise<void> | undefined;

	constructor(readonly kind: UsageKind) {}

	/** Load persisted stats once per process; concurrent calls share one read. */
	load(): Promise<void> {
		this.#loadPromise ??= (async () => {
			try {
				const opened = await AgentStorage.open();
				const persisted = opened.listUsage(this.kind);
				// Keep hits recorded while the load was in flight.
				for (const [name, hits] of this.#stats) {
					const stat = persisted.get(name);
					if (stat) {
						stat.count += hits.count;
						stat.frecency += decayFrecency(hits.frecency, hits.frecencyAt, stat.frecencyAt);
					} else {
						persisted.set(name, hits);
					}
				}
				this.#stats = persisted;
				this.#storage = opened;
			} catch (err) {
				logger.warn("Failed to load usage counts", { kind: this.kind, error: String(err) });
			}
		})();
		return this.#loadPromise;
	}

	/** Total uses of `name`. */
	get(name: Name): number {
		return this.#stats.get(name)?.count ?? 0;
	}

	/** Uses of `name` decayed by age: each counts half as much per week since it happened. */
	frecency(name: Name): number {
		const stat = this.#stats.get(name);
		return stat ? decayFrecency(stat.frecency, stat.frecencyAt, Date.now() / 1000) : 0;
	}

	/** Record one use; persists when the counter is loaded. */
	record(name: Name): void {
		const nowSec = Date.now() / 1000;
		const stat = this.#stats.get(name);
		if (stat) {
			stat.count++;
			stat.frecency = decayFrecency(stat.frecency, stat.frecencyAt, nowSec) + 1;
			stat.frecencyAt = nowSec;
		} else {
			this.#stats.set(name, { count: 1, frecency: 1, frecencyAt: nowSec });
		}
		this.#storage?.recordUsage(this.kind, name);
	}
}

/** Slash-command usage. */
export const commandUsage = new UsageCounter("command");

/** Composer hint gesture counts. */
export const hintUsage = new UsageCounter<ComposerHintId>("hint");
