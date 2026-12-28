/**
 * The cheap-model side of job widgets: one toolless request to the `widget`
 * role (aliasing `smol`) with a forced `respond` call carrying the spec
 * schema, fed the job's brief and redacted output samples.
 */
import { formatBytes, prompt, truncate } from "@oh-my-pi/pi-utils";
import { extractTextContent, extractToolCall, parseJsonPayload } from "../commit/utils";
import systemPrompt from "../prompts/system/job-widget-system.md" with { type: "text" };
import userPrompt from "../prompts/system/job-widget-user.md" with { type: "text" };
import { CREDENTIAL_PATTERNS } from "../secrets/patterns";
import { completeSideRequest, type SideRequestOptions } from "../session/side-request";
import type { JobWidgetSourceSample } from "./runtime";
import { JOB_WIDGET_SPEC_SCHEMA, type JobWidgetSpec } from "./spec";
import type { JobWidgetBrief } from "./types";

/** What the author is asked to write a spec for. */
export interface JobWidgetAuthorRequest {
	jobId: string;
	brief: JobWidgetBrief;
	/** Per source: first and last lines, most active first; raw (the author redacts). */
	sources: readonly JobWidgetSourceSample[];
	/** Re-authoring: the spec in place and why it is being replaced (`no rule matched the last 200 lines`). */
	previous?: { spec: JobWidgetSpec; reason: string };
	/** Retry: the rejected answer and what was wrong with it. */
	rejected?: { answer: string; errors: string[] };
}

/**
 * Writes one candidate spec (unvalidated; the registry validates and retries
 * once). Resolves `undefined` when no model can write specs at all, which
 * stops further requests for the job.
 */
export type JobWidgetAuthor = (request: JobWidgetAuthorRequest, signal: AbortSignal) => Promise<unknown>;

const RESPOND_TOOL = "respond";
const MAX_BRIEF_CHARS = 1500;
const MAX_SAMPLE_LINE_CHARS = 300;
const MAX_SAMPLE_BYTES = 12 * 1024;
/** Lines of one shape (same text but for its digits and spacing) the head, and the tail, of a source keep. */
const MAX_SHAPE_REPEATS = 3;
/** Output cap of a spec request: the largest valid spec stays well under it, a runaway answer does not. */
const MAX_SPEC_TOKENS = 3000;

const CREDENTIAL_REGEXES = CREDENTIAL_PATTERNS.map(pattern => ({
	name: pattern.name,
	regex: new RegExp(pattern.source, `g${pattern.flags ?? ""}`),
}));

/**
 * Text bound for the author model with secrets removed: the session's secret
 * obfuscator when it has secrets, then the built-in credential shapes
 * (`[GitHubToken redacted]`), which apply even with secret handling off.
 */
export function redactWidgetSample(text: string, obfuscate?: (text: string) => string): string {
	let out = obfuscate ? obfuscate(text) : text;
	for (const { name, regex } of CREDENTIAL_REGEXES) {
		regex.lastIndex = 0;
		if (regex.test(out)) out = out.replace(regex, `[${name} redacted]`);
	}
	return out;
}

/** Template context of `job-widget-user.md`. */
interface PromptSource {
	id: string;
	label: string;
	size: string;
	lines: number;
	omitted: number;
	head: string[];
	tail: string[];
}

/**
 * Sample lines for the prompt: each line redacted and cut at 300 chars, the
 * first lines then the last per source, most active source first, ≤ 12 KB in
 * total with every source getting a fair share of what is left. The head and
 * the tail each keep at most three lines of one shape (a progress line
 * repeating with new numbers), so a busy source shows its distinct lines
 * rather than one line many times. Lines that would open or close the
 * prompt's code fence are left out.
 */
