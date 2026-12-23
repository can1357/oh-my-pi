/**
 * Startup consolidation can write a new memory summary after a session's first prompt build. The session takes it
 * only while no request has bound the prompt (no reply, no captured head, no prompt in flight); otherwise the summary,
 * its `memory-snapshot` record and the advisors' copy all wait for the next session. Each case drives the real
 * startup of a real SDK session and forces one interleaving with the first request through explicit signals.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { hindsightBackend } from "@oh-my-pi/pi-coding-agent/hindsight/backend";
import { HindsightApi } from "@oh-my-pi/pi-coding-agent/hindsight/client";
import { buildMemoryToolDeveloperInstructions, getMemoryRoot } from "@oh-my-pi/pi-coding-agent/memories";
import { localBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/local-backend";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import type { MemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/types";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionAdvisors } from "@oh-my-pi/pi-coding-agent/session/session-advisors";
import { COMMITTED_HEAD_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { LEAN_STARTUP } from "./helpers/sdk-lean-session";

const SUMMARY = "STARTUP-ADOPTION-SUMMARY guidance";
const OVERRIDE = "STARTUP-ADOPTION-TURN-OVERRIDE";
const MENTAL_MODEL = "STARTUP-ADOPTION-MENTAL-MODEL prefers short answers";
const SCHEMA_SOURCE_DOWN = "Schema source is unavailable";
const model = getBundledModel("anthropic", "claude-sonnet-4-5");

const realStreamFactory = settingsStream.createSettingsAwareStreamFn;
const realStart = localBackend.start;
const realPropose = AgentSession.prototype.proposeHeadRefresh;
const realMutation = AgentSession.prototype.runToolRegistryMutation;
const realNoteHeadInFlight = SessionTools.prototype.noteHeadInFlight;
const realToolsPropose = SessionTools.prototype.proposeHeadRefresh;
const realSetAdvisorMemory = SessionAdvisors.prototype.setMemoryPrompt;

afterEach(() => {
	vi.restoreAllMocks();
});

interface FixtureOptions {
	settings?: Record<string, unknown>;
	systemPrompt?: string[];
	extensions?: ExtensionFactory[];
	reply?: MockResponse;
	/** A session file to resume instead of starting a new session. */
	resume?: string;
}

interface Fixture {
	agentDir: string;
	cwd: string;
	manager: SessionManager;
	session: AgentSession;
	/** Each primary request's system prompt, as sent. */
	prompts: string[];
	/** Every memory block handed to the advisors. */
	advisorMemory: (string | undefined)[];
	/** Awaited by the request at `index` after it was sent, before its reply. */
	beforeReply?: (index: number) => Promise<void>;
	/** Runs the local memory startup the SDK asked for, with the SDK's options. */
	startStartup(): void;
	/** Resolves once that startup ended. */
	startupEnded: Promise<void>;
	dispose(): Promise<void>;
}

