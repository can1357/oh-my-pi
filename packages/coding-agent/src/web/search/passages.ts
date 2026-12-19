/**
 * Spotlight passages for `web_search`: in a Spotlight experiment session, the agent's own search call shows each
 * snippet longer than {@link SNIPPET_CHARS} as its most relevant passages instead of its head. Spotlight ranks every
 * passage of the call's long snippets in one request; the score-free coin, or a ranking that does not answer, ranks
 * them by the query's words instead. A held-out call shows the plain heads, and its journal entry records the
 * would-be passages.
 */
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { logger, truncate } from "@oh-my-pi/pi-utils";
import { shapingExperiment } from "../../spotlight";
import { buildCallContext, callSummary } from "../../spotlight/context";
import { RecordingScorer } from "../../spotlight/scorer";
import { countTokens } from "../../spotlight/shape";
import { words } from "../../spotlight/shape/lines";
import { SPOTLIGHT_ENTRY } from "../../spotlight/types";
import type { ToolSession } from "../../tools";
import { isAgentCall } from "../../tools/output-meta";
import { throwIfAborted } from "../../tools/tool-errors";
import type { SearchSource } from "./provider-types";

/** Longest snippet the search result shows whole; a longer one shows its head, or its passages under Spotlight. */
export const SNIPPET_CHARS = 240;

/** Passages one long snippet shows. */
const PASSAGES_PER_SOURCE = 2;

/** Longest text a long snippet's passages take, elision marks included. */
const EXCERPT_CHARS = PASSAGES_PER_SOURCE * SNIPPET_CHARS;

/** Longest passage: two of them and the three elision marks around them (`… `, ` … `, ` …`) fit {@link EXCERPT_CHARS}. */
const PASSAGE_CHARS = (EXCERPT_CHARS - 8) / PASSAGES_PER_SOURCE;

/** The call a search ranks its snippets for: the tool, its session, and the agent's tool context. */
export interface SnippetRankingCall {
	tool: Pick<AgentTool, "name" | "customWireName">;
	session: Pick<ToolSession, "spotlight" | "isToolActive" | "getCallContext" | "getToolCallIntent">;
	context: AgentToolContext | undefined;
}

/**
 * A snippet's passages: its lines with whitespace collapsed, a line longer than {@link PASSAGE_CHARS} broken at its
 * last space past half of that, and neighbouring short lines (table rows, list items) joined while they fit.
 */
function snippetPassages(snippet: string): string[] {
	const passages: string[] = [];
	for (const raw of snippet.split("\n")) {
		let line = raw.replace(/\s+/g, " ").trim();
		while (line) {
			let end = line.length;
			if (end > PASSAGE_CHARS) {
				const space = line.lastIndexOf(" ", PASSAGE_CHARS);
				end = space >= PASSAGE_CHARS / 2 ? space : PASSAGE_CHARS;
			}
			const part = line.slice(0, end);
			line = line.slice(end).trimStart();
			const last = passages.length - 1;
			if (last >= 0 && passages[last].length + 1 + part.length <= PASSAGE_CHARS) passages[last] += ` ${part}`;
			else passages.push(part);
		}
	}
	return passages;
}

/**
 * The {@link PASSAGES_PER_SOURCE} best-scored passages in snippet order (ties go to the earlier one), with `…` where
 * the snippet has text before, between, or after them.
 */
function excerpt(passages: readonly string[], scores: readonly number[]): string {
	const chosen = passages
		.map((_, i) => i)
		.sort((a, b) => scores[b] - scores[a] || a - b)
		.slice(0, PASSAGES_PER_SOURCE)
		.sort((a, b) => a - b);
	let text = chosen[0] > 0 ? "… " : "";
	for (const [k, i] of chosen.entries()) {
		if (k > 0) text += i === chosen[k - 1] + 1 ? " " : " … ";
		text += passages[i];
	}
	if (chosen[chosen.length - 1] < passages.length - 1) text += " …";
	return truncate(text, EXCERPT_CHARS);
}

