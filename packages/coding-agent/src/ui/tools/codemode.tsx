/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `codemode`: one QuickJS script run that calls other tools. Each call is one run box: the
 * script source, a compact row per nested tool call (`id`, `name`, `status`, `durationMs`,
 * `error`), and the script's output or error as the run result, under a foot with the state and
 * wall time.
 *
 * Terminal look: `codemode` (styled by the shared run-box styles).
 */
import type { JSXNode } from "@oh-my-pi/pi-tui";
import type { TspSpan } from "@oh-my-pi/pi-wire";
import type { CodemodeFailureKind, CodemodeNestedCall, CodemodeToolDetails } from "../../codemode/runtime";
import { type OutputMeta, stripOutputNotice } from "../../tools/output-meta-format";
import { imageSize } from "../transcript/tool-block";
import type { ToolHead, ToolPresenter, ToolResult, ToolView, ToolViewState } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";
import { RunBox, RunFoot, type RunFootProps, RunInput, RunOutput, type RunState } from "./run";

interface CodemodeArgs {
	readonly code?: string;
}

/** Terminal-only facts of a codemode run (`term`). */
export interface CodemodeTerm {
	readonly look: "codemode";
	readonly phase: "call" | "result";
	readonly code: string;
	readonly calls: readonly CodemodeNestedCall[];
	readonly output?: string;
	readonly images?: readonly { readonly mimeType: string; readonly width?: number; readonly height?: number }[];
	readonly notice?: string;
	readonly outputTruncated?: { readonly maxOutputTokens: number };
	readonly maxToolCalls?: number;
	readonly meta?: OutputMeta;
	readonly failureKind?: CodemodeFailureKind;
	readonly previewLines?: number;
}

interface CodemodeImage {
	readonly data: string;
	readonly mimeType: string;
}

const DEFAULT_PREVIEW_LINES = 8;
const MAX_COLLAPSED_CALLS = 8;

function resultImages(result: ToolResult<CodemodeToolDetails>): CodemodeImage[] {
	const images: CodemodeImage[] = [];
	for (const block of result.content) {
		const image = block as { type?: unknown; data?: unknown; mimeType?: unknown };
		if (image.type !== "image" || typeof image.data !== "string" || image.data.length === 0) continue;
		images.push({ data: image.data, mimeType: typeof image.mimeType === "string" ? image.mimeType : "image/png" });
	}
	return images;
}

/** One nested call as a compact status row. */
function callRow(call: CodemodeNestedCall, index: number, expanded: boolean): JSXNode {
	const spans: TspSpan[] = [
		{ t: `#${index + 1}`, s: "muted" },
		{ t: ` ${call.name}`, s: "toolTitle" },
	];
	if (call.args) spans.push({ t: ` ${call.args}`, s: "dim" });
	spans.push({
		t: ` ${call.status}`,
		s: call.status === "ok" ? "success" : call.status === "error" ? "error" : "muted",
	});
	if (call.durationMs !== undefined) spans.push({ t: ` ${Math.max(0, Math.round(call.durationMs))}ms`, s: "muted" });
	if (call.error) spans.push({ t: ` ${call.error}`, s: "error" });
	if (expanded) spans.push({ t: ` ${call.id}`, s: "muted" });
	return <text key={`call-${call.id}`} role="omp.tool.codemode.call" spans={spans} wrap="word" />;
}

/** The script's text output without its outer truncation notice (the foot names the spill). */
function scriptOutput(result: ToolResult<CodemodeToolDetails>, meta: OutputMeta | undefined): string {
	const raw = resultText(result);
	// The header the tool prepends is a fixed three lines: state, wall time, `Output:`.
	const body = raw.replace(/^Script (?:completed|failed)\nWall time [^\n]*\nOutput:\n/u, "");
	return stripOutputNotice(body, meta).trimEnd();
}

function runState(result: ToolResult<CodemodeToolDetails>, state: ToolViewState): RunState {
	if (state.cancelled === true) return "cancelled";
	if (state.isPartial) return "running";
	if (result.isError) {
		if (result.details?.failureKind === "timeout") return "timed-out";
		if (result.details?.failureKind === "aborted") return "cancelled";
		// Historical results predate `failureKind`; the message is the fallback signal.
		return resultText(result).includes("Script timed out") ? "timed-out" : "failed";
	}
	return "done";
}