async function fixture(dir: TempDir, options: FixtureOptions = {}): Promise<Fixture> {
	const agentDir = dir.join("agent");
	const cwd = dir.join("project");
	await fs.mkdir(cwd, { recursive: true });
	const sessionDir = dir.join("sessions");
	const manager = options.resume
		? await SessionManager.open(options.resume, sessionDir)
		: SessionManager.create(cwd, sessionDir);
	await manager.ensureOnDisk();
	const settings = Settings.isolated({
		"memory.backend": "local",
		"compaction.enabled": false,
		"marketplace.autoUpdate": "off",
		"task.enableLsp": false,
		"autolearn.enabled": false,
		...options.settings,
	});
	const auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "test-key");
	const prompts: string[] = [];
	const advisorMemory: (string | undefined)[] = [];
	// Replies name the session's model, as a provider's do: the session reads its prompt cache's warmth from them.
	const mock = createMockModel({
		id: model.id,
		provider: model.provider,
		handler: options.reply ?? { content: [{ type: "text", text: "ok" }] },
	});
	const hooks: { beforeReply?: (index: number) => Promise<void> } = {};
	vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network is disabled in this test"));
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((streamSettings, _base, slow) =>
		realStreamFactory(
			streamSettings,
			async (streamModel, context, streamOptions) => {
				const index = prompts.push((context.systemPrompt ?? []).join("\n")) - 1;
				await hooks.beforeReply?.(index);
				return mock.stream(streamModel, context, streamOptions);
			},
			slow,
		),
	);
	let deferred: Parameters<typeof localBackend.start>[0] | undefined;
	vi.spyOn(localBackend, "start").mockImplementation(startOptions => {
		deferred = startOptions;
	});
	vi.spyOn(SessionAdvisors.prototype, "setMemoryPrompt").mockImplementation(function (
		this: SessionAdvisors,
		memoryPrompt: string | undefined,
	) {
		advisorMemory.push(memoryPrompt);
		realSetAdvisorMemory.call(this, memoryPrompt);
	});
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		authStorage: auth,
		model,
		settings,
		sessionManager: manager,
		toolNames: [],
		...LEAN_STARTUP,
		rules: [],
		systemPrompt: options.systemPrompt,
		extensions: options.extensions,
	});
	await session.settleMemoryBackend();
	const ended = Promise.withResolvers<void>();
	const endLocalMemoryStartup = session.endLocalMemoryStartup.bind(session);
	vi.spyOn(session, "endLocalMemoryStartup").mockImplementation(signal => {
		endLocalMemoryStartup(signal);
		ended.resolve();
	});
	return {
		agentDir,
		cwd,
		manager,
		session,
		prompts,
		advisorMemory,
		set beforeReply(hold: ((index: number) => Promise<void>) | undefined) {
			hooks.beforeReply = hold;
		},
		get beforeReply() {
			return hooks.beforeReply;
		},
		startStartup() {
			if (!deferred) throw new Error("The SDK asked for no local memory startup");
			realStart.call(localBackend, deferred);
		},
		startupEnded: ended.promise,
		async dispose() {
			try {
				await session.dispose();
			} finally {
				auth.close();
			}
		},
	};
}

function writeSummary(f: Fixture): Promise<number> {
	return Bun.write(path.join(getMemoryRoot(f.agentDir, f.cwd), "memory_summary.md"), SUMMARY);
}

/** The memory block the session's next prompt build reads. */
function sessionMemory(f: Fixture): Promise<string | undefined> {
	return buildMemoryToolDeveloperInstructions(f.agentDir, f.cwd, f.session.settings, f.session);
}

/** The `memory-snapshot` records on the session's branch, which a resumed process reads first. */
function snapshotRecords(f: Fixture): string {
	return JSON.stringify(
		f.manager.getBranch().filter(entry => entry.type === "custom" && entry.customType === "memory-snapshot"),
	);
}

/** The memory block a process that resumes the session file builds its first prompt with. */
async function resumedMemory(f: Fixture): Promise<string | undefined> {
	const file = f.manager.getSessionFile();
	if (!file) throw new Error("Expected a persisted session file");
	await f.manager.flush();
	const resumed = await SessionManager.open(file, f.manager.getSessionDir());
	try {
		return await buildMemoryToolDeveloperInstructions(
			f.agentDir,
			f.cwd,
			Settings.isolated({ "memory.backend": "local" }),
			{ sessionManager: resumed },
		);
	} finally {
		await resumed.close();
	}
}

/** Whether `step` resolved before the startup ended without it. */
function reachedBeforeEnd(step: Promise<void>, f: Fixture): Promise<boolean> {
	return Promise.race([step.then(() => true), f.startupEnded.then(() => false)]);
}

/** Resolves when a request captures the committed head for its model call. */
function headCaptured(): Promise<void> {
	const captured = Promise.withResolvers<void>();
	vi.spyOn(SessionTools.prototype, "noteHeadInFlight").mockImplementation(function (this: SessionTools) {
		realNoteHeadInFlight.call(this);
		captured.resolve();
	});
	return captured.promise;
}

/**
 * Holds the startup's adoption step until `release()` resolves: its registry mutation, or its head refresh where the
 * startup proposes the refresh directly. `settled` resolves once the step finished.
 */
