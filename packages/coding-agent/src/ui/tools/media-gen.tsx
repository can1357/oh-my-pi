/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Generate Media: an image request's subject, the words to speak, a hosted model or job, or a model
 * search as the head target; the saved files with their sizes, the job's queue state while it runs, or the
 * refusal under it. Generated images follow the card. Saved sessions also hold calls of the former
 * `generate_image` and `tts` tools, which the default card draws.
 *
 * Terminal look: `default` (`src/ui/styles/tools/default.ts`).
 */
import { formatBytes } from "@oh-my-pi/pi-utils";
import type { SavedMedia } from "../../tools/media-files";
import { PREVIEW_LIMITS, sanitizeDisplayWarning, shortenPath } from "../../utils/render-utils";
import type { ToolHead, ToolPresenter } from "./contract";
import { resultText } from "./default";
import { registerToolPresenter } from "./registry";

/** Call args, possibly still streaming. */
interface MediaGenArgs {
	readonly op?: unknown;
	readonly subject?: unknown;
	readonly text?: unknown;
	readonly query?: unknown;
	readonly kind?: unknown;
	readonly model?: unknown;
	readonly id?: unknown;
}

function headSubject(args: MediaGenArgs): unknown[] {
	switch (args.op) {
		case "models":
			return [args.kind, args.query];
		case "job":
			return [args.id];
		case "schema":
		case "run":
			return [args.model];
		case "speech":
			return [args.text];
		default:
			// A tool with a single operation has no `op`: an image has a subject, speech only text.
			return [args.subject ?? args.text];
	}
}

function mediaHead(args: MediaGenArgs = {}): ToolHead {
	const target = headSubject(args)
		.filter(part => typeof part === "string" && part !== "")
		.join(" ");
	return {
		title: "Generate Media",
		...(target ? { target: sanitizeDisplayWarning(target) } : {}),
		targetKind: "text",
		...(args.op === "models" || args.op === "schema" || args.op === "job" ? { meta: [args.op] } : {}),
	};
}

/** Presenter of `generate_media` calls in saved sessions; the `media` eval prelude replaced that tool. */
export const mediaGenPresenter: ToolPresenter<MediaGenArgs, { files?: SavedMedia[] }> = {
	merge: true,
	call: args => ({ head: mediaHead(args), term: { look: "default" } }),
	result(result, state, args) {
		const files = result.details?.files;
		// A result with files that could not be saved explains itself in its text.
		const lines =
			files?.length && !result.isError
				? files.map(file => `${sanitizeDisplayWarning(shortenPath(file.path))} (${formatBytes(file.size)})`)
				: resultText(result)
						.split("\n")
						.map(line => sanitizeDisplayWarning(line));
		const shown = state.expanded || result.isError ? lines : lines.slice(0, PREVIEW_LIMITS.COLLAPSED_ITEMS);
		if (shown.length < lines.length) shown.push(`… ${lines.length - shown.length} more`);
		return {
			head: mediaHead(args),
			...(result.isError ? { tone: "error" as const } : {}),
			body: <text spans={[{ s: result.isError ? "error" : "muted", t: shown.join("\n") }]} wrap="word" />,
			term: { look: "default" },
		};
	},
};

registerToolPresenter("generate_media", mediaGenPresenter);
