/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Session: the op the model ran on its own session or repository (`rename`,
 * `move`, `worktree_*`) over the tool's result lines. Home paths shorten to
 * `~`, control sequences drop, and the rows are bounded because a result can
 * embed a long model-supplied path or a multi-line VCS message.
 *
 * Terminal look: the generic `default` card, titled with the op; its args
 * summary shows the title, branch or path the call carried.
 */
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import type { ToolPresenter, ToolResult, ToolView } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";
import {
	formatMoreItems,
	PREVIEW_LIMITS,
	sanitizeDisplayLines,
	shortenEmbeddedPaths,
	TRUNCATE_LENGTHS,
} from "../../utils/render-utils";

const TITLE = "Session";

/** Arguments the `session` tool is called with, as far as the presenter reads them. */
export interface SessionArgs {
	readonly op?: unknown;
}

/** Details the `session` tool attaches to its results. */
export interface SessionPresenterDetails {
	readonly op?: unknown;
}

/** `worktree create`, `rename`; `op` arrives from streamed, possibly malformed arguments, so it is checked, sanitized and bounded. */
function opLabel(op: unknown): string {
	if (typeof op !== "string") return "?";
	const text = sanitizeDisplayLines(op).join(" ").replaceAll("_", " ").trim();
	return truncate(text || "?", TRUNCATE_LENGTHS.TITLE);
}

function head(op: unknown): ToolView["head"] {
	return { title: `${TITLE} ${opLabel(op)}` };
}

/** The result's non-empty lines: control sequences stripped, home paths shortened, each cut to the line budget. */
function resultLines(text: string): string[] {
	return sanitizeDisplayLines(shortenEmbeddedPaths(text))
		.filter(line => line.trim() !== "")
		.map(line => truncate(line, TRUNCATE_LENGTHS.LONG));
}

/** Lines capped at `limit`; the rest collapse into the standard omitted-items marker. */
function boundedLines(lines: readonly string[], limit: number, noun: string): string[] {
	if (lines.length <= limit) return [...lines];
	return [...lines.slice(0, limit), formatMoreItems(lines.length - limit, noun)];
}

function present(result: ToolResult<SessionPresenterDetails>, args: SessionArgs | undefined): ToolView {
	const op = result.details?.op ?? args?.op;
	const lines = boundedLines(resultLines(resultText(result)), PREVIEW_LIMITS.EXPANDED_LINES, "worktree");
	const body = lines.length > 0 ? lines.join("\n") : result.isError ? "Session tool failed" : undefined;
	return {
		head: head(op),
		...(result.isError ? { tone: "error" as const } : {}),
		...(body === undefined ? {} : { body: <ansi text={body} /> }),
		term: { look: "default" },
	};
}

export const sessionPresenter: ToolPresenter<SessionArgs, SessionPresenterDetails> = {
	merge: true,
	call: args => ({ head: head(args.op), term: { look: "default" } }),
	result: (result, _state, args) => present(result, args),
};

registerToolPresenter("session", sessionPresenter);