function holdAdoptionStep(f: Fixture, release: () => Promise<void>) {
	const reached = Promise.withResolvers<void>();
	const settled = Promise.withResolvers<void>();
	let seen = false;
	const hold = <T>(step: () => Promise<T>): Promise<T> => {
		if (seen) return step();
		seen = true;
		reached.resolve();
		return (async () => {
			await release();
			try {
				return await step();
			} finally {
				settled.resolve();
			}
		})();
	};
	vi.spyOn(f.session, "runToolRegistryMutation").mockImplementation(function <T>(
		mutation: () => Promise<T>,
		signal?: AbortSignal,
	) {
		return hold(() => realMutation.call(f.session, mutation, signal) as Promise<T>);
	});
	vi.spyOn(f.session, "proposeHeadRefresh").mockImplementation((...args) =>
		hold(() => realPropose.apply(f.session, args)),
	);
	return { reached: reached.promise, settled: settled.promise };
}

/** Holds the session's next request after its head reconcile, before it captures the head, until `release()`. */
function holdNextRequest(f: Fixture, release: () => Promise<unknown>): Promise<void> {
	const reached = Promise.withResolvers<void>();
	let seen = false;
	f.session.agent.addBeforeModelCallHook(async () => {
		if (seen) return;
		seen = true;
		reached.resolve();
		await release();
	});
	return reached.promise;
}

/** Holds the first render of `backend`'s memory block that carries `marker` until `release`, once it read it. */
function holdRenderOf(backend: MemoryBackend, marker: string, release: Promise<void>): Promise<void> {
	const reached = Promise.withResolvers<void>();
	const build = backend.buildDeveloperInstructions;
	let seen = false;
	vi.spyOn(backend, "buildDeveloperInstructions").mockImplementation(async (...args) => {
		const instructions = await build.apply(backend, args);
		if (!seen && instructions?.includes(marker)) {
			seen = true;
			reached.resolve();
			await release;
		}
		return instructions;
	});
	return reached.promise;
}

/** An extension tool whose live `parameters` getter throws while `schema.failing` holds, as a schema read from a source can. */
function schemaSourceTool(): { schema: { failing: boolean }; extension: ExtensionFactory } {
	const schema = { failing: false };
	const parameters = type({ query: "string" });
	const extension: ExtensionFactory = pi => {
		pi.registerTool({
			name: "schema_source",
			label: "schema_source",
			description: "Reads its parameters from a source that can fail.",
			get parameters() {
				if (schema.failing) throw new Error(SCHEMA_SOURCE_DOWN);
				return parameters;
			},
			async execute() {
				return { content: [{ type: "text" as const, text: "ok" }] };
			},
		});
	};
	return { schema, extension };
}

/** The session's tool state, taken from its next head refresh: the committed head is read off it. */
function nextRefreshTools(): { tools?: SessionTools } {
	const seen: { tools?: SessionTools } = {};
	vi.spyOn(SessionTools.prototype, "proposeHeadRefresh").mockImplementation(function (this: SessionTools, ...args) {
		seen.tools = this;
		return realToolsPropose.apply(this, args);
	});
	return seen;
}

/** The summary reached nothing: no later request, the session's memory, its records, a resumed process or the advisors. */
async function expectNotAdopted(f: Fixture): Promise<void> {
	await f.session.prompt("second");
	await f.session.proposeHeadRefresh();
	await f.session.prompt("third");
	expect(f.prompts).toHaveLength(3);
	expect(f.prompts[0]).not.toContain(SUMMARY);
	expect(f.prompts[1]).toBe(f.prompts[0]);
	expect(f.prompts[2]).toBe(f.prompts[0]);
	expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
	expect(snapshotRecords(f)).not.toContain(SUMMARY);
	expect((await resumedMemory(f)) ?? "").not.toContain(SUMMARY);
	expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
}

