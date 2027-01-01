import { afterAll, afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, StopReason, Usage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

/** Usage carrying a billing frame (`aiuNano`), a recorded miss (`missing`), or neither (a legacy transcript). */
function usage(totalTokens: number, aiuNano?: number, missing?: boolean): Usage {
	return {
		input: totalTokens,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens,
		...(aiuNano === undefined ? {} : { aiu: { nano: aiuNano } }),
		...(missing ? { aiuMissing: true } : {}),
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** A Copilot Claude reply unless another provider is named. */
function reply(opts: {
	aiuNano?: number;
	missing?: boolean;
	tokens?: number;
	stopReason?: StopReason;
	provider?: string;
}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: opts.provider ?? "github-copilot",
		model: "claude-sonnet-4.5",
		stopReason: opts.stopReason ?? "stop",
		timestamp: 1,
		usage: usage(opts.tokens ?? 10, opts.aiuNano, opts.missing),
	};
}

function credits(manager: SessionManager): { nano: number; unknownCalls: number } {
	const stats = manager.getUsageStatistics();
	return { nano: stats.aiuNano, unknownCalls: stats.aiuUnknownCalls };
}

/** Writes a transcript of one user turn followed by `replies` chained in order. */
async function writeSession(file: string, cwd: string, replies: AssistantMessage[]): Promise<void> {
	const timestamp = new Date().toISOString();
	const user = { role: "user", content: "hi", timestamp: 1 };
	const lines = [
		{ type: "session", version: CURRENT_SESSION_VERSION, id: Bun.randomUUIDv7(), timestamp, cwd },
		{ type: "message", id: "e0", parentId: null, timestamp, message: user },
		...replies.map((message, i) => ({ type: "message", id: `e${i + 1}`, parentId: `e${i}`, timestamp, message })),
	];
	await fs.mkdir(path.dirname(file), { recursive: true });
	await Bun.write(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
}

describe("session AI-credit accounting", () => {
	it("counts credits where calls are recorded and a recorded missing frame as unknown", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		manager.appendMessage(reply({ aiuNano: 500_000_000 }));
		// A side request the transport recorded as frameless: unknown spend, not free.
		manager.appendModelUsage(
			{
				purpose: "recap",
				api: "openai-responses",
				provider: "github-copilot",
				model: "gpt-5.5",
				usage: usage(20, undefined, true),
				stopReason: "stop",
			},
			{ sessionId: manager.getSessionId(), parentId: manager.getLeafId() },
		);
		// A request that failed before any token never reached the frame, so carries no marker.
		manager.appendMessage(reply({ tokens: 0, stopReason: "error" }));
		// Providers without the frame are neither counted nor unknown.
		manager.appendMessage(reply({ provider: "anthropic" }));
		// A completed task result restates its child's calls; the child's own transcript counts them.
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "task",
			content: [{ type: "text", text: "done" }],
			details: { usage: usage(30, 2_000_000_000) },
			isError: false,
			timestamp: 1,
		});

		expect(credits(manager)).toEqual({ nano: 500_000_000, unknownCalls: 1 });
	});

	it("leaves a reset fork's copied calls to its parent, on fork and after reload", async () => {
		using tempDir = TempDir.createSync("omp-session-aiu-fork-");
		const cwd = path.join(tempDir.path(), "project");
		const sourceFile = path.join(tempDir.path(), "sessions", "source.jsonl");
		await writeSession(sourceFile, cwd, [reply({ aiuNano: 3_000_000_000 }), reply({ missing: true })]);

		const fork = (name: string, resetInheritedCost: boolean) =>
			SessionManager.forkFrom(sourceFile, cwd, path.join(tempDir.path(), name), undefined, {
				suppressBreadcrumb: true,
				resetInheritedCost,
			});
		const plain = await fork("plain", false);
		expect(credits(plain)).toEqual({ nano: 3_000_000_000, unknownCalls: 1 });

		const reset = await fork("reset", true);
		// The copies lost their charge on purpose; they must not read as calls with a missing frame.
		expect(credits(reset)).toEqual({ nano: 0, unknownCalls: 0 });
		reset.appendMessage(reply({ aiuNano: 1_000_000_000 }));
		expect(credits(reset)).toEqual({ nano: 1_000_000_000, unknownCalls: 0 });
		await reset.flush();
		const reopened = await SessionManager.open(reset.getSessionFile()!);
		expect(credits(reopened)).toEqual({ nano: 1_000_000_000, unknownCalls: 0 });
		await Promise.all([plain.close(), reset.close(), reopened.close()]);
	});
});

describe("resumed session AI credits", () => {
	const sessions: AgentSession[] = [];
	afterEach(async () => {
		await Promise.all(sessions.splice(0).map(session => session.dispose()));
	});

	// A session switch restores the transcript's model, which needs a credential.
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("github-copilot", "ghu_test");

	async function resume(file: string): Promise<AgentSession> {
		const model = getBundledModel("github-copilot", "claude-sonnet-4.5");
		if (!model) throw new Error("Expected a bundled Copilot Claude model");
		const session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: await SessionManager.open(file),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() }),
		});
		sessions.push(session);
		return session;
	}

	const tempDir = TempDir.createSync("omp-session-aiu-resume-");
	afterAll(() => tempDir.removeSync());

	/** A root billed `own` whose subagent `Worker` (an id every root uses) made `worker` calls. */
	async function writeRoot(name: string, own: AssistantMessage[], worker: AssistantMessage[] = []): Promise<string> {
		const file = path.join(tempDir.path(), "sessions", `${name}.jsonl`);
		await writeSession(file, tempDir.path(), own);
		await writeSession(path.join(tempDir.path(), "sessions", name, "Worker.jsonl"), tempDir.path(), worker);
		return file;
	}

	async function hydratedAiu(session: AgentSession): Promise<{ nano: number; unknownCalls: number } | undefined> {
		await session.hydratePersistedSubagents();
		return session.getSessionStats().aiu;
	}

	it("shows no credits for a transcript recorded before the billing frame was read", async () => {
		const session = await resume(await writeRoot("legacy", [reply({}), reply({})]));
		// Neither `0.000+ cr` nor two frameless calls: older builds never read the frame.
		expect(await hydratedAiu(session)).toBeUndefined();
	});

	it("counts persisted subagents after a restart and again after switching away and back", async () => {
		const workerA = [reply({ aiuNano: 2_000_000_000 }), reply({ missing: true })];
		const fileA = await writeRoot("a", [reply({ aiuNano: 1_000_000_000 })], workerA);
		const fileB = await writeRoot("b", [reply({ aiuNano: 4_000_000_000 })], [reply({ aiuNano: 8_000_000_000 })]);

		const session = await resume(fileA);
		expect(await hydratedAiu(session)).toEqual({ nano: 3_000_000_000, unknownCalls: 1 });
		// B's scan re-targets the shared `Worker` id at B's transcript.
		expect(await session.switchSession(fileB)).toBe(true);
		expect(await hydratedAiu(session)).toEqual({ nano: 12_000_000_000, unknownCalls: 0 });
		expect(await session.switchSession(fileA)).toBe(true);
		expect(await hydratedAiu(session)).toEqual({ nano: 3_000_000_000, unknownCalls: 1 });
	});
});
