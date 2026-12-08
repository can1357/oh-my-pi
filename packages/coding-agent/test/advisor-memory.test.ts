import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	getMemoryRoot,
	refreshMemoryToolDeveloperInstructionsCacheAfterStartup,
} from "@oh-my-pi/pi-coding-agent/memories";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sharpshooterMemoryFilePath } from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage);
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
let tempDir: TempDir;
let session: AgentSession | undefined;

afterAll(() => authStorage.close());
afterEach(async () => {
	vi.restoreAllMocks();
	await session?.dispose();
	session = undefined;
	await tempDir.remove().catch(() => {});
});

async function startAdvised(backend: string, inMemory = false, systemPrompt?: string[]) {
	const settings = Settings.isolated({
		"async.enabled": false,
		"advisor.enabled": true,
		"compaction.enabled": false,
		"memory.backend": backend,
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.autoRecall": false,
		"mnemopi.autoRetain": false,
	});
	settings.setModelRole("advisor", `${model.provider}/${model.id}`);
	await settings.reloadForCwd(tempDir.path());
	const cwd = tempDir.path();
	({ session } = await createAgentSession({
		...LEAN_STARTUP,
		cwd,
		agentDir: cwd,
		sessionManager: inMemory ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, cwd),
		agentRegistry: new AgentRegistry(),
		authStorage,
		modelRegistry,
		settings,
		model,
		systemPrompt,
		workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
	}));
	const advisor = session.getAdvisorAgent();
	if (!advisor) throw new Error("Expected advisor agent to exist");
	const tools = new Map<string, AgentTool>(advisor.state.tools.map(tool => [tool.name, tool]));
	return { session, advisor, tools };
}

/** The system prompt of an advisor runtime built now, from the memory block the session published to advisors. */
function rebuiltAdvisorPrompt(advised: AgentSession): string {
	advised.setAdvisorEnabled(false);
	advised.setAdvisorEnabled(true);
	const advisor = advised.getAdvisorAgent();
	if (!advisor) throw new Error("Expected advisor agent to exist");
	return advisor.state.systemPrompt.join("\n");
}

/** A persisted session of the same project with a user message, for a switch to fail on. */
async function targetSessionFile(): Promise<string> {
	const target = SessionManager.create(tempDir.path(), tempDir.path());
	target.appendMessage({ role: "user", content: "Another task.", timestamp: Date.now() });
	await target.flush();
	const file = target.getSessionFile();
	if (!file) throw new Error("Expected the target session's file");
	return file;
}

/** The test project's consolidated summary, the file startup consolidation writes. */
const summaryFile = () => path.join(getMemoryRoot(tempDir.path(), tempDir.path()), "memory_summary.md");

