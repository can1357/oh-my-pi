import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { AgentSideConnection, type AnyMessage, type Stream } from "@oh-my-pi/pi-utils/acp";
import { runSession, type SessionOptions, sliceLines } from "../src/session";
import { emptyLog, type FakeLog, type FakeMode, fakeAgent } from "./fixtures/fake-agent";
import { makeWorkspace, type Workspace } from "./helpers";

let ws: Workspace;
beforeEach(async () => {
	ws = await makeWorkspace();
});
afterEach(() => ws.cleanup());

/** Client stream wired to an in-process fake agent. */
function connect(mode: FakeMode, log: FakeLog): Stream {
	const toAgent = new TransformStream<AnyMessage, AnyMessage>();
	const toClient = new TransformStream<AnyMessage, AnyMessage>();
	new AgentSideConnection(conn => fakeAgent(conn, mode, log), {
		readable: toAgent.readable,
		writable: toClient.writable,
	});
	return { readable: toClient.readable, writable: toAgent.writable };
}

function run(mode: FakeMode, log: FakeLog, options: Partial<SessionOptions> = {}) {
	return runSession(connect(mode, log), {
		root: ws.root,
		prompt: "list files",
		model: "DeepSeek V4.1 Flash",
		allowWrite: false,
		...options,
	});
}

describe("runSession against a fake Vibe agent", () => {
	it("runs the full flow with scoped callbacks and conservative answers", async () => {
		const log = emptyLog();
		const result = await run("script", log);
		expect(result).toMatchObject({
			ok: true,
			stopReason: "end_turn",
			sessionId: "fake-session",
			agent: { name: "@mistralai/mistral-vibe", version: "3.2.1" },
			text: "hello done",
			model: {
				requested: "DeepSeek V4.1 Flash",
				status: "set",
				value: "deepseek-v4-1-flash-1017",
				current: "deepseek-v4-1-flash-1017",
			},
		});
		expect(log).toMatchObject({
			cwd: ws.root,
			clientName: "omp-vibe-acp-orchestrator",
			terminalCapability: false,
			modelSets: ["deepseek-v4-1-flash-1017"],
			permissions: { "t-exec": "reject_once", "t-read": "allow_once" },
			fs: {
				readInside: "ok",
				readOutside: "error -32602",
				readEscape: "error -32602",
				writeInside: "error -32602",
				writeOutside: "error -32602",
				terminal: "error -32601",
			},
			closed: true,
		});
		expect(result.refused).toEqual([{ method: "terminal/create", reason: "this client provides no terminals" }]);
		expect(result.toolCalls.map(call => [call.toolCallId, call.kind])).toEqual([
			["t-exec", "execute"],
			["t-read", "read"],
		]);
		expect(result.fs.filter(op => op.allowed)).toEqual([{ op: "read", path: "notes.txt", allowed: true }]);
		await expect(fs.access(path.join(ws.base, "outside.txt"))).rejects.toThrow();
	});

	it("writes inside the workspace only with allowWrite", async () => {
		const log = emptyLog();
		await run("script", log, { allowWrite: true });
		expect(log.fs).toMatchObject({ writeInside: "ok", writeOutside: "error -32602" });
		expect(await fs.readFile(path.join(ws.root, "out", "result.txt"), "utf8")).toBe("written");
	});

	it("refuses to prompt when the requested model is not offered", async () => {
		const log = emptyLog();
		const result = await run("no-deepseek", log, { modelSelectionTimeoutMs: 1 });
		expect(result.ok).toBe(false);
		expect(result.model.status).toBe("unavailable");
		expect(result.error).toContain("refusing to prompt");
		expect(log.permissions).toEqual({});
		expect(log.modelSets).toEqual([]);
	});
	it("waits for the model option to appear after the initial catalog", async () => {
		const log = emptyLog();
		const result = await run("surprise-deepseek", log);
		expect(result).toMatchObject({
			ok: true,
			model: { current: "deepseek-v4-1-flash-1017" },
		});
		expect(log.modelSets).toEqual(["deepseek-v4-1-flash-1017"]);
	});

	it("keeps the agent model when none is requested", async () => {
		const log = emptyLog();
		const result = await run("script", log, { model: undefined });
		expect(result.model).toEqual({ status: "not-requested", current: "mistral-medium-latest" });
		expect(log.modelSets).toEqual([]);
	});

	it("reports auth_required without authenticating", async () => {
		const result = await run("auth", emptyLog());
		expect(result.ok).toBe(false);
		expect(result.error).toContain("never authenticates");
		expect(result.model.status).toBe("not-reached");
	});

	it("aborts a hung prompt and cancels the session", async () => {
		const log = emptyLog();
		const controller = new AbortController();
		const prompted = Promise.withResolvers<void>();
		const cancelled = Promise.withResolvers<void>();
		log.onPrompt = prompted.resolve;
		log.onCancel = cancelled.resolve;
		const pending = run("hang", log, { signal: controller.signal });
		await prompted.promise;
		controller.abort(new Error("timed out after 100 ms"));
		const result = await pending;
		expect(result).toMatchObject({ ok: false, timedOut: true, error: "timed out after 100 ms" });
		await cancelled.promise;
		expect(log.cancelled).toBe(true);
	});
});

describe("sliceLines", () => {
	it("treats line as 1-based and limit as a line count", () => {
		expect(sliceLines("a\nb\nc", 2, 1)).toBe("b");
		expect(sliceLines("a\nb\nc", undefined, 2)).toBe("a\nb");
		expect(sliceLines("a\nb\nc", null, null)).toBe("a\nb\nc");
	});
});
