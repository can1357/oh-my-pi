import { beforeAll, describe, expect, mock, test } from "bun:test";
import type { CompactionQueuedMessage, InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { initTheme } from "../src/ui/theme/service";

beforeAll(() => {
	initTheme();
});

const tick = async () => {
	await Promise.resolve();
	await Promise.resolve();
};

function makeCtx(
	initialQueue: CompactionQueuedMessage[],
	loopPrompt?: string,
	promptBehavior: "forward" | "consume" | "throw" = "consume",
) {
	let currentLoopPrompt = loopPrompt;
	const pauseLoop = mock(() => {
		currentLoopPrompt = undefined;
	});
	// Mirror AgentSession.prompt: a void custom command is consumed locally (false) instead of starting a turn.
	const prompt = mock(async (text: string): Promise<boolean> => {
		if (promptBehavior === "throw") throw new Error("attachment too large");
		return promptBehavior === "forward" || text !== "/void-cmd";
	});
	const ctx = {
		session: {
			customCommands: [],
			prompt,
			promptCustomMessage: mock(async () => true),
			dropQueuedMessages: () => {},
		},
		composer: { setText: () => {} },
		compactionQueuedMessages: [...initialQueue],
		skillCommands: new Map(),
		fileSlashCommands: new Set<string>(),
		locallySubmittedUserSignatures: new Set<string>(),
		isKnownSlashCommand: (text: string) => text === "/void-cmd",
		recordLocalSubmission: () => () => {},
		withLocalSubmission: async (_text: string, fn: () => Promise<unknown>) => fn(),
		updatePendingMessagesDisplay: mock(() => {}),
		showError: mock((_msg: string) => {}),
		showStatus: mock((_msg: string) => {}),
		get loopPrompt() {
			return currentLoopPrompt;
		},
		set loopPrompt(value: string | undefined) {
			currentLoopPrompt = value;
		},
		pauseLoop,
	} as unknown as InteractiveModeContext;
	const flush = () => new UiHelpers(ctx).flushCompactionQueue({ willRetry: false });
	return { ctx, prompt, pauseLoop, flush, getLoopPrompt: () => currentLoopPrompt };
}

function makeBuiltinCtx(queue: CompactionQueuedMessage[]) {
	const { ctx } = makeCtx(queue);
	const helpers = new UiHelpers(ctx);
	ctx.isKnownSlashCommand = text => helpers.isKnownSlashCommand(text);
	let sessionId = "previous";
	ctx.handleNewCommand = async () => {
		sessionId = "new";
	};
	const requests: Array<{ sessionId: string; text: string }> = [];
	ctx.session.prompt = mock(async text => {
		requests.push({ sessionId, text });
		return true;
	});
	return { ctx, helpers, requests, sessionId: () => sessionId };
}

describe("queued builtins", () => {
	test("queued /new starts a new session before the next prompt", async () => {
		const { helpers, requests } = makeBuiltinCtx([
			{ text: "/new", mode: "followUp" },
			{ text: "work in the new session", mode: "steer" },
		]);
		await helpers.flushCompactionQueue({ willRetry: false });
		await tick();
		expect(requests).toEqual([{ sessionId: "new", text: "work in the new session" }]);
	});

	test("a queued builtin without a following prompt runs locally", async () => {
		const { helpers, requests, sessionId } = makeBuiltinCtx([{ text: "/new", mode: "followUp" }]);
		await helpers.flushCompactionQueue({ willRetry: false });
		expect(sessionId()).toBe("new");
		expect(requests).toEqual([]);
	});

	test("a queued builtin's inline prompt starts a turn without sending the slash text", async () => {
		const { ctx, helpers, requests } = makeBuiltinCtx([{ text: "/loop 2 investigate", mode: "followUp" }]);
		ctx.handleLoopCommand = async () => "investigate";
		await helpers.flushCompactionQueue({ willRetry: false });
		expect(requests.map(r => r.text)).toEqual(["investigate"]);
	});
});

test("queued /plan prompt is dispatched once and keeps its loop continuation armed", async () => {
	const slashText = "/plan investigate";
	const { ctx, helpers } = makeBuiltinCtx([{ text: slashText, mode: "followUp" }]);
	ctx.loopPrompt = slashText;
	ctx.composer.clearDraft = mock(() => {});
	const pendingPrompt = Promise.withResolvers<boolean>();
	const requests: string[] = [];
	ctx.session.prompt = mock(async text => {
		requests.push(text);
		return text === "investigate" ? pendingPrompt.promise : true;
	});
	ctx.handlePlanModeCommand = mock(async rest => {
		// The real mode handler schedules its prompt and returns true before
		// the turn finishes; replay must consume the command without parking it.
		void ctx.session.prompt(rest!);
		return true;
	});

	try {
		await helpers.flushCompactionQueue({ willRetry: false });

		expect(ctx.handlePlanModeCommand).toHaveBeenCalledWith("investigate", undefined);
		expect(requests).toEqual(["investigate"]);
		expect(ctx.pauseLoop).not.toHaveBeenCalled();
		expect(ctx.loopPrompt).toBe(slashText);
		expect(ctx.compactionQueuedMessages).toEqual([]);
	} finally {
		pendingPrompt.resolve(true);
	}
});

describe("flushCompactionQueue loop parking", () => {
	test.each([
		["all-slash", [{ text: "/void-cmd", mode: "steer" }]],
		[
			"pre-command",
			[
				{ text: "/void-cmd", mode: "steer" },
				{ text: "plain follow-up", mode: "followUp" },
			],
		],
	] as Array<[string, CompactionQueuedMessage[]]>)(
		"%s drain parks the loop when the body is consumed locally",
		async (_name, queued) => {
			const { flush, prompt, pauseLoop, getLoopPrompt } = makeCtx(queued, "/void-cmd");
			await flush();
			await tick();
			expect(prompt).toHaveBeenCalledWith("/void-cmd", { images: undefined, richText: undefined });
			expect(pauseLoop).toHaveBeenCalledTimes(1);
			expect(getLoopPrompt()).toBeUndefined();
		},
	);

	test("drain keeps the loop armed when the body starts a turn", async () => {
		const { flush, pauseLoop, getLoopPrompt } = makeCtx([{ text: "plain body", mode: "steer" }], "plain body");
		await flush();
		await tick();
		expect(pauseLoop).not.toHaveBeenCalled();
		expect(getLoopPrompt()).toBe("plain body");
	});

	test("failed drain restores the queue and leaves loop state alone", async () => {
		const queued: CompactionQueuedMessage[] = [{ text: "queued body", mode: "steer" }];
		const { ctx, flush, pauseLoop, getLoopPrompt } = makeCtx(queued, "queued body", "throw");
		await flush();
		await tick();
		// Loop parking happens when the main turn later observes the rejection, not in the drain.
		expect(ctx.compactionQueuedMessages).toEqual(queued);
		expect(pauseLoop).not.toHaveBeenCalled();
		expect(getLoopPrompt()).toBe("queued body");
	});
});

describe("flushCompactionQueue after a queued compaction", () => {
	test.each([
		["hands held follow-ups back when /tree moved to another branch", [{ id: "e9" }], true],
		[
			"delivers them when the branch still continues from where they were queued",
			[{ id: "e1" }, { id: "e2" }],
			false,
		],
	])("%s", async (_name, branch, restored) => {
		const { ctx, prompt, flush } = makeCtx(
			[{ text: "held behind /compact", mode: "followUp" }],
			undefined,
			"forward",
		);
		const restoreCompactionQueueToEditor = mock(() => {});
		Object.assign(ctx, {
			yieldCompaction: undefined,
			// Set by the queued pass when it took over from the request.
			compactionQueueOrigin: { sessionId: "s1", leafId: "e1" },
			sessionManager: { getSessionId: () => "s1", getBranch: () => branch },
			restoreCompactionQueueToEditor,
		});
		await flush();
		expect(restoreCompactionQueueToEditor).toHaveBeenCalledTimes(restored ? 1 : 0);
		expect(prompt).toHaveBeenCalledTimes(restored ? 0 : 1);
		expect(ctx.compactionQueueOrigin).toBeUndefined();
	});
});