describe("advisor memory context", () => {
	it("injects the sharpshooter summary into main and advisor prompts without a recall tool", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		const decision = "Keep storage project-scoped for advisor memory test.";
		const memoryFile = sharpshooterMemoryFilePath(tempDir.path(), tempDir.path(), "architecture.md");
		await Bun.write(memoryFile, `- ${decision}\n`);

		const { session, advisor, tools } = await startAdvised("sharpshooter");
		expect(session.agent.state.systemPrompt.join("\n")).toContain(decision);
		const advisorPrompt = advisor.state.systemPrompt.join("\n");
		expect(advisorPrompt).toContain("<memory-context>");
		expect(advisorPrompt).toContain(decision);
		expect(tools.has("recall")).toBe(false);
	});

	it("grants the default advisor roster a recall tool when the backend builds one", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-");
		// Hindsight without apiUrl is inert at runtime but still builds the recall tool.
		const { tools } = await startAdvised("hindsight");
		expect(["recall", "read", "retain", "edit"].map(name => tools.has(name))).toEqual([true, true, false, false]);
	});

	it.each(["hindsight", "mnemopi"])("keeps in-memory advisor URL tools bound to the %s session", async backend => {
		tempDir = TempDir.createSync("@pi-advisor-memory-urls-");
		const previousAgentDir = getAgentDir();
		setAgentDir(tempDir.path());
		try {
			const memoryRoot = getMemoryRoot(tempDir.path(), tempDir.path());
			await fs.mkdir(memoryRoot, { recursive: true });
			await Bun.write(`${memoryRoot}/memory_summary.md`, "Advisor project summary marker.\n");

			const { session, tools } = await startAdvised(backend, true);
			expect(session.sessionFile).toBeUndefined();
			const call = (name: string, args: Record<string, string>) => tools.get(name)!.execute(name, args);
			const unavailableRoot = `active backend: ${backend}`;
			for (const [name, args] of [
				["read", { path: "memory://root" }],
				["grep", { path: "memory://root", pattern: "Advisor project summary marker" }],
				["glob", { path: "memory://root" }],
				["glob", { path: "memory://root/*.md" }],
			] as const) {
				await expect(call(name, args)).rejects.toThrow(unavailableRoot);
			}

			if (backend === "hindsight") {
				await expect(call("read", { path: "memory://some-id" })).rejects.toThrow(
					"Hindsight memories are not addressable via memory://",
				);
				return;
			}
			for (let attempt = 0; !session.getMnemopiSessionState() && attempt < 100; attempt++) await Bun.sleep(10);
			const id = await session.getMnemopiSessionState()?.rememberInScope("Advisor scoped memory marker.");
			const marker = "Advisor scoped memory marker";
			for (const result of [
				await call("read", { path: `memory://${id}` }),
				await call("grep", { path: `memory://${id}`, pattern: marker }),
			]) {
				expect(JSON.stringify(result.content)).toContain(`${marker}.`);
			}
		} finally {
			setAgentDir(previousAgentDir);
		}
	});

	// Failure mode: under a host's fixed prompt the startup rebuild renders the base's own array again. Its commit gave the
	// advisors the adopted summary but kept it from the session's own memory, so the next rebuild took it back out of them.
	it("keeps a startup summary a fixed-prompt session adopted with its advisors across later rebuilds", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-fixed-");
		const adopted = "Adopted startup summary marker.";
		// In memory: no background startup runs, so the adoption below is the session's only one.
		const { session: advised } = await startAdvised("local", true, ["Fixed host prompt."]);
		// Startup consolidation writes the summary after the first build read none, and adopts it.
		await Bun.write(summaryFile(), `${adopted}\n`);
		await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
			advised,
			tempDir.path(),
			tempDir.path(),
			advised.settings,
			() => true,
		);
		expect(rebuiltAdvisorPrompt(advised)).toContain(adopted);

		// A later rebuild, for anything else, renders the memory the session's builds read from then on.
		await advised.refreshBaseSystemPrompt();
		expect(rebuiltAdvisorPrompt(advised)).toContain(adopted);
		expect(
			await buildMemoryToolDeveloperInstructions(tempDir.path(), tempDir.path(), advised.settings, advised),
		).toContain(adopted);
	});

	// Failure mode: a startup whose rebuild rendered the summary and was then refused still hands it to the advisors.
	it("gives the advisors of a fixed-prompt session nothing of a startup summary whose rebuild was refused", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-fixed-");
		const refused = "Refused startup summary marker.";
		const { session: advised } = await startAdvised("local", true, ["Fixed host prompt."]);
		await Bun.write(summaryFile(), `${refused}\n`);
		let active = true;
		const build = localBackend.buildDeveloperInstructions;
		vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			const instructions = await build.apply(localBackend, args);
			// The startup is cancelled while its rebuild renders the summary (a memory backend switch, a disposal).
			if (instructions?.includes(refused)) active = false;
			return instructions;
		});
		await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
			advised,
			tempDir.path(),
			tempDir.path(),
			advised.settings,
			() => active,
		);
		// Precondition: the refused rebuild rendered the summary.
		expect(active).toBe(false);

		await advised.refreshBaseSystemPrompt();
		expect(rebuiltAdvisorPrompt(advised)).not.toContain(refused);
		expect(
			await buildMemoryToolDeveloperInstructions(tempDir.path(), tempDir.path(), advised.settings, advised),
		).toBeUndefined();
	});

	// Failure mode: a switch that fails after the target's rebuild leaves the advisors on the target's memory, while the
	// session is back on its own prompt and memory.
	it("puts the advisors back on the session's own memory when a switch to another session fails", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-switch-");
		const own = "Own session summary marker.";
		const targets = "Target session summary marker.";
		await Bun.write(summaryFile(), `${own}\n`);
		// No background startup: the session's memory is what its first build read.
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		const { session: advised } = await startAdvised("local");
		await advised.advisorCostRestore;
		// The target's rebuild reads the memory files afresh, after they changed.
		await Bun.write(summaryFile(), `${targets}\n`);
		const targetFile = await targetSessionFile();
		let targetPrompt = "";
		vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
			targetPrompt = advised.agent.state.systemPrompt.join("\n");
			throw new Error("forced switch failure");
		});
		await expect(advised.switchSession(targetFile)).rejects.toThrow("forced switch failure");
		// Precondition: the switch failed after the target's rebuild, which read the changed files.
		expect(targetPrompt).toContain(targets);
		expect(advised.agent.state.systemPrompt.join("\n")).toContain(own);

		const advisorPrompt = rebuiltAdvisorPrompt(advised);
		expect(advisorPrompt).toContain(own);
		expect(advisorPrompt).not.toContain(targets);
	});

	// Failure mode: a memory clear that started while the failed switch ran is undone for the advisors, which get the
	// cleared memory back.
	it("gives the advisors no cleared memory back when a memory clear ran beside a switch that fails", async () => {
		tempDir = TempDir.createSync("@pi-advisor-memory-switch-");
		const own = "Own session summary marker.";
		const targets = "Target session summary marker.";
		await Bun.write(summaryFile(), `${own}\n`);
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		const { session: advised } = await startAdvised("local");
		await advised.advisorCostRestore;
		await Bun.write(summaryFile(), `${targets}\n`);
		const targetFile = await targetSessionFile();
		let targetPrompt = "";
		let clearing: Promise<void> | undefined;
		vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
			targetPrompt = advised.agent.state.systemPrompt.join("\n");
			// `/memory clear` starts while the switch still runs.
			clearing = localBackend.clear(tempDir.path(), tempDir.path(), advised);
			throw new Error("forced switch failure");
		});
		await expect(advised.switchSession(targetFile)).rejects.toThrow("forced switch failure");
		await clearing;
		// Precondition: the switch failed after the target's rebuild, which read the changed files.
		expect(targetPrompt).toContain(targets);

		const advisorPrompt = rebuiltAdvisorPrompt(advised);
		expect(advisorPrompt).not.toContain(own);
		expect(advisorPrompt).not.toContain(targets);
	});
});
