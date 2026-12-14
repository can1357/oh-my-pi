/**
 * Generate commit messages from diffs using a smol, fast model.
 * Follows the same pattern as title-generator.ts.
 */
import type { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Api, Model } from "@oh-my-pi/pi-ai";
import { completeSimple, retryTransientCompletion } from "@oh-my-pi/pi-ai";
import { roleDefaultModels } from "@oh-my-pi/pi-catalog/compat/behavior";
import { logger, prompt } from "@oh-my-pi/pi-utils";

import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import commitSystemPrompt from "../prompts/system/commit-message-system.md" with { type: "text" };
import type { SecretObfuscator } from "../secrets/obfuscator";
import { completeWithSecretBoundary, obfuscateTextWithBoundary } from "../secrets/side-completion";
import { journalCompletion, type ModelUsageLedger } from "../session/model-usage-journal";
import { concreteThinkingLevel, toReasoningEffort } from "../thinking/levels";

const COMMIT_SYSTEM_PROMPT = prompt.render(commitSystemPrompt);
const MAX_DIFF_CHARS = 4000;
// Cover the "backend ignores `disableReasoning`" case unconditionally: the
// static `model.reasoning` catalog flag can't distinguish a thinking model
// declared `reasoning: false` (e.g. Qwen3 served locally via llama.cpp) from
// one that never emits thinking. `maxTokens` is a hard cap — non-thinking
// completions still return in a handful of tokens (issue #4355).
const COMMIT_MAX_TOKENS = 1024;

/** File patterns that should be excluded from commit message generation diffs. */
const NOISE_SUFFIXES = [".lock", ".lockb", "-lock.json", "-lock.yaml"];

/** Strip diff hunks for noisy files that drown out real changes. */
function filterDiffNoise(diff: string): string {
	const lines = diff.split("\n");
	const filtered: string[] = [];
	let skip = false;
	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			const bPath = line.split(" b/")[1];
			skip = bPath != null && NOISE_SUFFIXES.some(s => bPath.endsWith(s));
		}
		if (!skip) filtered.push(line);
	}
	return filtered.join("\n");
}

function getSmolModelCandidates(
	registry: ModelRegistry,
	settings: Settings,
	activeProvider?: string,
): Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }> {
	const availableModels = cfgOffline.get(settings)
		? registry.getAvailable().filter(model => activeProvider !== undefined && model.provider === activeProvider)
		: registry.getAvailable();
	if (availableModels.length === 0) return [];

	const candidates: Array<{ model: Model<Api>; thinkingLevel?: ThinkingLevel }> = [];
	const addCandidate = (model?: Model<Api>, thinkingLevel?: ThinkingLevel): void => {
		if (!model) return;
		if (candidates.some(c => c.model.provider === model.provider && c.model.id === model.id)) return;
		candidates.push({ model, thinkingLevel });
	};

	const matchPreferences = getModelMatchPreferences(settings);
	const configuredSmol = resolveModelRoleValue(settings.getModelRole("smol"), availableModels, {
		settings,
		matchPreferences,
	});
	addCandidate(configuredSmol.model, concreteThinkingLevel(configuredSmol.thinkingLevel));

	for (const pattern of roleDefaultModels().smol) {
		const needle = pattern.toLowerCase();
		addCandidate(availableModels.find(m => m.id.toLowerCase() === needle));
		addCandidate(availableModels.find(m => m.id.toLowerCase().includes(needle)));
	}

	for (const model of availableModels) {
		addCandidate(model);
	}

	return candidates;
}

/**
 * Generate a commit message from a unified diff.
 * Returns null if generation fails (caller should fall back to generic message).
 * `usageLedger` journals each billed attempt as `commit:message` on the calling session.
 */
export async function generateCommitMessage(
	diff: string,
	registry: ModelRegistry,
	settings: Settings,
	sessionId?: string,
	activeProvider?: string,
	usageLedger?: Partial<ModelUsageLedger>,
	obfuscator?: SecretObfuscator,
): Promise<string | null> {
	const candidates = getSmolModelCandidates(registry, settings, activeProvider);
	if (candidates.length === 0) {
		logger.debug("commit-msg-generator: no smol model found");
		return null;
	}

	const cleanDiff = filterDiffNoise(diff);
	const truncatedDiff =
		cleanDiff.length > MAX_DIFF_CHARS ? `${cleanDiff.slice(0, MAX_DIFF_CHARS)}\n… (truncated)` : cleanDiff;
	if (!truncatedDiff.trim()) {
		logger.debug("commit-msg-generator: diff is empty after noise filtering");
		return null;
	}
	const userMessage = `<diff>\n${truncatedDiff}\n</diff>`;

	for (const candidate of candidates) {
		const apiKey = await registry.getApiKey(candidate.model, sessionId);
		if (!apiKey) continue;

		try {
			const maxTokens = COMMIT_MAX_TOKENS;
			const journal = journalCompletion(usageLedger, { purpose: "commit:message", role: "smol" });
			const response = await retryTransientCompletion(
				async () => {
					let safeUserMessage = userMessage;
					const attempt = await completeWithSecretBoundary(
						{
							systemPrompt: [COMMIT_SYSTEM_PROMPT],
							messages: [{ role: "user", content: userMessage, timestamp: Date.now() }],
						},
						{ obfuscator, settings },
						safeContext => {
							const content = safeContext.messages[0]?.content;
							if (typeof content === "string") safeUserMessage = content;
							return completeSimple(candidate.model, safeContext, {
								apiKey: registry.resolver(candidate.model, sessionId),
								sessionId,
								maxTokens,
								reasoning: toReasoningEffort(candidate.thinkingLevel),
							});
						},
					);
					// Reported per attempt: a transient retry was billed too and would otherwise be replaced.
					journal?.(attempt, safeUserMessage);
					return attempt;
				},
				{ provider: candidate.model.provider },
			);

			if (response.stopReason === "error") {
				logger.debug("commit-msg-generator: error", { model: candidate.model.id, error: response.errorMessage });
				continue;
			}

			let msg = "";
			for (const content of response.content) {
				if (content.type === "text") msg += content.text;
			}
			msg = msg.trim();
			if (!msg) continue;

			// Clean up: remove wrapping quotes, backticks, trailing period
			msg = msg.replace(/^[`"']|[`"']$/g, "").replace(/\.$/, "");

			logger.debug("commit-msg-generator: generated", { model: candidate.model.id, msg });
			return msg;
		} catch (err) {
			logger.debug("commit-msg-generator: error", {
				model: candidate.model.id,
				error: obfuscateTextWithBoundary(obfuscator, err instanceof Error ? err.message : String(err)),
			});
		}
	}

	return null;
}
