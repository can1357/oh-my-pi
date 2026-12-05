import { completeSimple } from "@oh-my-pi/pi-ai";
import { prompt } from "@oh-my-pi/pi-utils";
import { settings as defaultSettings, type Settings } from "../../../../config/settings";
import type { CustomCommandContext } from "../../../../extensibility/custom-commands/types";
import { journalCompletion } from "../../../../session/model-usage-journal";
import type { SecretObfuscator } from "../../../../secrets/obfuscator";
import { completeWithSecretBoundary } from "../../../../secrets/side-completion";
import summaryPrompt from "./prompts/text-summary.md" with { type: "text" };
import { normalizeTextReviewContextSummary } from "./text-review";

type SummaryContext = Pick<CustomCommandContext, "model" | "modelRegistry" | "sessionManager"> & {
	obfuscator?: SecretObfuscator;
	settings?: Settings;
};

/** Generate grounding context with the selected session model, never a hidden fallback model. */
export async function generateTextReviewContextSummary(
	ctx: SummaryContext,
	sourceText: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	const model = ctx.model;
	if (!model) return undefined;

	const timeout = AbortSignal.timeout(60_000);
	const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
	// The command context types its manager read-only; the session manager behind it journals, any other is skipped.
	const journal = journalCompletion(ctx.sessionManager, { purpose: "annotate-summary" });
	let safeSourceText = sourceText;
	const message = await completeWithSecretBoundary(
		{
			systemPrompt: [prompt.render(summaryPrompt)],
			messages: [{ role: "user", content: sourceText, timestamp: Date.now() }],
		},
		{ obfuscator: ctx.obfuscator, settings: ctx.settings ?? defaultSettings },
		safeContext => {
			const content = safeContext.messages[0]?.content;
			if (typeof content === "string") safeSourceText = content;
			return completeSimple(model, safeContext, {
				apiKey: ctx.modelRegistry.resolver(model, ctx.sessionManager.getSessionId()),
				disableReasoning: true,
				maxTokens: 512,
				signal: requestSignal,
			});
		},
	);
	journal?.(message, safeSourceText);
	if (message.stopReason === "error" || message.stopReason === "aborted") return undefined;
	const completion = message.content
		.filter((part): part is Extract<(typeof message.content)[number], { type: "text" }> => part.type === "text")
		.map(part => part.text)
		.join("");
	return normalizeTextReviewContextSummary(completion) || undefined;
}
