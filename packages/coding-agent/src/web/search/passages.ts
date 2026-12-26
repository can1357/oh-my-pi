/**
 * Spotlight passages for `web_search`: in a Spotlight experiment session, the agent's own search call shows each
 * snippet longer than {@link SNIPPET_CHARS} as its most relevant passages instead of its head. Spotlight ranks every
 * passage of the call's long snippets in one request; the score-free coin, or a ranking that does not answer, ranks
 * them by the query's words instead. The call is traced and journaled like any shaped result: a held-out call shows
 * the plain heads, and its trace keeps the would-be passages.
 */
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import { journalShape, shapingExperiment } from "../../spotlight";
import { buildCallContext, callSummary } from "../../spotlight/context";
import { RecordingScorer } from "../../spotlight/scorer";
import { countTokens, noteCall, noteShown, SHORT_CHARS, syncSeen } from "../../spotlight/shape";
import { words } from "../../spotlight/shape/lines";
import type { ToolSession } from "../../tools";
import { keptRanges, type SpotlightDetails } from "../../tools/details/spotlight";
import { isAgentCall } from "../../tools/output-meta";
import { throwIfAborted } from "../../tools/tool-errors";
import type { SearchSource } from "./provider-types";
import { SNIPPET_CHARS } from "./types";

/** Passages one long snippet shows. */
const PASSAGES_PER_SOURCE = 2;

/** Longest text a long snippet's passages take, elision marks included. */
const EXCERPT_CHARS = PASSAGES_PER_SOURCE * SNIPPET_CHARS;

/** Longest passage: two of them and the three elision marks around them (`… `, ` … `, ` …`) fit {@link EXCERPT_CHARS}. */
const PASSAGE_CHARS = (EXCERPT_CHARS - 8) / PASSAGES_PER_SOURCE;

/**
 * Most passage text one ranking request carries (about 16k tokens, past every captured multi-KB result set): a call
 * with more is left to the generic shaping every other tool result gets, which keeps the search path's request bounded.
 */
const RANK_INPUT_CHARS = 64_000;

/** The call a search ranks its snippets for: the tool, its session, and the agent's tool context. */
export interface SnippetRankingCall {
	tool: Pick<AgentTool, "name" | "customWireName">;
	session: Pick<
		ToolSession,
		"spotlight" | "isToolActive" | "getCallContext" | "getToolCallIntent" | "getContextMessages"
	>;
	context: AgentToolContext | undefined;
}

