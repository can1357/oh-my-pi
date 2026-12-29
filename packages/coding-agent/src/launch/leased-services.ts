/**
 * The named services that end with this omp process: `proc` units held by a lease on its daemon
 * connection, whichever of its sessions started them. A session that was left or disposed gives no
 * lease back, so this follows the process, not a session's owned services.
 */
import { logger } from "@oh-my-pi/pi-utils";
import { TERMINAL_STATES } from "../cli/ps-model";
import type { DaemonClient, UnitSnapshot } from "../daemon/protocol";

/** Follows the leased units while someone listens; see the module docs. */
export class LeasedServices {
	#client: DaemonClient | undefined;
	/** Latest snapshot of every unit leased on {@link #client}, ended ones included: a restart keeps the lease. */
	readonly #units = new Map<string, UnitSnapshot>();
	readonly #listeners = new Set<() => void>();
	#unwatch: (() => void) | undefined;

	/** The live services the daemon stops once this process is gone; persistent and detached ones stay out. */
	running(): UnitSnapshot[] {
		return [...this.#units.values()].filter(unit => unit.policy.hold === "leases" && !TERMINAL_STATES[unit.state]);
	}

	/** Record that `client`'s connection was granted a lease on `unit`. */
	hold(client: DaemonClient, unit: UnitSnapshot): void {
		if (client !== this.#client) {
			this.#stopWatching();
			this.#units.clear();
			this.#client = client;
		}
		this.#units.set(unit.id, unit);
		if (this.#unwatch) this.#refresh(client, unit);
		else this.#watch();
		this.#changed();
	}

	/** `client` reconnected: its leases died with the old connection, and retaken ones are held again. */
	reconnected(client: DaemonClient): void {
		if (client !== this.#client || this.#units.size === 0) return;
		this.#units.clear();
		this.#changed();
	}

	/** Call `listener` after any change to {@link running} until the returned function is called. */
	follow(listener: () => void): () => void {
		this.#listeners.add(listener);
		this.#watch();
		return () => {
			this.#listeners.delete(listener);
			// The subscription keeps the event loop alive: hold it only while someone listens.
			if (this.#listeners.size === 0) this.#stopWatching();
		};
	}

	#watch(): void {
		const client = this.#client;
		if (!client || this.#unwatch || this.#listeners.size === 0) return;
		this.#unwatch = client.onUnit(({ unit, removed }) => {
			if (!this.#units.has(unit.id)) return;
			if (removed) this.#units.delete(unit.id);
			else this.#units.set(unit.id, unit);
			this.#changed();
		});
		for (const unit of this.#units.values()) this.#refresh(client, unit);
	}

	#stopWatching(): void {
		this.#unwatch?.();
		this.#unwatch = undefined;
	}

	/** Catch a transition that came before the watch or before {@link hold}: neither is sent again. */
	#refresh(client: DaemonClient, known: UnitSnapshot): void {
		client.request({ op: "describe", unit: known.id }).then(
			({ unit }) => {
				// An event since then is at least as new as this answer.
				if (this.#units.get(known.id) !== known) return;
				this.#units.set(known.id, unit);
				this.#changed();
			},
			(error: unknown) =>
				logger.debug("Failed to refresh a leased service", {
					service: known.key,
					error: error instanceof Error ? error.message : String(error),
				}),
		);
	}

	#changed(): void {
		for (const listener of this.#listeners) listener();
	}
}

/** This process's leased services: `launch/services.ts` records them, the interactive mode lists them. */
export const leasedServices = new LeasedServices();
