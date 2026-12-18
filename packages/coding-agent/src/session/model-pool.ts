import type { Model, ModelUsageHealth } from "@oh-my-pi/pi-ai";
import { bareModelId } from "@oh-my-pi/pi-catalog/identity/id";
import { routedModelsAreEqual } from "@oh-my-pi/pi-catalog/models";
import type { ApiKeyResolverModel } from "../config/api-key-resolver";
import { cfgOffline } from "../config/auxiliary-model-policy";
import {
	filterAvailableModelsByEnabledPatterns,
	formatModelStringWithRouting,
	resolveSessionModelSelector,
} from "../config/model-resolver";
import { revisionSpellingKey } from "../config/model-selector";
import { cfgDisabledProviders, cfgEnabledModels } from "../config/model-settings";
import { modelSupportsEffortCeiling } from "../thinking/levels";
import { cfgRetryModelFallback, cfgRetryUsageAwareFallback, cfgRetryUsageReservePct } from "./settings";
import type { TurnRecoveryHost } from "./turn-recovery";

interface Member {
	model: Model;
	usageSharePct: number;
}

const availability = { healthy: 2, unknown: 2, reserve: 1, depleted: 0 };

/** An alias keeps its ordinary catalog selection; only the request's provider changes. */
export class ModelPool {
	#current?: Model & ApiKeyResolverModel;
	#tried?: Set<string>;
	readonly session: string;

	constructor(
		private readonly host: TurnRecoveryHost,
		readonly selected: Model,
		readonly shares: Readonly<Record<string, number>>,
	) {
		this.session = host.sessionId();
	}

	resolve = (model: Model): Model =>
		model === this.selected && this.host.sessionId() === this.session ? (this.#current ?? model) : model;

	#members(): Member[] {
		const { modelRegistry, settings } = this.host;
		const disabled = cfgDisabledProviders.get(settings);
		const members: Member[] = [];
		const id = revisionSpellingKey(bareModelId(this.selected.id));
		for (const [alias, usageSharePct] of Object.entries(this.shares)) {
			const name = alias.slice(1);
			const selector = settings.getModelRole(name);
			if (!selector) continue;
			if (settings.getModelRoleShares(name)) throw new Error(`Nested quota alias ${alias} is not supported`);
			const model = resolveSessionModelSelector(modelRegistry, selector)?.model;
			if (!model || disabled.includes(model.provider)) continue;
			if (
				revisionSpellingKey(bareModelId(model.id)) !== id ||
				members.some(row => row.model.provider === model.provider)
			) {
				throw new Error(`Invalid modelRoles member ${alias}: use distinct providers of the same model`);
			}
			members.push({ model, usageSharePct });
		}
		const patterns = cfgEnabledModels.get(settings);
		const allowed = patterns.length
			? filterAvailableModelsByEnabledPatterns(modelRegistry.getAvailable(), patterns, settings)
			: undefined;
		return members.filter(({ model }) => {
			const key = formatModelStringWithRouting(model);
			if (this.#tried?.has(key) || modelRegistry.isSelectorSuppressed(key)) return false;
			if (allowed && !allowed.some(row => routedModelsAreEqual(row, model))) return false;
			if (
				model.provider !== this.selected.provider &&
				(cfgOffline.get(settings) || !this.host.contextFitsModel(model))
			)
				return false;
			const ceiling = this.host.thinkingLevelCeiling(model);
			return ceiling === undefined || modelSupportsEffortCeiling(model, ceiling);
		});
	}

	async #measure({ model, usageSharePct }: Member, signal: AbortSignal) {
		const { settings, modelRegistry } = this.host;
		const health = await modelRegistry.authStorage.health
			.model(model.provider, {
				sessionId: this.session,
				modelId: model.id,
				baseUrl: model.baseUrl,
				usageSharePct,
				signal,
				reserveFraction: cfgRetryUsageAwareFallback.get(settings) ? cfgRetryUsageReservePct.get(settings) / 100 : 0,
			})
			.catch((): ModelUsageHealth => ({ state: "unknown", accounts: [] }));
		signal.throwIfAborted();
		const selected = health.accounts.find(account => account.selected);
		let score = selected?.usageSurplus;
		if (!selected || selected.state === "depleted")
			for (const account of health.accounts) {
				if (account.usageSurplus !== undefined && (score === undefined || account.usageSurplus > score))
					score = account.usageSurplus;
			}
		return { model, health, score };
	}

	/** A warm call checks only its own cap. Probe peers when cold, on first use or after exhaustion. */
	async health(signal: AbortSignal, preview = false): Promise<ModelUsageHealth> {
		const members = this.#members();
		const last = !preview && !this.#current ? this.host.poolLastReply?.() : undefined;
		const previous =
			this.#current ??
			(last && members.find(({ model }) => model.provider === last.provider && model.id === last.model)?.model);
		// Restored cache observations compare against the request model, not the role's first child.
		if (previous) this.#current = previous;
		const current = members.find(row => routedModelsAreEqual(row.model, previous ?? this.selected));
		const canSwitch = !this.host.modelFallbackDisabled?.() && cfgRetryModelFallback.get(this.host.settings);
		const balance = preview || this.host.canRebalancePool?.(!previous);
		let best = current && !balance ? await this.#measure(current, signal) : undefined;
		if (!best || availability[best.health.state] < 2) {
			const peers = canSwitch ? members : current ? [current] : [];
			const rows = await Promise.all(
				peers.filter(row => !best || row !== current).map(row => this.#measure(row, signal)),
			);
			best ??= rows.find(row => row.model === current?.model);
			for (const row of rows) {
				if (!best) best = row;
				const diff = availability[row.health.state] - availability[best.health.state];
				if (diff > 0 || (diff === 0 && best.score !== undefined && (row.score ?? -Infinity) > best.score))
					best = row;
			}
		}
		if (!best) return { state: "depleted", accounts: [] };
		const { model, health } = best;
		if (
			preview ||
			this.host.model() !== this.selected ||
			this.host.sessionId() !== this.session ||
			health.state === "depleted"
		)
			return health;
		if (previous && !routedModelsAreEqual(previous, model)) this.host.poolMemberChanged?.(previous, model);
		// Native ranking can prefer a warm pin or a higher-priority account. A role cap is not a global block.
		let excludedCredentialIds: number[] | undefined;
		for (const account of health.accounts) {
			if (account.state === "depleted" && account.remainingFraction !== undefined)
				(excludedCredentialIds ??= []).push(account.credentialId);
		}
		this.#current = excludedCredentialIds ? { ...model, excludedCredentialIds } : model;
		return health;
	}

	/** Retry-After may expire inside a single walk; never revisit a failed child in that walk. */
	async rotate(signal: AbortSignal): Promise<boolean> {
		if (!this.#current) return false;
		(this.#tried ??= new Set()).add(formatModelStringWithRouting(this.#current));
		try {
			return availability[(await this.health(signal)).state] === 2;
		} catch (error) {
			if (signal.aborted) return false;
			throw error;
		}
	}

	finishRetry(): void {
		this.#tried = undefined;
	}
}