/** A ranked call's text, and the trace its details keep (`details.spotlight`). */
export interface RankedSnippets {
	text: string;
	spotlight: SpotlightDetails;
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
				// A hard break never splits a surrogate pair (emoji, CJK extension characters).
				const code = line.charCodeAt(end - 1);
				if (code >= 0xd800 && code <= 0xdbff) end--;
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
 * The best-scored passage, and the next best up to {@link PASSAGES_PER_SOURCE} while the text stays within `cap`
 * (ties go to the earlier one), in snippet order with `…` where the snippet has text before, between, or after them.
 * One passage always fits {@link SNIPPET_CHARS}.
 */
function excerpt(passages: readonly string[], scores: readonly number[], cap: number): string {
	const ranked = passages.map((_, i) => i).sort((a, b) => scores[b] - scores[a] || a - b);
	let chosen = ranked.slice(0, 1);
	for (const next of ranked.slice(1, PASSAGES_PER_SOURCE)) {
		const wider = [...chosen, next].sort((a, b) => a - b);
		if (marked(passages, wider).length <= cap) chosen = wider;
	}
	return marked(passages, chosen);
}

/** `chosen` passages (in snippet order) joined, with `…` where the snippet has text before, between, or after them. */
function marked(passages: readonly string[], chosen: readonly number[]): string {
	let text = chosen[0] > 0 ? "… " : "";
	for (const [k, i] of chosen.entries()) {
		if (k > 0) text += i === chosen[k - 1] + 1 ? " " : " … ";
		text += passages[i];
	}
	return chosen[chosen.length - 1] < passages.length - 1 ? `${text} …` : text;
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
 * The result text with Spotlight passages in place of the cut snippets (the plain text for a held-out call) and its
 * trace, or undefined when the call is not ranked and the caller renders it as usual. Ranks only the agent's own
 * `web_search` calls in a session whose Spotlight experiment shapes `web_search`, under the gates the tool wrapper
 * shapes results under, and only results the generic shaper would pass whole: a plain result over its short size
 * ({@link SHORT_CHARS}) or passages over {@link RANK_INPUT_CHARS} are left to that shaper. The passages grow the result
 * by at most the room the plain one leaves under that size.
 *
 * A ranked call is claimed, so the wrapper does not shape it again: it notes the call and what the model was shown in
 * the session's shaping state and journals one `spotlight:shape` entry (`steps: ["passages"]`) as shaping does, with
 * the whole snippets saved as its original (and a held-out call's would-be text beside it); a failure after the
 * claim keeps the plain text and journals the error. Snippets pass the session's secret redaction whole, before they
 * are split, so neither Spotlight nor the model sees a secret cut across passages. Spotlight ranks for the call's
 * intent, else its query. `format` renders the result with the given snippets in place of the cut ones. Never throws
 * but on abort.
 */
export async function rankSnippets(
	call: SnippetRankingCall | undefined,
	toolCallId: string,
	params: Record<string, unknown> & { query: string },
	sources: readonly SearchSource[],
	format: (snippets?: readonly (string | undefined)[]) => string,
	signal?: AbortSignal,
): Promise<RankedSnippets | undefined> {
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
	const ranked = passages.filter(list => list.length > 0).length;
	if (ranked === 0 || items.reduce((sum, item) => sum + item.length, 0) > RANK_INPUT_CHARS) return undefined;
	// A snippet redaction shortened to the head's size is shown whole, so no head cuts a secret short of its redaction.
	const masked = snippets.map((redacted, i) =>
		redacted && redacted.length <= SNIPPET_CHARS && (sources[i].snippet?.length ?? 0) > SNIPPET_CHARS
			? redacted
			: undefined,
	);
	const plain = format(masked);
	if (plain.length > SHORT_CHARS || !experiment.claimCall(toolCallId)) return undefined;
	// Drawn only for calls with a snippet to rank, so held-out and score-free calls are random shares of those.
	const coins = experiment.drawCoins();
	const scorer = new RecordingScorer(experiment.client, experiment.thinking);
	const state = experiment.shapeState;
	const started = performance.now();
	const coinFields = { ...(coins.holdout ? { holdout: true } : {}), ...(coins.scoreFree ? { scoreFree: true } : {}) };
	try {
		const args = secrets?.sanitizeArguments(params, tool.name) ?? params;
		const source = callSummary(tool.name, args);
		const called =
			session.getCallContext?.(toolCallId, source) ??
			buildCallContext([], toolCallId, source, session.getToolCallIntent?.(toolCallId));
		const messages = session.getContextMessages?.();
		if (messages) syncSeen(state, messages);
		noteCall(state, called, tool.name, source, toolCallId);
		const ctx = called.intent.trim() ? called : { ...called, intent: String(args.query) };
		const scored = coins.scoreFree ? null : await scorer.score(items, ctx, signal);
		// The client reports a cancelled request as a transport failure: a cancelled call is not a fallback.
		throwIfAborted(signal);
		const scores = scored ?? lexicalScores(items, `${String(args.query)} ${called.intent}`);
		// Each source's share of the room under the short size; one passage never grows past its head.
		const cap = Math.min(EXCERPT_CHARS, SNIPPET_CHARS + Math.floor((SHORT_CHARS - plain.length) / ranked));
		let at = 0;
		const excerpts = passages.map((list, i) => {
			if (list.length === 0) return masked[i];
			at += list.length;
			return excerpt(list, scores.slice(at - list.length, at), cap);
		});
		const shown = format(excerpts);
		const whole = format(snippets);
		const plainTokens = countTokens(plain);
		const outTokens = countTokens(shown);
		const spotlight: SpotlightDetails = {
			tool: tool.name,
			steps: ["passages"],
			inChars: whole.length,
			outChars: shown.length,
			inTokens: countTokens(whole),
			outTokens,
			plainChars: plain.length,
			plainTokens,
			savedTokens: plainTokens - outTokens,
			...coinFields,
		};
		if (scorer.params) spotlight.request = scorer.params;
		// The sink and seen-line keys need the same redaction the wrapper gives the result.
		const redact = (text: string) => (secrets ? secrets.sanitizeText(text) : text);
		const safeShown = redact(shown);
		try {
			const shownLines = new Set(safeShown.split("\n"));
			const lines = redact(whole).split("\n");
			spotlight.original = {
				url: await experiment.sink.save(lines.join("\n"), tool.name),
				lines: lines.length,
				start: 1,
				heat: "",
				kept: keptRanges(lines.map(line => shownLines.has(line))),
				...(coins.holdout ? { shapedUrl: await experiment.sink.save(safeShown, tool.name) } : {}),
			};
		} catch (caught) {
			logger.debug("spotlight: original not saved", { tool: tool.name, error: String(caught) });
		}
		const text = coins.holdout ? plain : shown;
		noteShown(state, coins.holdout ? redact(plain) : safeShown, toolCallId);
		journalShape(experiment, toolCallId, spotlight, {
			ms: Math.round(performance.now() - started),
			usage: scorer.usage,
			stats: {
				sources: ranked,
				passages: items.length,
				...(scored === null && !coins.scoreFree ? { fallbacks: 1 } : {}),
			},
			errors: [],
		});
		return { text, spotlight };
	} catch (error) {
		throwIfAborted(signal);
		const message = error instanceof Error ? error.message : String(error);
		logger.warn("spotlight: ranking search snippets failed; keeping their heads", { error: message });
		const tokens = countTokens(plain);
		const spotlight: SpotlightDetails = {
			tool: tool.name,
			steps: ["none"],
			inChars: plain.length,
			outChars: plain.length,
			inTokens: tokens,
			outTokens: tokens,
			plainChars: plain.length,
			plainTokens: tokens,
			savedTokens: 0,
			// Nothing was cut, so nothing was held out.
			...(coins.scoreFree ? { scoreFree: true } : {}),
		};
		journalShape(experiment, toolCallId, spotlight, {
			ms: Math.round(performance.now() - started),
			usage: scorer.usage,
			stats: {},
			errors: [message],
		});
		return { text: plain, spotlight };
	}
}