describe("startup memory adoption", () => {
	// Failure mode: the first request captures the prompt while the startup's rebuild renders the new summary; the
	// commit then lands, so the second request sends a different prompt than the first.
	it("keeps the summary out of a session whose first request captured the prompt during the adoption", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const captured = headCaptured();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, captured);
			const atRequest = holdNextRequest(f, () => Promise.race([summaryRead, step.settled]));
			const step = holdAdoptionStep(f, () => atRequest);
			f.beforeReply = async index => {
				if (index === 0) await step.settled;
			};
			f.startStartup();
			expect(await reachedBeforeEnd(step.reached, f)).toBe(true);
			await f.session.prompt("first");
			await f.startupEnded;
			await expectNotAdopted(f);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the startup reaches its adoption only after the first request captured the prompt, and still
	// commits the summary into the prompt the next request sends.
	it("keeps the summary out of a session whose first request captured the prompt before the adoption", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const captured = headCaptured();
			const step = holdAdoptionStep(f, () => captured);
			f.beforeReply = async index => {
				if (index === 0) await step.settled;
			};
			f.startStartup();
			expect(await reachedBeforeEnd(step.reached, f)).toBe(true);
			await f.session.prompt("first");
			await f.startupEnded;
			await expectNotAdopted(f);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: a turn's `before_agent_start` override is built on the old prompt before the request captures it;
	// the adoption then replaces the base, so the next turn's override carries the summary the first one lacked.
	it("keeps the summary out of a turn whose prompt override was installed before the adoption", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const override: ExtensionFactory = pi => {
			pi.on("before_agent_start", async event => ({ systemPrompt: [...event.systemPrompt, OVERRIDE] }));
		};
		const f = await fixture(dir, { extensions: [override] });
		try {
			await writeSummary(f);
			const atRequest = holdNextRequest(f, () => step.settled);
			const step = holdAdoptionStep(f, () => atRequest);
			f.startStartup();
			expect(await reachedBeforeEnd(step.reached, f)).toBe(true);
			await f.session.prompt("first");
			await f.startupEnded;
			await f.session.prompt("second");
			expect(f.prompts).toHaveLength(2);
			expect(f.prompts[0]).toContain(OVERRIDE);
			expect(f.prompts[0]).not.toContain(SUMMARY);
			expect(f.prompts[1]).toBe(f.prompts[0]);
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: a message in the transcript is taken for a bound prompt, so a session no request has used yet keeps
	// its old memory although nothing was sent with it.
	it("adopts the summary into a session whose transcript holds a message no request has sent", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await f.session.sendCustomMessage({
				customType: "startup-note",
				content: "A note an extension posted at startup.",
				display: true,
			});
			expect(f.session.agent.state.messages).toHaveLength(1);
			await writeSummary(f);
			f.startStartup();
			await f.startupEnded;
			await f.session.prompt("first");
			expect(f.prompts[0]).toContain(SUMMARY);
			expect(snapshotRecords(f)).toContain(SUMMARY);
			expect(await resumedMemory(f)).toContain(SUMMARY);
			expect(f.advisorMemory.at(-1)).toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: memory is switched off while the adoption renders; the startup's record and cache entry were
	// already written, so a resumed process, or the next build of this session, brings the summary back.
	it("leaves nothing of a summary whose adoption a switch of the memory backend to off cancelled", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			cfgMemoryBackend.override(f.session.settings, "off");
			release.resolve();
			await f.startupEnded;
			await f.session.settleMemoryBackend();
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
			expect((await resumedMemory(f)) ?? "").not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: a host's fixed system prompt renders the same array again, so a publication detected by a changed
	// prompt array never happens: the advisors and the record never get the adopted summary.
	it("publishes an adopted summary to the advisors and the record of a session with a fixed system prompt", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir, { systemPrompt: ["Fixed host prompt."] });
		try {
			await writeSummary(f);
			f.startStartup();
			await f.startupEnded;
			expect(f.advisorMemory.at(-1)).toContain(SUMMARY);
			expect(snapshotRecords(f)).toContain(SUMMARY);
			expect(await sessionMemory(f)).toContain(SUMMARY);
			// A later rebuild for anything else keeps it.
			await f.session.proposeHeadRefresh();
			expect(f.advisorMemory.at(-1)).toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the adoption puts the summary in the session's memory cache before its rebuild commits, so
	// `/memory view`, which reads that cache, shows a summary the prompt may never carry.
	it("keeps the summary out of the memory view until the adoption commits", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			// The read `/memory view` makes, while the adoption's rebuild renders.
			const duringRender = await localBackend.buildDeveloperInstructions(
				f.agentDir,
				f.cwd,
				f.session.settings,
				f.session,
			);
			release.resolve();
			await f.startupEnded;
			expect(duringRender ?? "").not.toContain(SUMMARY);
			expect(await sessionMemory(f)).toContain(SUMMARY);
			await f.session.prompt("first");
			expect(f.prompts[0]).toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the snapshot record is appended after the head started to change; when the append throws (a session
	// file frozen for a project move), the prompt, the pinned tools, the recorded head, the cache or the advisors move
	// without it.
	it("adopts nothing of a summary whose snapshot record cannot be written", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const append = f.manager.appendCustomEntry.bind(f.manager);
			vi.spyOn(f.manager, "appendCustomEntry").mockImplementation((customType, data) => {
				if (customType === "memory-snapshot" && JSON.stringify(data ?? null).includes(SUMMARY)) {
					throw new Error("Writer is frozen for a project move");
				}
				return append(customType, data);
			});
			const refresh = nextRefreshTools();
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			const pinnedTools = f.session.agent.wireTools;
			const headBefore = refresh.tools?.committedHead;
			expect(headBefore).toBeDefined();
			release.resolve();
			await f.startupEnded;
			expect(f.session.agent.wireTools).toBe(pinnedTools);
			expect(refresh.tools?.committedHead).toEqual(headBefore);
			await f.session.prompt("first");
			expect(f.prompts[0]).not.toContain(SUMMARY);
			expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: `/memory clear` runs while the adoption renders; the adoption then commits the summary it read
	// before the clear, after the clear's empty record, and the clear's own rebuild puts it back in the prompt.
	it("keeps a memory clear that ran while the adoption rendered", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			// What `/memory clear` does: clear the backend's memory, then force a prompt rebuild.
			await localBackend.clear(f.agentDir, f.cwd, f.session);
			const clearRebuild = f.session.forceHeadFold();
			release.resolve();
			await f.startupEnded;
			await clearRebuild;
			await f.session.prompt("first");
			expect(f.prompts[0]).not.toContain(SUMMARY);
			expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
			expect((await resumedMemory(f)) ?? "").not.toContain(SUMMARY);
			expect(f.advisorMemory.at(-1) ?? "").not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	// Failure mode: the head commit fails after the adoption published its record and cache entry (here the live tool
	// head carries a schema value JSON cannot encode, so hashing the head throws), leaving a summary the prompt lacks.
	it("adopts nothing of a summary whose prompt commit fails", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const f = await fixture(dir);
		try {
			await writeSummary(f);
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			let unserializable = false;
			const liveWireTools = f.session.agent.liveWireTools.bind(f.session.agent);
			vi.spyOn(f.session.agent, "liveWireTools").mockImplementation(() => {
				const wire = liveWireTools();
				if (!unserializable || !wire) return wire;
				const big = {
					name: "big_default",
					description: "",
					parameters: { type: "object", properties: { n: { type: "integer", default: 2n ** 64n } } },
				};
				return { ...wire, tools: [...wire.tools, big as never] };
			});
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			const pinnedTools = f.session.agent.wireTools;
			unserializable = true;
			release.resolve();
			await f.startupEnded;
			unserializable = false;
			expect(f.session.agent.state.systemPrompt.join("\n")).not.toContain(SUMMARY);
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
			// The tool half of the head stays as it was too.
			expect(f.session.agent.wireTools).toBe(pinnedTools);
			await f.session.prompt("first");
			expect(f.prompts[0]).not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});

	/**
	 * Runs the adoption of a fixed-prompt session whose head commit starts failing to read a schema after the render read
	 * the summary (`arm`, which returns the switch to turn off once the startup ended), then checks that nothing of the
	 * summary was published, that the commit's error ended the startup, and that the session keeps answering on the
	 * prompt it had.
	 */
	async function expectSchemaFailureAdoptsNothing(
		arm: (f: Fixture, schema: { failing: boolean }) => { failing: boolean } | Promise<{ failing: boolean }>,
	) {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const tool = schemaSourceTool();
		const f = await fixture(dir, { systemPrompt: ["Fixed host prompt."], extensions: [tool.extension] });
		try {
			expect(f.session.getActiveToolNames()).toContain("schema_source");
			await writeSummary(f);
			const warn = vi.spyOn(logger, "warn");
			const refresh = nextRefreshTools();
			const release = Promise.withResolvers<void>();
			const summaryRead = holdRenderOf(localBackend, SUMMARY, release.promise);
			f.startStartup();
			expect(await reachedBeforeEnd(summaryRead, f)).toBe(true);
			const pinnedTools = f.session.agent.wireTools;
			const promptBefore = f.session.agent.state.systemPrompt.join("\n");
			const headBefore = refresh.tools?.committedHead;
			expect(headBefore).toBeDefined();
			const failure = await arm(f, tool.schema);
			release.resolve();
			await f.startupEnded;
			failure.failing = false;
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect((await sessionMemory(f)) ?? "").not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
			expect(f.session.agent.wireTools).toBe(pinnedTools);
			const headAfter = refresh.tools?.committedHead;
			expect(headAfter).toEqual(headBefore);
			expect(headAfter?.wire).toBe(headBefore?.wire);
			// The commit's error ends the startup, as it did when the startup wrote the summary at once.
			expect(warn).toHaveBeenCalledWith("Memory startup failed", { error: `Error: ${SCHEMA_SOURCE_DOWN}` });
			// The failure ends only the startup: the session answers its next prompt with the prompt it had.
			await f.session.prompt("first");
			expect(f.prompts).toEqual([promptBefore]);
			expect(f.session.agent.state.messages.at(-1)?.role).toBe("assistant");
		} finally {
			await f.dispose();
		}
	}

	// Failure mode: a tool's live schema getter throws when the head commit reads it for the head record, after the
	// adoption published its record, cache entry and advisor block; they carry a summary whose head was never recorded.
	it("adopts nothing of a summary whose head commit cannot read a tool schema", () =>
		expectSchemaFailureAdoptsNothing((_f, schema) => {
			schema.failing = true;
			return schema;
		}));

	// Failure mode: the same with a schema that still reads while the commit pins the tools, and fails on a later read.
	it("adopts nothing of a summary whose tool schema fails after the commit pinned the tools", () =>
		expectSchemaFailureAdoptsNothing((f, schema) => {
			const commitWireTools = f.session.agent.commitWireTools.bind(f.session.agent);
			let armed = true;
			vi.spyOn(f.session.agent, "commitWireTools").mockImplementation(() => {
				const wire = commitWireTools();
				if (armed) {
					armed = false;
					schema.failing = true;
				}
				return wire;
			});
			return schema;
		}));

	// Failure mode: the commit reads the branch's persisted head for its fold report after it published; when that read
	// throws (here a committed-head entry whose tool spec getter fails), the record, cache entry, advisor block, prompt
	// and head are published but the fold is never reported.
	it("adopts nothing of a summary whose head commit cannot read the branch's persisted head", () =>
		expectSchemaFailureAdoptsNothing(async f => {
			const modelKey = f.session.agent.wireTools?.modelKey;
			if (!modelKey) throw new Error("Expected a pinned tool head");
			const source = { failing: false };
			const spec = {
				name: "persisted_tool",
				description: "",
				get parameters() {
					if (source.failing) throw new Error(SCHEMA_SOURCE_DOWN);
					return { type: "object", properties: {} };
				},
			};
			f.manager.appendCustomEntry(COMMITTED_HEAD_CUSTOM_TYPE, {
				modelKey,
				systemPrompt: ["Persisted prompt."],
				wire: { modelKey, tools: [spec], standby: [], intentTracing: false, pruned: false },
			});
			// The session file holds the entry before its getter starts failing.
			await f.manager.flush();
			source.failing = true;
			return source;
		}));

	// Failure mode: only a reply or a head captured right now counts as binding the prompt, so a transcript whose
	// request went out before the process ended, and whose reply never came, takes a summary that request did not carry.
	it("keeps the summary out of a resumed transcript whose request was sent but got no reply", async () => {
		using dir = TempDir.createSync("@memory-startup-adoption-");
		const first = await fixture(dir);
		let file: string | undefined;
		try {
			await first.session.prompt("first");
			file = first.manager.getSessionFile();
			await first.manager.flush();
		} finally {
			await first.dispose();
		}
		if (!file) throw new Error("Expected a persisted session file");
		// The process ended after the request was sent, before its reply was recorded.
		const lines = (await Bun.file(file).text()).split("\n");
		const reply = lines.findIndex(line => line.includes('"role":"assistant"'));
		expect(reply).toBeGreaterThan(0);
		await Bun.write(file, `${lines.slice(0, reply).join("\n")}\n`);
		vi.restoreAllMocks();
		const f = await fixture(dir, { resume: file });
		try {
			expect(f.session.agent.state.messages.map(message => message.role)).toEqual(["user"]);
			await writeSummary(f);
			f.startStartup();
			await f.startupEnded;
			await f.session.prompt("second");
			expect(f.prompts[0]).not.toContain(SUMMARY);
			expect(snapshotRecords(f)).not.toContain(SUMMARY);
			expect(f.advisorMemory.join("\n")).not.toContain(SUMMARY);
		} finally {
			await f.dispose();
		}
	});
});

describe("a memory backend's head refresh", () => {
	// Failure mode: a mental-model reload renders while the next request captures the head that request's reply will
	// write to the warm cache; the reload's commit lands anyway, so the request after it misses that cache.
	it("holds a mental-model reload that a request captured the head during, while the cache is warm", async () => {
		using dir = TempDir.createSync("@memory-head-refresh-window-");
		let models: { items: object[] } = { items: [] };
		vi.spyOn(HindsightApi.prototype, "createBank").mockResolvedValue({} as never);
		vi.spyOn(HindsightApi.prototype, "listMentalModels").mockImplementation(async () => models as never);
		const f = await fixture(dir, {
			settings: {
				"memory.backend": "hindsight",
				"hindsight.apiUrl": "http://localhost:8888",
				"hindsight.autoRecall": false,
				"hindsight.autoRetain": false,
				"hindsight.mentalModelAutoSeed": false,
			},
			reply: { content: [{ type: "text", text: "ok" }], usage: { cacheWrite: 1000 } },
		});
		try {
			const state = f.session.getHindsightSessionState();
			if (!state) throw new Error("Expected a Hindsight session state");
			await state.mentalModelsLoadPromise;
			await f.session.prompt("first");
			// A forced event (an explicit rebuild, a mode change) folded a head no request has sent yet.
			await f.session.forceHeadFold();
			models = { items: [{ id: "prefs", bank_id: state.bankId, name: "Preferences", content: MENTAL_MODEL }] };
			const reloaded = Promise.withResolvers<void>();
			const captured = headCaptured();
			const modelRead = holdRenderOf(hindsightBackend, MENTAL_MODEL, captured);
			const atRequest = holdNextRequest(f, () => Promise.race([modelRead, reloaded.promise]));
			f.beforeReply = async index => {
				if (index === 1) await reloaded.promise;
			};
			const turn = f.session.prompt("second");
			await atRequest;
			await state.reloadMentalModels().finally(() => reloaded.resolve());
			await turn;
			await f.session.prompt("third");
			expect(f.prompts).toHaveLength(3);
			expect(f.prompts[1]).not.toContain(MENTAL_MODEL);
			expect(f.prompts[2]).toBe(f.prompts[1]);
			// Held, not dropped: it lands at the next fold the cache allows.
			expect(f.session.headChangeHeld).toBe(true);
		} finally {
			await f.dispose();
		}
	});
});
