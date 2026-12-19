import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { prompt, removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import subagentSystemPromptTemplate from "../src/prompts/system/subagent-system-prompt.md" with { type: "text" };
import { bareSessionOptions } from "./helpers/sdk-bare-session";

const POOL = [{ id: "pool#1", index: 1 }];

/** Asserts a yield JSON schema is the keyed workpool shape (`pooled`) or the ordinary `type` shape. */
function expectSchemaShape(parameters: unknown, pooled: boolean): void {
	const properties = Reflect.get(parameters as object, "properties");
	expect(properties).toHaveProperty(pooled ? "key" : "type");
	expect(properties).not.toHaveProperty(pooled ? "type" : "key");
	if (pooled) expect(Reflect.get(parameters as object, "required")).toEqual(["key"]);
}

async function expectProviderYieldContract(
	session: AgentSession,
	dialect: "native" | "gemini",
	pooled: boolean,
): Promise<void> {
	const providerContext = await session.agent.buildSideRequestContext([]);
	if (dialect === "native") {
		expectSchemaShape(providerContext.tools?.find(candidate => candidate.name === "yield")?.parameters, pooled);
		return;
	}
	const providerPrompt = providerContext.systemPrompt!.join("\n");
	expect(providerPrompt.match(/type yield =/g)).toHaveLength(1);
	const yieldStart = providerPrompt.indexOf("type yield =");
	const nextType = providerPrompt.indexOf("\ntype ", yieldStart + 1);
	const namespaceEnd = providerPrompt.indexOf("\n\n} // namespace functions", yieldStart + 1);
	const yieldEnd = nextType < 0 || (namespaceEnd >= 0 && namespaceEnd < nextType) ? namespaceEnd : nextType;
	expect(yieldEnd).toBeGreaterThan(yieldStart);
	const yieldDeclaration = providerPrompt.slice(yieldStart, yieldEnd);
	expect(yieldDeclaration).toContain(pooled ? "key: number," : "type?:");
	expect(yieldDeclaration).not.toContain(pooled ? "type?:" : "key");
}

describe("SDK workpool yield schema", () => {
	let registryDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		registryDir = path.join(os.tmpdir(), `pi-workpool-yield-${Snowflake.next()}`);
		fs.mkdirSync(registryDir, { recursive: true });
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
	});

	afterAll(async () => {
		for (const session of sessions) await session.dispose().catch(() => {});
		authStorage.close();
		removeSyncWithRetries(registryDir);
	});

	for (const [dialect, toolSettings] of [
		["native", {}],
		["gemini", { "tools.format": "gemini" }],
	] as const) {
		async function openWorker(agentId: string, extra: Partial<CreateAgentSessionOptions> = {}) {
			const { session } = await createAgentSession({
				...bareSessionOptions(),
				cwd: registryDir,
				agentDir: registryDir,
				modelRegistry,
				sessionManager: SessionManager.inMemory(),
				settings: Settings.isolated({ ...toolSettings, inlineToolDescriptors: "on" }),
				model: getBundledModel("openai", "gpt-4o-mini"),
				requireYieldTool: true,
				toolNames: ["yield"],
				outputSchema: {
					type: "object",
					properties: { "pool#1": {} },
					required: ["pool#1"],
					additionalProperties: false,
				},
				parentTaskPrefix: agentId,
				agentId,
				agentName: "scout",
				agentDisplayName: "scout",
				taskDepth: 1,
				workPoolWorker: true,
				...extra,
			});
			sessions.push(session);
			return session;
		}

		it(`keeps a worker's yield bytes identical across pooled, idle and pooled turns (${dialect})`, async () => {
			const session = await openWorker("workpool-worker");
			const tool = session.getToolByName("yield")!;
			const worker = JSON.stringify(tool.parameters);
			expectSchemaShape(tool.parameters, true);
			await expectProviderYieldContract(session, dialect, true);

			await session.setWorkPoolYieldItems(POOL);
			expect(JSON.stringify(tool.parameters)).toBe(worker);
			const result = await tool.execute("yield-pool-1", { key: 1, data: { answer: 42 } });
			expect(result.details).toMatchObject({ type: ["pool#1"], complete: true });

			await session.setWorkPoolYieldItems([]);
			expect(JSON.stringify(tool.parameters)).toBe(worker);
			await session.setWorkPoolYieldItems([{ id: "pool#2", index: 1 }]);
			expect(JSON.stringify(tool.parameters)).toBe(worker);
			await expectProviderYieldContract(session, dialect, true);
		});

		it(`refuses a worker's yield outside a batch (${dialect})`, async () => {
			const session = await openWorker("workpool-idle");
			const tool = session.getToolByName("yield")!;
			await expect(tool.execute("yield-idle", { key: 1, data: "x" })).rejects.toThrow("No workpool batch is active");
		});

		it(`declares no workpool key for an ordinary subagent (${dialect})`, async () => {
			const session = await openWorker("ordinary", { workPoolWorker: false });
			const tool = session.getToolByName("yield")!;
			expectSchemaShape(tool.parameters, false);
			expect(tool.description).not.toContain("workpool");
			await expectProviderYieldContract(session, dialect, false);
		});

		it(`keeps the pooled yield bytes identical across batches of different sizes (${dialect})`, async () => {
			const session = await openWorker("workpool-resize");
			const tool = session.getToolByName("yield")!;
			await session.setWorkPoolYieldItems(POOL);
			const single = JSON.stringify(tool.parameters);
			await session.setWorkPoolYieldItems([]);
			await session.setWorkPoolYieldItems([
				{ id: "pool#2", index: 1 },
				{ id: "pool#3", index: 2 },
				{ id: "pool#4", index: 3 },
			]);
			expect(JSON.stringify(tool.parameters)).toBe(single);
			await expect(tool.execute("yield-out-of-range", { key: 4, data: "x" })).rejects.toThrow(
				"key must be one of: 1, 2, 3",
			);
			const result = await tool.execute("yield-pool-3", { key: 3, data: "x" });
			expect(result.details).toMatchObject({ type: ["pool#4"] });
		});

		it(`serializes concurrent yield contract transitions in call order (${dialect})`, async () => {
			const session = await openWorker("workpool-chain");
			// Neither call is awaited; the clear still runs after the install, so the
			// joined wake gate observes the cleared ordinary contract.
			const install = session.setWorkPoolYieldItems(POOL);
			const clear = session.setWorkPoolYieldItems([]);
			await Promise.all([install, clear, session.whenWorkPoolYieldSettled()]);
			expect(session.getWorkPoolYieldItems()).toEqual([]);
			await expectProviderYieldContract(session, dialect, true);
		});

		it(`re-renders the pooled instructions from the live yield contract (${dialect})`, async () => {
			// The rebuild re-renders the real subagent completion block against the live item set:
			// install shows the keyed protocol, clearing restores the ordinary one.
			// oxlint-disable-next-line prefer-const -- captured by the prompt closure before assignment
			let live: AgentSession | undefined;
			const session = await openWorker("workpool-prompt-sync", {
				systemPrompt: base => [
					...base,
					prompt.render(subagentSystemPromptTemplate, {
						agent: "Worker",
						context: "",
						planReference: "",
						planReferencePath: "",
						worktree: "",
						cwd: "/repo",
						structured: true,
						outputSchema: undefined,
						outputSchemaOverridesAgent: false,
						workPoolYieldItems: live?.getWorkPoolYieldItems() ?? [],
						ircPeers: [],
						ircParkedCount: 0,
						ircOmittedCount: 0,
						ircSelfId: "",
					}),
				],
			});
			live = session;
			const keyed = "{ key: <1-based number>, data: <outcome> }";
			const promptText = () => session.agent.state.systemPrompt.join("\n");
			await session.setWorkPoolYieldItems(POOL);
			expect(promptText()).toContain(keyed);
			expect(promptText()).not.toContain("Yield protocol:");
			await session.setWorkPoolYieldItems([]);
			expect(promptText()).toContain("Yield protocol:");
			expect(promptText()).not.toContain(keyed);
		});
	}
});