/** Scores without Spotlight: the query words (`words`) each passage holds, a word fewer passages hold weighing more. */
function lexicalScores(items: readonly string[], query: string): number[] {
	const held = items.map(words);
	const weights = [...words(query)].flatMap(term => {
		const count = held.filter(set => set.has(term)).length;
		return count > 0 ? [[term, Math.log(1 + items.length / count)] as const] : [];
	});
	return held.map(set => weights.reduce((sum, [term, weight]) => (set.has(term) ? sum + weight : sum), 0));
}

/**
 * The result text with Spotlight passages in place of the cut snippets (the plain text for a held-out call), or
 * undefined when the call is not ranked and the caller renders it as usual. Ranks only the agent's own `web_search`
 * calls in a session whose Spotlight experiment shapes `web_search`, under the gates the tool wrapper shapes results
 * under; a call it ranks is claimed, so the wrapper does not shape it again, and journals one `spotlight:shape` entry
 * (`steps: ["passages"]`). Snippets pass the session's secret redaction whole, before they are split, so neither
 * Spotlight nor the model sees a secret cut across passages. Spotlight ranks for the call's intent, else its query.
 * `format` renders the result with the given snippets in place of the cut ones. Never throws but on abort.
 */
export async function rankSnippets(
	call: SnippetRankingCall | undefined,
	toolCallId: string,
	params: Record<string, unknown> & { query: string },
	sources: readonly SearchSource[],
	format: (snippets?: readonly (string | undefined)[]) => string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (!call) return undefined;
	const { tool, session, context } = call;
	if (!context?.spotlightShape || context.programmatic || !isAgentCall(tool, toolCallId, context)) return undefined;
	const experiment = shapingExperiment(session);
	if (!experiment?.shapesTool(tool.name)) return undefined;
	const secrets = context.toolSecrets;
	const snippets = sources.map(({ snippet }) => (snippet && secrets ? secrets.sanitizeText(snippet) : snippet));
	const passages = snippets.map(snippet =>
		snippet && snippet.length > SNIPPET_CHARS ? snippetPassages(snippet) : [],
	);
	const items = passages.flat();
	if (items.length === 0 || !experiment.claimCall(toolCallId)) return undefined;
	// Drawn only for calls with a snippet to rank, so held-out and score-free calls are random shares of those.
	const coins = experiment.drawCoins();
	const scorer = new RecordingScorer(experiment.client, experiment.thinking);
	const started = performance.now();
	try {
		const args = secrets?.sanitizeArguments(params, tool.name) ?? params;
		const source = callSummary(tool.name, args);
		const called =
			session.getCallContext?.(toolCallId, source) ??
			buildCallContext([], toolCallId, source, session.getToolCallIntent?.(toolCallId));
		const ctx = called.intent.trim() ? called : { ...called, intent: String(args.query) };
		const scored = coins.scoreFree ? null : await scorer.score(items, ctx, signal);
		// The client reports a cancelled request as a transport failure: a cancelled call is not a fallback.
		throwIfAborted(signal);
		const scores = scored ?? lexicalScores(items, `${String(args.query)} ${called.intent}`);
		let at = 0;
		const excerpts = passages.map(list => {
			if (list.length === 0) return undefined;
			at += list.length;
			return excerpt(list, scores.slice(at - list.length, at));
		});
		const plain = format();
		const shown = format(excerpts);
		const whole = format(snippets);
		experiment.log(SPOTLIGHT_ENTRY.shape, {
			toolCallId,
			tool: tool.name,
			steps: ["passages"],
			inChars: whole.length,
			outChars: shown.length,
			inTokens: countTokens(whole),
			outTokens: countTokens(shown),
			ms: Math.round(performance.now() - started),
			spotlight: { ...scorer.usage, costUsd: Number(scorer.usage.costUsd.toFixed(8)) },
			stats: {
				sources: excerpts.filter(text => text !== undefined).length,
				passages: items.length,
				...(scored === null && !coins.scoreFree ? { fallbacks: 1 } : {}),
			},
			plainChars: plain.length,
			plainTokens: countTokens(plain),
			...(coins.holdout ? { holdout: true } : {}),
			...(coins.scoreFree ? { scoreFree: true } : {}),
		});
		return coins.holdout ? plain : shown;
	} catch (error) {
		throwIfAborted(signal);
		logger.warn("spotlight: ranking search snippets failed; keeping their heads", { error: String(error) });
		return undefined;
	}
}