export function buildPromptSources(
	sources: readonly JobWidgetSourceSample[],
	redact: (text: string) => string,
): PromptSource[] {
	let budget = MAX_SAMPLE_BYTES;
	return sources.map((source, index) => {
		const share = Math.floor(budget / (sources.length - index));
		const take = (lines: readonly string[], limit: number): string[] => {
			const out: string[] = [];
			const shapes = new Map<string, number>();
			let used = 0;
			for (const line of lines) {
				const trimmed = line.trimStart();
				if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) continue;
				const shape = trimmed.replace(/\d+/g, "0").replace(/\s+/g, " ");
				const repeats = shapes.get(shape) ?? 0;
				if (repeats >= MAX_SHAPE_REPEATS) continue;
				shapes.set(shape, repeats + 1);
				const sample = truncate(redact(line), MAX_SAMPLE_LINE_CHARS);
				const bytes = Buffer.byteLength(sample) + 1;
				if (used + bytes > limit) break;
				used += bytes;
				out.push(sample);
			}
			budget -= used;
			return out;
		};
		// The newest lines show what the job prints now (and what drifted); they get two thirds of the
		// share first, newest backwards, and the first lines get what is left.
		const tail = take(
			source.tail.slice().reverse(),
			source.head.length > 0 ? Math.floor((share * 2) / 3) : share,
		).reverse();
		const tailBytes = tail.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
		const head = take(source.head, share - tailBytes);
		return {
			id: source.id,
			label: redact(source.label),
			size: formatBytes(source.size),
			lines: source.lines,
			omitted: Math.max(0, source.lines - head.length - tail.length),
			head,
			tail,
		};
	});
}

/** The `job-widget-user.md` prompt for a request. */
export function renderJobWidgetPrompt(request: JobWidgetAuthorRequest, redact: (text: string) => string): string {
	const { brief } = request;
	const excerpt = (text: string | undefined): string | undefined =>
		text?.trim() ? truncate(redact(text.trim()), MAX_BRIEF_CHARS) : undefined;
	return prompt.render(userPrompt, {
		command: excerpt(brief.command),
		task: excerpt(brief.task),
		intent: excerpt(brief.intent),
		watch: excerpt(brief.watch),
		stage: excerpt(brief.stage),
		sources: buildPromptSources(request.sources, redact),
		previous: request.previous && {
			reason: request.previous.reason,
			spec: JSON.stringify(request.previous.spec),
		},
		rejected: request.rejected && {
			answer: truncate(redact(request.rejected.answer), 4000),
			errors: request.rejected.errors,
		},
	});
}

/** The session plumbing of a `widget`-role request ({@link completeSideRequest}), plus the session's secret obfuscation. */
export interface ModelJobWidgetAuthorOptions extends SideRequestOptions {
	/** The session's secret obfuscation, when secret handling is on. */
	obfuscate?: () => ((text: string) => string) | undefined;
}

/** A {@link JobWidgetAuthor} backed by the `widget` model role. */
export function createModelJobWidgetAuthor(options: ModelJobWidgetAuthorOptions): JobWidgetAuthor {
	return async (request, signal) => {
		const obfuscate = options.obfuscate?.();
		const redact = (text: string): string => redactWidgetSample(text, obfuscate);
		const response = await completeSideRequest(
			options,
			{
				role: "widget",
				systemPrompt,
				prompt: renderJobWidgetPrompt(request, redact),
				tools: [
					{
						name: RESPOND_TOOL,
						description: "Install the widget spec for this job.",
						parameters: JOB_WIDGET_SPEC_SCHEMA,
						strict: false,
					},
				],
				maxTokens: MAX_SPEC_TOKENS,
				toolChoice: { type: "tool", name: RESPOND_TOOL },
				oneshotKind: "job_widget",
			},
			signal,
		);
		if (!response) return undefined;
		const call = extractToolCall(response, RESPOND_TOOL);
		if (call) return call.arguments;
		const text = extractTextContent(response);
		if (!text) throw new Error("widget spec request returned nothing");
		return parseJsonPayload(text);
	};
}