function codemodeHead(details: CodemodeToolDetails | undefined): ToolHead {
	const calls = details?.calls ?? [];
	const failed = calls.filter(call => call.status === "error" || call.status === "cancelled").length;
	return {
		title: "Codemode",
		badges: [{ text: "js" }],
		...(calls.length > 0
			? { meta: [`${calls.length} call${calls.length === 1 ? "" : "s"}${failed > 0 ? ` · ${failed} failed` : ""}`] }
			: {}),
	};
}

function callView(args: CodemodeArgs, state: ToolViewState): ToolView {
	const code = typeof args.code === "string" ? args.code : "";
	const foot: RunFootProps | undefined = state.executionStarted
		? { state: state.cancelled ? "cancelled" : "running", elapsedMs: state.elapsedMs }
		: undefined;
	return {
		head: codemodeHead(undefined),
		body: (
			<RunBox nodeKey="codemode">
				{code.trim().length > 0 && <RunInput source={code} role="omp.tool.codemode.input" lang="js" wrap={false} />}
				{foot && <RunFoot {...foot} />}
			</RunBox>
		),
		preview: "children",
		term: { look: "codemode", phase: "call", code, calls: [] } satisfies CodemodeTerm,
	};
}

function resultView(result: ToolResult<CodemodeToolDetails>, state: ToolViewState, args?: CodemodeArgs): ToolView {
	const details = result.details;
	const context = state.renderContext as
		| { readonly previewLines?: number; readonly frozen?: boolean; readonly expanded?: boolean }
		| undefined;
	const previewLines = context?.previewLines ?? DEFAULT_PREVIEW_LINES;
	const expanded = context?.expanded ?? state.expanded;
	const stateWord = runState(result, state);
	const meta = details?.meta;
	const output = scriptOutput(result, meta);
	const facts: string[] = [];
	if (details?.notice) facts.push(details.notice);
	if (details?.outputTruncated) facts.push(`output budget ${details.outputTruncated.maxOutputTokens} tokens`);
	if (details?.maxToolCalls) facts.push(`call budget ${details.maxToolCalls}`);
	const code = typeof args?.code === "string" ? args.code : "";
	const calls = details?.calls ?? [];
	const images = resultImages(result).map(image => {
		const bytes = Buffer.from(image.data, "base64");
		const size = imageSize(bytes);
		return { mimeType: image.mimeType, ...(size ? { width: size.w, height: size.h } : {}) };
	});
	const visibleCalls = expanded ? calls : calls.slice(-MAX_COLLAPSED_CALLS);
	const hiddenCalls = calls.length - visibleCalls.length;
	return {
		head: codemodeHead(details),
		body: (
			<RunBox
				nodeKey="codemode"
				tone={stateWord === "failed" ? "error" : stateWord === "timed-out" ? "warning" : undefined}
			>
				{code.trim().length > 0 && <RunInput source={code} role="omp.tool.codemode.input" lang="js" wrap={false} />}
				{calls.length > 0 && (
					<col key="calls" role="omp.tool.codemode.calls" gap="none">
						{hiddenCalls > 0 && (
							<text
								key="calls-earlier"
								role="omp.tool.codemode.calls-earlier"
								spans={[{ t: `… ${hiddenCalls} earlier calls`, s: "muted" }]}
							/>
						)}
						{visibleCalls.map((call, i) => callRow(call, calls.length - visibleCalls.length + i, expanded))}
					</col>
				)}
				{output.length > 0 && (
					<RunOutput output={output} role="omp.tool.codemode.output" previewLines={previewLines} />
				)}
				<RunFoot state={stateWord} elapsedMs={state.elapsedMs} facts={facts} meta={meta} />
			</RunBox>
		),
		preview: "children",
		term: {
			look: "codemode",
			phase: "result",
			code,
			calls,
			...(output.length > 0 ? { output } : {}),
			...(images.length > 0 ? { images } : {}),
			...(details?.notice ? { notice: details.notice } : {}),
			...(details?.outputTruncated ? { outputTruncated: details.outputTruncated } : {}),
			...(details?.maxToolCalls ? { maxToolCalls: details.maxToolCalls } : {}),
			...(meta ? { meta } : {}),
			...(details?.failureKind ? { failureKind: details.failureKind } : {}),
			previewLines,
		} satisfies CodemodeTerm,
	};
}

export const codemodePresenter: ToolPresenter<CodemodeArgs, CodemodeToolDetails> = {
	merge: true,
	streamsBody: true,
	call: callView,
	result: resultView,
};

registerToolPresenter("codemode", codemodePresenter);
