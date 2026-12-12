/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * The generic card for tools without a presenter: the tool label with a
 * one-line args summary as the head target, and the result's text as raw
 * output (`ansi`), or a muted "(no output)".
 *
 * Terminal look: `default` (`src/ui/styles/tools/default.ts`), which lists the
 * args (`term.args`, set by the tool block) when expanded.
 */
import type { TspTone } from "@oh-my-pi/pi-wire";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { argsSummaryChars, visibleArgKeys } from "./args";
import type { ToolPresenter, ToolResult, ToolView, ToolViewState } from "./contract";

/** Character budget of the head's args summary. */
const SUMMARY_CHARS = 160;

/** Result details the generic card understands. */
interface DefaultDetails {
	/** A synthetic placeholder for a call skipped to service steering input. */
	readonly skipped?: boolean;
	readonly source?: string;
}

function defaultHead(args: unknown, state: ToolViewState): ToolView["head"] {
	const label = state.renderContext?.label;
	const record =
		args !== null && typeof args === "object" && !Array.isArray(args) ? (args as Record<string, unknown>) : undefined;
	const summary = record && visibleArgKeys(record).length > 0 ? argsSummaryChars(record, SUMMARY_CHARS) : undefined;
	return {
		...(typeof label === "string" ? { title: label } : {}),
		...(summary ? { target: summary } : {}),
		targetKind: "text",
	};
}

/** The text a result carries (text blocks joined). */
export function resultText(result: ToolResult): string {
	let out = "";
	for (const block of result.content) {
		if (block.type !== "text" || block.text === undefined) continue;
		out = out ? `${out}\n${block.text}` : block.text;
	}
	return out;
}

/** Placeholder text for an audio or video block on cards without a native media viewer. */
export function formatMediaPlaceholder(block: {
	readonly type: string;
	readonly mimeType?: string;
	readonly durationSeconds?: number;
	readonly width?: number;
	readonly height?: number;
	readonly metadata?: {
		readonly durationSeconds?: number;
		readonly width?: number;
		readonly height?: number;
	};
}): string | undefined {
	if (block.type !== "audio" && block.type !== "video" && block.type !== "video_data") return undefined;
	const mime =
		typeof block.mimeType === "string" && block.mimeType.length > 0 ? replaceTabs(block.mimeType) : block.type;
	const durationSec = block.durationSeconds ?? block.metadata?.durationSeconds;
	const duration =
		typeof durationSec === "number" && Number.isFinite(durationSec) ? ` ${durationSec.toFixed(1)}s` : "";
	if (block.type === "audio") return `[Audio: [${mime}]${duration}]`;
	const width = block.width ?? block.metadata?.width;
	const height = block.height ?? block.metadata?.height;
	const dims =
		typeof width === "number" && typeof height === "number" && width > 0 && height > 0 ? ` ${width}x${height}` : "";
	return `[Video: [${mime}]${dims}${duration}]`;
}
export const defaultPresenter: ToolPresenter = {
	call: (args, state) => ({ head: defaultHead(args, state), term: { look: "default" } }),
	result: (result, state, args) => {
		const details = (result.details ?? undefined) as DefaultDetails | undefined;
		const skipped = details?.skipped === true || details?.source === "interrupt_skipped";
		const tone: TspTone | undefined = skipped ? "info" : result.isError ? "error" : undefined;
		const text = resultText(result).trimEnd();
		const media = result.content
			.map(block => formatMediaPlaceholder(block))
			.filter((label): label is string => label !== undefined);
		const output = [text, ...media].filter(Boolean).join("\n").trimEnd();
		return {
			head: defaultHead(args, state),
			...(tone ? { tone } : {}),
			body: output ? <ansi text={output} /> : <text spans={[{ t: "(no output)", s: "muted" }]} wrap="word" />,
			term: { look: "default" },
		};
	},
};
