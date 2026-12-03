/**
 * A steer whose sender cannot see the session's state (`PromptOptions.idleSteer`, as RPC
 * `steer_subagent` sends it) is admitted as every prompt is, and its slash input gets `steer`'s
 * rule whether it lands mid-turn or is held for the next run.
 */
import { describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { LoadedCustomCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { IdleSteerOptions } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import type { CustomMessage } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as imageLoading from "@oh-my-pi/pi-coding-agent/utils/image-loading";
import { assistantMessage, type TestSessionOptions, userMessage, useSessionHarness } from "./helpers/agent-session-8";

const EXTENSION_REFUSAL =
	'Extension command "/ext-cmd" cannot be queued. Use prompt() or execute the command when not streaming.';

function userTexts(messages: readonly AgentMessage[]): string[] {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		if (typeof message.content === "string") return [message.content];
		return message.content.flatMap(part => (part.type === "text" ? [part.text] : []));
	});
}

/** Idle-steer callbacks that count their calls. */
function idleSteer(queueId: string, onHeld?: () => void) {
	const calls = { held: 0, taken: 0 };
	const options: IdleSteerOptions = {
		queueId,
		onHeld: () => {
			calls.held++;
			onHeld?.();
		},
		onTaken: () => {
			calls.taken++;
		},
	};
	return { calls, options };
}

