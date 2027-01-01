/** Speech-role candidate selection, availability and shared speech constants. */
import type { Model } from "@oh-my-pi/pi-ai";
import { isSpeechApi, type SpeechApi } from "@oh-my-pi/pi-ai/speech";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { resolveRoleChain, type RoleChainCandidate } from "../config/model-resolver";
import { roleCandidatePool } from "../config/model-roles";
import type { Settings } from "../config/settings";

/**
 * Built-in voices per xAI Tier-1 docs (2026-05-16). xAI also accepts custom voice ids, so no schema
 * restricts to these; they are named in the tool's description and matched by the shell's `say`.
 */
export const XAI_BUILTIN_VOICES = ["ara", "eve", "leo", "rex", "sal"] as const;

/** One request may fall through every model in the chain, so the cap is their shared floor, not xAI's own 60,000. */
export const MAX_SPEECH_CHARS = 15_000;

/** What synthesizes speech: the on-device model, a cloud wire, or the `speech` hook of an extension's provider. */
export type SpeechBackend = "local-inference" | "extension" | SpeechApi;

/** Resolve speech candidates while preserving every explicitly configured slot. */
export function resolveSpeechCandidates(
	settingsInstance: Settings,
	modelRegistry: ModelRegistry,
	wantsMp3: boolean,
): RoleChainCandidate[] {
	const pool = roleCandidatePool("speech", settingsInstance, modelRegistry);
	const candidates = resolveRoleChain("speech", settingsInstance, pool);
	if (!wantsMp3) return candidates;
	const nonExplicit = candidates.filter(candidate => !candidate.explicit);
	const cloudFirst = [
		...nonExplicit.filter(candidate => candidate.model.api !== "local-inference"),
		...nonExplicit.filter(candidate => candidate.model.api === "local-inference"),
	];
	let next = 0;
	return candidates.map(candidate => (candidate.explicit ? candidate : cloudFirst[next++]!));
}

function canSpeak(model: Model): boolean {
	if (model.api === "local-inference") return true;
	if (!isSpeechApi(model.api)) return false;
	return model.speechFormats === undefined || model.speechFormats.length > 0;
}

/**
 * What a speech request can run on now, in name order: role candidates plus every explicitly
 * selectable speech backend, filtered by offline mode; empty when nothing can speak.
 */
export function speechAvailability(
	settingsInstance: Settings,
	registry: ModelRegistry,
	sessionModel: Model | undefined,
): readonly SpeechBackend[] {
	const pool = roleCandidatePool("speech", settingsInstance, registry);
	const candidates = resolveRoleChain("speech", settingsInstance, pool);
	const offline = cfgOffline.get(settingsInstance);
	const backends = new Set<SpeechBackend>();
	const consider = (model: Model): void => {
		if (offline && model.provider !== sessionModel?.provider) return;
		if (registry.getProviderSpeech(model.provider)) backends.add("extension");
		else if (canSpeak(model)) {
			backends.add(model.api === "local-inference" ? "local-inference" : (model.api as SpeechApi));
		}
	};
	for (const { model } of candidates) consider(model);
	for (const model of pool) consider(model);
	return [...backends].sort();
}
