import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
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
	expect(yieldDeclaration).not.toContain(pooled ? "type?:" : "key:");
}

describe("SDK workpool yield schema", () => {
	let registryDir: string;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const sessions: AgentSession[] = [];

	beforeAll(async () => {
		registryDir = path.join(os.tmpdir(), `pi-workpool-yield-${Snowflake.next()}`);
		fs.mkdirSync(registryDir, { recursive: true });
		authStorage = await AuthStorage.create(path.join(registryDir, "auth.db"));
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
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
				...extra,
			});
			sessions.push(session);
			return session;
		}

		it(`keeps the provider yield contract synchronized through a pooled turn (${dialect})`, async () => {
			const session = await openWorker("workpool-worker");
			const tool = session.getToolByName("yield")!;
			expectSchemaShape(tool.parameters, false);
			await expectProviderYieldContract(session, dialect, false);

			await session.setWorkPoolYieldItems(POOL);
			expectSchemaShape(tool.parameters, true);
			expectSchemaShape(session.agent.state.tools.find(candidate => candidate.name === "yield")?.parameters, true);
			await expectProviderYieldContract(session, dialect, true);
			const result = await tool.execute("yield-pool-1", { key: 1, data: { answer: 42 } });
			expect(result.details).toMatchObject({ type: ["pool#1"], complete: true });

			await session.setWorkPoolYieldItems([]);
			expectSchemaShape(tool.parameters, false);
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
			await expectProviderYieldContract(session, dialect, false);
		});

		// Each rejected rebuild must roll back to the last *published* set, never resurrect a
		// rejected install, surface the failure, and still let the serialization tail settle.
		it.each([
			{ name: "a single failing install", refresh: [new Error("rebuild boom")], overlap: false, reinstall: true },
			{
				name: "overlapping install and clear that both fail",
				refresh: [new Error("first boom"), new Error("second boom")],
				overlap: true,
				reinstall: false,
			},
			{
				name: "an overlapping install and failing clear",
				refresh: [undefined, new Error("rebuild boom")],
				overlap: true,
				reinstall: true,
			},
		])(`rolls back the runtime contract after $name (${dialect})`, async ({ refresh, overlap, reinstall }) => {
			const session = await openWorker("workpool-rollback");
			const spy = vi.spyOn(session, "refreshBaseSystemPrompt");
			for (const outcome of refresh) {
				if (outcome) spy.mockRejectedValueOnce(outcome);
				else spy.mockResolvedValueOnce(undefined);
			}
			const calls = [session.setWorkPoolYieldItems(POOL)];
			if (overlap) calls.push(session.setWorkPoolYieldItems([]));
			for (const [index, call] of calls.entries()) {
				const outcome = refresh[index];
				if (outcome) await expect(call).rejects.toThrow(outcome.message);
				else await call;
			}
			expect(session.getWorkPoolYieldItems()).toEqual([]);
			await session.whenWorkPoolYieldSettled();
			await expectProviderYieldContract(session, dialect, false);
			if (!reinstall) return;
			spy.mockRestore();
			await session.setWorkPoolYieldItems(POOL);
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
