import { describe, expect, it, vi } from "bun:test";
import { CompactionCancelledError } from "@oh-my-pi/pi-agent-core/compaction";
import type { CompactOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { buildTuiBuiltinSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";

const acp = () => {
	const compact = vi.fn(async (_instructions?: string, _options?: CompactOptions) => {});
	const backgroundTasks: Promise<void>[] = [];
	const h = acpSlash({ compact, getContextUsage: () => undefined });
	return { compact, backgroundTasks, ...h };
};

describe("/compact dispatch (ACP)", () => {
	it.each([
		["/compact", undefined, undefined],
		["/compact soft", undefined, { mode: "soft" }],
		["/compact remote", undefined, { mode: "remote" }],
		["/compact snapcompact", undefined, { mode: "snapcompact" }],
		["/compact soft focus on the parser", "focus on the parser", { mode: "soft" }],
		// A non-mode argument stays plain focus instructions, as before modes existed.
		["/compact summarize the auth flow", "summarize the auth flow", undefined],
		// Mode names inside /handoff arguments are focus, not a different compaction mode.
		["/handoff soft failure", "soft failure", { mode: "handoff" }],
		["/compact handoff soft failure", "soft failure", { mode: "handoff" }],
	] as const)("compacts %j with focus %p and options %p", async (input, focus, options) => {
		const h = acp();
		await h.run(input);
		// The person's `/compact` is an explicit host request.
		expect(h.compact.mock.calls).toEqual([[focus, { ...options, origin: "outside" }]]);
	});

	it("rejects focus text on snapcompact without compacting", async () => {
		const h = acp();
		expect(await h.run("/compact snapcompact keep the diffs")).toEqual({ consumed: true, failed: true });
		expect(h.compact).not.toHaveBeenCalled();
		expect(h.printed()).toContain("snapcompact");
	});

	it("leaves the RPC command queue free while compaction runs", async () => {
		const compactFinished = Promise.withResolvers<void>();
		const h = acp();
		h.compact.mockImplementation(() => compactFinished.promise);
		h.runtime.runCommandInBackground = task => {
			h.backgroundTasks.push(task());
		};
		// The dispatcher must resolve before compaction finishes so the queue can dequeue a follow-up abort.
		expect(await h.run("/compact")).toEqual({ consumed: true });
		expect(h.compact).toHaveBeenCalledTimes(1);
		expect(h.output).not.toHaveBeenCalled();

		compactFinished.resolve();
		await Promise.all(h.backgroundTasks);
		expect(h.output).toHaveBeenCalledWith("Compaction complete.");
	});

	it.each([
		[
			"a user interrupt stays silent",
			new CompactionCancelledError(undefined, { cause: USER_INTERRUPT_LABEL }),
			undefined,
		],
		["an extension cancellation surfaces", new CompactionCancelledError(), "Compaction failed: Compaction cancelled"],
		["another failure surfaces", new Error("no model selected"), "Compaction failed: no model selected"],
	])("%s", async (_case, error, message) => {
		const h = acp();
		h.compact.mockRejectedValue(error);
		await h.run("/compact");
		expect(h.output.mock.calls).toEqual(message ? [[message]] : []);
	});
});

describe("/compact mode completion", () => {
	const compactCommand = (offersSpotlight: boolean) => {
		const ctx = {
			session: { offersSpotlightCompaction: () => offersSpotlight },
		} as unknown as InteractiveModeContext;
		return buildTuiBuiltinSlashCommands({ ctx }).find(command => command.name === "compact")!;
	};
	const labels = async (offersSpotlight: boolean, prefix: string) =>
		(await compactCommand(offersSpotlight).getArgumentCompletions?.(prefix))?.map(item => item.label) ?? null;

	it("offers spotlight only when the session knows Spotlight serves its Stencil account", async () => {
		expect(await labels(false, "")).not.toContain("spotlight");
		expect(await labels(false, "sp")).toBeNull();
		expect(compactCommand(false).getInlineHint?.("sp")).toBeNull();
		expect(await labels(true, "")).toContain("spotlight");
		expect(await labels(true, "sp")).toEqual(["spotlight"]);
		expect(compactCommand(true).getInlineHint?.("sp")).toBe("otlight [focus]");
	});
});

describe("/compact dispatch (TUI)", () => {
	const tui = () => tuiSlash({ handleCompactCommand: vi.fn(async () => "ok" as const) });

	it.each([
		["/compact soft fix the bug", "fix the bug", "soft"],
		["/compact", undefined, undefined],
	])("routes %j to handleCompactCommand and clears the editor", async (input, focus, mode) => {
		const h = tui();
		expect(await h.run(input)).toBe(true);
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
		expect(h.handleCompactCommand).toHaveBeenCalledWith(focus, mode);
	});

	it("warns on snapcompact + focus text and does not compact", async () => {
		const h = tui();
		await h.run("/compact snapcompact keep diffs");
		expect(h.handleCompactCommand).not.toHaveBeenCalled();
		expect(h.showWarning).toHaveBeenCalled();
	});
});
