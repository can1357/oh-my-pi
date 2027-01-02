import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { memoryBeforeCwdMove, rebindMemoryBackendForCwd } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { getProjectAgentDir, getProjectDir, setProjectDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

describe("createAgentSession cwd after /move", () => {
	let kit: LeanSessionKit;
	let cwdA: string;
	let cwdB: string;
	let agentDir: string;
	beforeEach(() => {
		kit = new LeanSessionKit("pi-sdk-move-cwd-", { keys: ["openai"] });
		[cwdA, cwdB, agentDir] = ["cwd-a", "cwd-b", "agent"].map(name => kit.dir.join(name));
	});
	afterEach(async () => {
		await kit.disposeSessions();
		// `Settings.loadIsolated` opened `<agentDir>/agent.db`; Windows cannot delete it while open.
		AgentStorage.close();
		await kit[Symbol.asyncDispose]();
	});

	/** Writes each cwd's project config, then loads cwd-a's settings the way a real launch does. */
	async function loadProjectSettings(config: (cwd: string) => Record<string, unknown>) {
		for (const cwd of [cwdA, cwdB]) {
			await Bun.write(path.join(getProjectAgentDir(cwd), "config.yml"), Bun.YAML.stringify(config(cwd)));
		}
		return Settings.loadIsolated({ cwd: cwdA, agentDir });
	}

	/** Starts a persisted session in cwd-a, with its session dir under the agent dir. */
	async function startInA(options: Partial<CreateAgentSessionOptions>) {
		const sessionManager = SessionManager.create(cwdA, SessionManager.getDefaultSessionDir(cwdA, agentDir));
		const session = await kit.start({
			cwd: cwdA,
			agentDir,
			sessionManager,
			toolNames: ["read"],
			rules: [],
			...options,
		});
		return { session, sessionManager };
	}

	it.each(["disabled", "empty", "failed"] as const)(
		"drops source Hindsight context after cwd rebind when destination recall is %s",
		async destinationRecall => {
			let moved = false;
			const recalledBanks: string[] = [];
			using server = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					const pathname = new URL(request.url).pathname;
					if (request.method === "PUT") return Response.json({});
					if (pathname.endsWith("/mental-models")) {
						return Response.json({
							items: [{ id: "source-model", name: "Source model", content: "SOURCE-MODEL-CANARY" }],
						});
					}
					if (pathname.endsWith("/memories/recall")) {
						recalledBanks.push(pathname.split("/")[4]!);
						if (moved && destinationRecall === "failed") return new Response("unavailable", { status: 503 });
						return Response.json({ results: moved ? [] : [{ id: "source-fact", text: "SOURCE-RECALL-CANARY" }] });
					}
					return new Response("Unexpected request", { status: 404 });
				},
			});
			// The failed-recall case keeps the bank but changes configuration.
			const destinationBank = destinationRecall === "failed" ? "source" : "destination";
			const settings = await loadProjectSettings(cwd => ({
				memory: { backend: "hindsight" },
				hindsight: {
					apiUrl: server.url.href,
					bankId: cwd === cwdA ? "source" : destinationBank,
					autoRecall: cwd === cwdA || destinationRecall !== "disabled",
					autoRetain: false,
					mentalModelsEnabled: cwd === cwdA,
					mentalModelAutoSeed: false,
				},
			}));
			const { session, sessionManager } = await startInA({ settings });
			const model = createMockModel({ handler: { content: ["ok"] } });
			session.agent.streamFn = model.stream;
			await session.getHindsightSessionState()?.mentalModelsLoadPromise;
			await session.prompt("Summarize this project.");
			const sourcePrompt = model.calls[0]!.context.systemPrompt!.join("\n");
			expect(sourcePrompt).toContain("SOURCE-RECALL-CANARY");
			expect(sourcePrompt).toContain("SOURCE-MODEL-CANARY");

			moved = true;
			const before = await memoryBeforeCwdMove(session);
			await sessionManager.moveTo(cwdB);
			expect(sessionManager.getSessionDir().startsWith(`${agentDir}${path.sep}`)).toBe(true);
			await settings.reloadForCwd(cwdB);
			// Rebinding must clear memory without depending on a later skill/tool refresh.
			await rebindMemoryBackendForCwd(session, before);
			expect(session.getHindsightSessionState()?.bankId).toBe(destinationBank);
			const movedPrompt = session.agent.state.systemPrompt.join("\n");
			await session.prompt("Summarize the destination project.");
			expect(model.calls).toHaveLength(2);
			expect(recalledBanks).toEqual(destinationRecall === "disabled" ? ["source"] : ["source", destinationBank]);
			for (const prompt of [movedPrompt, model.calls[1]!.context.systemPrompt!.join("\n")]) {
				expect(prompt).not.toContain("SOURCE-RECALL-CANARY");
				expect(prompt).not.toContain("SOURCE-MODEL-CANARY");
				expect(prompt).toContain("# Memory");
			}
		},
	);

	it("keeps a session whole when dispose times out on a project move, so dispose can run again", async () => {
		const session = await kit.start();
		const registered = () => AgentRegistry.global().get(MAIN_AGENT_ID)?.session === session;
		expect(registered()).toBe(true);
		session.holdProjectMoveInput();
		vi.useFakeTimers();
		try {
			const timedOut = expect(session.dispose()).rejects.toThrow("Timed out waiting for a project move");
			vi.advanceTimersByTime(60_000);
			await timedOut;
		} finally {
			vi.useRealTimers();
			session.releaseProjectMoveInput();
		}
		expect(session.isDisposed).toBe(false);
		expect(registered()).toBe(true);

		await session.dispose();
		expect(session.isDisposed).toBe(true);
		expect(registered()).toBe(false);
	});

	it("runs tools from the moved session directory", async () => {
		fs.mkdirSync(cwdA);
		await Bun.write(path.join(cwdB, "moved.txt"), "moved cwd");
		const { session, sessionManager } = await startInA({ settings: Settings.isolated() });
		await sessionManager.moveTo(cwdB);
		expect(sessionManager.getSessionDir().startsWith(`${agentDir}${path.sep}`)).toBe(true);
		// A relative read proves cwd rebinding without creating the process-scoped shell snapshot cache.
		const result = await session.getToolByName("read")!.execute("read-after-move", { path: "moved.txt" });
		expect(result.content.map(block => (block.type === "text" ? block.text : "")).join("\n")).toContain("moved cwd");
	});

	it.each(["hindsight", "mnemopi"] as const)("keeps %s disabled in restricted sessions after /move", async backend => {
		const settings = await loadProjectSettings(() => ({
			memory: { backend },
			hindsight: { apiUrl: "http://127.0.0.1:1", mentalModelsEnabled: false },
			mnemopi: { noEmbeddings: true, llmMode: "none" },
		}));
		const { session, sessionManager } = await startInA({ settings, restrictToolNames: true });
		const expectNoMemory = () => {
			expect(session.getHindsightSessionState()).toBeUndefined();
			expect(session.getMnemopiSessionState()).toBeUndefined();
		};
		const originalProjectDir = getProjectDir();
		try {
			expectNoMemory();
			const output: string[] = [];
			await executeAcpBuiltinSlashCommand(`/move ${cwdB}`, {
				session,
				sessionManager,
				settings,
				cwd: cwdA,
				output: text => void output.push(text),
				refreshCommands: () => {},
				reloadPlugins: async () => {},
			});
			expect(output.join("\n")).toContain("Moved to ");
			expect(sessionManager.getCwd()).toBe(cwdB);
			expect(sessionManager.getSessionDir().startsWith(`${agentDir}${path.sep}`)).toBe(true);
			expectNoMemory();
			// Explicit backend reapplication must preserve the same startup policy.
			await session.applyMemoryBackend();
			expectNoMemory();
			expect(session.getActiveToolNames()).toEqual(["read"]);
		} finally {
			setProjectDir(originalProjectDir);
		}
	});
});
