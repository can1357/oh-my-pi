import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ComposerSubmitResult,
	Extension,
	ExtensionContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { cfgSteeringTarget } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgSessionMaxCost } from "@oh-my-pi/pi-coding-agent/session/settings";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as openUtil from "@oh-my-pi/pi-coding-agent/utils/open";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const accepted = (kind: Extract<ComposerSubmitResult, { status: "accepted" }>["kind"]): ComposerSubmitResult => ({
	status: "accepted",
	kind,
});

let h: ModeHarness;
let ctx: ExtensionContext;
let model: MockModel;
/** Answers side turns; the main conversation has `model`. */
let side: MockModel;
let commandArgs: string | undefined;
let customArgs: string[] | undefined;
let nested: Promise<ComposerSubmitResult> | undefined;
let inputHook: PromiseWithResolvers<void>;
let releaseInputHook: PromiseWithResolvers<void>;
let beforeStart: (() => void) | undefined;

function submit(text: string): Promise<ComposerSubmitResult> {
	const composer = ctx.ui.composer;
	if (!composer) throw new Error("This extension was not attached to the interactive composer");
	return composer.submit(text);
}

/** Keeps the next response of `target` open until `release()`, or until its request is stopped. */
function holdResponse(target: MockModel) {
	const called = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	target.push(async (_context, options) => {
		options?.signal?.addEventListener("abort", () => held.resolve(), { once: true });
		called.resolve();
		await held.promise;
		return { content: ["Held response"] };
	});
	return { called: called.promise, release: () => held.resolve() };
}

/** Starts a main turn that stays open, with text sent meanwhile going to a side turn. */
async function workWithAsides() {
	cfgSteeringTarget.override(h.mode.settings, "aside");
	const turn = holdResponse(model);
	expect(await submit("long task")).toEqual(accepted("message"));
	await turn.called;
	return turn;
}

/** Holds the next side turn while it starts, before its request. */
function holdSideStart() {
	const reached = Promise.withResolvers<void>();
	const held = Promise.withResolvers<void>();
	const manager = h.session.sessionManager;
	const ensureOnDisk = manager.ensureOnDisk.bind(manager);
	vi.spyOn(manager, "ensureOnDisk").mockImplementationOnce(async () => {
		reached.resolve();
		await held.promise;
		return ensureOnDisk();
	});
	return { reached: reached.promise, release: () => held.resolve() };
}

/** Whether a request of the main conversation or a side turn carried `text`. */
const asked = (text: string) =>
	[...model.calls, ...side.calls].some(call => JSON.stringify(call.context.messages).includes(text));

const screen = () => h.term.screen().join("\n");

beforeEach(async () => {
	commandArgs = undefined;
	customArgs = undefined;
	nested = undefined;
	inputHook = Promise.withResolvers<void>();
	releaseInputHook = Promise.withResolvers<void>();
	beforeStart = undefined;
	model = createMockModel({ handler: { content: ["Mock response"] } });
	side = createMockModel({ handler: { content: ["Noted."] } });
	const runtime = new ExtensionRuntime();
	let extension!: Extension;
	h = await createModeHarness({
		startTerminal: true,
		settingsOverrides: { "input.bareSlashCommands": true },
		agent: { streamFn: model.stream, getApiKey: () => "test-key", convertToLlm },
		setup: async ({ dir, authStorage }) => {
			authStorage.keys.setRuntime("anthropic", "test-key");
			await Bun.write(
				path.join(dir, "SKILL.md"),
				"---\nname: example\ndescription: Fixture skill\n---\nFixture skill instructions",
			);
			extension = await loadExtensionFromFactory(
				pi => {
					pi.on("session_start", (_event, current) => {
						ctx = current;
					});
					pi.on("before_agent_start", () => beforeStart?.());
					pi.on("input", async event => {
						if (event.text === "bridge shell shortcut") return { text: "!printf shell" };
						if (event.text === "bridge slow hook" || event.text === "bridge slow effort") {
							inputHook.resolve();
							await releaseInputHook.promise;
							if (event.text === "bridge slow effort") return { text: "/effort high" };
						}
						if (event.text === "hook submits") {
							nested = submit("/new");
							await nested;
						}
						if (event.text === "bridge template shortcut") return { text: "/expand-example banana" };
						if (event.text === "bridge intercepted") return { handled: true };
					});
					pi.registerCommand("record-args", {
						description: "Record extension command arguments",
						handler: async (args, current) => {
							commandArgs = args;
							nested = current.ui.composer?.submit("/new");
							await nested;
						},
					});
				},
				dir,
				new EventBus(),
				runtime,
				"composer-submit-test",
			);
		},
		session: ({ dir, modelRegistry, sessionManager }) => ({
			settings: Settings.isolated({ "startup.quiet": true, "compaction.enabled": false, steeringTarget: "steer" }),
			sideStreamFn: side.stream,
			extensionRunner: new ExtensionRunner([extension], runtime, dir, sessionManager, modelRegistry),
			customCommands: [
				{
					path: path.join(dir, "record-custom.ts"),
					resolvedPath: path.join(dir, "record-custom.ts"),
					source: "user",
					command: {
						name: "record-custom",
						description: "Record custom command arguments",
						execute: args => {
							customArgs = args;
							return undefined;
						},
					},
				},
			],
			promptTemplates: [
				{ name: "expand-example", description: "Test template", content: "Expanded $1", source: "(test)" },
			],
			skills: [
				{
					name: "example",
					description: "Fixture skill",
					filePath: path.join(dir, "SKILL.md"),
					baseDir: dir,
					source: "(test)",
				},
			],
		}),
	});
	await h.mode.init({ suppressWelcomeIntro: true });
});

