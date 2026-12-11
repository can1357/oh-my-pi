import { afterEach, beforeEach, describe, expect, mock, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { buildSkillPromptMessage, renderSkillPromptMessage } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import {
	dispatchRpcSkillPrompt,
	type RpcSkillCommandSession,
	tryRunRpcSkillCommand,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import {
	RpcExtensionUserMessageTracker,
	RpcPromptResults,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-prompt-results";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	convertToLlm,
	SKILL_PROMPT_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { removeWithRetries, Snowflake, withTimeout } from "@oh-my-pi/pi-utils";
import { refuseFirstPreparation } from "../../agent/test/helpers";
import { recordedUserMessages } from "./helpers/queued-message-fixtures";
import { createTestSession, disposeTestSessions, holdApiKey, onDispose } from "./helpers/t-agent-session-7";

type PromptCustomMessage = RpcSkillCommandSession["promptCustomMessage"];

const BODY = "Review the supplied code carefully.";
const image = { type: "image" as const, data: "fake-png", mimeType: "image/png" };
const WAIT_MS = 5_000;

let dir: string;
let skillPath: string;

beforeEach(async () => {
	dir = await fs.mkdtemp(path.join(os.tmpdir(), `omp-rpc-skill-${Snowflake.next()}-`));
	skillPath = path.join(dir, "SKILL.md");
	await Bun.write(skillPath, `---\nname: reviewer\ndescription: Review code\n---\n\n${BODY}\n`);
});

afterEach(async () => {
	vi.restoreAllMocks();
	await disposeTestSessions();
	await removeWithRetries(dir);
});

/** A session exposing the `reviewer` skill (unless `skills` is given) with `promptCustomMessage`. */
function skillSession(
	promptCustomMessage: PromptCustomMessage,
	skills = [{ name: "reviewer", description: "Review code", filePath: skillPath, baseDir: dir, source: "project" }],
): RpcSkillCommandSession {
	return {
		buildUserSkillPrompt: buildSkillPromptMessage,
		renderUserSkillPrompt: async (skill, input, body) => renderSkillPromptMessage(skill, input, body),
		skillsSettings: { enableSkillCommands: true },
		skills,
		promptCustomMessage,
	} as RpcSkillCommandSession;
}

/** Records every dispatched message and its options, admitting each prompt. */
function recordingSession() {
	const promptCustomMessage = mock<PromptCustomMessage>(async (_message, options) => {
		options?.onPromptAdmitted?.();
		return true;
	});
	return { session: skillSession(promptCustomMessage), calls: promptCustomMessage.mock.calls };
}

describe("tryRunRpcSkillCommand", () => {
	test.each([
		{ behavior: undefined, expected: "steer" },
		{ behavior: "followUp" as const, expected: "followUp" },
	])("dispatches a registered /skill command as a skill prompt ($expected)", async ({ behavior, expected }) => {
		const { session, calls } = recordingSession();
		expect(await tryRunRpcSkillCommand(session, "/skill:reviewer focus on risks", behavior)).toEqual({
			agentInvoked: true,
		});
		const [[message, options]] = calls;
		expect(message).toMatchObject({ customType: SKILL_PROMPT_MESSAGE_TYPE, display: true, attribution: "user" });
		for (const part of [BODY, `[Skill directory: ${dir}]`, "focus on risks"]) expect(message.content).toContain(part);
		expect(options).toMatchObject({ streamingBehavior: expected, queueChipText: "/skill:reviewer focus on risks" });
	});

	test("preserves attached images in skill prompt messages", async () => {
		const { session, calls } = recordingSession();
		expect(await tryRunRpcSkillCommand(session, "/skill:reviewer inspect screenshot", "steer", [image])).toEqual({
			agentInvoked: true,
		});
		expect(calls[0]?.[0].content).toEqual([{ type: "text", text: expect.stringContaining(BODY) }, image]);
	});

	test.each([
		{ label: "unknown skill commands", text: "/skill:missing" },
		{ label: "builtin slash-command arguments that mention registered skills", text: "/compact /skill:reviewer" },
	])("leaves $label to normal prompt handling", async ({ text }) => {
		const { session, calls } = recordingSession();
		expect(await tryRunRpcSkillCommand(session, text)).toBe(false);
		expect(calls).toHaveLength(0);
	});
});

async function settleUntil(condition: () => boolean, timeoutMs = 5000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() >= deadline) throw new Error("condition not met while settling");
		await Bun.sleep(1);
	}
}

describe("dispatchRpcSkillPrompt", () => {
	/** Dispatch `message` using an idle stub, or observe a real session when provided. */
	function dispatch(
		session: RpcSkillCommandSession,
		options: {
			message?: string;
			onResult?: (frame: RpcPromptResultFrame) => void;
			real?: AgentSession;
			onError?: (error: Error) => void;
			images?: (typeof image)[];
			isCurrent?: () => boolean;
		} = {},
	) {
		const results = new RpcPromptResults(
			options.real ?? {
				isRunActive: false,
				isStreaming: false,
				hasAdmittedSubmission: false,
				queuedMessageCount: 0,
			},
			frame => options.onResult?.(frame),
		);
		if (options.real) onDispose(options.real.subscribe(event => results.observe(event)));
		return dispatchRpcSkillPrompt({
			ticket: results.begin("cmd"),
			results,
			session,
			message: options.message ?? "/skill:reviewer go",
			streamingBehavior: undefined,
			onError: options.onError ?? (() => {}),
			extensionUserMessageTracker: new RpcExtensionUserMessageTracker(),
			images: options.images,
			isCurrent: options.isCurrent,
		});
	}

	function recordDispatch(session: RpcSkillCommandSession, real?: AgentSession, images?: (typeof image)[]) {
		const frames: object[] = [];
		const reported = Promise.withResolvers<void>();
		const response = dispatch(session, {
			real,
			images,
			onResult: frame => {
				frames.push(frame);
				reported.resolve();
			},
		}).then(data => {
			frames.push({ type: "response", id: "cmd", data });
		});
		return { frames, response, reported: reported.promise };
	}

	test("answers the prompt command once admitted, before the skill dispatch completes", async () => {
		// With the gate closed, awaiting the rest of the pipeline (usage preflight, compaction,
		// provider calls) would hang; the answer only waits for admission.
		const dispatchGate = Promise.withResolvers<void>();
		let calls = 0;
		const result = await dispatch(
			skillSession(async (_message, options) => {
				calls += 1;
				options?.onPromptAdmitted?.();
				await dispatchGate.promise;
				return true;
			}),
		);
		expect(result).toEqual({ agentInvoked: true });
		dispatchGate.resolve();
		await settleUntil(() => calls === 1);
	});

	test("does not answer before admission, unlike the pre-fix immediate ack", async () => {
		const admissionGate = Promise.withResolvers<void>();
		const called = Promise.withResolvers<void>();
		let settled = false;
		const resultPromise = dispatch(
			skillSession(async (_message, options) => {
				called.resolve();
				await admissionGate.promise;
				options?.onPromptAdmitted?.();
				return true;
			}),
		);
		void resultPromise.then(() => {
			settled = true;
		});
		// Past the real SKILL.md read, flush microtasks: only admission can release the answer.
		await called.promise;
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(settled).toBe(false);
		admissionGate.resolve();
		expect(await resultPromise).toEqual({ agentInvoked: true });
	});

	test("does not dispatch after a submission is cancelled during skill argument authorization", async () => {
		const { session, calls } = recordingSession();
		const rendering = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const render = session.renderUserSkillPrompt;
		session.renderUserSkillPrompt = async (skill, input, body) => {
			rendering.resolve();
			await release.promise;
			return render(skill, input, body);
		};
		let current = true;
		const response = dispatch(session, { isCurrent: () => current });
		await rendering.promise;
		current = false;
		release.resolve();

		expect(await response).toBe("cancelled");
		expect(calls).toHaveLength(0);
	});

	test("returns null for non-skill messages", async () => {
		expect(await dispatch(recordingSession().session, { message: "just a normal prompt" })).toBeNull();
	});

	test("a late dispatch failure surfaces through onError, not the answer", async () => {
		const errors: Error[] = [];
		const session = skillSession(async () => {
			throw new Error("dispatch pipeline exploded");
		});
		await dispatch(session, { onError: error => errors.push(error) });
		await settleUntil(() => errors.length === 1);
		expect(errors.map(error => error.message)).toEqual(["dispatch pipeline exploded"]);
	});

	test("rejects before answering when the skill file cannot be read", async () => {
		await fs.rm(skillPath);
		const { session, calls } = recordingSession();
		await expect(dispatch(session)).rejects.toThrow();
		expect(calls).toHaveLength(0);
	});

	test.each([
		{ name: "reports aborted when a real skill prompt is dropped during turn setup", withImage: false },
		{ name: "reports aborted when a real skill prompt is dropped during image preparation", withImage: true },
	])(
		"$name",
		async ({ withImage }) => {
			const laterRelease = Promise.withResolvers<void>();
			const {
				session: real,
				modelRegistry,
				mock: model,
			} = createTestSession({
				responses: [
					async () => {
						await laterRelease.promise;
						return { content: ["Later"] };
					},
				],
			});
			onDispose(() => laterRelease.resolve());
			const getApiKey = modelRegistry.getApiKey;
			let hold: { reached: Promise<void>; release: () => void };
			if (withImage) {
				const reached = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				onDispose(() => release.resolve());
				vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementation(async images => {
					if (images?.length) {
						reached.resolve();
						await release.promise;
					}
					return images;
				});
				hold = { reached: reached.promise, release: release.resolve };
			} else {
				hold = holdApiKey(modelRegistry);
			}
			const command = recordDispatch(
				skillSession((message, options) => real.promptCustomMessage(message, options)),
				real,
				withImage ? [image] : undefined,
			);
			await withTimeout(hold.reached, WAIT_MS, "Skill did not reach the hold");
			if (withImage) {
				expect(command.frames).toEqual([]);
			} else {
				await withTimeout(command.response, WAIT_MS, "Skill was not admitted before turn setup");
				// holdApiKey holds every call; keep this skill blocked but let Q fetch its key normally.
				modelRegistry.getApiKey = getApiKey;
			}
			await withTimeout(real.abort({ reason: USER_INTERRUPT_LABEL }), WAIT_MS, "Abort did not finish");
			const started = Promise.withResolvers<void>();
			const unsubscribe = real.subscribe(event => {
				if (event.type === "agent_start") started.resolve();
			});
			const later = real.prompt("later");
			try {
				await withTimeout(
					Promise.race([
						started.promise,
						later.then(() => {
							throw new Error("Q settled without starting");
						}),
					]),
					WAIT_MS,
					"Q never started",
				);
			} finally {
				unsubscribe();
			}
			hold.release();
			await withTimeout(command.response, WAIT_MS, "No skill command response after the drop");
			laterRelease.resolve();
			await withTimeout(later, WAIT_MS, "Q did not finish");
			await withTimeout(command.reported, WAIT_MS, "No skill prompt_result");
			const flushed = Promise.withResolvers<void>();
			setImmediate(flushed.resolve);
			await withTimeout(flushed.promise, WAIT_MS, "Result did not flush");
			expect(model.calls).toHaveLength(1);
			expect(command.frames).toEqual([
				{ type: "response", id: "cmd", data: { agentInvoked: true } },
				expect.objectContaining({ type: "prompt_result", id: "cmd", agentInvoked: true, status: "aborted" }),
			]);
		},
		45_000,
	);

	test("forwards attached images to promptCustomMessage", async () => {
		const { session, calls } = recordingSession();
		expect(await dispatch(session, { images: [image] })).toEqual({ agentInvoked: true });
		expect(calls[0]?.[0].content).toEqual([{ type: "text", text: expect.stringContaining(BODY) }, image]);
	});
});

describe("RPC skill origin release authority", () => {
	test("releases a refused cohort once when an RPC skill command is dispatched", async () => {
		const retained = "retained before RPC skill";
		const { session, mock: model } = createTestSession({
			mock: { handler: { content: ["answered"] } },
			agent: { convertToLlm },
			config: {
				skillsSettings: { enableSkillCommands: true },
				skills: [{ name: "reviewer", description: "", filePath: skillPath, baseDir: dir, source: "test" }],
			},
		});
		await session.prompt("seed");
		refuseFirstPreparation(session.agent, new RangeError("queued task refused"));
		await session.followUp(retained);
		await session.waitForIdle();
		expect(recordedUserMessages(session.messages, retained)).toBe(0);

		await tryRunRpcSkillCommand(session, "/skill:reviewer inspect");
		await session.waitForIdle();

		expect(model.calls.some(call => JSON.stringify(call.context.messages).includes(BODY))).toBe(true);
		expect(recordedUserMessages(session.messages, retained)).toBe(1);
		await session.followUp("later explicit request");
		await session.waitForIdle();
		expect(recordedUserMessages(session.messages, retained)).toBe(1);
		expect(session.agent.hasQueuedMessages()).toBe(false);
	});
});