describe("AgentSession steer with idleSteer", () => {
	const harness = useSessionHarness();
	const idleHistory = () => [userMessage("hello"), assistantMessage()];

	/** A session whose extension runner has no extension until the session loads its deferred ones. */
	function sessionWithDeferredExtensions(options: TestSessionOptions = {}) {
		const sessionManager = SessionManager.inMemory(harness.cwd);
		const runtime = new ExtensionRuntime();
		const extensionRunner = new ExtensionRunner([], runtime, harness.cwd, sessionManager, harness.modelRegistry);
		const created = harness.create({ ...options, sessionManager, config: { extensionRunner } });
		const handled: string[] = [];
		created.session.setDeferredExtensionLoader(async () => {
			const extension = await loadExtensionFromFactory(
				pi =>
					pi.registerCommand("ext-cmd", {
						handler: async () => {
							handled.push("ext-cmd");
						},
					}),
				harness.cwd,
				new EventBus(),
				runtime,
				"deferred-extension",
			);
			await extensionRunner.addExtensions([extension]);
		});
		return { ...created, handled };
	}

	it("refuses a held steer naming an extension command that is still deferred, instead of holding it as text", async () => {
		// Regression: a host steers a subagent between runs with `/ext-cmd` while the extension
		// that registers it is still deferred; the steer skips the deferred load, so the command
		// is held as literal text for the subagent's next run instead of being refused.
		const { session, handled } = sessionWithDeferredExtensions({ messages: idleHistory() });
		const steer = idleSteer("ext-cmd");

		await expect(
			session.prompt("/ext-cmd now", { streamingBehavior: "steer", idleSteer: steer.options }),
		).rejects.toThrow(EXTENSION_REFUSAL);

		expect(steer.calls).toEqual({ held: 0, taken: 0 });
		expect(session.agent.peekSteeringQueue()).toEqual([]);
		expect(handled).toEqual([]);
	});

	it("counts a held steer as an admitted submission until it is held", async () => {
		// Regression: a steer held for the next run skipped prompt admission, so
		// waitForAdmittedSubmissions() resolved while the steer was still on its way to the queue.
		const { session } = harness.create({ messages: idleHistory() });
		const load = Promise.withResolvers<void>();
		session.setDeferredExtensionLoader(() => load.promise);
		const order: string[] = [];
		const steer = idleSteer("readme", () => order.push("held"));

		const held = session.prompt("Also check the README.", { streamingBehavior: "steer", idleSteer: steer.options });
		expect(session.hasAdmittedSubmission).toBe(true);
		const settled = session.waitForAdmittedSubmissions().then(() => {
			order.push("admissions settled");
		});
		load.resolve();
		await Promise.all([held, settled]);

		expect(order).toEqual(["held", "admissions settled"]);
		expect(userTexts(session.agent.peekSteeringQueue())).toEqual(["Also check the README."]);
	});

	it("gives slash input the same outcome mid-turn and held for the next run", async () => {
		// Regression: mid-turn, a steer ran extension, custom and file slash commands as a prompt
		// does, while one held for the next run refused the extension command and sent the others
		// as typed, so a host that cannot see the subagent's state could not tell what `/foo` does.
		const ran: string[] = [];
		const customCommand: LoadedCustomCommand = {
			path: "custom-cmd.ts",
			resolvedPath: path.join(harness.cwd, "custom-cmd.ts"),
			source: "user",
			command: {
				name: "custom-cmd",
				description: "A custom command",
				execute: async () => {
					ran.push("custom-cmd");
					return "Custom command output.";
				},
			},
		};
		const create = async (options: TestSessionOptions) => {
			const sessionManager = SessionManager.inMemory(harness.cwd);
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi =>
					pi.registerCommand("ext-cmd", {
						handler: async () => {
							ran.push("ext-cmd");
						},
					}),
				harness.cwd,
				new EventBus(),
				runtime,
				"test-extension",
			);
			const extensionRunner = new ExtensionRunner(
				[extension],
				runtime,
				harness.cwd,
				sessionManager,
				harness.modelRegistry,
			);
			return harness.create({
				...options,
				sessionManager,
				config: {
					extensionRunner,
					customCommands: [customCommand],
					slashCommands: [
						{ name: "file-cmd", description: "A file command", content: "File command body.", source: "test" },
					],
					promptTemplates: [
						{ name: "tmpl", description: "A template", content: "Template body.", source: "(test)" },
					],
				},
			}).session;
		};
		const inputs = ["/ext-cmd now", "/custom-cmd", "/file-cmd", "/tmpl"];
		const outcomes = async (session: AgentSession): Promise<string[]> => {
			const results: string[] = [];
			for (const text of inputs) {
				const queued: AgentMessage[] = [];
				const steer = idleSteer(text);
				try {
					await session.prompt(text, {
						streamingBehavior: "steer",
						throwOnDrop: true,
						idleSteer: steer.options,
						onPromptQueued: messages => queued.push(...messages),
					});
					results.push(`queued ${userTexts(queued).join(" ")}`);
				} catch (error) {
					results.push(error instanceof Error ? error.message : String(error));
				}
			}
			return results;
		};

		// The turn parks in its model call (a 60 s delay the abort below cancels).
		const started = Promise.withResolvers<void>();
		const streaming = await create({
			mock: {
				responses: [
					() => {
						started.resolve();
						return { content: ["Working."], delayMs: 60_000 };
					},
				],
			},
		});
		const running = streaming.prompt("Do the task.").catch(() => {});
		await started.promise;
		expect(streaming.isStreaming).toBe(true);
		const midTurn = await outcomes(streaming);
		await streaming.abort();
		await running;

		const betweenRuns = await outcomes(await create({ messages: idleHistory() }));

		const expected = [EXTENSION_REFUSAL, "queued /custom-cmd", "queued /file-cmd", "queued Template body."];
		expect(midTurn).toEqual(expected);
		expect(betweenRuns).toEqual(expected);
		expect(ran).toEqual([]);
	});

	it("lets the executor's next prompt wait out a run the agent starts while a held steer is still in its setup", async () => {
		// Regression: a held steer stayed counted as a client prompt while its images were prepared, so
		// a prompt that asked for a turn of its own (the executor's next prompt) did not wait out a run
		// the agent started meanwhile and failed with AgentBusyError.
		const turnStarted = Promise.withResolvers<void>();
		const turnReply = Promise.withResolvers<void>();
		const { session } = harness.create({
			messages: idleHistory(),
			mock: {
				responses: [
					async () => {
						turnStarted.resolve();
						await turnReply.promise;
						return { content: ["Noted."] };
					},
				],
				handler: { content: ["Done."] },
			},
		});
		const imageReached = Promise.withResolvers<void>();
		const releaseImage = Promise.withResolvers<void>();
		vi.spyOn(imageLoading, "normalizeModelContextImages").mockImplementationOnce(async images => {
			imageReached.resolve();
			await releaseImage.promise;
			return images;
		});
		const steer = idleSteer("readme");
		const held = session.prompt("Also check the README.", {
			streamingBehavior: "steer",
			images: [{ type: "image", data: "abc", mimeType: "image/png" }],
			idleSteer: steer.options,
		});
		await imageReached.promise;
		// The agent starts a run of its own while the steer's image is prepared: an extension message
		// that triggers a turn.
		void session.sendCustomMessage(
			{ customType: "test-notice", content: "Build finished.", display: true, attribution: "agent" },
			{ triggerTurn: true },
		);
		await turnStarted.promise;
		expect(session.isStreaming).toBe(true);

		const next = session.prompt("Submit your result.").then(
			() => "accepted",
			(error: unknown) => String(error),
		);
		// Let the prompt reach its decision while the agent's run still streams.
		await setImmediate();
		turnReply.resolve();
		releaseImage.resolve();

		expect(await next).toBe("accepted");
		expect(await held).toBe(true);
		await session.waitForIdle();
	});

	it("runs a subagent's own built-in command for a steer in every state, holding nothing", async () => {
		const between = harness.create({ messages: idleHistory(), config: { agentKind: "sub" } }).session;
		const steer = idleSteer("tools");
		expect(await between.prompt("/tools", { streamingBehavior: "steer", idleSteer: steer.options })).toBe(false);
		expect(steer.calls).toEqual({ held: 0, taken: 0 });
		expect(between.agent.peekSteeringQueue()).toEqual([]);
		expect(
			between.messages
				.filter((m): m is CustomMessage => m.role === "custom" && m.customType === "slash-command-output")
				.map(m => String(m.content)),
		).toEqual(["No tools are available."]);

		const started = Promise.withResolvers<void>();
		const midTurn = harness.create({
			config: { agentKind: "sub" },
			mock: { responses: [() => (started.resolve(), { content: ["Working."], delayMs: 60_000 })] },
		}).session;
		const running = midTurn.prompt("Do the task.").catch(() => {});
		await started.promise;
		expect(await midTurn.prompt("/tools", { streamingBehavior: "steer", idleSteer: idleSteer("t2").options })).toBe(
			false,
		);
		expect(userTexts(midTurn.agent.peekSteeringQueue())).toEqual([]);
		await midTurn.abort();
		await running;
	});
});
