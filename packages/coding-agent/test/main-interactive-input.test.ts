import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSkillPromptMessage, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { readPipedInput, submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { discoverTitleSystemPromptFile } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { refuseFirstPreparation } from "../../agent/test/helpers";
import { createModeHarness } from "./helpers/tcodingagen19";
import { hold, recordedUserMessages } from "./helpers/queued-message-fixtures";

const cleanupDirs: string[] = [];

afterEach(async () => {
	await Promise.all(cleanupDirs.splice(0).map(dir => removeWithRetries(dir)));
	vi.restoreAllMocks();
});

/** A temp dir holding `.omp/<file>` with `content`. */
async function projectWith(file: string, content: string): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-main-input-"));
	cleanupDirs.push(dir);
	await fs.mkdir(path.join(dir, ".omp"));
	await fs.writeFile(path.join(dir, ".omp", file), content);
	return dir;
}

it("discoverTitleSystemPromptFile finds TITLE_SYSTEM.md in the project omp config directory", async () => {
	const dir = await projectWith("TITLE_SYSTEM.md", "custom title prompt");
	expect(discoverTitleSystemPromptFile(dir)).toBe(path.join(dir, ".omp", "TITLE_SYSTEM.md"));
});

it("readPipedInput reads redirected stdin when Bun reports isTTY as undefined", async () => {
	const originalIsTTY = process.stdin.isTTY;
	const readText = vi.spyOn(Bun.stdin, "text").mockResolvedValue("piped prompt\n");
	Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
	try {
		expect(await readPipedInput()).toBe("piped prompt\n");
		expect(readText).toHaveBeenCalledTimes(1);
	} finally {
		Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
	}
});

function createMode(options: { pendingStart?: boolean; skillCommands?: Map<string, Skill>; loopPrompt?: string } = {}) {
	return {
		markPendingSubmissionStarted: vi.fn(() => options.pendingStart ?? true),
		finishPendingSubmission: vi.fn(),
		showError: vi.fn(),
		checkShutdownRequested: vi.fn(async () => {}),
		skillCommands: options.skillCommands ?? new Map<string, Skill>(),
		optimisticSkillMessagePending: false,
		renderOptimisticSkillMessage: vi.fn(),
		clearOptimisticSkillMessage: vi.fn(),
		restoreDroppedPrompt: vi.fn(),
		loopPrompt: options.loopPrompt,
		pauseLoop: vi.fn(),
	};
}

function createSession(prompt: () => Promise<boolean> = async () => true, isStreaming = false) {
	return {
		buildUserSkillPrompt: buildSkillPromptMessage,
		prompt: vi.fn(prompt),
		promptCustomMessage: vi.fn(async () => true),
		resume: vi.fn(async () => {}),
		isStreaming,
	};
}

/** Submit `input` and return the mode and session it ran against. */
async function submit(input: Partial<SubmittedUserInput>, mode = createMode(), session = createSession()) {
	const submitted: SubmittedUserInput = {
		text: "hello",
		images: undefined,
		cancelled: false,
		started: false,
		...input,
	};
	await submitInteractiveInput(mode, session, submitted);
	return { mode, session, input: submitted };
}

