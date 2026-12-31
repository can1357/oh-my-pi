import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { cfgSteeringTarget } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { cfgToolsApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { type } from "@oh-my-pi/omptype";
import { initTheme } from "../../src/ui/theme/service";
import { createModeHarness, type ModeHarness } from "../helpers/tcodingagen19";

/** `steeringTarget: aside`, a real tool call waiting for the user, and a message typed into the terminal. */
describe("a message typed while the agent waits for the user", () => {
	let h: ModeHarness;
	let ui: ExtensionUIContext | undefined;
	let sideCalls = 0;
	let ran = 0;
	/** What the agent asked the model with, per request. */
	let requests: readonly Message[][];
	let first: MockResponse | Promise<MockResponse>;

	beforeAll(() => initTheme());

	beforeEach(async () => {
		sideCalls = 0;
		ran = 0;
		const seen: Message[][] = [];
		requests = seen;
		const live = createMockModel({
			handler: (context, options) => {
				seen.push([...context.messages]);
				if (seen.length === 1) return first;
				const { promise, resolve } = Promise.withResolvers<MockResponse>();
				options?.signal?.addEventListener("abort", () => resolve({ content: ["Stopped"] }), { once: true });
				return promise;
			},
		});
		const side = createMockModel({
			handler: () => {
				sideCalls++;
				return { content: ["Noted."] };
			},
		});
		h = await createModeHarness({
			agent: {
				streamFn: live.stream,
				getApiKey: () => "test-key",
				getToolContext: toolCall =>
					({
						hasUI: true,
						ui,
						toolCall,
						settings: h.session.settings,
						abort: () => {},
					}) as unknown as AgentToolContext,
			},
			session: ({ dir, modelRegistry, sessionManager }) => ({
				sideStreamFn: side.stream,
				extensionRunner: new ExtensionRunner([], new ExtensionRuntime(), dir, sessionManager, modelRegistry),
			}),
			setup: ({ authStorage }) => authStorage.keys.setRuntime("anthropic", "test-key"),
			setToolUIContext: context => {
				ui = context;
			},
			terminal: { columns: 120, rows: 40 },
		});
		cfgSteeringTarget.set(h.mode.settings, "aside");
		cfgToolsApprovalMode.override(h.session.settings, "always-ask");
		await h.mode.init({ suppressWelcomeIntro: true });
		const deploy: AgentTool = {
			name: "deploy",
			label: "Deploy",
			description: "Deploys",
			parameters: type({}),
			execute: async () => {
				ran++;
				return { content: [{ type: "text", text: "deployed" }] };
			},
		};
		h.session.agent.setTools([
			new ExtensionToolWrapper(deploy, h.session.extensionRunner!) as unknown as AgentTool,
			new AskTool({
				cwd: h.dir,
				hasUI: true,
				canPromptUser: true,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: h.session.settings,
			}) as unknown as AgentTool,
		]);
	});

	afterEach(() => h.dispose());

	const screen = () => h.term.screen().join("\n");

	async function work(response: MockResponse | Promise<MockResponse>, waiting: string): Promise<void> {
		first = response;
		void h.session.prompt("Ship it").catch(() => {});
		await h.term.waitFor(() => screen().includes(waiting));
	}

	it.each([
		["a tool approval", { type: "toolCall", name: "deploy", arguments: {} }, "deploy", "type to deny and steer"],
		[
			"a question",
			{
				type: "toolCall",
				name: "ask",
				arguments: { html: '<form><label><input type="radio" name="db" value="pg">Postgres</label></form>' },
			},
			"ask",
			"Postgres",
		],
	] as const)("goes to the agent when it waits for %s", async (_what, call, tool, waiting) => {
		await work({ content: [call] }, waiting);
		// Tab leaves the question for the composer; an approval hands its typing over by itself.
		if (tool === "ask") while (h.mode.shell.focused() !== h.mode.composer.field) h.term.press("tab");
		h.term.type("use staging");
		h.term.press("enter");
		await h.term.waitFor(() => requests.length === 2 || sideCalls > 0);
		expect(sideCalls).toBe(0);
		const sent = requests[1]!;
		// The waiting call ended unanswered, and the message follows its result.
		expect(sent.at(-2)).toMatchObject({ role: "toolResult", toolName: tool, isError: true });
		expect(sent.at(-1)!.role).toBe("user");
		expect(JSON.stringify(sent.at(-1)!.content)).toContain("use staging");
		expect(ran).toBe(0);
	});

	it("opens an aside when nothing waits", async () => {
		await work(Promise.withResolvers<MockResponse>().promise, "Ship it");
		await h.term.waitFor(() => requests.length === 1);
		h.term.type("use staging");
		h.term.press("enter");
		await h.term.waitFor(() => sideCalls > 0);
		expect(h.session.getQueuedMessages().steering).toEqual([]);
	});
});
