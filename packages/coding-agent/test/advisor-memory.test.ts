import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Agent, type AgentTool, type StreamFn, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { type Context, streamSimple } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { CompactionCancelledError, shouldUseAnthropicNativeCompaction } from "@oh-my-pi/pi-agent-core/compaction";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import {
	buildMemoryToolDeveloperInstructions,
	clearMemoryToolDeveloperInstructionsCache,
	saveLearnedLesson,
	getMemoryRoot,
	refreshMemoryToolDeveloperInstructionsCacheAfterStartup,
} from "@oh-my-pi/pi-coding-agent/memories";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import * as publication from "@oh-my-pi/pi-coding-agent/memory-backend/publication";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { mnemopiBackend } from "@oh-my-pi/pi-coding-agent/mnemopi/backend";
import { getMnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { sharpshooterBackend } from "@oh-my-pi/pi-coding-agent/sharpshooter/backend";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { DroppedPrompt } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as maintenanceModule from "@oh-my-pi/pi-coding-agent/session/session-maintenance";
import { sharpshooterMemoryFilePath } from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import { getAgentDir, logger, setAgentDir, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { withOfficialAnthropicEndpoint } from "./helpers/anthropic-endpoint";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { useSessionHarness } from "./helpers/agent-session-9";
import { writeLocalUrl } from "./helpers/agent-session-8";
import { hold as testHold, recordedUserMessages } from "./helpers/queued-message-fixtures";
import { createUserMessage, refusalDisplayRows } from "../../agent/test/helpers";
import { sse as anthropicSse } from "../../ai/test/helpers/tai10-copilot";

withOfficialAnthropicEndpoint();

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

interface AdvisedSessionOptions {
	inMemory?: boolean;
	systemPrompt?: string[];
	manager?: SessionManager;
	overrides?: Record<string, unknown>;
	extensions?: ExtensionFactory[];
}

async function startAdvised(
	backend: string,
	{ inMemory = false, systemPrompt, manager, overrides = {}, extensions = [] }: AdvisedSessionOptions = {},
) {
	const settings = Settings.isolated({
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
		extensions,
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
	target.appendMessage(createUserMessage("Another task."));
	await target.close();
	const file = target.getSessionFile();
	if (!file) throw new Error("Expected the target session's file");
	return file;
}

/** The test project's consolidated summary, the file startup consolidation writes. */
const summaryFile = () => path.join(getMemoryRoot(tempDir.path(), tempDir.path()), "memory_summary.md");

/** Routes the SDK's settings-aware stream through `base` in place of the provider stream it wraps. */
function replaceStreamBase(base: StreamFn): void {
	const factory = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((settings, _base, slow) =>
		factory(settings, base, slow),
	);
}

/** Capture actual SDK primary and side transports, after their real dispatch checkpoints. */
function captureMemoryRequests(
	hooks: {
		beforeNative?: (context: Context) => Promise<void>;
		/** Answers a captured request, after it was sent; the default answer when it returns nothing. */
		respond?: () => Promise<MockResponse | undefined>;
		/** Sees each captured request as it is sent. */
		onRequest?: (request: string) => void;
	} = {},
): string[] {
	const requests: string[] = [];
	const capture = (context: Context) => {
		const request = JSON.stringify(context);
		requests.push(request);
		hooks.onRequest?.(request);
	};
	const answer: MockResponse = { content: [{ type: "text", text: "## Goal\n\nKeep the current task." }] };
	const mock = createMockModel({ handler: async () => (await hooks.respond?.()) ?? answer });
	replaceStreamBase(async (model, context, options) => {
		if (hooks.beforeNative && options?.anthropicCompaction) {
			await hooks.beforeNative(context);
			capture(context);
			// The real provider admits the request at its own send.
			return streamSimple(model, context, { ...options, fetch: globalThis.fetch });
		}
		await options?.beforeDispatch?.();
		capture(context);
		return mock.stream(model, context, options);
	});
	return requests;
}

/** One Anthropic Messages SSE text answer. */
function anthropicAnswer(text = "ok"): Response {
	return anthropicSse([
		{
			type: "message_start",
			message: {
				id: "msg_wire",
				type: "message",
				role: "assistant",
				content: [],
				model: "claude-sonnet-4-5",
				usage: { input_tokens: 1, output_tokens: 0 },
				stop_reason: null,
				stop_sequence: null,
			},
		},
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
		{ type: "message_stop" },
	]);
}

/** Send SDK primary and side requests through the real Anthropic provider; returns each payload that left. */
function captureProviderWire(): string[] {
	const wire: string[] = [];
	const send = asGlobalFetch(async (_input, init) => {
		wire.push(requestBodyText(init) ?? "");
		return anthropicAnswer();
	});
	replaceStreamBase((model, context, options) => streamSimple(model, context, { ...options, fetch: send }));
	return wire;
}

const MEMORY_REFUSAL = "Memory changed before this request could be sent";

/** Whether `message` is a turn the memory barrier refused, as the agent loop records it. */
function isMemoryRefusal(message: unknown): boolean {
	return (
		typeof message === "object" &&
		message !== null &&
		"role" in message &&
		message.role === "assistant" &&
		"stopReason" in message &&
		message.stopReason === "error" &&
		"errorMessage" in message &&
		typeof message.errorMessage === "string" &&
		message.errorMessage.includes(MEMORY_REFUSAL)
	);
}

/** The refusal a consumer surfaced: its rejection, else the error its turn ended with. */
function expectMemoryRefusal(outcome: unknown, advised: AgentSession): void {
	if (outcome !== undefined) expect(outcome).toMatchObject({ name: "MemoryPublicationError" });
	else expect(isMemoryRefusal(advised.messages.at(-1))).toBe(true);
}

/**
 * The local backend's memory render fails while `failing` holds, as a broken repair does, with `reason`; `refused`
 * counts those. `onRefused` runs after counting the failed repair and before throwing it.
 */
function failingRepair(
	reason = "memory repair unavailable",
	onRefused?: () => void,
): { failing: boolean; refused: number } {
	const repair = { failing: false, refused: 0 };
	const build = localBackend.buildDeveloperInstructions;
	vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
		if (!repair.failing) return build.apply(localBackend, args);
		repair.refused++;
		onRefused?.();
		throw new Error(reason);
	});
	return repair;
}

/** Clears memory on the next armed send, then makes its repair fail before answering. */
function clearOnFirstSend(live: { session?: AgentSession }, repair: { failing: boolean }, answer: () => MockResponse) {
	const clear = {
		armed: false,
		respond: async (): Promise<MockResponse | undefined> => {
			const advised = live.session;
			if (!clear.armed || !advised) return undefined;
			clear.armed = false;
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			repair.failing = true;
			return answer();
		},
	};
	return clear;
}

/** Captures each refusal produced by the real publication helper. */
function recordProducedRefusals(): Error[] {
	const produced: Error[] = [];
	const refuse = publication.refuseMemoryRequest;
	vi.spyOn(publication, "refuseMemoryRequest").mockImplementation(onRefusal => {
		const error = refuse(onRefusal);
		produced.push(error);
		return error;
	});
	return produced;
}

/** A queued follow-up encounters the memory clear after its running turn's request was sent. */
async function memoryRefusedFollowUp(summary: string) {
	const live: { session?: AgentSession } = {};
	const repair = failingRepair();
	let clearOnSend = true;
	const requests = captureMemoryRequests({
		respond: async () => {
			const advised = live.session;
			if (!clearOnSend || !advised) return undefined;
			clearOnSend = false;
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			repair.failing = true;
			await advised.followUp("Queued follow-up after the clear.");
			return undefined;
		},
	});
	vi.spyOn(localBackend, "start").mockImplementation(() => {});
	await Bun.write(summaryFile(), summary);
	const { session: advised } = await startAdvised("local", { inMemory: true });
	live.session = advised;
	advised.setAdvisorEnabled(false);
	await advised.prompt("Running turn.");
	await advised.waitForIdle();
	return { advised, repair, requests };
}

/** Waits on speculation notifications, with a timeout only as the failure deadline. */
async function waitForSpeculation(advised: AgentSession, predicate: () => boolean, message: string): Promise<void> {
	const settled = Promise.withResolvers<void>();
	const check = () => {
		if (predicate()) settled.resolve();
	};
	const detach = advised.subscribeSpeculationState(check);
	try {
		check();
		await withTimeout(settled.promise, 10_000, message);
	} finally {
		detach();
	}
}

/** An agent whose stream belongs to no session; `requests` holds each request it sent. */
function capturingAgent(): { agent: Agent; requests: string[] } {
	const requests: string[] = [];
	const mock = createMockModel({ handler: async () => ({ content: [{ type: "text", text: "Done." }] }) });
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
		streamFn: async (requestModel, context, options) => {
			await options?.beforeDispatch?.();
			requests.push(JSON.stringify(context));
			return mock.stream(requestModel, context, options);
		},
	});
	return { agent, requests };
}

/** A session on `agent` with its own transcript: memory clears are keyed by transcript, so it sees only its own. */
function sessionOn(agent: Agent): AgentSession {
	return new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(tempDir.path()),
		settings: Settings.isolated({ "compaction.enabled": false, "retry.enabled": false, "memory.backend": "local" }),
		modelRegistry,
	});
}

const PLAN_URL = "local://approved-plan.md";
const PLAN_MARKER = "APPROVED-PLAN-MARKER";
const CANCELLED_PROMPT = "Prompt cancelled during its memory wait.";
const QUEUED_FOLLOW_UP = "Follow-up queued behind the cancelled prompt.";

/** Approves a plan for `advised`: the next prompt it delivers carries the plan, once. */
function approvePlan(advised: AgentSession): void {
	writeLocalUrl(advised.sessionManager, PLAN_URL, `# Approved Plan\n\n${PLAN_MARKER}\n`);
	advised.setPlanReferencePath(PLAN_URL);
}

/** Each prompt `advised` hands back unsent, as the host's dropped-prompt handler receives it. */
function droppedPrompts(advised: AgentSession): DroppedPrompt[] {
	const dropped: DroppedPrompt[] = [];
	advised.setPromptDropped(prompt => void dropped.push(prompt));
	return dropped;
}

/**
 * Leaves the memory of `advised` pending: a clear still removing its files, or, after a finished clear, the repair's
 * render. `entered` resolves when a request's memory wait reaches it; `release` lets it finish.
 */
async function holdPendingMemory(
	pending: "clear" | "repair",
	advised: AgentSession,
): Promise<{ entered: Promise<void>; release: () => Promise<void> }> {
	const entered = Promise.withResolvers<void>();
	const released = Promise.withResolvers<void>();
	if (pending === "repair") {
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		// Nothing renders memory between a clear and the next request's repair.
		const build = localBackend.buildDeveloperInstructions;
		let held = false;
		vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			if (!held) {
				held = true;
				entered.resolve();
				await released.promise;
			}
			return build.apply(localBackend, args);
		});
		return { entered: entered.promise, release: async () => released.resolve() };
	}
	const removalStarted = Promise.withResolvers<void>();
	const root = path.dirname(summaryFile());
	const rm = fs.rm;
	vi.spyOn(fs, "rm").mockImplementation(async (target, options) => {
		if (String(target) === root) {
			removalStarted.resolve();
			await released.promise;
		}
		return rm(target, options);
	});
	const waitForClears = publication.waitForMemoryClears;
	vi.spyOn(publication, "waitForMemoryClears").mockImplementation((owner, signal) => {
		entered.resolve();
		return waitForClears(owner, signal);
	});
	const clearing = localBackend.clear(tempDir.path(), tempDir.path(), advised);
	await removalStarted.promise;
	return {
		entered: entered.promise,
		release: async () => {
			released.resolve();
			await clearing;
		},
	};
}

