import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { type Context, streamSimple } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { shouldUseAnthropicNativeCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	clearMemoryToolDeveloperInstructionsCache,
	saveLearnedLesson,
	getMemoryRoot,
	refreshMemoryToolDeveloperInstructionsCacheAfterStartup,
} from "@oh-my-pi/pi-coding-agent/memories";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { sharpshooterBackend } from "@oh-my-pi/pi-coding-agent/sharpshooter/backend";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sharpshooterMemoryFilePath } from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";
import { asGlobalFetch } from "./helpers/fetch-mock";

const authStorage = createInMemoryAuthStorage();
authStorage.keys.setRuntime("anthropic", "test-key");
const modelRegistry = new ModelRegistry(authStorage);
const model = getBundledModel("anthropic", "claude-sonnet-4-5");
let tempDir: TempDir;
let session: AgentSession | undefined;

afterAll(() => authStorage.close());
afterEach(async () => {
	try {
		await session?.dispose();
	} finally {
		session = undefined;
		vi.restoreAllMocks();
		await tempDir.remove().catch(() => {});
	}
});

async function startAdvised(
	backend: string,
	inMemory = false,
	systemPrompt?: string[],
	manager?: SessionManager,
	overrides: Record<string, unknown> = {},
) {
	const settings = Settings.isolated({
		"async.enabled": false,
		"advisor.enabled": true,
		"compaction.enabled": false,
		"memory.backend": backend,
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.autoRecall": false,
		"mnemopi.autoRetain": false,
		...overrides,
	});
	settings.setModelRole("advisor", `${model.provider}/${model.id}`);
	await settings.reloadForCwd(tempDir.path());
	const cwd = tempDir.path();
	({ session } = await createAgentSession({
		...LEAN_STARTUP,
		cwd,
		agentDir: cwd,
		sessionManager: manager ?? (inMemory ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, cwd)),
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

/** Capture actual SDK primary and side transports, after their real dispatch checkpoints. */
function captureMemoryRequests(hooks: { beforeNative?: (context: Context) => Promise<void> } = {}): string[] {
	const requests: string[] = [];
	const mock = createMockModel({ handler: { content: [{ type: "text", text: "## Goal\n\nKeep the current task." }] } });
	const factory = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
		factory(settings, async (model, context, options) => {
			if (hooks.beforeNative && options?.anthropicCompaction) {
				await hooks.beforeNative(context);
				await options.beforeDispatch?.();
				requests.push(JSON.stringify(context));
				return streamSimple(model, context, options);
			}
			await options?.beforeDispatch?.();
			requests.push(JSON.stringify(context));
			return mock.stream(model, context, options);
		}, slow),
	);
	return requests;
}

describe("advisor memory context", () => {
	it("injects the sharpshooter summary into main and advisor prompts without a recall tool", async () => {
		tempDir = TempDir.createSync("pi-advisor-memory-");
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
		tempDir = TempDir.createSync("pi-advisor-memory-");
		// Hindsight without apiUrl is inert at runtime but still builds the recall tool.
		const { tools } = await startAdvised("hindsight");
		expect(["recall", "read", "retain", "edit"].map(name => tools.has(name))).toEqual([true, true, false, false]);
	});

	it.each(["hindsight", "mnemopi"])("keeps in-memory advisor URL tools bound to the %s session", async backend => {
		tempDir = TempDir.createSync("pi-advisor-memory-urls-");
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
		tempDir = TempDir.createSync("pi-advisor-memory-fixed-");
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
		tempDir = TempDir.createSync("pi-advisor-memory-fixed-");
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
		tempDir = TempDir.createSync("pi-advisor-memory-switch-");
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
		tempDir = TempDir.createSync("pi-advisor-memory-switch-");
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
	it.each(["local", "sharpshooter"] as const)(
		"does not resurrect %s memory in main, advisor, side request, view or reopen after a failed switch",
		async backendName => {
			tempDir = TempDir.createSync("pi-memory-rollback-all-consumers-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const backend = backendName === "local" ? localBackend : sharpshooterBackend;
			const memoryFile = backendName === "local"
				? summaryFile()
				: sharpshooterMemoryFilePath(tempDir.path(), tempDir.path(), "architecture.md");
			const own = "SOURCE-MEMORY-MUST-NOT-RETURN";
			const target = "TARGET-MEMORY-MUST-NOT-RETURN";
			await Bun.write(memoryFile, own);
			const { session: advised } = await startAdvised(backendName);
			await advised.advisorCostRestore;
			expect(advised.systemPrompt.join("\n")).toContain(own);
			await Bun.write(memoryFile, target);
			const targetFile = await targetSessionFile();
			let clearing: Promise<void> | undefined;
			let seenTarget = "";
			vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				seenTarget = advised.systemPrompt.join("\n");
				clearing = backend.clear(tempDir.path(), tempDir.path(), advised);
				throw new Error("forced switch failure");
			});
			await expect(advised.switchSession(targetFile)).rejects.toThrow("forced switch failure");
			expect(seenTarget).toContain(target);
			expect(rebuiltAdvisorPrompt(advised)).not.toContain(own);
			await clearing;
			await advised.runEphemeralTurn({ promptText: "Continue without cleared memory.", tools: false });
			expect(requests).toHaveLength(1);
			for (const text of [requests[0], rebuiltAdvisorPrompt(advised)]) {
				expect(text).not.toContain(own);
				expect(text).not.toContain(target);
			}
			await advised.refreshBaseSystemPrompt();
			const view = await backend.buildDeveloperInstructions(tempDir.path(), tempDir.path(), advised.settings, advised);
			expect(view ?? "").not.toContain(own);
			expect(view ?? "").not.toContain(target);
			expect(advised.systemPrompt.join("\n")).not.toContain(own);
			const file = advised.sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted source session");
			await advised.sessionManager.flush();
			await advised.dispose();
			const manager = await SessionManager.open(file, tempDir.path());
			const { session: reopened } = await startAdvised(backendName, false, undefined, manager);
			expect(reopened.systemPrompt.join("\n")).not.toContain(own);
			expect(reopened.systemPrompt.join("\n")).not.toContain(target);
			expect(rebuiltAdvisorPrompt(reopened)).not.toContain(own);
			await reopened.runEphemeralTurn({ promptText: "Continue after reopen.", tools: false });
			expect(requests).toHaveLength(2);
			expect(requests[1]).not.toContain(own);
			expect(requests[1]).not.toContain(target);
		},
	);

	it.each(["local", "sharpshooter"] as const)(
		"rolls back while a %s clear is pending, aborts its blocked send, then recovers",
		async backendName => {
			tempDir = TempDir.createSync("pi-memory-pending-rollback-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const backend = backendName === "local" ? localBackend : sharpshooterBackend;
			const memoryFile = backendName === "local" ? summaryFile()
				: sharpshooterMemoryFilePath(tempDir.path(), tempDir.path(), "architecture.md");
			await Bun.write(memoryFile, "PENDING-CLEAR-MEMORY");
			const { session: advised } = await startAdvised(backendName);
			await advised.advisorCostRestore;
			const targetFile = await targetSessionFile();
			const release = Promise.withResolvers<void>();
			const removalStarted = Promise.withResolvers<void>();
			const rm = fs.rm;
			const root = path.dirname(memoryFile);
			vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
				if (String(target) === root) {
					removalStarted.resolve();
					await release.promise;
				}
				return rm(target, options);
			});
			let clearing: Promise<void> | undefined;
			vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				clearing = backend.clear(tempDir.path(), tempDir.path(), advised);
				throw new Error("forced pending-clear failure");
			});
			try {
				await expect(advised.switchSession(targetFile)).rejects.toThrow("forced pending-clear failure");
				await removalStarted.promise;
				const abort = new AbortController();
				const blocked = advised.runEphemeralTurn({ promptText: "Must wait.", tools: false, signal: abort.signal });
				abort.abort(new Error("cancel pending memory request"));
				await expect(blocked).rejects.toThrow("cancel pending memory request");
				expect(requests).toHaveLength(0);
				expect(rebuiltAdvisorPrompt(advised)).not.toContain("PENDING-CLEAR-MEMORY");
			} finally {
				release.resolve();
				await clearing;
			}
			await advised.runEphemeralTurn({ promptText: "Recovered.", tools: false });
			expect(requests).toHaveLength(1);
			expect(requests[0]).not.toContain("PENDING-CLEAR-MEMORY");
		},
	);

	it("refuses a side send after clear-refresh failure and recovers without losing an empty clear", async () => {
		tempDir = TempDir.createSync("pi-memory-failed-refresh-");
		const requests = captureMemoryRequests();
		const { session: advised } = await startAdvised("local", true, ["An unchanged empty-memory host prompt."]);
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		const build = vi.spyOn(localBackend, "buildDeveloperInstructions").mockRejectedValue(new Error("render failed"));
		const blocked = await advised.runEphemeralTurn({ promptText: "Blocked.", tools: false }).catch(error => error);
		expect(blocked).toMatchObject({ name: "MemoryPublicationError" });
		expect(requests).toHaveLength(0);
		build.mockRestore();
		await advised.runEphemeralTurn({ promptText: "Recovered.", tools: false });
		expect(requests).toHaveLength(1);
		expect(advised.systemPrompt).toEqual(["An unchanged empty-memory host prompt."]);
	});

	it("fences a clear after the SDK first instruction read, before AgentSession exists", async () => {
		tempDir = TempDir.createSync("pi-memory-first-sdk-read-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-DURING-FIRST-SDK-READ");
		const manager = SessionManager.inMemory(tempDir.path());
		const build = localBackend.buildDeveloperInstructions;
		let first = true;
		vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			const instructions = await build.apply(localBackend, args);
			if (first) {
				first = false;
				expect(instructions).toContain("CLEARED-DURING-FIRST-SDK-READ");
				clearMemoryToolDeveloperInstructionsCache({ sessionManager: manager });
				await localBackend.clear(tempDir.path(), tempDir.path());
			}
			return instructions;
		});
		const { session: advised } = await startAdvised("local", true, undefined, manager);
		expect(rebuiltAdvisorPrompt(advised)).not.toContain("CLEARED-DURING-FIRST-SDK-READ");
		await advised.prompt("Use the cleared first build.");
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toContain("CLEARED-DURING-FIRST-SDK-READ");
	});

	it.each(["empty", "nonempty"] as const)(
		"restores the source's %s published snapshot and first lessons without rereading a refused summary",
		async initial => {
			tempDir = TempDir.createSync("pi-memory-no-clear-twin-");
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			if (initial === "nonempty") {
				await Bun.write(summaryFile(), "SOURCE-FIRST-SUMMARY");
				await saveLearnedLesson(tempDir.path(), tempDir.path(), { content: "SOURCE-FIRST-LESSON" });
			}
			const { session: advised } = await startAdvised("local");
			await advised.advisorCostRestore;
			const before = [...advised.systemPrompt];
			const beforeAdvisor = rebuiltAdvisorPrompt(advised);
			await Bun.write(summaryFile(), "REFUSED-LATER-SUMMARY");
			await saveLearnedLesson(tempDir.path(), tempDir.path(), { content: "LATER-LESSON" });
			let active = true;
			const build = localBackend.buildDeveloperInstructions;
			const render = vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
				const result = await build.apply(localBackend, args);
				if (result?.includes("REFUSED-LATER-SUMMARY")) active = false;
				return result;
			});
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(advised, tempDir.path(), tempDir.path(), advised.settings, () => active);
			expect(active).toBe(false);
			render.mockRestore();
			const target = await targetSessionFile();
			vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				throw new Error("no-clear switch failure");
			});
			await expect(advised.switchSession(target)).rejects.toThrow("no-clear switch failure");
			expect(advised.systemPrompt).toEqual(before);
			expect(rebuiltAdvisorPrompt(advised)).toBe(beforeAdvisor);
			await advised.refreshBaseSystemPrompt();
			expect(advised.systemPrompt).toEqual(before);
			const view = await buildMemoryToolDeveloperInstructions(tempDir.path(), tempDir.path(), advised.settings, advised);
			expect(view ?? "").not.toContain("REFUSED-LATER-SUMMARY");
			expect(view ?? "").not.toContain("LATER-LESSON");
			if (initial === "nonempty") expect(view).toContain("SOURCE-FIRST-LESSON");
			else expect(view).toBeUndefined();
		},
	);

	it("rejects startup adoption after an override commits but before the primary prompt is captured", async () => {
		tempDir = TempDir.createSync("pi-memory-override-before-capture-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await saveLearnedLesson(tempDir.path(), tempDir.path(), { content: "FIRST-REQUEST-LESSON" });
		const { session: advised } = await startAdvised("local");
		const runner = advised.extensionRunner;
		if (!runner) throw new Error("Expected the SDK extension runner");
		vi.spyOn(runner, "emitBeforeAgentStart").mockImplementation(async (_prompt, _images, base) => ({
			systemPrompt: [...base, "PRESERVE-TURN-OVERRIDE"],
		}));
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const detach = advised.agent.addBeforeModelCallHook(async () => {
			entered.resolve();
			await release.promise;
		});
		const turn = advised.prompt("First request.");
		try {
			await Promise.race([
				entered.promise,
				turn.then(() => { throw new Error("The primary request did not reach its capture checkpoint"); }),
			]);
			expect(advised.agent.state.systemPrompt).toContain("PRESERVE-TURN-OVERRIDE");
			expect(advised.isStreaming).toBe(true);
			expect(requests).toHaveLength(0);
			await Bun.write(summaryFile(), "REJECTED-IN-FLIGHT-STARTUP");
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(advised, tempDir.path(), tempDir.path(), advised.settings, () => true);
		} finally {
			release.resolve();
			detach();
			await turn;
		}
		await advised.prompt("Second request.");
		expect(requests).toHaveLength(2);
		for (const request of requests) {
			expect(request).toContain("FIRST-REQUEST-LESSON");
			expect(request).toContain("PRESERVE-TURN-OVERRIDE");
			expect(request).not.toContain("REJECTED-IN-FLIGHT-STARTUP");
		}
		expect(JSON.stringify(advised.sessionManager.getBranch())).not.toContain("REJECTED-IN-FLIGHT-STARTUP");
	});

	it.each(["append", "opaque"] as const)(
		"repairs or refuses a stale %s active override without silently dropping it",
		async kind => {
			tempDir = TempDir.createSync("pi-memory-stale-override-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-OVERRIDE-MEMORY");
			const { session: advised } = await startAdvised("local", true);
			const runner = advised.extensionRunner;
			if (!runner) throw new Error("Expected the SDK extension runner");
			const override = vi.spyOn(runner, "emitBeforeAgentStart").mockImplementation(async (_prompt, _images, base) => {
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				return { systemPrompt: kind === "append" ? [...base, "KEEP-OVERRIDE"] : [`${base.join("\n")}\nKEEP-OVERRIDE`] };
			});
			await advised.prompt("Request with an override.").catch(() => {});
			if (kind === "append") {
				expect(requests).toHaveLength(1);
				expect(requests[0]).toContain("KEEP-OVERRIDE");
				expect(requests[0]).not.toContain("CLEARED-OVERRIDE-MEMORY");
			} else {
				expect(requests).toHaveLength(0);
			}
			override.mockRestore();
			await advised.prompt("Recover without an override.");
			expect(requests.at(-1)).not.toContain("CLEARED-OVERRIDE-MEMORY");
			expect(requests.at(-1)).not.toContain("KEEP-OVERRIDE");
		},
	);

	it.each(["primary", "wake", "ephemeral", "handoff", "branch-summary", "compaction"] as const)(
		"refuses a %s request while memory repair fails, then sends only the repaired prompt",
		async lane => {
			tempDir = TempDir.createSync("pi-memory-consumer-admission-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-CONSUMER-MEMORY");
			const { session: advised } = await startAdvised("local", false, undefined, undefined, {
				"compaction.enabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"compaction.handoffSaveToDisk": false,
				"retry.enabled": false,
			});
			advised.setAdvisorEnabled(false);
			await advised.prompt("Establish the source branch.");
			await advised.prompt("Leave a second turn to summarize.");
			const firstUser = advised.sessionManager.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
			if (!firstUser) throw new Error("Expected a real source turn");
			requests.length = 0;
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			const build = vi.spyOn(localBackend, "buildDeveloperInstructions").mockRejectedValue(new Error("memory repair unavailable"));
			const consume = (): Promise<unknown> => {
				switch (lane) {
					case "primary": return advised.prompt("Primary request after clear.");
					case "wake": return advised.sendCustomMessage({ customType: "memory-recovery-wake", content: "Wake after clear.", display: false, attribution: "agent" }, { triggerTurn: true });
					case "ephemeral": return advised.runEphemeralTurn({ promptText: "Side request after clear.", tools: false });
					case "handoff": return advised.compact(undefined, { mode: "handoff" });
					case "branch-summary": return advised.navigateTree(firstUser.id, { summarize: true });
					case "compaction": return advised.compact();
				}
			};
			await consume().catch(() => {});
			expect(requests).toHaveLength(0);
			build.mockRestore();
			await consume();
			expect(requests.length).toBeGreaterThan(0);
			for (const request of requests) expect(request).not.toContain("CLEARED-CONSUMER-MEMORY");
		},
	);

	it.each([["mnemopi", false], ["mnemopi", true], ["hindsight", false], ["hindsight", true]] as const)(
		"reconciles %s recall and mental models after a failed switch (clear=%s)",
		async (backendName, clear) => {
			tempDir = TempDir.createSync("pi-memory-backend-rollback-");
			const requests = captureMemoryRequests();
			const recalled = "DEPLOY-HOST-RECALLED-BEFORE-CLEAR";
			const mentalModel = "MENTAL-MODEL-BEFORE-CLEAR";
			vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({} as never);
			const recall = vi.spyOn(HindsightApi.prototype, "recall").mockResolvedValue({
				results: [{ id: "host", text: recalled, type: "world" }],
			} as never);
			const models = vi.spyOn(HindsightApi.prototype, "listMentalModels").mockResolvedValue({
				items: [{ id: "host-model", bank_id: "memory-recovery", name: "Host model", content: mentalModel }],
			} as never);
			const backend = backendName === "mnemopi" ? mnemopiBackend : hindsightBackend;
			let started = Promise.withResolvers<void>();
			const start = backend.start;
			vi.spyOn(backend, "start").mockImplementation(async options => {
				await start.call(backend, options);
				started.resolve();
			});
			const overrides = {
				"mnemopi.dbPath": tempDir.join("mnemopi.db"),
				"mnemopi.scoping": "global",
				"mnemopi.autoRecall": true,
				"mnemopi.recallRelevance": "off",
				"hindsight.apiUrl": "http://127.0.0.1:1",
				"hindsight.bankId": "memory-recovery",
				"hindsight.autoRecall": true,
				"hindsight.autoRetain": false,
				"hindsight.mentalModelsEnabled": true,
			};
			const { session: advised } = await startAdvised(backendName, false, undefined, undefined, overrides);
			await started.promise;
			await advised.advisorCostRestore;
			advised.setAdvisorEnabled(false);
			if (backendName === "mnemopi") {
				const state = getMnemopiSessionState(advised);
				if (!state) throw new Error("Expected the actual Mnemopi backend to start");
				await state.rememberScoped(recalled);
			} else {
				await advised.getHindsightSessionState()?.mentalModelsLoadPromise;
			}
			await advised.prompt("Where is the deploy host?");
			expect(requests[0]).toContain(recalled);
			if (backendName === "hindsight") expect(requests[0]).toContain(mentalModel);
			await advised.refreshBaseSystemPrompt();
			const previousPrompt = [...advised.systemPrompt];
			const target = await targetSessionFile();
			let clearing: Promise<void> | undefined;
			vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				if (clear) clearing = backend.clear(tempDir.path(), tempDir.path(), advised);
				throw new Error("forced backend-clear switch failure");
			});
			await expect(advised.switchSession(target)).rejects.toThrow("forced backend-clear switch failure");
			if (!clear) expect(advised.systemPrompt).toEqual(previousPrompt);
			recall.mockResolvedValue({ results: [] } as never);
			models.mockResolvedValue({ items: [] } as never);
			await clearing;
			requests.length = 0;
			await advised.runEphemeralTurn({ promptText: "Continue after the clear.", tools: false });
			await advised.refreshBaseSystemPrompt();
			const view = await backend.buildDeveloperInstructions(tempDir.path(), tempDir.path(), advised.settings, advised);
			for (const text of [requests[0], advised.systemPrompt.join("\n"), rebuiltAdvisorPrompt(advised), view ?? ""]) {
				if (clear) {
					expect(text).not.toContain(recalled);
					expect(text).not.toContain(mentalModel);
				} else {
					expect(text).toContain(recalled);
					if (backendName === "hindsight") expect(text).toContain(mentalModel);
				}
			}
			expect(requests).toHaveLength(1);
			if (!clear) expect(requests[0]?.match(new RegExp(recalled, "g"))).toHaveLength(1);
			if (clear) {
				const file = advised.sessionManager.getSessionFile();
				if (!file) throw new Error("Expected a source transcript to reopen");
				await advised.sessionManager.flush();
				await advised.dispose();
				started = Promise.withResolvers<void>();
				const manager = await SessionManager.open(file, tempDir.path());
				const { session: reopened } = await startAdvised(backendName, false, undefined, manager, overrides);
				await started.promise;
				await reopened.getHindsightSessionState()?.mentalModelsLoadPromise;
				reopened.setAdvisorEnabled(false);
				requests.length = 0;
				await reopened.prompt("Continue after reopening the cleared source.");
				expect(requests).toHaveLength(1);
				expect(requests[0]).not.toContain(recalled);
				expect(requests[0]).not.toContain(mentalModel);
				expect(rebuiltAdvisorPrompt(reopened)).not.toContain(recalled);
			}
		},
	);

	it("keeps live and reopened memory equal after a same-file rewind selects a pre-clear snapshot", async () => {
		tempDir = TempDir.createSync("pi-memory-rewind-differential-");
		captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "SELECTED-BRANCH-SNAPSHOT");
		const { session: advised } = await startAdvised("local");
		advised.setAdvisorEnabled(false);
		await advised.prompt("First branch.");
		const firstReply = advised.sessionManager.getBranch().find(entry => entry.type === "message" && entry.message.role === "assistant");
		if (!firstReply) throw new Error("Expected the first branch's reply");
		const file = advised.sessionManager.getSessionFile();
		const id = advised.sessionManager.getSessionId();
		if (!file) throw new Error("Expected a persisted session");
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		await advised.refreshBaseSystemPrompt();
		await advised.prompt("After the clear.");
		expect(advised.systemPrompt.join("\n")).not.toContain("SELECTED-BRANCH-SNAPSHOT");
		await advised.navigateTree(firstReply.id, { summarize: false });
		expect(advised.sessionManager.getSessionFile()).toBe(file);
		expect(advised.sessionManager.getSessionId()).toBe(id);
		const live = await buildMemoryToolDeveloperInstructions(tempDir.path(), tempDir.path(), advised.settings, advised);
		expect(live).toContain("SELECTED-BRANCH-SNAPSHOT");
		await advised.sessionManager.flush();
		const reopened = await SessionManager.open(file, tempDir.path());
		try {
			const resumed = await buildMemoryToolDeveloperInstructions(tempDir.path(), tempDir.path(), advised.settings, { sessionManager: reopened });
			expect(resumed).toBe(live);
		} finally {
			await reopened.close();
		}
	});

	it.each(["native", "remote"] as const)(
		"blocks late-cleared %s compaction before provider dispatch, then recovers",
		async lane => {
			tempDir = TempDir.createSync("pi-memory-native-remote-admission-");
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let hold = true;
			let nativeContext: Context | undefined;
			const pauseRequest = async () => {
				if (!hold) return;
				hold = false;
				entered.resolve();
				await release.promise;
			};
			captureMemoryRequests({
				beforeNative: async context => {
					if (hold) nativeContext = context;
					await pauseRequest();
				},
			});
			const wire: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(async (_input, init) => {
				wire.push(requestBodyText(init) ?? "");
				if (lane === "remote") return Response.json({ summary: "Safe remote summary." });
				const events = [
					{ type: "message_start", message: { id: "memory_compaction", type: "message", role: "assistant", content: [], model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 0 }, stop_reason: null, stop_sequence: null } },
					{ type: "content_block_start", index: 0, content_block: { type: "compaction", content: "Safe native summary.", signature: "safe-compaction-signature" } },
					{ type: "content_block_stop", index: 0 },
					{ type: "message_delta", delta: { stop_reason: "compaction", stop_sequence: null }, usage: { output_tokens: 5 } },
					{ type: "message_stop" },
				];
				return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
					headers: { "content-type": "text/event-stream" },
				});
			}));
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-NATIVE-PROMPT");
			const { session: advised } = await startAdvised("local", false, undefined, undefined, {
				"compaction.enabled": true,
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"compaction.asyncEnabled": false,
				"retry.enabled": false,
				"retry.modelFallback": false,
				...(lane === "remote" ? { "compaction.remoteEndpoint": "https://memory-compaction.invalid/summary" } : {}),
			});
			advised.setAdvisorEnabled(false);
			const selected = getBundledModel("anthropic", lane === "native" ? "claude-opus-5-5" : "claude-haiku-4-5");
			if (!selected) throw new Error("Expected the compaction model fixture");
			const serving = { ...selected, baseUrl: "https://memory-compaction.invalid" };
			expect(shouldUseAnthropicNativeCompaction(serving)).toBe(lane === "native");
			await advised.setModel(serving);
			await advised.prompt("First turn to compact.");
			await advised.prompt("A retained second turn.");
			if (lane === "remote") {
				const runner = advised.extensionRunner;
				if (!runner) throw new Error("Expected the real extension runner");
				const hasHandlers = runner.hasHandlers.bind(runner);
				vi.spyOn(runner, "hasHandlers").mockImplementation(event => event === "before_provider_request" || hasHandlers(event));
				vi.spyOn(runner, "emitBeforeProviderRequest").mockImplementation(async () => {
					await pauseRequest();
					return undefined;
				});
			}
			const compacting = advised.compact().then(() => undefined, error => error);
			let restoreBuild: (() => void) | undefined;
			let failure: unknown;
			try {
				await Promise.race([
					entered.promise,
					compacting.then(cause => { throw new Error("Compaction did not reach its dispatch checkpoint", { cause }); }),
				]);
				if (lane === "native") expect(nativeContext?.systemPrompt?.join("\n")).toContain("CLEARED-NATIVE-PROMPT");
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				const build = vi.spyOn(localBackend, "buildDeveloperInstructions").mockRejectedValue(new Error("clear refresh failed"));
				restoreBuild = build.mockRestore.bind(build);
			} finally {
				release.resolve();
				failure = await compacting;
			}
			expect(failure).toBeInstanceOf(Error);
			expect(wire).toHaveLength(0);
			restoreBuild?.();
			await advised.compact();
			expect(wire).toHaveLength(1);
			expect(wire[0]).not.toContain("CLEARED-NATIVE-PROMPT");
		},
		60_000,
	);

	it("refuses a repair render invalidated by another clear and recovers on the next send", async () => {
		tempDir = TempDir.createSync("pi-memory-clear-during-repair-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "PRE-CLEAR-SNAPSHOT");
		const { session: advised } = await startAdvised("local", true);
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		await Bun.write(summaryFile(), "RACING-REPAIR-SNAPSHOT");
		const build = localBackend.buildDeveloperInstructions;
		let clearDuringRender = true;
		let rendered: string | undefined;
		const render = vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			const result = await build.apply(localBackend, args);
			if (clearDuringRender) {
				clearDuringRender = false;
				rendered = result;
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			}
			return result;
		});
		const blocked = await advised.runEphemeralTurn({ promptText: "A racing repair.", tools: false }).catch(error => error);
		expect(requests).toHaveLength(0);
		expect(blocked).toMatchObject({ name: "MemoryPublicationError" });
		expect(rendered).toContain("RACING-REPAIR-SNAPSHOT");
		expect(rebuiltAdvisorPrompt(advised)).not.toContain("RACING-REPAIR-SNAPSHOT");
		render.mockRestore();
		await advised.runEphemeralTurn({ promptText: "A safe repair.", tools: false });
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toContain("PRE-CLEAR-SNAPSHOT");
		expect(requests[0]).not.toContain("RACING-REPAIR-SNAPSHOT");
	});
});
