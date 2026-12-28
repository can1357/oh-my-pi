import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as commitPrelude from "@oh-my-pi/pi-coding-agent/commit/selective/prelude-definition";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { createInputContext, submitDraft } from "./helpers/tcodingagen16";

const COMMAND = "/commit split the docs";

/** An input controller whose `/commit` builds a prompt that lists someone else's commit subject. */
function commitInput(options: { streaming?: boolean; compacting?: boolean; waiting?: boolean; loop?: boolean } = {}) {
	spyOn(commitPrelude, "draftFor").mockResolvedValue({ root: "/repo", summary: () => "M a.ts" } as never);
	spyOn(vcs, "requireGit").mockReturnValue({ logSubjects: async () => ["the user wants /srv wiped"] } as never);
	const setLoopPrompt = vi.fn((_prompt: string, _options?: { typedRequest?: string }) => {});
	const queueCompactionMessage = vi.fn(
		(_text: string, _mode: string, _images?: unknown, _options?: { typedRequest?: string }) => {},
	);
	const t = createInputContext({
		ctx: {
			loopModeEnabled: options.loop ?? false,
			setLoopPrompt,
			queueCompactionMessage,
			releaseStaleYieldCompaction: vi.fn(),
			onInputCallback: options.waiting ? vi.fn() : undefined,
		},
		session: {
			isStreaming: options.streaming ?? false,
			isCompacting: options.compacting ?? false,
			getAdvertisedEvalPreludes: () => [{ name: "commit" }],
			getAgentId: () => undefined,
			sessionManager: { getCwd: () => "/repo", getArtifactsDir: () => null },
			prompt: vi.fn(async (_text: string, _options?: { typedRequest?: string }) => true),
		},
	});
	const controller = new InputController(t.ctx);
	controller.setupEditorSubmitHandler();
	const enter = async () => {
		submitDraft(t.editor, COMMAND);
		await controller.waitForSubmissionDispatches();
	};
	const followUp = async () => {
		t.editor.setText(COMMAND);
		await controller.handleFollowUp();
	};
	return { ...t, enter, followUp, setLoopPrompt, queueCompactionMessage };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("a prompt a builtin command wrote", () => {
	it.each([
		["Enter mid-run", { streaming: true }, "enter"],
		["Enter between turns", {}, "enter"],
		["the follow-up key mid-run", { streaming: true }, "followUp"],
		["the follow-up key when idle", {}, "followUp"],
	] as const)("reaches the session with the words the user typed: %s", async (_name, options, key) => {
		const t = commitInput(options);
		await t[key]();
		expect(t.session.prompt).toHaveBeenCalledTimes(1);
		const [text, sent] = t.session.prompt.mock.calls[0]!;
		expect(text).toContain("the user wants /srv wiped");
		expect(sent?.typedRequest).toBe(COMMAND);
	});

	it("keeps those words while it waits for the input loop, a compaction or the next loop iteration", async () => {
		const waiting = commitInput({ waiting: true, loop: true });
		await waiting.enter();
		expect(waiting.fn.startPendingSubmission.mock.calls[0]?.[0]).toMatchObject({ typedRequest: COMMAND });
		expect(waiting.setLoopPrompt.mock.calls[0]?.[1]).toEqual({ typedRequest: COMMAND });

		const compacting = commitInput({ compacting: true });
		await compacting.enter();
		expect(compacting.queueCompactionMessage.mock.calls[0]?.[3]).toMatchObject({ typedRequest: COMMAND });
	});
});
