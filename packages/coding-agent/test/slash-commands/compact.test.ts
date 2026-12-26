import { describe, expect, it, vi } from "bun:test";
import { CompactionCancelledError, ManualCompactionNoOpError } from "@oh-my-pi/pi-agent-core/compaction";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { CompactOptions } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { buildTuiBuiltinSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ArtifactManager } from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { assistantMessage, sonnet, userMessage } from "../helpers/agent-session-8";

const acp = () => {
	const compact = vi.fn(async (_instructions?: string, _options?: CompactOptions) => {});
	const backgroundTasks: Promise<void>[] = [];
	const h = acpSlash({ compact, getContextUsage: () => undefined });
	return { compact, backgroundTasks, ...h };
};

it("exports an offline recovery brief from the viewed branch without touching the model or the original transcript", async () => {
	using dir = TempDir.createSync("omp-local-handoff-");
	const manager = SessionManager.inMemory(dir.path());
	manager.adoptArtifactManager(new ArtifactManager(dir.path(), null));
	manager.appendMessage(userMessage("cleared goal"));
	manager.appendResetBoundary();
	manager.appendMessage(userMessage("Fix the path resolver without changing permissions."));
	manager.appendMessage(
		assistantMessage(
			[
				{ type: "thinking", thinking: "private diagnostic sample", thinkingSignature: "opaque" },
				{ type: "text", text: "unverified assistant conclusion" },
				{
					type: "toolCall",
					id: "edit-1",
					name: "write",
					arguments: { path: "resolver.ts", content: "private diff" },
				},
			],
			{ stopReason: "toolUse" },
		),
	);
	manager.appendMessage({
		role: "toolResult",
		toolName: "write",
		toolCallId: "edit-1",
		content: [{ type: "text", text: "private output" }],
		isError: true,
		timestamp: 2,
	});
	const leaf = manager.getLeafId();
	const readBrief = async (notice: string) => {
		const file = notice.split("\n")[0].slice("Local handoff: ".length);
		const text = await Bun.file(file).text();
		expect(text).not.toContain("private");
		expect(text).not.toContain("unverified assistant conclusion");
		expect(JSON.parse(text)).toMatchObject({
			requests: ["Fix the path resolver without changing permissions."],
			pathsNamedByCalls: { writeOrEdit: ["resolver.ts"] },
			toolActivity: { write: { calls: 1, ok: 0, errors: 1 } },
		});
	};
	try {
		const acp = acpSlash({}, { cwd: dir.path(), sessionManager: manager });
		expect(await acp.run("/handoff --local")).toEqual({ consumed: true });
		await readBrief(acp.printed());
		const tui = tuiSlash({ sessionManager: manager, viewSession: { sessionManager: manager } });
		expect(await tui.run("/handoff --local")).toBe(true);
		await readBrief(tui.showStatus.mock.calls[0][0]);
		expect(manager.getLeafId()).toBe(leaf);
	} finally {
		await manager.close();
	}
});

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
		expect(h.compact.mock.calls).toEqual([[focus, options]]);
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
		expect(h.output).toHaveBeenCalledWith("Compacted.");
	});

	it.each([
		[
			"a user interrupt stays silent",
			new CompactionCancelledError(undefined, { cause: USER_INTERRUPT_LABEL }),
			undefined,
		],
		["an extension cancellation surfaces", new CompactionCancelledError(), "Compaction cancelled"],
		["a no-op is not a failure", new ManualCompactionNoOpError("Nothing to shake"), "Nothing to shake"],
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

describe("manual handoff fork (#23923)", () => {
	function setup(keepRecentTokens = 1) {
		const source = SessionManager.inMemory();
		source.appendMessage(userMessage("Start"));
		source.appendMessage(assistantMessage([{ type: "text", text: "The result" }]));
		const manager = {
			getHeader: () => ({ parentSession: "original" }),
			getModelBranch: () => source.getModelBranch(),
		};
		const session = {
			sessionId: "original",
			sessionFile: "original.jsonl",
			model: sonnet(),
			agent: { tokenizer: new Tokenizer(sonnet()) },
			settings: Settings.isolated({ "compaction.keepRecentTokens": keepRecentTokens }),
			sessionManager: manager,
			isBusyForSnapshot: false,
			isSessionTransitioning: false,
			fork: vi.fn(async (_id?: string, _options?: { requireIdle?: boolean }) => {
				session.sessionId = "child";
				return true;
			}),
		};
		return tuiSlash({
			session,
			viewSession: session,
			sessionManager: manager,
			forkForHandoff: () => session.fork(undefined, { requireIdle: true }),
			handleCompactCommand: vi.fn(async () => "ok" as const),
		});
	}

	it.each(["/handoff --fork keep tests", "/compact handoff --fork keep tests"])(
		"hands off only the new session for %s",
		async input => {
			const h = setup();
			await h.run(input);
			expect(h.session.fork).toHaveBeenCalledWith(undefined, { requireIdle: true });
			expect(h.handleCompactCommand).toHaveBeenCalledWith("keep tests", "handoff");
		},
	);

	it("releases dispatch before the child summary finishes", async () => {
		const h = setup();
		const pending = Promise.withResolvers<"ok">();
		h.handleCompactCommand.mockImplementationOnce(() => pending.promise);
		try {
			expect(await h.run("/handoff --fork")).toBe(true);
			expect(h.handleCompactCommand).toHaveBeenCalledWith(undefined, "handoff");
		} finally {
			pending.resolve("ok");
		}
	});

	it("does not fork for ordinary focus text", async () => {
		const h = setup();
		await h.run("/handoff explain --fork");
		expect(h.session.fork).not.toHaveBeenCalled();
		expect(h.handleCompactCommand).toHaveBeenCalledWith("explain --fork", "handoff");
	});

	it.each(["--fork --local", "--local --fork"])("rejects conflicting options %s", async args => {
		const h = setup();
		await h.run(`/handoff ${args}`);
		expect(h.session.fork).not.toHaveBeenCalled();
		expect(h.handleCompactCommand).not.toHaveBeenCalled();
		expect(h.showWarning).toHaveBeenCalled();
	});

	it("does not switch while busy or compact the parent after a veto", async () => {
		const h = setup();
		h.session.isBusyForSnapshot = true;
		await h.run("/handoff --fork");
		expect(h.session.fork).not.toHaveBeenCalled();
		h.session.isBusyForSnapshot = false;
		h.session.fork.mockResolvedValueOnce(false);
		await h.run("/handoff --fork");
		expect(h.session.fork).toHaveBeenCalledTimes(1);
		expect(h.handleCompactCommand).not.toHaveBeenCalled();
	});

	it("does not create a redundant fork when all messages are retained", async () => {
		const h = setup(20000);
		await h.run("/handoff --fork");
		expect(h.session.fork).not.toHaveBeenCalled();
		expect(h.handleCompactCommand).not.toHaveBeenCalled();
	});

	it("does not compact a different conversation selected while forking", async () => {
		const h = setup();
		h.session.fork.mockImplementationOnce(async () => {
			h.session.sessionId = "unrelated";
			h.session.sessionManager.getHeader = () => ({ parentSession: "another" });
			return true;
		});
		await h.run("/handoff --fork");
		expect(h.handleCompactCommand).not.toHaveBeenCalled();
		expect(h.showWarning).toHaveBeenCalled();
	});

	it("does not fall back to an in-place handoff on ACP", async () => {
		const h = acp();
		await h.run("/handoff --fork");
		expect(h.compact).not.toHaveBeenCalled();
		expect(h.printed()).toContain("TUI");
	});
});
