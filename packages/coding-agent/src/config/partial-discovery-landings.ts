import type { Api, Model } from "@oh-my-pi/pi-ai/types";
import { logger } from "@oh-my-pi/pi-utils";
import type { DiscoveryProviderConfig } from "./model-discovery";
import type { BuiltInDiscoveryResult } from "./model-provider-discovery";

/** How long answered providers gather before they land together: every landing recomposes the catalog. */
const PARTIAL_LANDING_DELAY_MS = 100;

/** One configured provider's discovery outcome. */
export interface ConfiguredModelDiscoveryResult {
	models: Model<Api>[];
	replaceRuntimeModels: boolean;
}

/** One configured provider's discovery outcome within a discovery pass. */
export type ConfiguredDiscoveryPassResult = ConfiguredModelDiscoveryResult & { provider: DiscoveryProviderConfig };

/**
 * Lands the providers of a discovery pass that already answered while slower ones still
 * resolve credentials or fetch, so one hanging endpoint does not hide everyone else's models.
 *
 * A provider's own fetch schedules a landing; replayed cache rows only ride along, as the
 * catalog usually shows them already. The pass lands whatever is not in {@link landed} itself.
 */
export class PartialDiscoveryLandings {
	readonly #land: (
		configured: readonly ConfiguredDiscoveryPassResult[],
		builtIn: BuiltInDiscoveryResult,
	) => Promise<void>;
	readonly #landed = new Set<string>();
	#configured: ConfiguredDiscoveryPassResult[] = [];
	#builtIn: BuiltInDiscoveryResult[] = [];
	/** Providers with a result waiting for the next landing. */
	#waiting: string[] = [];
	#timer: Timer | undefined;
	#landing: Promise<unknown> | undefined;
	#closed = false;

	constructor(
		land: (configured: readonly ConfiguredDiscoveryPassResult[], builtIn: BuiltInDiscoveryResult) => Promise<void>,
	) {
		this.#land = land;
	}

	/** Providers whose results landed ahead of the pass; complete once {@link close} settles. */
	get landed(): ReadonlySet<string> {
		return this.#landed;
	}

	addConfigured(result: ConfiguredDiscoveryPassResult): void {
		this.#configured.push(result);
		this.#add(result.provider.provider, result.replaceRuntimeModels);
	}

	/** `result` must be everything the pass discovers for `provider`: landing replaces its whole runtime layer. */
	addBuiltIn(provider: string, result: BuiltInDiscoveryResult): void {
		this.#builtIn.push(result);
		this.#add(provider, result.replaceRuntimeProviders.size > 0);
	}

	/** Stops scheduling landings; returns the ones still running, if any. */
	close(): Promise<unknown> | undefined {
		this.#closed = true;
		clearTimeout(this.#timer);
		return this.#landing;
	}

	[Symbol.dispose](): void {
		this.close();
	}

	#add(provider: string, fetched: boolean): void {
		this.#waiting.push(provider);
		if (!fetched || this.#closed || this.#timer) return;
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			this.#landing = Promise.all([this.#landing, this.#landWaiting()]);
		}, PARTIAL_LANDING_DELAY_MS);
	}

	/** Never rejects: results that fail to land stay with the pass, which lands them again and reports the error. */
	async #landWaiting(): Promise<void> {
		const providers = this.#waiting;
		const configured = this.#configured;
		const builtIn: BuiltInDiscoveryResult = {
			models: this.#builtIn.flatMap(result => result.models),
			authoritativeProviders: new Set(this.#builtIn.flatMap(result => [...result.authoritativeProviders])),
			replaceRuntimeProviders: new Set(this.#builtIn.flatMap(result => [...result.replaceRuntimeProviders])),
			hooks: this.#builtIn.flatMap(result => result.hooks),
		};
		this.#waiting = [];
		this.#configured = [];
		this.#builtIn = [];
		try {
			await this.#land(configured, builtIn);
			for (const provider of providers) this.#landed.add(provider);
		} catch (error) {
			logger.debug("partial model discovery landing failed", { providers, error: String(error) });
		}
	}
}
