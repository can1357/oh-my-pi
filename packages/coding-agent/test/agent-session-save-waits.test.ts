/**
 * A tool and a model request each find the transcript they rest on in a real session file when they start.
 * `agent-session-held-saves.test.ts` covers the waits themselves, over a store whose writes the test holds back.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import type { SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ShellArgsSchema } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sonnet, stubTool } from "./helpers/agent-session-setup";
import {
	createTestRegistry,
	createTestSession,
	disposeTestSessions,
	harnessDir,
	onDispose,
} from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

describe("the session file when work starts", () => {
	it("has a tool's start marker in the session file when the tool starts", async () => {
		let atStart: string | undefined;
		const tool = stubTool("probe", async () => {
			atStart = fs.readFileSync(sessionManager.getSessionFile()!, "utf8");
			return { content: [{ type: "text", text: "done" }] };
		});
		const { session, sessionManager } = createTestSession({
			sessionManager: "persisted",
			tools: [tool],
			responses: [
				{ content: [{ type: "toolCall", id: "call-1", name: "probe", arguments: {} }] },
				{ content: ["ok"] },
			],
		});
		await session.prompt("go");
		expect(atStart).toContain("tool_execution_start");
	});

	it("reports a save as pending from a message's end until the message is recorded", async () => {
		const { session, sessionManager } = createTestSession({
			sessionManager: "persisted",
			responses: [{ content: ["the reply"] }],
		});
		const recorded = () => JSON.stringify(sessionManager.getBranch()).includes("the reply");
		let atEnd: { recorded: boolean; saves: Promise<void> | undefined } | undefined;
		session.subscribe(event => {
			if (event.type !== "message_end" || event.message.role !== "assistant") return;
			atEnd = { recorded: recorded(), saves: session.waitForSaves() };
		});
		await session.prompt("go");
		expect(atEnd).toEqual({ recorded: false, saves: expect.any(Promise) });
		await atEnd!.saves;
		expect(recorded()).toBe(true);
		expect(session.waitForSaves()).toBeUndefined();
	});

	it("has the first message in a fresh session's file when the first request is sent", async () => {
		const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().join("sessions"));
		const file = sessionManager.getSessionFile()!;
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		let atRequest: string | undefined;
		const { session } = createTestSession({
			sessionManager,
			agent: {
				streamFn: (model, context, options) => {
					atRequest = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
					return mock.stream(model, context, options);
				},
			},
		});
		expect(fs.existsSync(file)).toBe(false);
		await session.prompt("first message");
		expect(atRequest).toContain("first message");
	});

	it("has the marker of a tool Cursor runs mid-reply in a fresh session's file when the tool starts", async () => {
		const cwd = harnessDir().path();
		const sessionManager = SessionManager.create(cwd, harnessDir().join("sessions"));
		const model = buildModel({ ...sonnet(), api: "cursor-agent", provider: "cursor", compat: undefined });
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			...createTestRegistry("cursor"),
			sessionManager,
			model,
			settings: Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "yolo" }),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			rules: [],
			enableMCP: false,
			enableLsp: false,
			toolNames: ["bash"],
		});
		onDispose(() => session.dispose());
		const file = sessionManager.getSessionFile()!;
		const mock = createMockModel({ responses: [{ content: ["ok"] }] });
		const seen: string[] = [];
		session.agent.streamFn = async (requested, context, options?: SimpleStreamOptions) => {
			const handlers = options!.cursorExecHandlers!;
			const args = (toolCallId: string) => create(ShellArgsSchema, { command: `cat '${file}'`, toolCallId });
			const streamed = await handlers.shellStream!(args("cursor-1"), { onStdout: () => {}, onStderr: () => {} });
			const plain = await handlers.shell!(args("cursor-2"));
			seen.push(JSON.stringify(streamed), JSON.stringify(plain));
			return mock.stream(requested, context, options);
		};
		await session.prompt("go");
		expect(seen[0]).toMatch(/tool_execution_start.*cursor-1/);
		expect(seen[1]).toMatch(/tool_execution_start.*cursor-2/);
	});
});