afterEach(async () => {
	await h?.dispose();
});

describe("extension composer submission", () => {
	it("starts a model picker, refuses while it holds focus, and starts a new session", async () => {
		const previous = h.session.sessionManager.getSessionId();
		expect(await submit("/model")).toEqual(accepted("builtin"));
		await h.term.waitFor(lines => lines.some(line => line.includes("All available models")), 2000);
		expect(await submit("must not reach the model")).toEqual({ status: "refused", reason: "dialog-open" });
		h.term.press("escape");
		await h.term.settle();
		expect(await submit("/new")).toEqual(accepted("builtin"));
		await h.term.waitFor(() => h.session.sessionManager.getSessionId() !== previous, 2000);
		expect(model.calls).toHaveLength(0);
	});

	it("runs extension commands and rejects a nested submission rather than changing the session", async () => {
		const previous = h.session.sessionManager.getSessionId();
		expect(await submit("/record-args hello world")).toEqual(accepted("extension"));
		expect(commandArgs).toBe("hello world");
		expect(await nested).toEqual({ status: "refused", reason: "recursive" });
		expect(await submit('/record-custom "hello world" another')).toEqual(accepted("custom"));
		expect(customArgs).toEqual(["hello world", "another"]);
		expect(h.session.sessionManager.getSessionId()).toBe(previous);
		expect(model.calls).toHaveLength(0);
	});

	it("honors input hooks, expands a template, and submits an unknown slash literally", async () => {
		ctx.ui.composer?.setSubmitTransform(() => "must not be submitted");
		expect(await submit("bridge intercepted")).toEqual(accepted("input-hook"));
		expect(await submit("bridge template shortcut")).toEqual(accepted("template"));
		await h.term.waitFor(() => model.calls.length === 1);
		await h.session.waitForIdle();
		expect(await submit("/no-such-command\nsecond line")).toEqual(accepted("message"));
		await h.term.waitFor(() => model.calls.length === 2);
		await h.session.waitForIdle();
		expect(model.calls).toHaveLength(2);
		expect(JSON.stringify(model.calls[0]?.context.messages)).toContain("Expanded banana");
		expect(JSON.stringify(model.calls[1]?.context.messages)).toContain("/no-such-command\\nsecond line");
		await h.term.settle();
		h.term.press("up");
		await h.term.settle();
		expect(ctx.ui.getEditorText()).toBe("/no-such-command\nsecond line");
	});

	it("refuses a submission inside the keyboard transform and preserves the cancelled draft", async () => {
		let fromTransform: Promise<ComposerSubmitResult> | undefined;
		ctx.ui.composer?.setSubmitTransform(() => {
			fromTransform = submit("/new");
			return undefined;
		});
		h.term.type("keyboard draft");
		h.term.press("enter");
		await h.term.settle();
		expect(await fromTransform).toEqual({ status: "refused", reason: "recursive" });
		expect(ctx.ui.getEditorText()).toBe("keyboard draft");
		expect(model.calls).toHaveLength(0);
	});

	it("routes a skill invocation as a skill rather than a literal prompt", async () => {
		expect(await submit("/skill:example sample argument")).toEqual(accepted("skill"));
		await h.term.waitFor(() => model.calls.length === 1);
		await h.session.waitForIdle();
		expect(model.calls).toHaveLength(1);
		expect(JSON.stringify(model.calls[0]?.context.messages)).toContain("sample argument");
		expect(JSON.stringify(model.calls[0]?.context.messages)).toContain("Fixture skill instructions");
	});

	it("acknowledges idle and streaming submissions before the current response finishes", async () => {
		const called = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		model.push(async () => {
			called.resolve();
			await release.promise;
			return { content: ["First response"] };
		});
		try {
			expect(await submit("idle message")).toEqual(accepted("message"));
			await called.promise;
			expect(await submit("steer the live turn")).toEqual({ status: "queued" });
			expect(model.calls).toHaveLength(1);
			expect(h.session.isStreaming).toBe(true);
		} finally {
			release.resolve();
		}
		await h.session.waitForIdle();
		expect(JSON.stringify(model.calls.at(-1)?.context.messages)).toContain("steer the live turn");
	});

	it("refuses a text or attachment draft and leaves the cursor, text and media untouched", async () => {
		h.mode.composer.setText("my local draft");
		h.mode.composer.setCursor(3);
		expect(await submit("/new")).toEqual({ status: "refused", reason: "draft-present" });
		expect(ctx.ui.getEditorText()).toBe("my local draft");
		expect(h.mode.composer.cursor()).toBe(3);
		h.mode.composer.setText("");
		const finish = h.mode.composer.reserveAttachments();
		try {
			expect(await submit("/new")).toEqual({ status: "refused", reason: "draft-present" });
			expect(ctx.ui.getEditorText()).toBe("");
		} finally {
			finish();
		}
		// Undo can bring a deleted chip back, so its image stays with the composer: that is no draft.
		h.mode.composer.attachImage({ type: "image", data: PIXEL, mimeType: "image/png" });
		expect(await submit("/record-custom again")).toEqual({ status: "refused", reason: "draft-present" });
		h.mode.composer.setCursor(h.mode.composer.text().length);
		for (let i = 0; i < 3 && h.mode.composer.text(); i++) h.term.press("backspace");
		await h.term.settle();
		expect(ctx.ui.getEditorText()).toBe("");
		expect(h.mode.composer.pendingImages).toHaveLength(1);
		expect(await submit("/record-custom again")).toEqual(accepted("custom"));
		for (const line of ["!printf shell", "!!printf shell", "$ print(1)", "$$ print(1)"]) {
			expect(await submit(line)).toEqual({ status: "refused", reason: "unsupported-input" });
		}
		expect(model.calls).toHaveLength(0);
	});

	it("preserves text and cursor typed while a builtin with an asynchronous cleanup runs", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		// The export opens its file in the real browser otherwise.
		vi.spyOn(openUtil, "openPath").mockImplementation(() => {});
		const exportCommand = h.mode.handleExportCommand.bind(h.mode);
		const done = Promise.withResolvers<void>();
		vi.spyOn(h.mode, "handleExportCommand").mockImplementation(async text => {
			started.resolve();
			await release.promise;
			await exportCommand(text);
			done.resolve();
		});
		const output = path.join(h.dir, "composer-submit.html");
		try {
			expect(await submit(`/export ${output}`)).toEqual(accepted("builtin"));
			await started.promise;
			h.term.type("edit during export");
			h.term.press("left");
			await h.term.settle();
		} finally {
			release.resolve();
		}
		await done.promise;
		await h.term.settle();
		expect(await Bun.file(output).exists()).toBe(true);
		expect(ctx.ui.getEditorText()).toBe("edit during export");
		expect(h.mode.composer.cursor()).toBe(17);
	});

	it("refuses empty text, a bare command word, and a shell line produced by an input hook", async () => {
		expect(await submit(" \n ")).toEqual({ status: "refused", reason: "empty" });
		expect(await submit("first message")).toEqual(accepted("message"));
		await h.term.waitFor(() => model.calls.length === 1);
		await h.session.waitForIdle();
		// On the keyboard this word waits for a second Enter once the session has messages.
		expect(await submit("model")).toEqual({ status: "refused", reason: "unsupported-input" });
		expect(await submit("bridge shell shortcut")).toEqual({ status: "refused", reason: "unsupported-input" });
		await h.term.settle();
		expect(ctx.ui.getEditorText()).toBe("");
		expect(model.calls).toHaveLength(1);
		expect(h.session.messages.some(message => message.role === "bashExecution")).toBe(false);
	});

	it("refuses text whose session was replaced while an input hook held it", async () => {
		const previous = h.session.sessionManager.getSessionId();
		const held = submit("bridge slow hook");
		await inputHook.promise;
		expect(await h.session.newSession()).toBe(true);
		expect(h.session.sessionManager.getSessionId()).not.toBe(previous);
		releaseInputHook.resolve();
		expect(await held).toEqual({ status: "refused", reason: "not-admitted" });
		await h.session.waitForIdle();
		expect(model.calls).toHaveLength(0);
	});

	it("refuses text whose branch was rewound while an input hook held it", async () => {
		expect(await submit("first message")).toEqual(accepted("message"));
		await h.term.waitFor(() => model.calls.length === 1);
		await h.session.waitForIdle();
		const first = h.session.sessionManager.getBranch().find(entry => entry.type === "message");
		const session = h.session.sessionManager.getSessionId();
		const held = submit("bridge slow hook");
		await inputHook.promise;
		await h.session.navigateTree(first!.id);
		expect(h.session.sessionManager.getSessionId()).toBe(session);
		releaseInputHook.resolve();
		expect(await held).toEqual({ status: "refused", reason: "not-admitted" });
		await h.session.waitForIdle();
		expect(model.calls).toHaveLength(1);
	});

	it("does not run a command on the subagent opened while an input hook held it", async () => {
		const worker = new AgentSession({
			agent: new Agent({
				streamFn: model.stream,
				initialState: { model: h.model, systemPrompt: ["Worker"], tools: [], messages: [] },
			}),
			sessionManager: SessionManager.inMemory(h.dir),
			settings: Settings.isolated(),
			modelRegistry: h.modelRegistry,
		});
		try {
			const before = [h.session.thinkingLevel, worker.thinkingLevel];
			expect(before).not.toContain("high");
			vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(worker);
			const held = submit("bridge slow effort");
			await inputHook.promise;
			await h.mode.focusAgentSession("Worker");
			expect(h.mode.viewSession).toBe(worker);
			releaseInputHook.resolve();
			expect(await held).toEqual({ status: "refused", reason: "not-admitted" });
			await h.term.settle();
			expect([h.session.thinkingLevel, worker.thinkingLevel]).toEqual(before);
			await h.mode.unfocusSession();
		} finally {
			await worker.dispose();
		}
	});

	it.each(["enter", "ctrl+enter"] as const)("refuses a submission awaited by the input hook of %s", async key => {
		const previous = h.session.sessionManager.getSessionId();
		h.term.type("hook submits");
		h.term.press(key);
		await h.term.waitFor(() => model.calls.length === 1);
		expect(await nested).toEqual({ status: "refused", reason: "recursive" });
		await h.session.waitForIdle();
		expect(h.session.sessionManager.getSessionId()).toBe(previous);
		expect(JSON.stringify(model.calls[0]?.context.messages)).toContain("hook submits");
	});

	it("refuses a submission awaited by the deferred extension load, and takes one sent after it", async () => {
		const connected = Promise.withResolvers<void>();
		let later: Promise<ComposerSubmitResult> | undefined;
		// What a `session_start` handler of a startup-deferred extension does: await a submission, open a socket.
		h.session.setDeferredExtensionLoader(async () => {
			later = connected.promise.then(() => submit("from the socket"));
			nested = submit("/new");
			await nested;
		});
		h.term.type("typed at startup");
		h.term.press("enter");
		await h.term.waitFor(() => model.calls.length === 1);
		expect(await nested).toEqual({ status: "refused", reason: "recursive" });
		await h.session.waitForIdle();
		expect(JSON.stringify(model.calls[0]?.context.messages)).toContain("typed at startup");
		connected.resolve();
		expect(await later).toEqual(accepted("message"));
		await h.term.waitFor(() => model.calls.length === 2);
		await h.session.waitForIdle();
	});

	it("reports text a side turn takes as accepted, and text waiting behind it as queued", async () => {
		const turn = await workWithAsides();
		const answer = holdResponse(side);
		try {
			expect(await submit("use staging")).toEqual(accepted("message"));
			await answer.called;
			expect(await submit("and skip the tests")).toEqual({ status: "queued" });
			expect(model.calls).toHaveLength(1);
		} finally {
			answer.release();
			turn.release();
		}
		await h.term.waitFor(() => !h.session.isStreaming);
		await h.session.waitForIdle();
	});

	it("does not accept text whose side turn was still starting when the run was stopped", async () => {
		await workWithAsides();
		const start = holdSideStart();
		const sent = submit("use staging");
		await start.reached;
		await h.session.abort();
		await h.session.waitForIdle();
		start.release();
		expect(await sent).toEqual({ status: "refused", reason: "not-admitted" });
		await h.term.settle();
		expect(asked("use staging")).toBe(false);
		expect(ctx.ui.getEditorText()).toBe("");
	});

	it("accepts text whose side turn was still starting when the run finished, once the agent gets it", async () => {
		const turn = await workWithAsides();
		const start = holdSideStart();
		const sent = submit("use staging");
		await start.reached;
		turn.release();
		await h.session.waitForIdle();
		start.release();
		expect(await sent).toEqual(accepted("message"));
		await h.term.waitFor(() => asked("use staging"));
		await h.session.waitForIdle();
	});

	it("refuses text that cannot reach the main conversation", async () => {
		const focused = vi.spyOn(h.mode, "focusedAgentId", "get").mockReturnValue("Helper");
		expect(await submit("for the subagent on screen")).toEqual({ status: "refused", reason: "unsupported-input" });
		focused.mockRestore();
		vi.spyOn(h.mode, "isShuttingDown", "get").mockReturnValue(true);
		expect(await submit("too late")).toEqual({ status: "refused", reason: "not-interactive" });
		expect(model.calls).toHaveLength(0);
	});

	it("queues the follow-up shorthand behind the running turn", async () => {
		const called = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		model.push(async () => {
			called.resolve();
			await release.promise;
			return { content: ["First response"] };
		});
		try {
			expect(await submit("long task")).toEqual(accepted("message"));
			await called.promise;
			h.term.type("typed meanwhile");
			await h.term.settle();
			h.mode.composer.setText("");
			expect(await submit("-> afterwards")).toEqual({ status: "queued" });
			expect(await submit("/queue and then this")).toEqual(accepted("builtin"));
			expect(model.calls).toHaveLength(1);
		} finally {
			release.resolve();
		}
		await h.term.waitFor(() => JSON.stringify(model.calls.at(-1)?.context.messages).includes("and then this"));
		await h.session.waitForIdle();
		const last = JSON.stringify(model.calls.at(-1)?.context.messages);
		expect(last.indexOf("afterwards")).toBeGreaterThan(-1);
		expect(last.indexOf("afterwards")).toBeLessThan(last.indexOf("and then this"));
		expect(last).not.toContain("-> afterwards");
	});

	it("delivers text submitted during compaction without touching a draft typed since", async () => {
		const compacting = vi.spyOn(h.session, "isCompacting", "get").mockReturnValue(true);
		expect(await submit("sent while compacting")).toEqual({ status: "queued" });
		h.term.type("my next draft");
		await h.term.settle();
		compacting.mockRestore();
		await h.mode.flushCompactionQueue();
		await h.term.waitFor(() => model.calls.length === 1);
		await h.session.waitForIdle();
		expect(JSON.stringify(model.calls[0]?.context.messages)).toContain("sent while compacting");
		expect(ctx.ui.getEditorText()).toBe("my next draft");
	});

	it("never puts undelivered extension text into the editor", async () => {
		const compacting = vi.spyOn(h.session, "isCompacting", "get").mockReturnValue(true);
		expect(await submit("held by the compaction")).toEqual({ status: "queued" });
		h.term.type("my own text");
		h.term.press("enter");
		await h.term.waitFor(() => h.mode.compactionQueuedMessages.length === 2);
		compacting.mockRestore();
		h.mode.restoreCompactionQueueToEditor();
		expect(ctx.ui.getEditorText()).toBe("my own text");
		expect(h.mode.compactionQueuedMessages).toEqual([]);
		h.mode.composer.setText("");

		beforeStart = () => void h.session.abort();
		expect(await submit("stopped before its request")).toEqual(accepted("message"));
		await h.session.waitForIdle();
		await h.term.waitFor(() => screen().includes("Message from an extension not sent"));
		expect(screen()).not.toContain("stopped before its request");
		expect(ctx.ui.getEditorText()).toBe("");

		beforeStart = undefined;
		cfgSessionMaxCost.override(h.session.settings, 1);
		h.session.costGate.record(2);
		expect(await submit("over the cost cap")).toEqual(accepted("message"));
		await h.session.waitForIdle();
		await h.term.waitFor(() => /cost/i.test(screen()));
		expect(screen()).not.toContain("over the cost cap");
		expect(ctx.ui.getEditorText()).toBe("");
		expect(model.calls).toHaveLength(0);
	});

	it("keeps a known secret out of the model request and the composer history", async () => {
		const secret = "fixture-secret-7f3a91";
		await h.session.registerNamedSecret("database", secret);
		expect(await submit(`connect with ${secret} now`)).toEqual(accepted("message"));
		await h.term.waitFor(() => model.calls.length === 1);
		await h.session.waitForIdle();
		const sent = JSON.stringify(model.calls[0]?.context.messages);
		expect(sent).toContain("connect with ");
		expect(sent).not.toContain(secret);
		h.term.press("up");
		await h.term.settle();
		expect(ctx.ui.getEditorText()).toContain("connect with ");
		expect(ctx.ui.getEditorText()).not.toContain(secret);
	});
});