/** Resolves once `prompting` waits at `checkpoint`; rejects when the prompt settles before it gets there. */
async function untilPromptWaits(checkpoint: Promise<void>, prompting: Promise<unknown>, what: string): Promise<void> {
	await Promise.race([
		checkpoint,
		prompting.then(outcome => {
			throw new Error(`The prompt settled before it waited for ${what}`, { cause: outcome });
		}),
	]);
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

			const { session, tools } = await startAdvised(backend, { inMemory: true });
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
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			systemPrompt: ["Fixed host prompt."],
		});
		// Startup consolidation writes the summary after the first build read none, and adopts it.
		await Bun.write(summaryFile(), `${adopted}\n`);
		await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
			advised,
			tempDir.path(),
			tempDir.path(),
			advised.settings,
		);
		expect(rebuiltAdvisorPrompt(advised)).toContain(adopted);

		// A later rebuild, for anything else, renders the memory the session's builds read from then on.
		await advised.proposeHeadRefresh();
		expect(rebuiltAdvisorPrompt(advised)).toContain(adopted);
		expect(
			await buildMemoryToolDeveloperInstructions(tempDir.path(), tempDir.path(), advised.settings, advised),
		).toContain(adopted);
	});

	// Failure mode: a startup whose rebuild rendered the summary and was then refused still hands it to the advisors.
	it("gives the advisors of a fixed-prompt session nothing of a startup summary whose rebuild was refused", async () => {
		tempDir = TempDir.createSync("pi-advisor-memory-fixed-");
		const refused = "Refused startup summary marker.";
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			systemPrompt: ["Fixed host prompt."],
		});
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

		await advised.proposeHeadRefresh();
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
			const memoryFile =
				backendName === "local"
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
			// The primary request after the failed switch carries no cleared memory either.
			advised.setAdvisorEnabled(false);
			await advised.prompt("Primary request after the failed switch.");
			expect(requests).toHaveLength(2);
			expect(requests[1]).not.toContain(own);
			expect(requests[1]).not.toContain(target);
			await advised.proposeHeadRefresh();
			const view = await backend.buildDeveloperInstructions(
				tempDir.path(),
				tempDir.path(),
				advised.settings,
				advised,
			);
			expect(view ?? "").not.toContain(own);
			expect(view ?? "").not.toContain(target);
			expect(advised.systemPrompt.join("\n")).not.toContain(own);
			const file = advised.sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a persisted source session");
			await advised.sessionManager.flush();
			await advised.dispose();
			const manager = await SessionManager.open(file, tempDir.path());
			const { session: reopened } = await startAdvised(backendName, { manager });
			expect(reopened.systemPrompt.join("\n")).not.toContain(own);
			expect(reopened.systemPrompt.join("\n")).not.toContain(target);
			expect(rebuiltAdvisorPrompt(reopened)).not.toContain(own);
			await reopened.runEphemeralTurn({ promptText: "Continue after reopen.", tools: false });
			expect(requests).toHaveLength(3);
			expect(requests[2]).not.toContain(own);
			expect(requests[2]).not.toContain(target);
		},
	);

	it.each(["local", "sharpshooter"] as const)(
		"rolls back while a %s clear is pending, aborts its blocked send, then recovers",
		async backendName => {
			tempDir = TempDir.createSync("pi-memory-pending-rollback-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			const backend = backendName === "local" ? localBackend : sharpshooterBackend;
			const memoryFile =
				backendName === "local"
					? summaryFile()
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

	// Failure mode: a prompt aborted while its preparation waits for a pending memory clear or for the memory repair
	// rejects with the wait's AbortError instead of settling as the cancelled prompt an abort hands back.
	it.each(["clear", "repair"] as const)(
		"settles a prompt aborted while its memory %s is pending as cancelled, then sends the next prompt",
		async pending => {
			tempDir = TempDir.createSync("pi-memory-aborted-preparation-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-PREPARATION-MEMORY");
			const { session: advised } = await startAdvised("local", { inMemory: true });
			advised.setAdvisorEnabled(false);
			approvePlan(advised);
			const dropped = droppedPrompts(advised);
			const memory = await holdPendingMemory(pending, advised);
			const prompting = advised.prompt(CANCELLED_PROMPT, { followUps: [QUEUED_FOLLOW_UP] }).then(
				() => "settled",
				(error: unknown) => error,
			);
			let aborting: Promise<void> | undefined;
			try {
				await untilPromptWaits(memory.entered, prompting, `its memory ${pending}`);
				aborting = advised.abort();
				// Settled while its memory is still pending: the abort, not the wait finishing, ended it.
				expect(await prompting).toBe("settled");
				expect(dropped).toEqual([{ text: CANCELLED_PROMPT, followUps: [QUEUED_FOLLOW_UP] }]);
				expect(advised.agent.hasQueuedMessages()).toBe(false);
				expect(requests).toHaveLength(0);
			} finally {
				await memory.release();
				await aborting;
			}
			await advised.prompt("Recovered after the cancelled prompt.");
			expect(requests).toHaveLength(1);
			expect(requests[0]).toContain("Recovered after the cancelled prompt.");
			// The cancelled prompt left the approved plan unsent, so the recovered one carries it.
			expect(requests[0]?.split(PLAN_MARKER)).toHaveLength(2);
			for (const unsent of [CANCELLED_PROMPT, QUEUED_FOLLOW_UP, "CLEARED-PREPARATION-MEMORY"]) {
				expect(requests[0]).not.toContain(unsent);
			}
		},
	);

	// Failure mode: a prompt a new session supersedes while its preparation waits for the memory repair rejects with
	// the wait's AbortError instead of settling as the cancelled prompt the session hands back.
	it("settles a prompt a new session supersedes during its memory repair as cancelled, then sends in the new session", async () => {
		tempDir = TempDir.createSync("pi-memory-superseded-preparation-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-SUPERSEDED-MEMORY");
		const { session: advised } = await startAdvised("local", { inMemory: true });
		advised.setAdvisorEnabled(false);
		const dropped = droppedPrompts(advised);
		const memory = await holdPendingMemory("repair", advised);
		const prompting = advised.prompt(CANCELLED_PROMPT, { followUps: [QUEUED_FOLLOW_UP] }).then(
			() => "settled",
			(error: unknown) => error,
		);
		let superseding: Promise<unknown> | undefined;
		try {
			await untilPromptWaits(memory.entered, prompting, "its memory repair");
			superseding = advised.newSession().then(
				started => started,
				(error: unknown) => error,
			);
			// Settled while the repair is still pending: the new session, not the repair finishing, ended it.
			expect(await prompting).toBe("settled");
			expect(dropped).toEqual([{ text: CANCELLED_PROMPT, followUps: [QUEUED_FOLLOW_UP] }]);
			expect(requests).toHaveLength(0);
		} finally {
			await memory.release();
		}
		expect(await superseding).toBe(true);
		expect(advised.agent.hasQueuedMessages()).toBe(false);
		await advised.prompt("First prompt of the new session.");
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("First prompt of the new session.");
		for (const unsent of [CANCELLED_PROMPT, QUEUED_FOLLOW_UP, "CLEARED-SUPERSEDED-MEMORY"]) {
			expect(requests[0]).not.toContain(unsent);
		}
	});

	it("refuses a side send after clear-refresh failure and recovers without losing an empty clear", async () => {
		tempDir = TempDir.createSync("pi-memory-failed-refresh-");
		const requests = captureMemoryRequests();
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			systemPrompt: ["An unchanged empty-memory host prompt."],
		});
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
		const { session: advised } = await startAdvised("local", { inMemory: true, manager });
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
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
				advised,
				tempDir.path(),
				tempDir.path(),
				advised.settings,
				() => active,
			);
			expect(active).toBe(false);
			render.mockRestore();
			const target = await targetSessionFile();
			vi.spyOn(SessionAdvisors.prototype, "restoreCost").mockImplementationOnce(() => {
				throw new Error("no-clear switch failure");
			});
			await expect(advised.switchSession(target)).rejects.toThrow("no-clear switch failure");
			expect(advised.systemPrompt).toEqual(before);
			expect(rebuiltAdvisorPrompt(advised)).toBe(beforeAdvisor);
			await advised.proposeHeadRefresh();
			expect(advised.systemPrompt).toEqual(before);
			const view = await buildMemoryToolDeveloperInstructions(
				tempDir.path(),
				tempDir.path(),
				advised.settings,
				advised,
			);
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
		const override: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => ({
				systemPrompt: [...event.systemPrompt, "PRESERVE-TURN-OVERRIDE"],
			}));
		};
		const { session: advised } = await startAdvised("local", { extensions: [override] });
		// An advisor review is a request of its own; only the session's primary requests are counted here.
		advised.setAdvisorEnabled(false);
		const pending = testHold();
		const detach = advised.agent.addBeforeModelCallHook(async () => {
			await pending.wait();
		});
		const turn = advised.prompt("First request.");
		try {
			await Promise.race([
				pending.reached,
				turn.then(() => {
					throw new Error("The primary request did not reach its capture checkpoint");
				}),
			]);
			expect(advised.agent.state.systemPrompt).toContain("PRESERVE-TURN-OVERRIDE");
			expect(advised.isStreaming).toBe(true);
			expect(requests).toHaveLength(0);
			await Bun.write(summaryFile(), "REJECTED-IN-FLIGHT-STARTUP");
			await refreshMemoryToolDeveloperInstructionsCacheAfterStartup(
				advised,
				tempDir.path(),
				tempDir.path(),
				advised.settings,
			);
		} finally {
			pending.release();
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

	// Failure mode: a clear between an override's commit and its send leaves the override carrying cleared memory, and
	// a repair that splices or drops the override silently changes the extension's policy.
	it.each(["changes", "keeps"] as const)(
		"refuses an active override's turn when a clear %s its base, never splicing or dropping the override",
		async kind => {
			tempDir = TempDir.createSync("pi-memory-stale-override-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			if (kind === "changes") await Bun.write(summaryFile(), "CLEARED-OVERRIDE-MEMORY");
			let clearDuringHook: (() => Promise<void>) | undefined;
			let installed: string[] | undefined;
			const override: ExtensionFactory = pi => {
				pi.on("before_agent_start", async event => {
					const clear = clearDuringHook;
					if (!clear) return undefined;
					clearDuringHook = undefined;
					await clear();
					installed = [...event.systemPrompt, "KEEP-OVERRIDE"];
					return { systemPrompt: installed };
				});
			};
			const { session: advised } = await startAdvised("local", { inMemory: true, extensions: [override] });
			advised.setAdvisorEnabled(false);
			clearDuringHook = () => localBackend.clear(tempDir.path(), tempDir.path(), advised);
			const outcome = await advised.prompt("Request with an override.").then(
				() => undefined,
				error => error,
			);
			if (kind === "keeps") {
				// A clear that leaves the base bytes unchanged leaves the override nothing stale to carry.
				expect(outcome).toBeUndefined();
				expect(requests).toHaveLength(1);
				expect(requests[0]).toContain("KEEP-OVERRIDE");
				return;
			}
			expect(requests).toHaveLength(0);
			expectMemoryRefusal(outcome, advised);
			// The refused turn's installed prompt is still the override exactly as the extension returned it.
			if (!installed) throw new Error("Expected the extension to install its override");
			expect(advised.agent.state.systemPrompt).toEqual(installed);
			await advised.prompt("Recover without an override.", { origin: "outside" });
			expect(requests).toHaveLength(1);
			expect(requests[0]).not.toContain("CLEARED-OVERRIDE-MEMORY");
			expect(requests[0]).not.toContain("KEEP-OVERRIDE");
		},
	);

	// Failure mode: a mid-run handoff is admitted against the repaired base prompt but sends the live prompt, the turn's
	// override, which still carries the memory a clear withdrew during the turn.
	it("refuses a mid-run handoff whose installed override still carries memory cleared during the turn", async () => {
		tempDir = TempDir.createSync("pi-memory-handoff-override-");
		const notes = tempDir.join("notes.txt");
		await Bun.write(notes, "Tool output.");
		const live: { session?: AgentSession } = {};
		let armed = false;
		const requests = captureMemoryRequests({
			respond: async () => {
				const advised = live.session;
				if (!armed || !advised) return undefined;
				armed = false;
				// Cleared while the turn's own request streams; the repair that follows succeeds.
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				return {
					content: [{ type: "toolCall", name: "read", arguments: { path: notes } }],
					usage: { input: 25_000 },
				};
			},
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-HANDOFF-MEMORY");
		const override: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => ({ systemPrompt: [...event.systemPrompt, "HANDOFF-OVERRIDE"] }));
		};
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			extensions: [override],
			overrides: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.thresholdTokens": 20_000,
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"compaction.methodOrder": ["handoff"],
				"compaction.handoffSaveToDisk": false,
				"retry.enabled": false,
			},
		});
		live.session = advised;
		advised.setAdvisorEnabled(false);
		await advised.prompt("First turn to compact.");
		const before = requests.length;
		armed = true;

		await advised.prompt("A tool turn past the threshold.");
		await advised.waitForIdle();

		// The turn's own request carried the override and the memory before the clear; nothing after it may send them.
		const sent = requests.slice(before);
		expect(sent[0]).toContain("HANDOFF-OVERRIDE");
		expect(sent[0]).toContain("CLEARED-HANDOFF-MEMORY");
		for (const request of sent.slice(1)) expect(request).not.toContain("CLEARED-HANDOFF-MEMORY");
		expect(advised.sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(0);
	});

	it.each(["primary", "wake", "ephemeral", "continuation", "handoff", "compaction"] as const)(
		"refuses a %s request while memory repair fails, then sends only the repaired prompt",
		async lane => {
			tempDir = TempDir.createSync("pi-memory-consumer-admission-");
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-CONSUMER-MEMORY");
			const { session: advised } = await startAdvised("local", {
				overrides: {
					"compaction.enabled": true,
					"compaction.methodOrder": ["soft"],
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
					"compaction.asyncEnabled": false,
					"compaction.handoffSaveToDisk": false,
					"retry.enabled": false,
				},
			});
			advised.setAdvisorEnabled(false);
			await advised.prompt("Establish the source branch.");
			await advised.prompt("Leave a second turn to summarize.");
			requests.length = 0;
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			const repair = failingRepair();
			repair.failing = true;
			const consume = (): Promise<unknown> => {
				switch (lane) {
					case "primary":
						return advised.prompt("Primary request after clear.");
					case "wake":
						return advised.sendCustomMessage(
							{
								customType: "memory-recovery-wake",
								content: "Wake after clear.",
								display: false,
								attribution: "agent",
							},
							{ triggerTurn: true },
						);
					case "ephemeral":
						return advised.runEphemeralTurn({ promptText: "Side request after clear.", tools: false });
					case "continuation":
						return advised.resume();
					case "handoff":
						return advised.compact(undefined, { mode: "handoff" });
					case "compaction":
						return advised.compact();
				}
			};
			const outcome = await consume().then(
				() => undefined,
				error => error,
			);
			expect(requests).toHaveLength(0);
			expectMemoryRefusal(outcome, advised);
			repair.failing = false;
			if (lane === "wake") {
				// The wake is the agent's own turn after its refused run: it waits for the next explicit request.
				expect(await consume()).toBe(false);
				expect(requests).toHaveLength(0);
				const recorded = JSON.stringify(advised.agent.state.messages).split("Wake after clear.").length;
				await advised.prompt("Next request.", { origin: "outside" });
				// The refused wake stays in the transcript; the held one rides the next request, once.
				expect(requests.at(-1)?.split("Wake after clear.")).toHaveLength(recorded + 1);
			} else if (lane === "primary") {
				// The plain prompt is automatic after the refused one: held, it sends nothing until an outside prompt
				// carries it, once.
				await consume();
				expect(requests).toHaveLength(0);
				const recorded = JSON.stringify(advised.agent.state.messages).split("Primary request after clear.").length;
				await advised.prompt("Next request.", { origin: "outside" });
				expect(requests.at(-1)?.split("Primary request after clear.")).toHaveLength(recorded + 1);
			} else {
				await consume();
			}
			expect(requests.length).toBeGreaterThan(0);
			for (const request of requests) expect(request).not.toContain("CLEARED-CONSUMER-MEMORY");
		},
	);

	// Failure mode: an unprintable repair failure escapes the repair catch before it records the memory refusal, so
	// the prompt fails with the conversion error in place of the refusal.
	it.each(refusalDisplayRows())("refuses a prompt while memory repair fails with a %s", async (_label, failure) => {
		tempDir = TempDir.createSync("pi-memory-repair-value-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-REPAIR-VALUE-MEMORY");
		const { session: advised } = await startAdvised("local");
		advised.setAdvisorEnabled(false);
		await advised.prompt("Establish the published memory.");
		requests.length = 0;
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async () => {
			throw failure;
		});
		const outcome = await advised.prompt("Primary request after clear.").then(
			() => undefined,
			error => error,
		);
		expect(requests).toHaveLength(0);
		expectMemoryRefusal(outcome, advised);
	});

	// Failure mode: a queued follow-up refused at delivery goes back to its queue and the settle drain reclaims it at
	// once, refusing it again and again; or the refused follow-up is lost.
	it("refuses a queued follow-up once while repair fails, keeps it queued, then delivers it", async () => {
		tempDir = TempDir.createSync("pi-memory-queued-follow-up-");
		const { advised, repair, requests } = await memoryRefusedFollowUp("CLEARED-QUEUED-MEMORY");
		expect(requests).toHaveLength(1);
		expect(repair.refused).toBe(1);
		expect(advised.messages.filter(isMemoryRefusal)).toHaveLength(1);
		expect(advised.agent.hasQueuedMessages()).toBe(true);
		repair.failing = false;
		await advised.followUp("Resume after publication.", undefined, { origin: "outside" });
		await advised.waitForIdle();
		const delivered = requests.slice(1);
		expect(delivered.length).toBeGreaterThan(0);
		for (const request of delivered) expect(request).not.toContain("CLEARED-QUEUED-MEMORY");
		expect(delivered.join("\n")).toContain("Queued follow-up after the clear.");
		expect(advised.agent.hasQueuedMessages()).toBe(false);
	});

	// Failure mode: the retry of a transient provider error, or the tool loop's next model call, is sent past the
	// barrier after a clear during the first attempt; or the refusal is retried in a loop.
	it.each(["retry", "tool loop"] as const)(
		"refuses the %s model call after a clear while repair fails, once, then recovers",
		async lane => {
			tempDir = TempDir.createSync("pi-memory-loop-admission-");
			const notes = tempDir.join("notes.txt");
			await Bun.write(notes, "Tool output.");
			const live: { session?: AgentSession } = {};
			const repair = failingRepair();
			const clear = clearOnFirstSend(live, repair, () =>
				lane === "retry"
					? { stopReason: "error", errorMessage: "503 Service Unavailable: upstream connect error" }
					: { content: [{ type: "toolCall", name: "read", arguments: { path: notes } }] },
			);
			const requests = captureMemoryRequests({ respond: clear.respond });
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-LOOP-MEMORY");
			const { session: advised } = await startAdvised("local", {
				inMemory: true,
				overrides: {
					"retry.enabled": true,
					"retry.baseDelayMs": 1,
					"retry.modelFallback": false,
				},
			});
			live.session = advised;
			advised.setAdvisorEnabled(false);
			clear.armed = true;
			await advised.prompt("First attempt.");
			await advised.waitForIdle();
			expect(requests).toHaveLength(1);
			expect(advised.messages.filter(isMemoryRefusal)).toHaveLength(1);
			expect(isMemoryRefusal(advised.messages.at(-1))).toBe(true);
			if (lane === "tool loop") expect(advised.messages.some(message => message.role === "toolResult")).toBe(true);
			repair.failing = false;
			await advised.prompt("After publication.", { origin: "outside" });
			expect(requests).toHaveLength(2);
			expect(requests[1]).not.toContain("CLEARED-LOOP-MEMORY");
		},
	);

	// Failure mode: a session_stop hook's `continue` or `block` result queues a hidden turn after a memory-refused
	// tool-loop call, and that turn sends the refused operation once a later repair succeeds, before any new input.
	it.each(["continue", "block"] as const)(
		"tells a session_stop hook of a memory-refused tool-loop call but starts no turn for its %s result",
		async decision => {
			tempDir = TempDir.createSync("pi-memory-stop-hook-");
			const notes = tempDir.join("notes.txt");
			await Bun.write(notes, "Tool output.");
			const live: { session?: AgentSession } = {};
			const repair = failingRepair();
			const clear = clearOnFirstSend(live, repair, () => ({
				content: [{ type: "toolCall", name: "read", arguments: { path: notes } }],
			}));
			const requests = captureMemoryRequests({ respond: clear.respond });
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-STOP-HOOK-MEMORY");
			const continuation = "STOP-HOOK-CONTINUATION";
			const stops: unknown[] = [];
			const hook: ExtensionFactory = pi => {
				pi.on("session_stop", event => {
					stops.push(event.last_assistant_message);
					// A second repair would succeed: a turn the hook starts now would send.
					repair.failing = false;
					// The refused stop and the next ordinary one get the hook's result; a later one ends the run.
					if (stops.length > 2) return undefined;
					return decision === "continue"
						? { continue: true, additionalContext: continuation }
						: { decision: "block", reason: continuation };
				});
			};
			const { session: advised } = await startAdvised("local", { inMemory: true, extensions: [hook] });
			live.session = advised;
			advised.setAdvisorEnabled(false);
			clear.armed = true;
			await advised.prompt("First attempt.");
			await advised.waitForIdle();
			expect(requests).toHaveLength(1);
			expect(stops).toHaveLength(1);
			expect(isMemoryRefusal(stops[0])).toBe(true);
			expect(repair.refused).toBe(1);
			expect(isMemoryRefusal(advised.messages.at(-1))).toBe(true);
			// The explicit next request sends with repaired memory, not as the hook's continuation of the refused one.
			await advised.prompt("After publication.", { origin: "outside" });
			await advised.waitForIdle();
			expect(requests[1]).not.toContain("CLEARED-STOP-HOOK-MEMORY");
			expect(requests[1]).not.toContain(continuation);
			// An ordinary stop still honors the same hook result: its continuation turn sends.
			expect(requests).toHaveLength(3);
			expect(requests[2]).toContain(continuation);
			expect(advised.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		},
	);

	it.each(refusalDisplayRows())(
		"keeps a refused turn and its later stop handler after a %s handler failure",
		async (_label, failure) => {
			tempDir = TempDir.createSync("pi-memory-stop-failure-");
			const notes = tempDir.join("notes.txt");
			await Bun.write(notes, "Tool output.");
			const live: { session?: AgentSession } = {};
			const repair = failingRepair();
			const clear = clearOnFirstSend(live, repair, () => ({
				content: [{ type: "toolCall", name: "read", arguments: { path: notes } }],
			}));
			const requests = captureMemoryRequests({ respond: clear.respond });
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-STOP-FAILURE-MEMORY");
			const stops: unknown[] = [];
			const hook: ExtensionFactory = pi => {
				pi.on("session_stop", () => {
					throw failure;
				});
				pi.on("session_stop", event => {
					stops.push(event.last_assistant_message);
					repair.failing = false;
					return { continue: true, additionalContext: "MUST-NOT-CONTINUE-REFUSAL" };
				});
			};
			const { session: advised } = await startAdvised("local", { inMemory: true, extensions: [hook] });
			live.session = advised;
			advised.setAdvisorEnabled(false);
			const errors: string[] = [];
			const unsubscribe = advised.extensionRunner?.onError(event => {
				if (event.event === "session_stop") errors.push(event.error);
			});
			try {
				clear.armed = true;
				await advised.prompt("Refuse the tool loop.");
				await advised.waitForIdle();
				expect(stops).toHaveLength(1);
				expect(isMemoryRefusal(stops[0])).toBe(true);
				expect(isMemoryRefusal(advised.messages.at(-1))).toBe(true);
				expect(advised.isRunActive).toBe(false);
				expect(requests).toHaveLength(1);
				expect(repair.refused).toBe(1);
				expect(errors).toHaveLength(1);
				expect(typeof errors[0]).toBe("string");
			} finally {
				unsubscribe?.();
			}
		},
	);

	// Failure mode: a turn the memory barrier refused, which sent nothing, walks a configured fallback chain, degrades a
	// Fireworks Fast model to its base model, or is retried because the failed repair's error reads as transient: the
	// refusal changes the session's model or repeats the repair while no model can send until memory is republished.
	it.each(["fallback chain", "fireworks fast", "transient repair failure"] as const)(
		"ends a memory-refused turn (%s) without retrying it or changing model, then recovers on the same model",
		async lane => {
			tempDir = TempDir.createSync("pi-memory-refusal-final-");
			const notes = tempDir.join("notes.txt");
			await Bun.write(notes, "Tool output.");
			authStorage.keys.setRuntime("fireworks", "test-key");
			const live: { session?: AgentSession } = {};
			const repair = failingRepair(lane === "transient repair failure" ? "socket hang up" : undefined);
			const clear = clearOnFirstSend(live, repair, () => ({
				content: [{ type: "toolCall", name: "read", arguments: { path: notes } }],
			}));
			const requests = captureMemoryRequests({ respond: clear.respond });
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-REFUSED-TURN-MEMORY");
			const fast = getBundledModel("fireworks", "kimi-k3-fast");
			if (!fast) throw new Error("Expected the Fireworks Fast model fixture");
			const { session: advised } = await startAdvised("local", {
				inMemory: true,
				overrides: {
					"retry.enabled": true,
					"retry.baseDelayMs": 1,
					"retry.maxRetries": 2,
					"retry.modelFallback": true,
					...(lane === "fallback chain"
						? { "retry.fallbackChains": { [`${model.provider}/${model.id}`]: ["anthropic/claude-haiku-4-5"] } }
						: {}),
				},
			});
			live.session = advised;
			advised.setAdvisorEnabled(false);
			if (lane === "fireworks fast") await advised.setModel(fast);
			const served = advised.model?.id;
			const retries: string[] = [];
			advised.subscribe(event => {
				if (event.type === "auto_retry_start") retries.push(event.errorMessage);
			});
			clear.armed = true;
			await advised.prompt("Refused after its tool call.");
			await advised.waitForIdle();
			expect(requests).toHaveLength(1);
			expect(retries).toEqual([]);
			expect(repair.refused).toBe(1);
			expect(advised.model?.id).toBe(served);
			expect(isMemoryRefusal(advised.messages.at(-1))).toBe(true);
			repair.failing = false;
			await advised.prompt("After publication.", { origin: "outside" });
			expect(requests).toHaveLength(2);
			expect(requests[1]).not.toContain("CLEARED-REFUSED-TURN-MEMORY");
			expect(advised.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(advised.model?.id).toBe(served);
		},
	);

	// Failure mode: a refusal by the model call's memory hook, before any stream exists, ends its turn only while its
	// text reads as the refusal: a refusal the session's secret masking rewrote is retried, falls back, compacts or lets
	// a session_stop hook continue the refused operation; or the explicit next prompt loses the refused turn's input.
	it.each(["as written", "masked by a session secret"] as const)(
		"ends a memory-hook refusal %s on its recorded refusal, then sends repaired memory with the retained input",
		async text => {
			tempDir = TempDir.createSync("pi-memory-hook-refusal-record-");
			const notes = tempDir.join("notes.txt");
			await Bun.write(notes, "RETAINED-TOOL-OUTPUT");
			const live: { session?: AgentSession } = {};
			const repair = failingRepair();
			const clear = clearOnFirstSend(live, repair, () => ({
				content: [{ type: "toolCall", name: "read", arguments: { path: notes } }],
			}));
			const requests = captureMemoryRequests({ respond: clear.respond });
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-HOOK-REFUSAL-MEMORY");
			const continuation = "STOP-HOOK-CONTINUATION";
			const stops: unknown[] = [];
			const hook: ExtensionFactory = pi => {
				pi.on("session_stop", event => {
					stops.push(event.last_assistant_message);
					// A turn the hook starts now would send: the next repair succeeds.
					repair.failing = false;
					return stops.length > 1 ? undefined : { continue: true, additionalContext: continuation };
				});
			};
			const { session: advised } = await startAdvised("local", {
				inMemory: true,
				extensions: [hook],
				overrides: {
					"compaction.enabled": true,
					"retry.enabled": true,
					"retry.baseDelayMs": 1,
					"retry.maxRetries": 2,
					"retry.modelFallback": true,
					"retry.fallbackChains": { [`${model.provider}/${model.id}`]: ["anthropic/claude-haiku-4-5"] },
				},
			});
			live.session = advised;
			advised.setAdvisorEnabled(false);
			if (text === "masked by a session secret") await advised.registerNamedSecret("memory-refusal", MEMORY_REFUSAL);
			const served = advised.model?.id;
			const automatic: string[] = [];
			advised.subscribe(event => {
				if (event.type === "auto_retry_start" || event.type === "auto_compaction_start") automatic.push(event.type);
			});
			clear.armed = true;
			await advised.prompt("Refused after its tool call.");
			await advised.waitForIdle();
			const refused = advised.messages.at(-1);
			expect(requests).toHaveLength(1);
			expect(stops).toHaveLength(1);
			expect(automatic).toEqual([]);
			expect(advised.model?.id).toBe(served);
			expect(refused).toMatchObject({ role: "assistant", stopReason: "error", errorDispatchRefused: true });
			expect(isMemoryRefusal(refused)).toBe(text === "as written");
			await advised.prompt("After publication.", { origin: "outside" });
			await advised.waitForIdle();
			expect(requests).toHaveLength(2);
			expect(requests[1]).not.toContain("CLEARED-HOOK-REFUSAL-MEMORY");
			expect(requests[1]).not.toContain(continuation);
			expect(requests[1]).toContain("RETAINED-TOOL-OUTPUT");
		},
	);

	// Failure mode: memory goes stale after the model call's memory hook admitted it, and the SDK's request capture
	// refuses the request before the stream's refusal callback exists: nothing records the refusal, so the turn ends
	// as a failure that recovery recognises only by its text.
	it("records a refusal at the SDK request capture, before any stream callback, as the run's refusal", async () => {
		tempDir = TempDir.createSync("pi-memory-capture-refusal-record-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-CAPTURE-MEMORY");
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			overrides: { "retry.enabled": true, "retry.baseDelayMs": 1, "retry.modelFallback": false },
		});
		advised.setAdvisorEnabled(false);
		let clearAtCall = true;
		// Registered after the session's own memory hook: the call's memory admission passed before the clear lands.
		// The repair succeeds, so any automatic second attempt of the refused call would send.
		advised.agent.addBeforeModelCallHook(async () => {
			if (!clearAtCall) return;
			clearAtCall = false;
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		});
		const retries: string[] = [];
		advised.subscribe(event => {
			if (event.type === "auto_retry_start") retries.push(event.errorMessage);
		});
		await advised.prompt("Refused at its request capture.");
		await advised.waitForIdle();
		expect(requests).toHaveLength(0);
		expect(retries).toEqual([]);
		expect(advised.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorDispatchRefused: true,
		});
		await advised.prompt("After publication.", { origin: "outside" });
		expect(requests).toHaveLength(1);
		expect(requests[0]).not.toContain("CLEARED-CAPTURE-MEMORY");
		expect(requests[0]).toContain("Refused at its request capture.");
	});

	// Failure mode: a queued follow-up's memory refusal ends the running turn, but that turn records no refusal, so
	// recovery and stop hooks recognise it only by its text.
	it("ends the turn of a memory-refused queued follow-up on its recorded refusal", async () => {
		tempDir = TempDir.createSync("pi-memory-queued-refusal-record-");
		const { advised, repair, requests } = await memoryRefusedFollowUp("CLEARED-QUEUED-RECORD-MEMORY");
		expect(requests).toHaveLength(1);
		expect(repair.refused).toBe(1);
		expect(advised.messages.at(-1)).toMatchObject({
			role: "assistant",
			stopReason: "error",
			errorDispatchRefused: true,
		});
		expect(advised.agent.hasQueuedMessages()).toBe(true);
	});

	// Failure mode: the user cancels a model call while its memory hook waits on the repair, the repair then fails, and
	// the cancelled turn is recorded as refused instead of cancelled.
	it("ends a memory-hook wait cancelled before its repair failed as cancelled, recording no refusal", async () => {
		tempDir = TempDir.createSync("pi-memory-hook-cancelled-");
		const notes = tempDir.join("notes.txt");
		await Bun.write(notes, "Tool output.");
		const live: { session?: AgentSession } = {};
		const pendingRepair = testHold();
		let holdRepair = false;
		const build = localBackend.buildDeveloperInstructions;
		vi.spyOn(localBackend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
			if (!holdRepair) return build.apply(localBackend, args);
			holdRepair = false;
			await pendingRepair.wait();
			throw new Error("memory repair unavailable");
		});
		let clearOnSend = false;
		const requests = captureMemoryRequests({
			respond: async () => {
				const advised = live.session;
				if (!clearOnSend || !advised) return undefined;
				clearOnSend = false;
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				holdRepair = true;
				return { content: [{ type: "toolCall", name: "read", arguments: { path: notes } }] };
			},
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-CANCELLED-HOOK-MEMORY");
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			overrides: { "retry.enabled": true, "retry.baseDelayMs": 1 },
		});
		live.session = advised;
		advised.setAdvisorEnabled(false);
		clearOnSend = true;
		const prompting = advised.prompt("Cancelled at its memory hook.");
		await pendingRepair.reached;
		await advised.abort();
		pendingRepair.release();
		await prompting;
		await advised.waitForIdle();
		const cancelled = advised.agent.state.messages.at(-1);
		expect(requests).toHaveLength(1);
		expect(cancelled).toMatchObject({ role: "assistant", stopReason: "aborted" });
		expect(cancelled).not.toHaveProperty("errorDispatchRefused");
		await advised.prompt("After publication.");
		expect(requests).toHaveLength(2);
		expect(requests[1]).not.toContain("CLEARED-CANCELLED-HOOK-MEMORY");
	});

	// These entries start the loop without prompt preparation. Its first model call must refuse stale memory once,
	// rather than sending it, retrying a transient-looking repair failure, or walking the configured fallback chain.
	it.each(["continue", "IRC wake", "idle yield delivery"] as const)(
		"ends a memory-refused %s run at its first model call without retrying or changing model",
		async entry => {
			tempDir = TempDir.createSync("pi-memory-entry-refusal-");
			const requests: string[] = [];
			const mock = createMockModel({ handler: async () => ({ content: [{ type: "text", text: "Recovered." }] }) });
			replaceStreamBase(async (requestModel, context, options) => {
				await options?.beforeDispatch?.();
				requests.push(JSON.stringify(context));
				return mock.stream(requestModel, context, options);
			});
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-FIRST-CALL-MEMORY");
			// Reopen an unanswered user request: resume() must continue it, not prompt a new continue directive.
			const manager = SessionManager.inMemory(tempDir.path());
			manager.appendMessage(createUserMessage("Unanswered request."));
			const settings = Settings.isolated({
				"advisor.enabled": false,
				"compaction.enabled": false,
				"memory.backend": "local",
				"retry.enabled": true,
				"retry.baseDelayMs": 1,
				"retry.maxRetries": 2,
				"retry.modelFallback": true,
				"retry.fallbackChains": { [`${model.provider}/${model.id}`]: ["anthropic/claude-haiku-4-5"] },
			});
			const cwd = tempDir.path();
			await settings.reloadForCwd(cwd);
			({ session } = await createAgentSession({
				...LEAN_STARTUP,
				cwd,
				agentDir: cwd,
				sessionManager: manager,
				agentRegistry: new AgentRegistry(),
				authStorage,
				modelRegistry,
				settings,
				model,
				workspaceTree: { rootPath: cwd, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			}));
			const advised = session;
			const served = advised.model;
			expect(advised.messages.at(-1)).toMatchObject({ role: "user", content: "Unanswered request." });
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			expect(advised.agent.state.systemPrompt.join("\n")).toContain("CLEARED-FIRST-CALL-MEMORY");
			const repair = failingRepair("socket hang up");
			repair.failing = true;
			const events: string[] = [];
			let ended = Promise.withResolvers<void>();
			advised.subscribe(event => {
				events.push(event.type);
				if (event.type === "agent_end") ended.resolve();
			});
			const deliveryType = "memory-refusal-background-result";
			// A background job's result: outside input, which starts a turn of its own after a refused run.
			advised.yieldQueue.register<string>(deliveryType, {
				build: entries => ({
					role: "custom",
					customType: deliveryType,
					content: entries.join("\n"),
					display: true,
					attribution: "agent",
					timestamp: Date.now(),
				}),
				outside: true,
			});
			let delivery = 0;
			const refusedDelivery = "Delivered while memory was stale.";
			const recoveryDelivery = "Delivered after memory publication.";
			const consume = (deliveryText: string): Promise<unknown> => {
				switch (entry) {
					case "continue":
						return advised.resume();
					case "IRC wake":
						return advised.deliverIrcMessage({
							id: `memory-refusal-${++delivery}`,
							from: "peer",
							to: "main",
							body: deliveryText,
							ts: Date.now(),
						});
					case "idle yield delivery":
						return advised.yieldQueue.enqueueWithReceipt(deliveryType, deliveryText);
				}
			};
			await consume(refusedDelivery);
			await ended.promise;
			await advised.waitForIdle();
			expect(requests).toHaveLength(0);
			expect(
				advised.messages.filter(message => message.role === "assistant" && message.stopReason === "error"),
			).toHaveLength(1);
			const refusedTurn = advised.messages.at(-1);
			expect(refusedTurn).toMatchObject({ role: "assistant", stopReason: "error" });
			expect(refusedTurn?.role === "assistant" ? refusedTurn.errorMessage : undefined).toContain(
				"Memory changed before this request could be sent",
			);
			expect(events.filter(type => type === "agent_start" || type === "agent_end")).toEqual([
				"agent_start",
				"agent_end",
			]);
			expect(events.filter(type => type === "auto_retry_start" || type === "model_changed")).toEqual([]);
			expect(repair.refused).toBe(1);
			expect(advised.model).toBe(served);
			repair.failing = false;
			ended = Promise.withResolvers<void>();
			await consume(recoveryDelivery);
			await ended.promise;
			await advised.waitForIdle();
			expect(requests).toHaveLength(1);
			expect(requests[0]).not.toContain("CLEARED-FIRST-CALL-MEMORY");
			// The refused wake's or delivery's own input is withheld until the person's next explicit request carries it:
			// the automatic recovery request leaves it out, and the explicit prompt after it carries it once.
			if (entry !== "continue") expect(requests[0]).not.toContain(refusedDelivery);
			expect(advised.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
			expect(advised.model).toBe(served);
			if (entry !== "continue") {
				await advised.prompt("Explicit request after recovery.", { origin: "outside" });
				await advised.waitForIdle();
				expect(requests).toHaveLength(2);
				expect(requests[1].split(refusedDelivery).length - 1).toBe(1);
			}
		},
	);

	// Failure mode: a disposed session's memory hook stays on its agent, so a later session built on that agent has its
	// requests refused while the disposed session's memory is stale.
	it("sends a later session's request on a shared agent while the disposed earlier session's memory is stale", async () => {
		tempDir = TempDir.createSync("pi-memory-shared-agent-");
		const { agent, requests } = capturingAgent();
		const earlier = sessionOn(agent);
		session = earlier;
		await earlier.prompt("Request of the earlier session.");
		expect(requests).toHaveLength(1);
		// Only the earlier session's memory goes stale, and a disposed session publishes no repair.
		await localBackend.clear(tempDir.path(), tempDir.path(), earlier);
		await earlier.dispose();
		const later = sessionOn(agent);
		session = later;
		const outcome = await later.prompt("Request of the later session.").then(
			() => undefined,
			error => error,
		);
		expect(outcome).toBeUndefined();
		expect(later.messages.filter(isMemoryRefusal)).toEqual([]);
		expect(requests).toHaveLength(2);
		expect(requests[1]).toContain("Request of the later session.");
	});

	// Failure mode: a session disposed after a later session took its shared agent still stops model calls on that
	// agent, so the later session, which has sent nothing yet, never gets its request out.
	it("sends the request of a later session that took the shared agent before the earlier session was disposed", async () => {
		tempDir = TempDir.createSync("pi-memory-shared-owner-");
		const { agent, requests } = capturingAgent();
		const earlier = sessionOn(agent);
		const later = sessionOn(agent);
		session = later;
		await earlier.dispose();
		await later.prompt("Request of the later session.");
		await later.waitForIdle();
		expect(requests).toHaveLength(1);
		expect(requests[0]).toContain("Request of the later session.");
	});

	// Failure mode: print mode prompts its session again after disposing it, and that session's model call is sent on
	// stale memory. Prompt preparation refuses memory that is stale before it runs, so the clear lands after it, where
	// only the model call's memory hook can refuse the request.
	it("refuses the request of a disposed session that still owns its agent once its memory goes stale", async () => {
		tempDir = TempDir.createSync("pi-memory-disposed-owner-");
		const { agent, requests } = capturingAgent();
		const live: { session?: AgentSession } = {};
		// Registered before the session's own hook, so the clear lands before the session admits the model call.
		agent.addBeforeModelCallHook(async () => {
			if (live.session) await localBackend.clear(tempDir.path(), tempDir.path(), live.session);
		});
		const owner = sessionOn(agent);
		session = owner;
		await owner.dispose();
		live.session = owner;
		const outcome = await owner.prompt("Request after dispose.").then(
			() => undefined,
			error => error,
		);
		expect(requests).toHaveLength(0);
		expectMemoryRefusal(outcome, owner);
	});

	// Failure mode: a background speculative compaction sends its summary request after a clear, past the barrier.
	it("refuses a speculative compaction while repair fails, then speculates after publication", async () => {
		tempDir = TempDir.createSync("pi-memory-speculation-admission-");
		const live: { session?: AgentSession } = {};
		const repair = failingRepair();
		let clearOnSend = false;
		let nearThreshold = false;
		const summarized = Promise.withResolvers<void>();
		const requests = captureMemoryRequests({
			respond: async () => {
				const advised = live.session;
				if (clearOnSend && advised) {
					clearOnSend = false;
					// The turn's own request already left; the clear lands before its post-turn speculation.
					await localBackend.clear(tempDir.path(), tempDir.path(), advised);
					repair.failing = true;
				}
				if (!nearThreshold) return undefined;
				nearThreshold = false;
				return { content: ["Answer near the compaction threshold."], usage: { input: 15_000 } };
			},
			onRequest: request => {
				if (request.includes("Summarize user")) summarized.resolve();
			},
		});
		const summaries = () => requests.filter(request => request.includes("Summarize user"));
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-SPECULATION-MEMORY");
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			overrides: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": true,
				"compaction.methodOrder": ["soft"],
				"compaction.thresholdTokens": 20_000,
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
			},
		});
		live.session = advised;
		advised.setAdvisorEnabled(false);
		await advised.prompt("First turn.");
		clearOnSend = true;
		nearThreshold = true;
		await advised.prompt("Second turn nears the threshold.");
		await waitForSpeculation(
			advised,
			() => (repair.refused > 0 || summaries().length > 0) && advised.compactionSpeculation !== "running",
			"Timed out waiting for the speculation to settle",
		);
		expect(summaries()).toHaveLength(0);
		repair.failing = false;
		nearThreshold = true;
		await advised.prompt("Third turn nears the threshold again.");
		await summarized.promise;
		for (const request of summaries()) expect(request).not.toContain("CLEARED-SPECULATION-MEMORY");
	}, 30_000);

	// Failure mode: memory cleared while the provider prepares a request (onPayload, auth, request recording) still
	// leaves in the payload, because the request was admitted only at provider entry.
	it.each(["primary", "side"] as const)(
		"dispatches no %s payload when memory clears after provider entry, then recovers",
		async lane => {
			tempDir = TempDir.createSync("pi-memory-provider-window-");
			const wire = captureProviderWire();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-AFTER-PROVIDER-ENTRY");
			let clearDuringPayload: (() => Promise<void>) | undefined;
			const payloadHook: ExtensionFactory = pi => {
				pi.on("before_provider_request", async () => {
					const clear = clearDuringPayload;
					clearDuringPayload = undefined;
					await clear?.();
				});
			};
			const { session: advised } = await startAdvised("local", { inMemory: true, extensions: [payloadHook] });
			advised.setAdvisorEnabled(false);
			const send = (text: string) =>
				lane === "primary"
					? advised.prompt(text, { origin: "outside" })
					: advised.runEphemeralTurn({ promptText: text, tools: false });
			clearDuringPayload = () => localBackend.clear(tempDir.path(), tempDir.path(), advised);
			const outcome = await send("Built before the clear.").then(
				() => undefined,
				error => error,
			);
			expect(wire).toHaveLength(0);
			expectMemoryRefusal(outcome, advised);
			await send("Sent after a valid publication.");
			expect(wire).toHaveLength(1);
			expect(wire[0]).not.toContain("CLEARED-AFTER-PROVIDER-ENTRY");
		},
	);

	// Failure mode: after an invalidation the prompt-cache warmer keeps a replay of the last request, built with the
	// cleared memory, scheduled; the replay keeps its armed options, so its admission refuses it when it fires.
	it("stops warming the cache of a request sent before a memory clear", async () => {
		tempDir = TempDir.createSync("pi-memory-cache-warmer-");
		captureMemoryRequests({
			respond: async () => ({
				content: ["Cached answer."],
				usage: { input: 10, cacheRead: 0, cacheWrite: 4_096 },
			}),
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-WARMED-MEMORY");
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			overrides: {
				"providers.cacheWarming": "idle",
			},
		});
		advised.setAdvisorEnabled(false);
		// A request without non-adaptive reasoning is one the warmer can replay.
		advised.setThinkingLevel(ThinkingLevel.Off);
		await advised.prompt("Warm this prompt.");
		expect(advised.cacheWarmingStatus?.state).toBe("scheduled");
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		expect(advised.cacheWarmingStatus?.state).toBe("inactive");
	});

	// Failure mode: the prompt-cache warmer keeps the replay of a request the run answered scheduled after the run's next
	// request was refused, so the replay, a model call, fires although no request followed the refusal.
	it("stops warming the cache once a run ends refused", async () => {
		tempDir = TempDir.createSync("pi-memory-cache-warmer-refused-");
		const live: { session?: AgentSession } = {};
		let answered = 0;
		captureMemoryRequests({
			respond: async () => {
				// The person queues a follow-up while the first request is answered, so the run sends a second request.
				if (++answered === 1) await live.session?.followUp("Continue with this.", undefined, { origin: "outside" });
				return { content: ["Cached answer."], usage: { input: 10, cacheRead: 0, cacheWrite: 4_096 } };
			},
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "WARMED-MEMORY");
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			overrides: {
				"providers.cacheWarming": "idle",
			},
		});
		live.session = advised;
		advised.setAdvisorEnabled(false);
		advised.setThinkingLevel(ThinkingLevel.Off);
		let modelCalls = 0;
		let warmingAtRefusal: string | undefined;
		advised.agent.addBeforeModelCallHook(async (_signal, _context, onRefusal) => {
			if (++modelCalls !== 2) return;
			warmingAtRefusal = advised.cacheWarmingStatus?.state;
			const refusal = new RangeError("refused before the request");
			onRefusal?.(refusal);
			throw refusal;
		});

		await advised.prompt("Warm this prompt.", { origin: "outside" });
		await advised.waitForIdle();

		expect(warmingAtRefusal).toBe("scheduled");
		expect(advised.messages.at(-1)).toMatchObject({ role: "assistant", errorDispatchRefused: true });
		// Stopped by the refusal, not later by the idle warming decision (which here lacks cache economics).
		expect(advised.cacheWarmingStatus).toMatchObject({ state: "inactive", reason: "agent run refused" });
	});

	it.each([
		["mnemopi", false],
		["mnemopi", true],
		["hindsight", false],
		["hindsight", true],
	] as const)(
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
			const { session: advised } = await startAdvised(backendName, { overrides });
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
			await advised.proposeHeadRefresh();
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
			await advised.proposeHeadRefresh();
			const view = await backend.buildDeveloperInstructions(
				tempDir.path(),
				tempDir.path(),
				advised.settings,
				advised,
			);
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
				const { session: reopened } = await startAdvised(backendName, { manager, overrides });
				await started.promise;
				await reopened.getHindsightSessionState()?.mentalModelsLoadPromise;
				reopened.setAdvisorEnabled(false);
				requests.length = 0;
				await reopened.prompt("Continue after reopening the cleared source.");
				expect(requests).toHaveLength(1);
				// The transcript's recorded first-turn recall is history: the reopen sends that block again, never a
				// fresh recall from the cleared bank, and Mnemopi reports that the clear removed what it recalled.
				expect(requests[0]).toContain(recalled);
				if (backendName === "mnemopi") expect(requests[0]).toContain("No longer in memory");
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
		const firstReply = advised.sessionManager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "assistant");
		if (!firstReply) throw new Error("Expected the first branch's reply");
		const file = advised.sessionManager.getSessionFile();
		const id = advised.sessionManager.getSessionId();
		if (!file) throw new Error("Expected a persisted session");
		await localBackend.clear(tempDir.path(), tempDir.path(), advised);
		await advised.proposeHeadRefresh();
		await advised.prompt("After the clear.");
		expect(advised.systemPrompt.join("\n")).not.toContain("SELECTED-BRANCH-SNAPSHOT");
		await advised.navigateTree(firstReply.id, { summarize: false });
		expect(advised.sessionManager.getSessionFile()).toBe(file);
		expect(advised.sessionManager.getSessionId()).toBe(id);
		const live = await buildMemoryToolDeveloperInstructions(
			tempDir.path(),
			tempDir.path(),
			advised.settings,
			advised,
		);
		expect(live ?? "").toContain("SELECTED-BRANCH-SNAPSHOT");
		await advised.sessionManager.flush();
		const reopened = await SessionManager.open(file, tempDir.path());
		try {
			// A reopen lands on the file's latest leaf; select the branch the live session navigated to.
			reopened.branch(firstReply.id);
			const resumed = await buildMemoryToolDeveloperInstructions(tempDir.path(), tempDir.path(), advised.settings, {
				sessionManager: reopened,
			});
			expect(resumed).toBe(live);
		} finally {
			await reopened.close();
		}
	});

	it.each(["native", "remote"] as const)(
		"blocks late-cleared %s compaction before provider dispatch, then recovers",
		async lane => {
			tempDir = TempDir.createSync("pi-memory-native-remote-admission-");
			const paused = testHold();
			let hold = true;
			let nativeContext: Context | undefined;
			const pauseRequest = async () => {
				if (!hold) return;
				hold = false;
				await paused.wait();
			};
			captureMemoryRequests({
				beforeNative: async context => {
					if (hold) nativeContext = context;
					await pauseRequest();
				},
			});
			const wire: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (_input, init) => {
					wire.push(requestBodyText(init) ?? "");
					if (lane === "remote") return Response.json({ summary: "Safe remote summary." });
					return anthropicSse([
						{
							type: "message_start",
							message: {
								id: "memory_compaction",
								type: "message",
								role: "assistant",
								content: [],
								model: "claude-opus-5-5",
								usage: { input_tokens: 10, output_tokens: 0 },
								stop_reason: null,
								stop_sequence: null,
							},
						},
						{
							type: "content_block_start",
							index: 0,
							content_block: {
								type: "compaction",
								content: "Safe native summary.",
								signature: "safe-compaction-signature",
							},
						},
						{ type: "content_block_stop", index: 0 },
						{
							type: "message_delta",
							delta: { stop_reason: "compaction", stop_sequence: null },
							usage: { output_tokens: 5 },
						},
						{ type: "message_stop" },
					]);
				}),
			);
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-NATIVE-PROMPT");
			const { session: advised } = await startAdvised("local", {
				overrides: {
					"compaction.enabled": true,
					"compaction.methodOrder": ["remote"],
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
					"compaction.asyncEnabled": false,
					"retry.enabled": false,
					"retry.modelFallback": false,
					...(lane === "remote"
						? { "compaction.remoteEndpoint": "https://memory-compaction.invalid/summary" }
						: {}),
				},
			});
			advised.setAdvisorEnabled(false);
			const selected = getBundledModel("anthropic", lane === "native" ? "claude-opus-5-5" : "claude-haiku-4-5");
			if (!selected) throw new Error("Expected the compaction model fixture");
			expect(shouldUseAnthropicNativeCompaction(selected)).toBe(lane === "native");
			await advised.setModel(selected);
			await advised.prompt("First turn to compact.");
			await advised.prompt("A retained second turn.");
			if (lane === "remote") {
				const runner = advised.extensionRunner;
				if (!runner) throw new Error("Expected the real extension runner");
				const hasHandlers = runner.hasHandlers.bind(runner);
				vi.spyOn(runner, "hasHandlers").mockImplementation(
					event => event === "before_provider_request" || hasHandlers(event),
				);
				vi.spyOn(runner, "emitBeforeProviderRequest").mockImplementation(async () => {
					await pauseRequest();
					return undefined;
				});
			}
			const compacting = advised.compact().then(
				() => undefined,
				error => error,
			);
			let restoreBuild: (() => void) | undefined;
			let failure: unknown;
			try {
				await Promise.race([
					paused.reached,
					compacting.then(cause => {
						throw new Error("Compaction did not reach its dispatch checkpoint", { cause });
					}),
				]);
				if (lane === "native") expect(nativeContext?.systemPrompt?.join("\n")).toContain("CLEARED-NATIVE-PROMPT");
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				const build = vi
					.spyOn(localBackend, "buildDeveloperInstructions")
					.mockRejectedValue(new Error("clear refresh failed"));
				restoreBuild = build.mockRestore.bind(build);
			} finally {
				paused.release();
				failure = await compacting;
			}
			expect(wire).toHaveLength(0);
			expect(failure).toMatchObject({ name: "MemoryPublicationError" });
			restoreBuild?.();
			await advised.compact();
			expect(wire.length).toBeGreaterThan(0);
			for (const body of wire) expect(body).not.toContain("CLEARED-NATIVE-PROMPT");
		},
		60_000,
	);

	// Failure mode: a compaction the memory barrier refused is retried, moves to another candidate model, or falls
	// back to the next configured method, each asking for a repair again although nothing can send while memory is
	// stale.
	it.each(["automatic", "manual"] as const)(
		"ends a memory-refused %s compaction without retrying it or trying another model or method",
		async lane => {
			tempDir = TempDir.createSync("pi-memory-compaction-refusal-final-");
			const live: { session?: AgentSession } = {};
			const repair = failingRepair();
			const clear = clearOnFirstSend(live, repair, () => ({
				content: ["Answer past the compaction threshold."],
				usage: { input: 25_000 },
			}));
			const requests = captureMemoryRequests({ respond: clear.respond });
			const wire: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (_input, init) => {
					wire.push(requestBodyText(init) ?? "");
					return Response.json({ summary: "Remote summary." });
				}),
			);
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-COMPACTION-MEMORY");
			// Automatic compaction falls back from a soft summary to a handoff; manual compaction from a remote
			// endpoint to a soft summary (a manual handoff runs only when asked for).
			const { session: advised } = await startAdvised("local", {
				inMemory: true,
				overrides: {
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.thresholdTokens": 20_000,
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
					...(lane === "automatic"
						? { "compaction.methodOrder": ["soft", "handoff"] }
						: {
								"compaction.methodOrder": ["remote", "soft"],
								"compaction.remoteEndpoint": "https://memory-compaction.invalid/summary",
							}),
				},
			});
			live.session = advised;
			advised.setAdvisorEnabled(false);
			if (lane === "manual") {
				const remoteModel = getBundledModel("anthropic", "claude-haiku-4-5");
				if (!remoteModel) throw new Error("Expected the remote compaction model fixture");
				await advised.setModel(remoteModel);
			}
			const ended: string[] = [];
			const notices: string[] = [];
			advised.subscribe(event => {
				if (event.type === "auto_compaction_end" && event.errorMessage) ended.push(event.errorMessage);
				if (event.type === "notice") notices.push(event.message);
			});
			await advised.prompt("First turn to compact.");
			let outcome: unknown;
			if (lane === "automatic") {
				// The turn's own request leaves before the clear; its post-turn threshold compaction is refused.
				clear.armed = true;
				await advised.prompt("A turn past the threshold.");
				await advised.waitForIdle();
			} else {
				await advised.prompt("A retained second turn.");
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.failing = true;
				outcome = await advised.compact().then(
					() => undefined,
					error => error,
				);
			}
			expect(repair.refused).toBe(1);
			expect(requests).toHaveLength(2);
			expect(wire).toHaveLength(0);
			if (lane === "automatic") {
				expect(ended).toEqual([expect.stringContaining(MEMORY_REFUSAL)]);
			} else {
				expect(outcome).toMatchObject({ name: "MemoryPublicationError" });
				expect(notices.filter(notice => notice.includes("trying the next preferred method"))).toEqual([]);
			}
			repair.failing = false;
			await advised.compact();
			const sent = [...requests.slice(2), ...wire];
			expect(sent.length).toBeGreaterThan(0);
			for (const request of sent) expect(request).not.toContain("CLEARED-COMPACTION-MEMORY");
		},
		30_000,
	);

	it.each([true, false])(
		"keeps automatic notification errors subordinate only to an accepted refusal (refused: %s)",
		async refused => {
			tempDir = TempDir.createSync("pi-memory-auto-notification-");
			const repair = failingRepair();
			let failing = false;
			const requests = captureMemoryRequests({
				respond: async () => (failing ? { throw: "ordinary handoff primary failure" } : undefined),
			});
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "AUTO-NOTIFICATION-MEMORY");
			let notify = true;
			const handlerFailure = new Error("automatic handler failed");
			const observerFailure = new Error("automatic error listener failed");
			const { session: advised } = await startAdvised("local", {
				inMemory: true,
				overrides: {
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
					"compaction.idleMethodOrder": ["handoff"],
					"compaction.handoffSaveToDisk": false,
				},
				extensions: [
					pi => {
						pi.on("auto_compaction_end", () => {
							if (notify) throw handlerFailure;
						});
					},
				],
			});
			advised.setAdvisorEnabled(false);
			const runner = advised.extensionRunner;
			if (!runner) throw new Error("Expected the real extension runner");
			const observed: string[] = [];
			const unsubscribe = runner.onError(event => {
				if (event.event !== "auto_compaction_end") return;
				observed.push(event.error);
				throw observerFailure;
			});
			const produced = recordProducedRefusals();
			const warnings = vi.spyOn(logger, "warn");
			try {
				await advised.prompt("First turn to compact.");
				await advised.prompt("A retained second turn.");
				if (refused) {
					await localBackend.clear(tempDir.path(), tempDir.path(), advised);
					repair.failing = true;
				} else {
					failing = true;
				}
				const outcome = await advised.runIdleCompaction().then(
					() => ({ rejected: false, reason: undefined }),
					reason => ({ rejected: true, reason }),
				);
				expect(observed).toEqual([handlerFailure.message]);
				expect(outcome.rejected).toBe(true);
				expect(produced).toHaveLength(refused ? 1 : 0);
				expect(outcome.reason).toBe(refused ? produced[0] : observerFailure);
				if (refused) {
					expect(requests).toHaveLength(2);
					expect(
						warnings.mock.calls.some(
							([, data]) => data !== undefined && Object.hasOwn(data, "error") && data.error === observerFailure,
						),
					).toBe(true);
				}
				expect(advised.isCompacting).toBe(false);
				notify = false;
				failing = false;
				repair.failing = false;
				await advised.prompt("Usable after automatic notification failure.");
				await advised.waitForIdle();
				expect(
					recordedUserMessages(
						advised.sessionManager.buildSessionContext().messages,
						"Usable after automatic notification failure.",
					),
				).toBe(1);
			} finally {
				unsubscribe();
			}
		},
	);

	it.each([
		{ label: "Error", failure: new Error("onError observer failed") },
		{ label: "string", failure: "onError observer failed" },
		{ label: "undefined", failure: undefined },
	])(
		"keeps the real manual refusal when onError throws $label, completes cleanup and accepts later input",
		async ({ failure }) => {
			tempDir = TempDir.createSync("pi-memory-manual-on-error-");
			const repair = failingRepair();
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "MANUAL-ON-ERROR-MEMORY");
			const { session: advised } = await startAdvised("local", {
				inMemory: true,
				overrides: {
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
					"compaction.methodOrder": ["handoff", "soft"],
				},
			});
			advised.setAdvisorEnabled(false);
			await advised.prompt("First turn to compact.");
			await advised.prompt("A retained second turn.");
			const produced = recordProducedRefusals();
			const warnings = vi.spyOn(logger, "warn");
			const reported: Error[] = [];
			const ends: { aborted: boolean; errorMessage?: string }[] = [];
			advised.subscribe(event => {
				if (event.type === "manual_compaction_end") ends.push(event);
			});
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			repair.failing = true;

			const outcome = await advised
				.compact(undefined, {
					mode: "handoff",
					onError: error => {
						reported.push(error);
						throw failure;
					},
				})
				.then(
					() => ({ rejected: false, reason: undefined }),
					reason => ({ rejected: true, reason }),
				);

			expect(produced).toHaveLength(1);
			expect(outcome.rejected).toBe(true);
			expect(outcome.reason).toBe(produced[0]);
			expect(reported).toEqual([produced[0]]);
			expect(
				warnings.mock.calls.some(
					([, data]) => data !== undefined && Object.hasOwn(data, "error") && data.error === failure,
				),
			).toBe(true);
			expect(ends).toMatchObject([{ aborted: false, errorMessage: produced[0].message }]);
			expect(repair.refused).toBe(1);
			expect(requests).toHaveLength(2);
			expect(advised.isCompacting).toBe(false);
			repair.failing = false;
			await advised.prompt("Usable after the refused manual callback.");
			await advised.waitForIdle();
			expect(requests).toHaveLength(3);
			expect(
				recordedUserMessages(
					advised.sessionManager.buildSessionContext().messages,
					"Usable after the refused manual callback.",
				),
			).toBe(1);
		},
	);

	it.each([
		{ label: "ordinary Error", failure: new Error("ordinary callback failure") },
		{ label: "unprintable callback value", failure: Object.create(null) as object },
	])("still propagates an $label thrown by manual onError without a refusal", async ({ failure }) => {
		tempDir = TempDir.createSync("pi-memory-manual-on-error-control-");
		let invalid = false;
		const requests = captureMemoryRequests({
			respond: async () => (invalid ? { content: ["Not a handoff document."] } : undefined),
		});
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			overrides: { "compaction.keepRecentTokens": 1, "compaction.autoContinue": false },
		});
		advised.setAdvisorEnabled(false);
		await advised.prompt("First turn to compact.");
		await advised.prompt("A retained second turn.");
		invalid = true;
		const reported: Error[] = [];
		const outcome = await advised
			.compact(undefined, {
				mode: "handoff",
				onError: error => {
					reported.push(error);
					throw failure;
				},
			})
			.then(
				() => ({ rejected: false, reason: undefined }),
				reason => ({ rejected: true, reason }),
			);
		expect(outcome.rejected).toBe(true);
		expect(outcome.reason).toBe(failure);
		expect(reported).toMatchObject([{ message: "Handoff generation produced an invalid document" }]);
		expect(advised.isCompacting).toBe(false);
		invalid = false;
		await advised.prompt("Usable after the ordinary callback failure.");
		await advised.waitForIdle();
		expect(requests).toHaveLength(4);
		expect(
			recordedUserMessages(
				advised.sessionManager.buildSessionContext().messages,
				"Usable after the ordinary callback failure.",
			),
		).toBe(1);
	});

	it.each(["valid handoff", "failed handoff then remote"] as const)(
		"does not let an optional-only summary refusal own a later %s after no reduction",
		async lane => {
			tempDir = TempDir.createSync("pi-memory-optional-summary-next-method-");
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "OPTIONAL-SUMMARY-MEMORY");
			let summarizing = false;
			let initialTurns = 0;
			let summaryRequests = 0;
			captureMemoryRequests({
				respond: async () => {
					if (!summarizing)
						return { content: [++initialTurns === 1 ? "old answer ".repeat(4_000) : "retained answer"] };
					// The soft summary's full primary is the first request the session's side transport sends, admitted
					// and sent. Clear before its response returns, so only the subsequent display-only request is
					// refused by the captured send fence.
					if (++summaryRequests === 1) {
						await localBackend.clear(tempDir.path(), tempDir.path(), advised);
						return { content: ["inflated summary ".repeat(20_000)] };
					}
					if (lane === "failed handoff then remote") return { throw: "handoff primary failed for itself" };
					return undefined;
				},
			});
			const { session: advised } = await startAdvised("local", {
				inMemory: true,
				overrides: {
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.keepRecentTokens": 1_000,
					"compaction.autoContinue": false,
					"compaction.handoffSaveToDisk": false,
					"compaction.methodOrder": ["soft", "handoff", "remote"],
					"compaction.idleMethodOrder": ["soft", "handoff", "remote"],
					"compaction.remoteEndpoint": "https://memory-compaction.invalid/summary",
					"retry.enabled": false,
					modelRoles: { smol: "anthropic/claude-haiku-4-5" },
				},
			});
			advised.setAdvisorEnabled(false);
			await advised.prompt("First turn to compact.");
			await advised.prompt("A retained second turn.");
			const requests: string[] = [];
			const remoteBudgets: number[] = [];
			const fetch = asGlobalFetch(async (input, init) => {
				requests.push(String(input));
				if (String(input) === "https://memory-compaction.invalid/summary") {
					const body = JSON.parse(requestBodyText(init) ?? "{}") as { maxTokens: number };
					remoteBudgets.push(body.maxTokens);
					return Response.json({ summary: "A compact remote summary." });
				}
				throw new Error(`Unexpected compaction provider: ${String(input)}`);
			});
			const compact = compactionModule.compact;
			// The remote summary endpoint is not reached through global fetch. Inject the existing fetch option into the
			// real engine so the remote primary, all admissions and its optional request still run.
			vi.spyOn(compactionModule, "compact").mockImplementation(
				(preparation, candidate, apiKey, instructions, signal, options) =>
					compact(preparation, candidate, apiKey, instructions, signal, { ...options, fetch }),
			);
			const produced = recordProducedRefusals();
			const ends: { action: string; errorMessage?: string; committed: boolean }[] = [];
			advised.subscribe(event => {
				if (event.type === "auto_compaction_end")
					ends.push({
						action: event.action,
						errorMessage: event.errorMessage,
						committed: event.result !== undefined,
					});
			});
			summarizing = true;
			await advised.runIdleCompaction();
			await advised.waitForIdle();

			expect(produced).toHaveLength(1);
			expect(ends[0]).toMatchObject({ action: "context-full", committed: false });
			expect(ends[0]?.errorMessage).toContain("would not reduce context");
			expect(ends.at(-1)).toMatchObject({
				action: lane === "valid handoff" ? "handoff" : "remote",
				committed: true,
			});
			expect(ends.some(event => event.errorMessage?.includes(MEMORY_REFUSAL))).toBe(false);
			if (lane === "failed handoff then remote") {
				expect(ends[1]?.errorMessage).toContain("handoff primary failed for itself");
				// The configured summary endpoint serves both the primary and its optional 512-token display summary.
				expect(requests.filter(url => url === "https://memory-compaction.invalid/summary")).toHaveLength(2);
				expect(remoteBudgets[0]).toBeGreaterThan(512);
				expect(remoteBudgets[1]).toBe(512);
			} else {
				// The soft primary and the handoff reached the side transport; the refused display-only request did not.
				expect(summaryRequests).toBe(2);
				expect(requests).toHaveLength(0);
			}
			expect(advised.sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
		},
		30_000,
	);

	// Failure mode: the compaction is cancelled after memory recorded its refusal, and its outward result reads the
	// cancellation from the signal's final state: the refused compaction is reported as aborted. A cancellation before
	// the refusal still reports aborted.
	it.each<{ lane: "automatic" | "manual"; order: string; first: "refusal" | "cancellation"; refusal?: unknown }>(
		(["automatic", "manual"] as const).flatMap(lane => [
			{
				lane,
				order: "refused with an Error, then cancelled",
				first: "refusal" as const,
				refusal: new RangeError("x"),
			},
			{ lane, order: "refused with a string, then cancelled", first: "refusal" as const, refusal: "memory changed" },
			{ lane, order: "refused with undefined, then cancelled", first: "refusal" as const, refusal: undefined },
			{ lane, order: "cancelled, then failing its repair", first: "cancellation" as const },
		]),
	)(
		"reports a $lane compaction $order by the event that came first, trying nothing else",
		async ({ lane, first, refusal }) => {
			tempDir = TempDir.createSync("pi-memory-compaction-refusal-order-");
			const live: { session?: AgentSession } = {};
			const repair = failingRepair(undefined, () => {
				// The compaction is cancelled before its memory check can refuse it.
				if (first === "cancellation") live.session?.abortCompaction();
			});
			if (first === "refusal") {
				vi.spyOn(publication, "refuseMemoryRequest").mockImplementation(onRefusal => {
					onRefusal?.(refusal);
					// The compaction is cancelled once its refusal is recorded, before its owner reads it.
					live.session?.abortCompaction();
					return refusal as publication.MemoryPublicationError;
				});
			}
			const clear = clearOnFirstSend(live, repair, () => ({
				content: ["Answer past the compaction threshold."],
				usage: { input: 25_000 },
			}));
			const requests = captureMemoryRequests({ respond: clear.respond });
			const wire: string[] = [];
			vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(async (_input, init) => {
					wire.push(requestBodyText(init) ?? "");
					return Response.json({ summary: "Remote summary." });
				}),
			);
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-COMPACTION-ORDER-MEMORY");
			const { session: advised } = await startAdvised("local", {
				inMemory: true,
				overrides: {
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.thresholdTokens": 20_000,
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
					...(lane === "automatic"
						? { "compaction.methodOrder": ["soft", "handoff"] }
						: {
								"compaction.methodOrder": ["remote", "soft"],
								"compaction.remoteEndpoint": "https://memory-compaction.invalid/summary",
							}),
				},
			});
			live.session = advised;
			advised.setAdvisorEnabled(false);
			if (lane === "manual") {
				const remoteModel = getBundledModel("anthropic", "claude-haiku-4-5");
				if (!remoteModel) throw new Error("Expected the remote compaction model fixture");
				await advised.setModel(remoteModel);
			}
			const ends: { type: string; aborted: boolean }[] = [];
			const notices: string[] = [];
			advised.subscribe(event => {
				if (event.type === "auto_compaction_end" || event.type === "manual_compaction_end") {
					ends.push({ type: event.type, aborted: event.aborted });
				}
				if (event.type === "notice") notices.push(event.message);
			});
			await advised.prompt("First turn to compact.");
			if (lane === "automatic") {
				clear.armed = true;
				await advised.prompt("A turn past the threshold.");
				await advised.waitForIdle();
			} else {
				await advised.prompt("A retained second turn.");
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.failing = true;
				await advised.compact().catch(() => undefined);
			}

			const endType = lane === "automatic" ? "auto_compaction_end" : "manual_compaction_end";
			expect(ends.filter(end => end.type === endType)).toEqual([
				{ type: endType, aborted: first === "cancellation" },
			]);
			expect(repair.refused).toBe(1);
			expect(requests).toHaveLength(2);
			expect(wire).toHaveLength(0);
			expect(notices.filter(notice => notice.includes("trying the next preferred method"))).toEqual([]);
		},
		30_000,
	);

	// Failure mode: memory records the handoff's refusal, then the compaction is cancelled before the handoff resumes;
	// the handoff reads the cancellation first and throws it in place of the refusal, so the refused compaction is
	// reported as aborted and its original value is lost. A cancellation before the refusal still reports aborted, and
	// a handoff that fails on its own keeps its ordinary outcome.
	it.each<{
		lane: "automatic" | "manual";
		order: string;
		first: "refusal" | "cancellation" | "failure";
		refusal?: unknown;
	}>(
		(["automatic", "manual"] as const).flatMap(lane => [
			{
				lane,
				order: "refused with an Error, then cancelled",
				first: "refusal" as const,
				refusal: new RangeError("memory changed during the handoff"),
			},
			{
				lane,
				order: "refused with a string, then cancelled",
				first: "refusal" as const,
				refusal: "memory changed during the handoff",
			},
			{ lane, order: "refused with undefined, then cancelled", first: "refusal" as const, refusal: undefined },
			{ lane, order: "cancelled, then failing its repair", first: "cancellation" as const },
			{ lane, order: "producing an invalid document", first: "failure" as const },
		]),
	)(
		"reports a $lane handoff $order by the event that came first",
		async ({ lane, first, refusal }) => {
			tempDir = TempDir.createSync("pi-memory-handoff-refusal-order-");
			const live: { session?: AgentSession } = {};
			const repair = failingRepair(undefined, () => {
				// The compaction is cancelled before the handoff's memory check can refuse it.
				if (first === "cancellation") live.session?.abortCompaction();
			});
			if (first === "refusal") {
				vi.spyOn(publication, "refuseMemoryRequest").mockImplementation(onRefusal => {
					onRefusal?.(refusal);
					// The compaction is cancelled once memory recorded the refusal, before the handoff resumes.
					live.session?.abortCompaction();
					return refusal as publication.MemoryPublicationError;
				});
			}
			let triggerOnSend = false;
			let invalidHandoff = false;
			/** Leaves memory stale with its repair failing, or, for the failure row, the handoff's answer invalid. */
			const prepareHandoff = async (advised: AgentSession) => {
				if (first === "failure") {
					invalidHandoff = true;
					return;
				}
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.failing = true;
			};
			const requests = captureMemoryRequests({
				respond: async () => {
					if (invalidHandoff) return { content: ["Not a handoff document."] };
					const advised = live.session;
					if (!triggerOnSend || !advised) return undefined;
					triggerOnSend = false;
					await prepareHandoff(advised);
					return { content: ["Answer past the compaction threshold."], usage: { input: 25_000 } };
				},
			});
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-HANDOFF-ORDER-MEMORY");
			// The handoff is the first method each lane selects.
			const { session: advised } = await startAdvised("local", {
				inMemory: true,
				overrides: {
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.thresholdTokens": 20_000,
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
					"compaction.handoffSaveToDisk": false,
					"compaction.methodOrder": ["handoff", "soft"],
				},
			});
			live.session = advised;
			advised.setAdvisorEnabled(false);
			const ends: { type: string; aborted: boolean; errorMessage?: string }[] = [];
			const notices: string[] = [];
			advised.subscribe(event => {
				if (event.type === "auto_compaction_end" || event.type === "manual_compaction_end") {
					ends.push({ type: event.type, aborted: event.aborted, errorMessage: event.errorMessage });
				}
				if (event.type === "notice") notices.push(event.message);
			});
			await advised.prompt("First turn to compact.");
			let outcome: { rejected: boolean; reason?: unknown } | undefined;
			if (lane === "automatic") {
				// The turn past the threshold starts the automatic handoff once it ends.
				triggerOnSend = true;
				await advised.prompt("A turn past the threshold.");
				await advised.waitForIdle();
			} else {
				await advised.prompt("A retained second turn.");
				await prepareHandoff(advised);
				outcome = await advised.compact(undefined, { mode: "handoff" }).then(
					() => ({ rejected: false }),
					reason => ({ rejected: true, reason }),
				);
			}

			const endType = lane === "automatic" ? "auto_compaction_end" : "manual_compaction_end";
			const laneEnds = ends.filter(end => end.type === endType);
			if (first === "refusal") {
				if (lane === "manual") {
					expect(outcome?.rejected).toBe(true);
					expect(outcome?.reason).toBe(refusal);
				}
				const errorMessage =
					lane === "automatic"
						? `Auto-compaction failed: ${
								refusal instanceof Error
									? refusal.message
									: refusal === undefined
										? "compaction failed"
										: String(refusal)
							}`
						: refusal instanceof Error
							? refusal.message
							: refusal === undefined
								? "Compaction failed"
								: String(refusal);
				expect(laneEnds).toEqual([{ type: endType, aborted: false, errorMessage }]);
			} else if (first === "cancellation") {
				if (lane === "manual") {
					expect(outcome?.rejected).toBe(true);
					expect(outcome?.reason).toBeInstanceOf(CompactionCancelledError);
				}
				expect(laneEnds).toMatchObject([{ type: endType, aborted: true }]);
			} else if (lane === "manual") {
				expect(outcome).toMatchObject({
					rejected: true,
					reason: { message: "Handoff generation produced an invalid document" },
				});
				expect(laneEnds).toEqual([
					{ type: endType, aborted: false, errorMessage: "Handoff generation produced an invalid document" },
				]);
			} else {
				// A handoff that failed on its own advances to the next method, which ends on its own (the fixture's
				// summary model has no credentials), still not as a cancellation.
				expect(laneEnds).toMatchObject([
					{
						type: endType,
						aborted: false,
						errorMessage: "Auto-handoff returned no document; trying the next preferred compaction method.",
					},
					{ type: endType, aborted: false },
				]);
			}
			if (first !== "failure") {
				expect(repair.refused).toBe(1);
				// No handoff request, and no fallback method's either: only the two turns were sent.
				expect(requests).toHaveLength(2);
				expect(notices.filter(notice => notice.includes("trying the next preferred"))).toEqual([]);
			}
		},
		30_000,
	);

	// Failure mode: a refused remote speculation is recorded as the remote method failing, so the next cycle speculates
	// with a later method although only memory, not the remote method, refused the request.
	it("keeps the remote method for the next speculation after memory refused one", async () => {
		tempDir = TempDir.createSync("pi-memory-speculation-remote-kept-");
		const live: { session?: AgentSession } = {};
		const repair = failingRepair();
		let clearOnSend = false;
		let nearThreshold = false;
		captureMemoryRequests({
			respond: async () => {
				const advised = live.session;
				if (clearOnSend && advised) {
					clearOnSend = false;
					await localBackend.clear(tempDir.path(), tempDir.path(), advised);
					repair.failing = true;
				}
				if (!nearThreshold) return undefined;
				nearThreshold = false;
				return { content: ["Answer near the compaction threshold."], usage: { input: 15_000 } };
			},
		});
		const wire: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (_input, init) => {
				wire.push(requestBodyText(init) ?? "");
				return Response.json({ summary: "Remote speculative summary." });
			}),
		);
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-REMOTE-SPECULATION-MEMORY");
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			overrides: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": true,
				"compaction.methodOrder": ["remote", "soft"],
				"compaction.remoteEndpoint": "https://memory-compaction.invalid/summary",
				"compaction.thresholdTokens": 20_000,
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
			},
		});
		live.session = advised;
		advised.setAdvisorEnabled(false);
		const remoteModel = getBundledModel("anthropic", "claude-haiku-4-5");
		if (!remoteModel) throw new Error("Expected the remote compaction model fixture");
		await advised.setModel(remoteModel);
		await advised.prompt("First turn.");
		clearOnSend = true;
		nearThreshold = true;
		await advised.prompt("Second turn nears the threshold.");
		await waitForSpeculation(
			advised,
			() => repair.refused > 0 && advised.compactionSpeculation !== "running",
			"Timed out waiting for the refused speculation to settle",
		);
		expect(wire).toHaveLength(0);
		repair.failing = false;
		nearThreshold = true;
		await advised.prompt("Third turn nears the threshold again.");
		await waitForSpeculation(
			advised,
			() => advised.compactionSpeculation === "armed",
			"Timed out waiting for the next speculation to arm",
		);
		// Only the remote method sends to the endpoint; a later method speculates through the model alone.
		expect(wire.length).toBeGreaterThan(0);
		for (const body of wire) expect(body).not.toContain("CLEARED-REMOTE-SPECULATION-MEMORY");
	}, 30_000);

	// Failure mode: memory cleared while a remote compaction builds its live context makes the build fail, and the
	// compaction falls back to another protocol, asking for a repair again, instead of ending on the refusal its send
	// would raise.
	it("ends a remote compaction whose context build a clear made stale on the refusal, trying no other protocol", async () => {
		tempDir = TempDir.createSync("pi-memory-compaction-build-");
		authStorage.keys.setRuntime("openai", "test-key");
		const repair = failingRepair();
		captureMemoryRequests();
		const wire: string[] = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (_input, init) => {
				wire.push(requestBodyText(init) ?? "");
				return Response.json({ output: [{ type: "compaction", encrypted_content: "enc-memory-compaction" }] });
			}),
		);
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "CLEARED-BUILD-MEMORY");
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			overrides: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.methodOrder": ["remote"],
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
			},
		});
		advised.setAdvisorEnabled(false);
		const remoteModel = getBundledModel("openai", "gpt-5.5");
		if (!remoteModel) throw new Error("Expected the OpenAI remote compaction model fixture");
		await advised.setModel(remoteModel);
		await advised.prompt("First turn to compact.");
		await advised.prompt("A retained second turn.");
		// The compaction's memory admission already passed; the clear lands while its live context is built.
		const convert = advised.convertMessagesToLlm.bind(advised);
		let clearOnBuild = true;
		vi.spyOn(advised, "convertMessagesToLlm").mockImplementation(async (...args) => {
			if (clearOnBuild) {
				clearOnBuild = false;
				await localBackend.clear(tempDir.path(), tempDir.path(), advised);
				repair.failing = true;
			}
			return convert(...args);
		});
		const outcome = await advised.compact().then(
			() => undefined,
			error => error,
		);
		expect(clearOnBuild).toBe(false);
		expect(wire).toHaveLength(0);
		expect(repair.refused).toBe(0);
		expect(outcome).toMatchObject({ name: "MemoryPublicationError" });
		repair.failing = false;
		await advised.compact();
		expect(wire).toHaveLength(1);
		expect(wire[0]).not.toContain("CLEARED-BUILD-MEMORY");
	}, 30_000);

	it("refuses a repair render invalidated by another clear and recovers on the next send", async () => {
		tempDir = TempDir.createSync("pi-memory-clear-during-repair-");
		const requests = captureMemoryRequests();
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		await Bun.write(summaryFile(), "PRE-CLEAR-SNAPSHOT");
		const { session: advised } = await startAdvised("local", { inMemory: true });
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
		const blocked = await advised
			.runEphemeralTurn({ promptText: "A racing repair.", tools: false })
			.catch(error => error);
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

describe("a host prompt builder that stamps no memory read", () => {
	const harness = useSessionHarness();

	// Failure mode: only a build carrying a stamp can make memory current, so after a clear every send of a session
	// whose host builder returns none is refused for good.
	it("republishes after a memory clear and sends the next request", async () => {
		tempDir = TempDir.createSync("pi-memory-unstamped-builder-");
		const { session: hosted, mock } = harness.create({
			rebuildSystemPrompt: async () => ({ systemPrompt: ["Host prompt without memory stamps."] }),
		});
		await localBackend.clear(tempDir.path(), tempDir.path(), hosted);
		await hosted.prompt("After the clear.");
		expect(mock.calls).toHaveLength(1);
		expect(hosted.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});
});

describe("compaction refusal settlement and display", () => {
	/** Configure the supported host while retaining the real session's lifecycle, persistence and transports. */
	function configureMaintenance(
		configure: (host: maintenanceModule.SessionMaintenanceHost) => maintenanceModule.SessionMaintenanceHost,
	) {
		const RealMaintenance = maintenanceModule.SessionMaintenance;
		const captured: { maintenance?: maintenanceModule.SessionMaintenance } = {};
		vi.spyOn(maintenanceModule, "SessionMaintenance").mockImplementation(function (
			host: maintenanceModule.SessionMaintenanceHost,
		) {
			const maintenance = new RealMaintenance(configure(host));
			captured.maintenance = maintenance;
			return maintenance;
		} as never);
		return captured;
	}

	type FailureStage = "abort before commit" | "commit" | "onComplete" | "onError" | "notification";

	async function postPrimaryFailure(
		lane: "manual" | "automatic",
		stage: FailureStage,
		primaryRefused: boolean,
		recursive = false,
	) {
		tempDir = TempDir.createSync("pi-memory-primary-settlement-");
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		let turns = 0;
		captureMemoryRequests({
			respond: async () => ({ content: [++turns === 1 ? "old answer ".repeat(4_000) : "retained answer"] }),
		});
		let active = false;
		let primarySends = 0;
		const refusal = new Error(primaryRefused ? "primary admission refused" : "optional display refused");
		const failure = new Error(`${stage} failed after the primary`);
		const callbackFailure = new Error("onError callback failed after the primary");
		const observerFailure = new Error("notification observer failed after the primary");
		const recorded: unknown[] = [];
		const wire: string[] = [];
		const fetch = asGlobalFetch(async (input, init) => {
			wire.push(String(input));
			if (String(input) === "https://settlement.invalid/summary") {
				if (lane === "manual") throw new Error("outer remote method failed");
				const body = JSON.parse(requestBodyText(init) ?? "{}") as { maxTokens: number };
				return Response.json({
					summary: body.maxTokens === 512 ? "Remote display." : "inflated summary ".repeat(20_000),
				});
			}
			primarySends++;
			return anthropicAnswer("A compact primary summary.");
		});
		configureMaintenance(host => ({
			...host,
			prepareMemoryRequest: async (signal, onRefusal) => {
				const ready = await host.prepareMemoryRequest(signal, onRefusal);
				return () => {
					ready();
					if (!active || (!primaryRefused && (primarySends === 0 || recorded.length > 0))) return;
					recorded.push(refusal);
					onRefusal?.(refusal);
					throw refusal;
				};
			},
			sideStreamFn: (model, context, options) =>
				active ? streamSimple(model, context, { ...options, fetch }) : host.sideStreamFn(model, context, options),
		}));
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			overrides: {
				"compaction.enabled": true,
				"compaction.asyncEnabled": false,
				"compaction.keepRecentTokens": 1_000,
				"compaction.autoContinue": false,
				"compaction.methodOrder": recursive ? ["remote", "soft"] : ["soft"],
				"compaction.idleMethodOrder": recursive ? ["remote", "soft"] : ["soft"],
				"compaction.remoteEndpoint": recursive ? "https://settlement.invalid/summary" : undefined,
				"retry.enabled": false,
			},
			extensions:
				stage === "notification"
					? [
							pi => {
								pi.on("auto_compaction_end", event => {
									if (active && event.action !== "remote") throw failure;
								});
							},
						]
					: [],
		});
		advised.setAdvisorEnabled(false);
		await advised.prompt("First turn to compact.");
		await advised.prompt("A retained second turn.");
		const ends: { aborted: boolean; errorMessage?: string }[] = [];
		advised.subscribe(event => {
			if (
				(lane === "manual" && event.type === "manual_compaction_end") ||
				(lane === "automatic" && event.type === "auto_compaction_end")
			)
				ends.push(event);
		});
		const runner = advised.extensionRunner;
		const unsubscribe = runner?.onError(event => {
			if (event.event === "auto_compaction_end") throw observerFailure;
		});
		const compact = compactionModule.compact;
		vi.spyOn(compactionModule, "compact").mockImplementation(
			async (preparation, model, apiKey, instructions, signal, options) => {
				const result = await compact(preparation, model, apiKey, instructions, signal, { ...options, fetch });
				if (active && stage === "abort before commit") advised.abortCompaction();
				return result;
			},
		);
		const commit =
			stage === "commit" || stage === "onError"
				? vi.spyOn(advised.sessionManager, "appendCompaction").mockImplementation(() => {
						throw failure;
					})
				: undefined;
		const reported: Error[] = [];
		active = true;
		try {
			const operation =
				lane === "manual"
					? advised.compact(undefined, {
							onComplete: () => {
								if (stage === "onComplete") throw failure;
							},
							onError: error => {
								reported.push(error);
								if (stage === "onError") throw callbackFailure;
							},
						})
					: advised.runIdleCompaction();
			const outcome = await operation.then(
				() => ({ rejected: false, reason: undefined }),
				reason => ({ rejected: true, reason }),
			);
			expect(recorded).toEqual([refusal]);
			expect(primarySends).toBe(primaryRefused ? 0 : 1);
			expect(wire.includes("https://settlement.invalid/summary")).toBe(recursive && !primaryRefused);
			if (primaryRefused) {
				if (lane === "manual" || (stage === "notification" && !recursive)) {
					expect(outcome.rejected).toBe(true);
					expect(outcome.reason).toBe(refusal);
				}
				expect(ends.at(-1)).toMatchObject({
					aborted: false,
					errorMessage: expect.stringContaining(refusal.message),
				});
				if (commit) expect(commit).not.toHaveBeenCalled();
			} else {
				expect(ends.some(end => end.errorMessage?.includes(refusal.message))).toBe(false);
				if (lane === "manual") {
					expect(outcome.rejected).toBe(true);
					if (stage === "abort before commit") {
						expect(outcome.reason).toBeInstanceOf(CompactionCancelledError);
						expect(ends.at(-1)?.aborted).toBe(true);
					} else {
						expect(outcome.reason).toBe(stage === "onError" ? callbackFailure : failure);
						expect(reported).toEqual([failure]);
					}
				} else if (stage === "commit") {
					expect(ends.at(-1)?.errorMessage).toContain(failure.message);
				} else {
					if (!recursive) expect(outcome.rejected).toBe(true);
					if (outcome.rejected) expect(outcome.reason).toBe(observerFailure);
				}
			}
			expect(advised.isCompacting).toBe(false);
			active = false;
			commit?.mockRestore();
			await advised.prompt("Usable after settlement.");
			await advised.waitForIdle();
			expect(
				recordedUserMessages(advised.sessionManager.buildSessionContext().messages, "Usable after settlement."),
			).toBe(1);
		} finally {
			unsubscribe?.();
		}
	}

	for (const stage of ["abort before commit", "commit", "onComplete", "onError"] as const) {
		it.each([false, true])(
			`manual ${stage} is owned by the primary outcome, not an optional refusal (primary refused: %s)`,
			primaryRefused => postPrimaryFailure("manual", stage, primaryRefused),
		);
	}
	for (const stage of ["commit", "notification"] as const) {
		it.each([false, true])(
			`automatic ${stage} is owned by the primary outcome, not an optional refusal (primary refused: %s)`,
			primaryRefused => postPrimaryFailure("automatic", stage, primaryRefused),
		);
	}
	for (const lane of ["manual", "automatic"] as const) {
		it.each([false, true])(
			`${lane} recursive frames retire an inner optional refusal together (primary refused: %s)`,
			primaryRefused =>
				postPrimaryFailure(lane, lane === "manual" ? "abort before commit" : "notification", primaryRefused, true),
		);
	}

	const values = [
		["Error", new Error("custom host refused"), "custom host refused"],
		["string", "custom host refused", "custom host refused"],
		["undefined", undefined, "undefined"],
		["null-prototype", Object.create(null) as object, "compaction failed"],
		[
			"throwing-toString",
			{
				toString(): string {
					throw new Error("refusal conversion failed");
				},
			},
			"compaction failed",
		],
	] as const;

	for (const lane of ["manual", "automatic", "speculative"] as const) {
		it.each(values)(
			`${lane} displays a custom host's %s refusal without replacing it`,
			async (_label, refusal, text) => {
				tempDir = TempDir.createSync("pi-memory-refusal-display-");
				vi.spyOn(localBackend, "start").mockImplementation(() => {});
				captureMemoryRequests();
				let active = false;
				const captured = configureMaintenance(host => ({
					...host,
					prepareMemoryRequest: async (signal, onRefusal) => {
						if (!active) return host.prepareMemoryRequest(signal, onRefusal);
						onRefusal?.(refusal);
						throw refusal;
					},
				}));
				const notificationFailure = new Error("display notification failed");
				const { session: advised } = await startAdvised("local", {
					inMemory: true,
					overrides: {
						"compaction.enabled": true,
						"compaction.asyncEnabled": lane === "speculative",
						"compaction.thresholdTokens": 20_000,
						"compaction.keepRecentTokens": 1,
						"compaction.autoContinue": false,
						"compaction.methodOrder": ["soft"],
						"compaction.idleMethodOrder": ["soft"],
						"retry.enabled": false,
					},
					extensions:
						lane === "automatic"
							? [
									pi => {
										pi.on("auto_compaction_end", () => {
											throw notificationFailure;
										});
									},
								]
							: [],
				});
				advised.setAdvisorEnabled(false);
				await advised.prompt("First turn.");
				await advised.prompt("A retained second turn.");
				const ends: { errorMessage?: string; aborted: boolean }[] = [];
				advised.subscribe(event => {
					if (event.type === "manual_compaction_end" || event.type === "auto_compaction_end") ends.push(event);
				});
				const unsubscribe = advised.extensionRunner?.onError(() => {
					throw notificationFailure;
				});
				const reported: Error[] = [];
				const logs = vi.spyOn(logger, "debug");
				active = true;
				try {
					if (lane === "speculative") {
						const maintenance = captured.maintenance;
						if (!maintenance) throw new Error("Expected the real session maintenance");
						if (model.contextWindow === null) throw new Error("Expected the model context window");
						maintenance.maybeStartSpeculativeCompaction(19_000, model.contextWindow);
						const completion = maintenance.speculationCompletion();
						expect(completion, "Expected speculative compaction to start").toBeDefined();
						const outcome = await completion?.then(
							() => ({ rejected: false }),
							() => ({ rejected: true }),
						);
						expect(outcome).toEqual({ rejected: false });
						expect(advised.compactionSpeculation).not.toBe("running");
						expect(logs.mock.calls).toContainEqual([
							"Speculative compaction failed",
							{ method: "soft", error: text },
						]);
					} else {
						const operation =
							lane === "manual"
								? advised.compact(undefined, {
										onError: error => {
											reported.push(error);
										},
									})
								: advised.runIdleCompaction();
						const outcome = await operation.then(
							() => ({ rejected: false, reason: undefined }),
							reason => ({ rejected: true, reason }),
						);
						expect(outcome.rejected).toBe(true);
						expect(outcome.reason).toBe(refusal);
						if (lane === "manual") expect(reported.map(error => error.message)).toEqual([text]);
						const display =
							refusal === undefined ? (lane === "manual" ? "Compaction failed" : "compaction failed") : text;
						expect(ends.at(-1)).toMatchObject({
							aborted: false,
							errorMessage: lane === "manual" ? display : `Auto-compaction failed: ${display}`,
						});
					}
					expect(advised.isCompacting).toBe(false);
					active = false;
					await advised.prompt("Usable after refusal display.");
					await advised.waitForIdle();
					expect(recordedUserMessages(advised.messages, "Usable after refusal display.")).toBe(1);
				} finally {
					unsubscribe?.();
				}
			},
		);
	}

	it("keeps the base automatic message for a genuine non-Error failure", async () => {
		tempDir = TempDir.createSync("pi-memory-ordinary-auto-display-");
		vi.spyOn(localBackend, "start").mockImplementation(() => {});
		captureMemoryRequests();
		let failing = false;
		configureMaintenance(host => ({
			...host,
			prepareMemoryRequest: async (signal, onRefusal) => {
				if (failing) throw "ordinary non-Error failure";
				return host.prepareMemoryRequest(signal, onRefusal);
			},
		}));
		const { session: advised } = await startAdvised("local", {
			inMemory: true,
			overrides: {
				"compaction.keepRecentTokens": 1,
				"compaction.autoContinue": false,
				"compaction.idleMethodOrder": ["soft"],
				"retry.enabled": false,
			},
		});
		advised.setAdvisorEnabled(false);
		await advised.prompt("First turn.");
		await advised.prompt("A retained second turn.");
		const errors: string[] = [];
		advised.subscribe(event => {
			if (event.type === "auto_compaction_end" && event.errorMessage) errors.push(event.errorMessage);
		});
		failing = true;
		await advised.runIdleCompaction();
		expect(errors).toEqual(["Auto-compaction failed: compaction failed"]);
		expect(advised.isCompacting).toBe(false);
	});

	it.each(refusalDisplayRows())(
		"keeps a memory-refused manual compaction's refusal, later subscriber and cleanup when a %s subscriber throws",
		async (_label, failure) => {
			tempDir = TempDir.createSync("pi-memory-manual-subscriber-");
			const repair = failingRepair();
			const requests = captureMemoryRequests();
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			await Bun.write(summaryFile(), "CLEARED-MANUAL-SUBSCRIBER-MEMORY");
			const { session: advised } = await startAdvised("local", {
				inMemory: true,
				overrides: {
					"compaction.enabled": true,
					"compaction.asyncEnabled": false,
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
					"compaction.methodOrder": ["soft"],
					"retry.enabled": false,
				},
			});
			advised.setAdvisorEnabled(false);
			await advised.prompt("First turn to compact.");
			await advised.prompt("A retained second turn.");
			await localBackend.clear(tempDir.path(), tempDir.path(), advised);
			repair.failing = true;
			const produced = recordProducedRefusals();
			const laterEnds: Array<{ aborted: boolean; errorMessage?: string }> = [];
			const first = advised.subscribe(event => {
				if (event.type === "manual_compaction_end") throw failure;
			});
			const second = advised.subscribe(event => {
				if (event.type === "manual_compaction_end") laterEnds.push(event);
			});
			try {
				const outcome = await advised.compact().then(
					() => ({ rejected: false, reason: undefined as unknown }),
					reason => ({ rejected: true, reason }),
				);
				expect(produced).toHaveLength(1);
				expect({
					originalRefusal: outcome.rejected && outcome.reason === produced[0],
					laterEndCount: laterEnds.length,
					isCompacting: advised.isCompacting,
				}).toEqual({
					originalRefusal: true,
					laterEndCount: 1,
					isCompacting: false,
				});
				expect(laterEnds[0]).toMatchObject({
					aborted: false,
					errorMessage: expect.stringContaining(MEMORY_REFUSAL),
				});
				expect(requests).toHaveLength(2);
				repair.failing = false;
				await advised.prompt("Usable after refused compaction subscriber failure.");
				await advised.waitForIdle();
				expect(recordedUserMessages(advised.messages, "Usable after refused compaction subscriber failure.")).toBe(
					1,
				);
			} finally {
				first();
				second();
				repair.failing = false;
			}
		},
	);

	it.each(refusalDisplayRows())(
		"notifies later speculation listeners when a %s listener throws",
		async (_label, failure) => {
			tempDir = TempDir.createSync("pi-memory-speculation-listener-");
			vi.spyOn(localBackend, "start").mockImplementation(() => {});
			captureMemoryRequests();
			const speculationStarted = testHold();
			const captured = configureMaintenance(host => ({
				...host,
				sideStreamFn: async (requestModel, context, options) => {
					await speculationStarted.wait();
					return host.sideStreamFn(requestModel, context, options);
				},
			}));
			const { session: advised } = await startAdvised("local", {
				inMemory: true,
				overrides: {
					"compaction.enabled": true,
					"compaction.asyncEnabled": true,
					"compaction.thresholdTokens": 20_000,
					"compaction.keepRecentTokens": 1,
					"compaction.autoContinue": false,
					"compaction.methodOrder": ["soft"],
					"retry.enabled": false,
				},
			});
			advised.setAdvisorEnabled(false);
			await advised.prompt("First turn.");
			await advised.prompt("Second turn.");
			const maintenance = captured.maintenance;
			if (!maintenance) throw new Error("Expected the real session maintenance");
			if (model.contextWindow === null) throw new Error("Expected the model context window");
			const laterStates: string[] = [];
			const first = advised.subscribeSpeculationState(() => {
				throw failure;
			});
			const second = advised.subscribeSpeculationState(() => {
				laterStates.push(advised.compactionSpeculation);
			});
			let threw = false;
			try {
				try {
					maintenance.maybeStartSpeculativeCompaction(19_000, model.contextWindow);
				} catch {
					threw = true;
				}
				expect(laterStates).toEqual(["running"]);
				expect(threw).toBe(false);
				expect(advised.compactionSpeculation).toBe("running");
				try {
					advised.abortCompaction();
				} catch {
					threw = true;
				}
				expect(laterStates).toEqual(["running", "idle"]);
				expect(threw).toBe(false);
				expect(advised.compactionSpeculation).toBe("idle");
			} finally {
				first();
				second();
				speculationStarted.release();
				advised.abortCompaction();
			}
		},
	);
});