describe("submitInteractiveInput", () => {
	it("routes already-started continue shortcuts to session.resume instead of a prompt", async () => {
		const { mode, session, input } = await submit(
			{ text: ".", started: true, resume: true },
			createMode({ pendingStart: false }),
		);
		expect(mode.markPendingSubmissionStarted).not.toHaveBeenCalled();
		expect(session.resume).toHaveBeenCalledTimes(1);
		expect(session.prompt).not.toHaveBeenCalled();
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it("skips prompting when optimistic submission was cancelled before start", async () => {
		const { mode, session, input } = await submit({}, createMode({ pendingStart: false }));
		expect(mode.markPendingSubmissionStarted).toHaveBeenCalledWith(input);
		expect(session.prompt).not.toHaveBeenCalled();
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
	});

	it("routes hidden custom submissions through promptCustomMessage with followUp queueing", async () => {
		const { mode, session, input } = await submit({ text: "continue goal", customType: "goal-continuation" });
		expect(session.prompt).not.toHaveBeenCalled();
		// Even when idle, followUp is passed so a background turn that starts in the
		// read-vs-dispatch gap queues the message instead of throwing AgentBusyError.
		expect(session.promptCustomMessage).toHaveBeenCalledWith(
			{ customType: "goal-continuation", content: "continue goal", display: false, attribution: "agent" },
			{ streamingBehavior: "followUp" },
		);
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it.each([
		{ name: "idle submission defaults to followUp", streaming: false, behavior: undefined, expected: "followUp" },
		{ name: "steer intent (normal Enter) is honored", streaming: true, behavior: "steer", expected: "steer" },
	] as const)("$name", async ({ streaming, behavior, expected }) => {
		const { mode, session } = await submit(
			{ text: "go", streamingBehavior: behavior },
			createMode(),
			createSession(undefined, streaming),
		);
		expect(session.prompt).toHaveBeenCalledWith("go", { images: undefined, streamingBehavior: expected });
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it.each([
		{
			name: "parks the loop when dispatch consumes the armed body locally",
			text: "/body",
			forwarded: false,
			parks: true,
		},
		{ name: "keeps the loop armed when dispatch starts a turn", text: "/body", forwarded: true, parks: false },
		{ name: "ignores local consumption of another body", text: "/other", forwarded: false, parks: false },
	])("$name", async ({ text, forwarded, parks }) => {
		const { mode } = await submit(
			{ text },
			createMode({ loopPrompt: "/body" }),
			createSession(async () => forwarded),
		);
		expect(mode.pauseLoop).toHaveBeenCalledTimes(parks ? 1 : 0);
		expect(mode.showError).not.toHaveBeenCalled();
	});

	it("parks the loop and shows the error when dispatch rejects the armed body", async () => {
		const { mode, input } = await submit(
			{ text: "failing body" },
			createMode({ loopPrompt: "failing body" }),
			createSession(async () => {
				throw new Error("attachment too large");
			}),
		);
		expect(mode.pauseLoop).toHaveBeenCalledTimes(1);
		expect(mode.showError).toHaveBeenCalledWith("attachment too large");
		expect(mode.finishPendingSubmission).toHaveBeenCalledWith(input);
	});

	it("routes a resubmitted /skill: prompt through promptCustomMessage instead of raw text (regression for #8137-style loop resubmit)", async () => {
		const skillDir = await projectWith("recap.md", "---\nname: recap\n---\nSummarize recent changes.\n");
		const filePath = path.join(skillDir, ".omp", "recap.md");
		const skill: Skill = { name: "recap", description: "", filePath, baseDir: skillDir, source: "test" };
		const { mode, session } = await submit(
			{ text: "/skill:recap what changed" },
			createMode({ skillCommands: new Map([["skill:recap", skill]]) }),
		);
		expect(session.prompt).not.toHaveBeenCalled();
		const skillMessage = { customType: SKILL_PROMPT_MESSAGE_TYPE, attribution: "user" };
		expect(session.promptCustomMessage).toHaveBeenCalledWith(
			expect.objectContaining({
				...skillMessage,
				display: true,
				details: expect.objectContaining({ name: "recap", args: "what changed" }),
			}),
			expect.objectContaining({ streamingBehavior: "followUp" }),
		);
		// The row paints before the awaited dispatch, so a slow preflight does not
		// leave a loop iteration invisible (issue #8895).
		expect(mode.renderOptimisticSkillMessage).toHaveBeenCalledWith(
			expect.objectContaining({ role: "custom", ...skillMessage }),
			expect.anything(),
		);
		expect(mode.showError).not.toHaveBeenCalled();
	});

	describe("pending origin release authority", () => {
		for (const route of ["idle", "streaming"]) {
			it.each([
				{ label: "inside plain", kind: "plain", origin: "inside", releases: false },
				{ label: "outside plain", kind: "plain", origin: "outside", releases: true },
				{ label: "unflagged plain", kind: "plain", origin: undefined, releases: false },
				{ label: "inside custom", kind: "custom", origin: "inside", releases: false },
				{ label: "outside custom", kind: "custom", origin: "outside", releases: true },
				{ label: "unflagged custom", kind: "custom", origin: undefined, releases: false },
				{ label: "inside skill", kind: "skill", origin: "inside", releases: false },
				{ label: "outside skill", kind: "skill", origin: "outside", releases: true },
				{ label: "unflagged skill", kind: "skill", origin: undefined, releases: false },
			] as const)(
				`preserves $label origin through a real pending submission on the ${route} route`,
				async ({ kind, origin, releases }) => {
					const skillDir = await projectWith("origin.md", "---\nname: origin\n---\nSKILL-ORIGIN-BODY-MARKER\n");
					const skill: Skill = {
						name: "origin",
						description: "",
						filePath: path.join(skillDir, ".omp", "origin.md"),
						baseDir: skillDir,
						source: "test",
					};
					const wake = hold();
					const mock = createMockModel({
						responses: [{ content: ["seeded"] }, ...(route === "streaming" ? [wake.response] : [])],
						handler: { content: ["answered"] },
					});
					const harness = await createModeHarness({
						agent: { streamFn: mock.stream, convertToLlm },
						setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
						session: () => ({
							settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false }),
						}),
					});
					const { mode, session } = harness;
					let waking: Promise<boolean> | undefined;
					try {
						mode.skillCommands.set("skill:origin", skill);
						await session.prompt("seed");
						refuseFirstPreparation(session.agent, new RangeError("queued task refused"));
						await session.followUp("retained before main dispatch");
						await session.waitForIdle();
						if (route === "streaming") {
							// A host turn has its own authority under the standing refusal, so a run is live when the
							// submission arrives, and it carries none of the held input.
							waking = session.prompt("background wake", {
								synthetic: true,
								attribution: "agent",
								expandPromptTemplates: false,
								hostTurn: true,
							});
							await wake.reached;
						}
						const before = session.getSessionStatsWithoutAiu().userMessages;
						const marker = kind === "skill" ? "SKILL-ORIGIN-BODY-MARKER" : "MAIN-ORIGIN-BODY-MARKER";
						const input = mode.startPendingSubmission({
							text: kind === "skill" ? "/skill:origin retain provenance" : marker,
							customType: kind === "custom" ? "origin-main-input" : undefined,
							origin,
						});
						await submitInteractiveInput(mode, session, input);
						wake.release();
						await waking;
						await session.waitForIdle();

						const carries = (messages: unknown) => JSON.stringify(messages).includes(marker);
						const delivered = () =>
							session.messages.filter(message => "content" in message && carries(message.content));
						if (releases) {
							expect(mock.calls.some(call => carries(call.context.messages))).toBe(true);
							expect(recordedUserMessages(session.messages, "retained before main dispatch")).toBe(1);
							expect(delivered()).toHaveLength(1);
							expect(delivered()[0]).toMatchObject({ attribution: kind === "custom" ? "agent" : "user" });
							expect(session.getSessionStatsWithoutAiu().userMessages).toBe(
								before + (kind === "plain" ? 1 : 0) + 1,
							);
						} else {
							// Inside or unflagged input is automatic: the standing refusal holds it with the retained input.
							expect(mock.calls.some(call => carries(call.context.messages))).toBe(false);
							expect(recordedUserMessages(session.messages, "retained before main dispatch")).toBe(0);
						}
						const callsBefore = mock.calls.length;
						await session.followUp("later explicit request", undefined, { origin: "outside" });
						await session.waitForIdle();
						if (!releases) {
							// The explicit request carries the held submission exactly once, behind the held input.
							const carriers = mock.calls.slice(callsBefore).filter(call => carries(call.context.messages));
							expect(carriers).toHaveLength(1);
							const sent = JSON.stringify(carriers[0]!.context.messages);
							expect(sent.split(marker).length - 1).toBe(1);
							const retainedAt = sent.indexOf("retained before main dispatch");
							expect(retainedAt).toBeGreaterThanOrEqual(0);
							expect(retainedAt).toBeLessThan(sent.indexOf(marker));
							expect(delivered()).toHaveLength(1);
							expect(delivered()[0]).toMatchObject({ attribution: kind === "custom" ? "agent" : "user" });
						}
						expect(recordedUserMessages(session.messages, "retained before main dispatch")).toBe(1);
						expect(session.agent.hasQueuedMessages()).toBe(false);
					} finally {
						wake.release();
						await waking;
						await harness.dispose();
					}
				},
			);
		}
	});
});
