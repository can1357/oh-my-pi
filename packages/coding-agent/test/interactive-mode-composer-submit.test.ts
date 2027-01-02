import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel, type MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ComposerSubmitResult,
	Extension,
	ExtensionContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

const accepted = (kind: Extract<ComposerSubmitResult, { status: "accepted" }>["kind"]): ComposerSubmitResult => ({
	status: "accepted",
	kind,
});

let h: ModeHarness;
let ctx: ExtensionContext;
let model: MockModel;
let commandArgs: string | undefined;
let customArgs: string[] | undefined;
let nested: Promise<ComposerSubmitResult> | undefined;

function submit(text: string): Promise<ComposerSubmitResult> {
	const composer = ctx.ui.composer;
	if (!composer) throw new Error("This extension was not attached to the interactive composer");
	return composer.submit(text);
}

beforeEach(async () => {
	commandArgs = undefined;
	customArgs = undefined;
	nested = undefined;
	model = createMockModel({ handler: { content: ["Mock response"] } });
	const runtime = new ExtensionRuntime();
	let extension!: Extension;
	h = await createModeHarness({
		startTerminal: true,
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
					pi.on("input", event => {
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
		for (const line of ["!printf shell", "!!printf shell", "$ print(1)", "$$ print(1)"]) {
			expect(await submit(line)).toEqual({ status: "refused", reason: "unsupported-input" });
		}
		expect(model.calls).toHaveLength(0);
	});

	it("preserves text and cursor typed while a builtin with an asynchronous cleanup runs", async () => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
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
});
