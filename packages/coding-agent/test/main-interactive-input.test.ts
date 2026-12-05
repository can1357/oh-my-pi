import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSkillPromptMessage, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { buildSessionOptions, readPipedInput, submitInteractiveInput } from "@oh-my-pi/pi-coding-agent/main";
import type { SubmittedUserInput } from "@oh-my-pi/pi-coding-agent/modes/types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { discoverTitleSystemPromptFile } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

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

it("system prompt CLI resolution keeps a discovered SYSTEM_TEMPLATE.md raw unless a literal prompt overrides it", async () => {
	const dir = await projectWith("SYSTEM_TEMPLATE.md", "Hello {{model}}");
	const authStorage = await AuthStorage.create(":memory:");
	const build = (args: string[]) =>
		buildSessionOptions(
			parseArgs(["--cwd", dir, ...args]),
			[],
			SessionManager.inMemory(),
			new ModelRegistry(authStorage),
			Settings.isolated(),
		);
	try {
		const discovered = await build([]);
		expect([discovered.systemPromptTemplate, discovered.customSystemPrompt]).toEqual(["Hello {{model}}", undefined]);
		const literal = await build(["--system-prompt", "inline literal"]);
		expect([literal.systemPromptTemplate, literal.customSystemPrompt]).toEqual([undefined, "inline literal"]);
	} finally {
		authStorage.close();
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

function createSession(
	prompt: (_text: string, _options?: { onAccepted?: () => void }) => Promise<boolean> = async () => true,
	isStreaming = false,
	promptCustomMessage: (_message: unknown, _options?: { onAccepted?: () => void }) => Promise<boolean> = async () =>
		true,
) {
	return {
		buildUserSkillPrompt: buildSkillPromptMessage,
		prompt: vi.fn(prompt),
		promptCustomMessage: vi.fn(promptCustomMessage),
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
		const onAccepted = vi.fn();
		const { mode, session, input } = await submit({ onAccepted }, createMode({ pendingStart: false }));
		expect(mode.markPendingSubmissionStarted).toHaveBeenCalledWith(input);
		expect(session.prompt).not.toHaveBeenCalled();
		expect(onAccepted).not.toHaveBeenCalled();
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

	it("does not consume a stash for loop or goal automation, but accepts a typed submission", async () => {
		let stashAvailable = true;
		const mode = createMode();
		const session = {
			buildUserSkillPrompt: buildSkillPromptMessage,
			prompt: vi.fn(async (_text: string, options?: { onAccepted?: () => void }) => {
				options?.onAccepted?.();
				return true;
			}),
			promptCustomMessage: vi.fn(async (_message: unknown, options?: { onAccepted?: () => void }) => {
				options?.onAccepted?.();
				return true;
			}),
			resume: vi.fn(async () => {}),
			isStreaming: false,
		};
		await submit({ text: "loop iteration" }, mode, session);
		await submit({ text: "goal iteration", customType: "goal-continuation" }, mode, session);
		expect(stashAvailable).toBe(true);
		await submit(
			{
				text: "typed",
				onAccepted: () => {
					stashAvailable = false;
				},
			},
			mode,
			session,
		);
		expect(stashAvailable).toBe(false);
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

	it("accepts a locally consumed typed command only after successful dispatch", async () => {
		const onAccepted = vi.fn();
		await submit(
			{ text: "/local", onAccepted },
			createMode(),
			createSession(async () => false),
		);
		expect(onAccepted).toHaveBeenCalledTimes(1);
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
});
