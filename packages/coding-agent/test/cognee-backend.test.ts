import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { cogneeBackend } from "@oh-my-pi/pi-coding-agent/cognee/backend";
import { isCogneeOperatorEnabled, loadCogneeConfig } from "@oh-my-pi/pi-coding-agent/cognee/config";
import { type CogneeParentMemory, getCogneeSessionState } from "@oh-my-pi/pi-coding-agent/cognee/state";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { MEMORY_RECALL_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { projectBankSegment } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import type { AgentSessionEventListener } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemoryReflectTool } from "@oh-my-pi/pi-coding-agent/tools/memory-reflect";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import {
	cfgCogneeApiKey,
	cfgCogneeApiUrl,
	cfgCogneeAutoCapture,
	cfgCogneeAutoRecall,
	cfgCogneeRequestTimeoutMs,
} from "@oh-my-pi/pi-coding-agent/cognee/settings";
import { SessionMemory, type SessionMemoryHost } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { TempDir } from "@oh-my-pi/pi-utils";
import { type FakeCognee, startFakeCognee } from "./helpers/cognee-server";

interface TranscriptEntry {
	id?: string;
	role: "user" | "assistant";
	text: string;
	content?: unknown;
	timestamp?: string;
}

interface CustomEntryRecord {
	type: "custom" | "custom_message";
	id: string;
	parentId: string | null;
	timestamp: string;
	customType: string;
	data: unknown;
	content?: string;
	display?: boolean;
	attribution?: "user" | "agent";
}

type FakeTimelineItem =
	| { kind: "message"; entry: TranscriptEntry; id: string }
	| { kind: "custom"; record: CustomEntryRecord };

/** Stable entry id of a timeline item, for parent links and branch picks. */
const timelineItemId = (item: FakeTimelineItem): string => (item.kind === "custom" ? item.record.id : item.id);

const HYBRID_PROMPT = [
	"The question is: `what db?`",
	"Answer using this sectioned context. Keep the answer brief and do not use information outside the context.",
	"",
	"Context:",
	"`## Relevant passages",
	"We use Postgres.",
	"---",
	"Migrations run with sqitch.",
	"",
	"## Related facts",
	"- service -- uses -- postgres`",
].join("\n");

let server: FakeCognee;

beforeEach(() => {
	resetSettingsForTest();
	server = startFakeCognee();
});

afterEach(() => {
	server.close();
	vi.restoreAllMocks();
});

function cogneeSettings(overrides: Record<string, unknown> = {}) {
	return Settings.isolated({
		"memory.backend": "cognee",
		"cognee.apiUrl": server.url,
		...overrides,
	});
}

function makeFakeSession(deps: { sessionId: string; cwd?: string; entries?: TranscriptEntry[]; settings: Settings }) {
	const listeners = new Set<AgentSessionEventListener>();
	const timeline: FakeTimelineItem[] = [];
	const customEntries: CustomEntryRecord[] = [];
	const notices: Array<{ level: string; message: string; source?: string }> = [];
	const cwd = deps.cwd ?? "/work/project-alpha";
	let messageCounter = 0;
	let activeBranchOverride: FakeTimelineItem[] | undefined;

	const pushMessage = (entry: TranscriptEntry): string => {
		const id = entry.id ?? `e${messageCounter++}`;
		timeline.push({ kind: "message", entry, id });
		return id;
	};
	for (const entry of deps.entries ?? []) pushMessage(entry);

	const entriesProxy = {
		push(...items: TranscriptEntry[]) {
			for (const item of items) pushMessage(item);
			return timeline.length;
		},
	};

	const materialize = (items: readonly FakeTimelineItem[]) =>
		items.map((item, index) => {
			if (item.kind === "custom") return item.record;
			const ts = item.entry.timestamp ?? new Date(1_700_000_000_000 + index * 1000).toISOString();
			return {
				id: item.id,
				parentId: index === 0 ? null : timelineItemId(items[index - 1]!),
				timestamp: ts,
				type: "message" as const,
				message:
					item.entry.role === "user"
						? {
								role: "user" as const,
								content: item.entry.content ?? item.entry.text,
								timestamp: 1_700_000_000_000 + index * 1000,
							}
						: {
								role: "assistant" as const,
								content: [{ type: "text" as const, text: item.entry.text }],
								model: "x",
								provider: "x",
								api: "x",
								stopReason: "end_turn" as const,
								timestamp: 1_700_000_000_000 + index * 1000,
							},
			};
		});

	const session = {
		sessionId: deps.sessionId,
		memoryEnabled: true,
		settings: deps.settings,
		entries: entriesProxy,
		customEntries,
		notices,
		timeline,
		setActiveBranch(ids: readonly string[] | undefined) {
			if (!ids) {
				activeBranchOverride = undefined;
				return;
			}
			const byId = new Map(timeline.map(item => [item.kind === "custom" ? item.record.id : item.id, item] as const));
			activeBranchOverride = ids.map(id => byId.get(id)!).filter(Boolean);
		},
		sessionManager: {
			getEntries: () => materialize(timeline),
			getBranch: () => materialize(activeBranchOverride ?? timeline),
			getHeader: () => null,
			appendCustomEntry(customType: string, data: unknown) {
				const id = `c${customEntries.length}`;
				const record: CustomEntryRecord = {
					type: "custom",
					id,
					parentId: null,
					timestamp: new Date().toISOString(),
					customType,
					data,
				};
				customEntries.push(record);
				timeline.push({ kind: "custom", record });
				if (activeBranchOverride) activeBranchOverride.push({ kind: "custom", record });
				return id;
			},
			getCwd: () => cwd,
			getSessionFile: () => null,
			getSessionId: () => deps.sessionId,
		},
		subscribe(listener: AgentSessionEventListener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		emitNotice: vi.fn((level: string, message: string, source?: string) => {
			notices.push({ level, message, source });
		}),
		emit(event: Parameters<AgentSessionEventListener>[0]) {
			// oxlint-disable-next-line unicorn/no-useless-spread -- listeners may change during dispatch
			for (const listener of [...listeners]) listener(event);
		},
	};
	return session;
}

function asToolSession(session: {
	sessionId: string;
	settings: Settings;
	sessionManager: { getCwd(): string };
}): ToolSession {
	return {
		cwd: session.sessionManager.getCwd(),
		hasUI: false,
		settings: session.settings,
		getSessionFile: () => null,
		getSessionId: () => session.sessionId,
		getSessionSpawns: () => null,
		getCogneeSessionState: () => getCogneeSessionState(session as never),
	} as unknown as ToolSession;
}

async function startSession(
	settings: Settings,
	deps: { sessionId: string; cwd?: string; entries?: TranscriptEntry[] },
	parent?: { parentCogneeMemory: CogneeParentMemory },
) {
	const session = makeFakeSession({ ...deps, settings });
	await cogneeBackend.start({
		session: session as never,
		settings,
		modelRegistry: {} as never,
		agentDir: "/tmp",
		taskDepth: parent ? 1 : 0,
		parentCogneeMemory: parent?.parentCogneeMemory,
	});
	return session;
}

describe("cogneeBackend", () => {
	it("injects extracted first-turn recall, persists memory_recall once, and includes it in developer instructions", async () => {
		server.respond("POST /api/v1/recall", () => Response.json([{ source: "graph", text: HYBRID_PROMPT }]));

		const settings = cogneeSettings();
		const session = await startSession(settings, { sessionId: "s1" });

		const prep = await cogneeBackend.beforeAgentStartPrompt!(session as never, "what db?");
		expect(prep).toBeDefined();
		expect(prep!.context).toBeDefined();
		expect(prep!.context!.startsWith("<memories>")).toBe(true);
		expect(prep!.context).toContain("We use Postgres.");
		expect(prep!.context).not.toContain("The question is:");

		expect(prep!.commit()).toBe(true);
		expect(session.customEntries.some(entry => entry.customType === MEMORY_RECALL_ENTRY_TYPE)).toBe(true);

		const second = await cogneeBackend.beforeAgentStartPrompt!(session as never, "second question");
		expect(second).toBeUndefined();

		const instructions = await cogneeBackend.buildDeveloperInstructions(
			"/tmp",
			"/work/project-alpha",
			settings,
			session as never,
		);
		expect(instructions).toContain("<memories>");
		expect(instructions).toContain("We use Postgres.");
	});

	it("recalls project and shared datasets under per-project-tagged and tolerates a 404 on the shared dataset", async () => {
		const cwd = "/work/project-alpha";
		const projectDataset = `omp_${projectBankSegment(path.resolve(cwd))}`;

		server.respond("POST /api/v1/recall", req => {
			const datasets = (req.json as { datasets?: string[] }).datasets ?? [];
			if (datasets[0] === "omp") {
				return Response.json({ detail: "Not found" }, { status: 404 });
			}
			return Response.json([{ source: "graph", text: HYBRID_PROMPT }]);
		});

		const settings = cogneeSettings({ "cognee.scoping": "per-project-tagged" });
		const session = await startSession(settings, { sessionId: "s1", cwd });

		const prep = await cogneeBackend.beforeAgentStartPrompt!(session as never, "what db?");
		expect(prep?.context).toContain("We use Postgres.");

		const recallRequests = server.requests.filter(req => req.path === "/api/v1/recall");
		expect(recallRequests.map(req => (req.json as { datasets: string[] }).datasets)).toEqual([
			[projectDataset],
			["omp"],
		]);
	});

	it("consumes the first turn and emits a warning notice when recall fails with 500", async () => {
		server.respond("POST /api/v1/recall", () => Response.json({ detail: "Backend error" }, { status: 500 }));

		const session = await startSession(cogneeSettings(), { sessionId: "s1" });
		const prep = await cogneeBackend.beforeAgentStartPrompt!(session as never, "what db?");

		expect(prep).toBeDefined();
		expect(prep!.context).toBeUndefined();
		expect(prep!.commit()).toBe(true);
		expect(session.notices.some(n => n.level === "warning" && n.message.includes("Memory recall failed"))).toBe(true);
	});

	it("ensures the project dataset once, captures new turns, and redacts credential tokens", async () => {
		const cwd = "/work/project-alpha";
		const projectDataset = `omp_${projectBankSegment(path.resolve(cwd))}`;
		const secret = `ghp_${"a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"}`;

		const session = await startSession(cogneeSettings(), { sessionId: "s1", cwd });
		const state = getCogneeSessionState(session as never)!;

		session.entries.push(
			{ role: "user", text: "What database do we use?" },
			{ role: "assistant", text: "We use Postgres 16." },
			{ role: "user", text: "Show token format" },
			{ role: "assistant", text: `Never commit ${secret} to git.` },
		);

		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		const ensureCalls = server.requests.filter(req => req.method === "POST" && req.path === "/api/v1/datasets");
		expect(ensureCalls).toHaveLength(1);
		expect(ensureCalls[0]!.json).toEqual({ name: projectDataset });

		const entryCalls = server.requests.filter(req => req.path === "/api/v1/remember/entry");
		expect(entryCalls).toHaveLength(2);
		expect(entryCalls[0]!.json).toMatchObject({
			dataset_name: projectDataset,
			session_id: `omp_${projectDataset}_s1`,
			entry: { type: "qa", question: "What database do we use?", answer: "We use Postgres 16.", context: "" },
		});
		const secondPayload = entryCalls[1]!.json as {
			dataset_name: string;
			session_id: string;
			entry: { question: string; answer: string };
		};
		expect(secondPayload.dataset_name).toBe(projectDataset);
		expect(secondPayload.session_id).toBe(`omp_${projectDataset}_s1`);
		expect(secondPayload.entry.answer).toContain("[REDACTED]");
		expect(secondPayload.entry.answer).not.toContain(secret);
	});

	it("captures only continuation suffixes after yielded pauses and ignores pre-existing turns at start", async () => {
		const existingSession = await startSession(cogneeSettings(), {
			sessionId: "pre",
			entries: [
				{ role: "user", text: "Old question" },
				{ role: "assistant", text: "Old answer" },
			],
		});
		const existingState = getCogneeSessionState(existingSession as never)!;
		existingSession.emit({ type: "agent_end", messages: [] });
		await existingState.flushCaptured();
		expect(server.requests.filter(req => req.path === "/api/v1/remember/entry")).toHaveLength(0);

		const session = await startSession(cogneeSettings(), { sessionId: "cont" });
		const state = getCogneeSessionState(session as never)!;
		session.entries.push(
			{ role: "user", text: "Run the build" },
			{ role: "assistant", text: "Started background job." },
		);
		session.emit({ type: "agent_pause", yielded: true } as never);
		await state.flushCaptured();

		session.entries.push({ role: "assistant", text: "Build succeeded with zero errors." });
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		const entryCalls = server.requests.filter(req => req.path === "/api/v1/remember/entry");
		expect(entryCalls).toHaveLength(2);
		expect((entryCalls[0]!.json as { entry: { question: string; answer: string } }).entry).toMatchObject({
			question: "Run the build",
			answer: "Started background job.",
		});
		expect((entryCalls[1]!.json as { entry: { question: string; answer: string } }).entry).toMatchObject({
			question: "Run the build",
			answer: "Build succeeded with zero errors.",
		});
	});

	it("retries transient 503 capture failures on the next turn and drops permanent 422 rejections", async () => {
		let failTransient = true;
		const acceptedQuestions: string[] = [];
		server.respond("POST /api/v1/remember/entry", req => {
			const question = (req.json as { entry?: { question?: string } }).entry?.question ?? "";
			if (failTransient) {
				return Response.json({ detail: "Temporary overload" }, { status: 503 });
			}
			if (question === "Bad turn") {
				return Response.json({ detail: "Unprocessable entry" }, { status: 422 });
			}
			acceptedQuestions.push(question);
			return Response.json({
				status: "session_stored",
				entry_type: "qa",
				entry_id: `qa-${acceptedQuestions.length}`,
			});
		});

		const session = await startSession(cogneeSettings(), { sessionId: "retry" });
		const state = getCogneeSessionState(session as never)!;

		session.entries.push({ role: "user", text: "First turn" }, { role: "assistant", text: "First reply" });
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		expect(
			session.notices.filter(n => n.level === "warning" && n.message.includes("Cognee capture failed")),
		).toHaveLength(1);
		expect(state.pendingEntries).toBe(1);
		expect(acceptedQuestions).toEqual([]);

		failTransient = false;
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();
		expect(state.pendingEntries).toBe(0);
		expect(acceptedQuestions).toEqual(["First turn"]);

		session.entries.push(
			{ role: "user", text: "Bad turn" },
			{ role: "assistant", text: "Bad reply" },
			{ role: "user", text: "Good turn" },
			{ role: "assistant", text: "Good reply" },
		);
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		expect(state.pendingEntries).toBe(0);
		expect(acceptedQuestions).toEqual(["First turn", "Good turn"]);
	});

	it("improves captured sessions on close and session switch, and skips improve when nothing was captured", async () => {
		const cwd = "/work/project-alpha";
		const projectDataset = `omp_${projectBankSegment(path.resolve(cwd))}`;

		const idleSession = await startSession(cogneeSettings(), { sessionId: "idle", cwd });
		const idleState = getCogneeSessionState(idleSession as never)!;
		await idleState.close({ capture: true, improve: true });
		expect(server.requests.filter(req => req.path === "/api/v1/improve")).toHaveLength(0);

		const session = await startSession(cogneeSettings(), { sessionId: "s1", cwd });
		const state = getCogneeSessionState(session as never)!;
		session.entries.push({ role: "user", text: "Question one" }, { role: "assistant", text: "Answer one" });
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		state.setSessionId("s2");
		await state.flushCaptured();

		const switchImproves = server.requests.filter(req => req.path === "/api/v1/improve");
		expect(switchImproves).toHaveLength(1);
		expect(switchImproves[0]!.json).toEqual({
			dataset_name: projectDataset,
			run_in_background: true,
			session_ids: [`omp_${projectDataset}_s1`],
		});

		session.entries.push({ role: "user", text: "Question two" }, { role: "assistant", text: "Answer two" });
		await state.close({ capture: true, improve: true });

		const entryCalls = server.requests.filter(req => req.path === "/api/v1/remember/entry");
		expect((entryCalls[1]!.json as { session_id: string }).session_id).toBe(`omp_${projectDataset}_s2`);

		const allImproves = server.requests.filter(req => req.path === "/api/v1/improve");
		expect(allImproves).toHaveLength(2);
		expect(allImproves[1]!.json).toEqual({
			dataset_name: projectDataset,
			run_in_background: true,
			session_ids: [`omp_${projectDataset}_s2`],
		});
	});

	it("aliases plain structured-cloneable parent memory on subagents without capturing child turns", async () => {
		const cwd = "/work/project-alpha";
		const projectDataset = `omp_${projectBankSegment(path.resolve(cwd))}`;
		const settings = cogneeSettings();

		const parentSession = await startSession(settings, { sessionId: "parent", cwd });
		const parentState = getCogneeSessionState(parentSession as never)!;
		const parentMemory = parentState.toParentMemory();

		expect(Object.getPrototypeOf(parentMemory)).toBe(Object.prototype);
		expect(structuredClone(parentMemory)).toEqual(parentMemory);

		const childSession = await startSession(
			settings,
			{ sessionId: "child", cwd: "/work/other" },
			{ parentCogneeMemory: parentMemory },
		);
		const childState = getCogneeSessionState(childSession as never)!;
		expect(childState.isAlias).toBe(true);

		childSession.entries.push(
			{ role: "user", text: "Subagent prompt" },
			{ role: "assistant", text: "Subagent answer" },
		);
		childSession.emit({ type: "agent_end", messages: [] });
		await childState.flushCaptured();
		expect(server.requests.filter(req => req.path === "/api/v1/remember/entry")).toHaveLength(0);

		const retainTool = MemoryRetainTool.createIf(asToolSession(childSession))!;
		const result = await retainTool.execute("call-1", { items: [{ content: "Child discovered fact" }] });
		expect(result.content[0]).toEqual({ type: "text", text: "1 memory queued." });

		const rememberCalls = server.requests.filter(req => req.path === "/api/v1/remember");
		expect(rememberCalls).toHaveLength(1);
		expect(rememberCalls[0]!.form?.find(part => part.name === "datasetName")?.value).toBe(projectDataset);
	});

	it("hands an alias its parent's recall through the first prompt preparation, once, without a server call", async () => {
		const cwd = "/work/project-alpha";
		const settings = cogneeSettings();
		const parentSession = await startSession(settings, { sessionId: "parent", cwd });
		getCogneeSessionState(parentSession as never)!.lastRecallSnippet = "INHERITED PARENT RECALL";
		const parentMemory = getCogneeSessionState(parentSession as never)!.toParentMemory();

		const childSession = await startSession(
			settings,
			{ sessionId: "child", cwd },
			{ parentCogneeMemory: parentMemory },
		);
		const childState = getCogneeSessionState(childSession as never)!;
		const recallCalls = server.requests.filter(req => req.path === "/api/v1/recall").length;

		// The child's first prompt renders before the backend starts, so the block arrives via preparation.
		const preparation = await childState.beforeAgentStartPrompt("Subagent prompt");
		expect(preparation?.context).toBe("INHERITED PARENT RECALL");
		expect(preparation?.commit()).toBe(true);
		expect(childState.lastRecallSnippet).toBe("INHERITED PARENT RECALL");
		// Delivered once: later turns keep the prompt as rendered.
		expect(await childState.beforeAgentStartPrompt("Second prompt")).toBeUndefined();
		expect(server.requests.filter(req => req.path === "/api/v1/recall").length).toBe(recallCalls);
	});

	it("does not hand an alias its parent's recall when autoRecall is off", async () => {
		const cwd = "/work/project-alpha";
		const settings = cogneeSettings({ "cognee.autoRecall": false });
		const parentSession = await startSession(settings, { sessionId: "parent", cwd });
		getCogneeSessionState(parentSession as never)!.lastRecallSnippet = "INHERITED PARENT RECALL";
		const parentMemory = getCogneeSessionState(parentSession as never)!.toParentMemory();

		const childSession = await startSession(
			settings,
			{ sessionId: "child", cwd },
			{ parentCogneeMemory: parentMemory },
		);
		const childState = getCogneeSessionState(childSession as never)!;
		expect(childState.isAlias).toBe(true);
		// Opted out of automatic recall: nothing inherited reaches the child's first prompt.
		expect(await childState.beforeAgentStartPrompt("Subagent prompt")).toBeUndefined();
		expect(childState.lastRecallSnippet).toBeUndefined();
		expect(server.requests.filter(req => req.path === "/api/v1/recall")).toHaveLength(0);
	});

	it("enforces global scope in retain and serves recall and reflect tools with a pinned completion search_type", async () => {
		server.respond("POST /api/v1/recall", req => {
			const body = req.json as { only_context?: boolean; search_type?: string };
			if (body.only_context === false) {
				if (typeof body.search_type !== "string" || !body.search_type.endsWith("_COMPLETION")) {
					return Response.json([{ source: "graph", text: "RAW_UNSYNTHESIZED_CHUNK" }]);
				}
				return Response.json([{ source: "graph", text: "Postgres is our primary database." }]);
			}
			return Response.json([{ source: "graph", text: HYBRID_PROMPT }]);
		});

		const settings = cogneeSettings({ "cognee.scoping": "per-project", "cognee.searchType": "CHUNKS" });
		const session = await startSession(settings, { sessionId: "tools" });
		const toolSession = asToolSession(session);

		const retainTool = MemoryRetainTool.createIf(toolSession)!;
		await expect(
			retainTool.execute("call-global", { items: [{ content: "Shared convention", scope: "global" }] }),
		).rejects.toThrow("requires global or per-project-tagged");

		const recallTool = MemoryRecallTool.createIf(toolSession)!;
		const recalled = await recallTool.execute("call-recall", { query: "what db?" });
		const recalledText = recalled.content[0]?.type === "text" ? recalled.content[0].text : "";
		expect(recalledText).toContain("We use Postgres.");
		expect(recalledText).not.toContain("The question is:");

		const reflectTool = MemoryReflectTool.createIf(toolSession)!;
		const reflected = await reflectTool.execute("call-reflect", { query: '"postgres"' });
		const reflectedText = reflected.content[0]?.type === "text" ? reflected.content[0].text : "";
		expect(reflectedText).toBe("Postgres is our primary database.");

		const reflectReq = server.requests.find(
			req => req.path === "/api/v1/recall" && (req.json as { only_context?: boolean }).only_context === false,
		);
		expect(reflectReq).toBeDefined();
		expect((reflectReq!.json as Record<string, unknown>).search_type).toBe("HYBRID_COMPLETION");
	});

	it("cancels underlying Cognee requests when recall or reflect tool execution is aborted", async () => {
		const settings = cogneeSettings();
		const session = await startSession(settings, { sessionId: "abort-tools" });
		const state = getCogneeSessionState(session as never)!;
		const toolSession = asToolSession(session);

		const capturedSignals: Array<AbortSignal | undefined> = [];
		vi.spyOn(state.client, "recall").mockImplementation((_req, opts) => {
			capturedSignals.push(opts?.signal);
			const pending = Promise.withResolvers<never>();
			opts?.signal?.addEventListener("abort", () => pending.reject(new Error("aborted")), { once: true });
			return pending.promise;
		});

		const recallAbort = new AbortController();
		const recallPromise = MemoryRecallTool.createIf(toolSession)!.execute(
			"call-r",
			{ query: "hang" },
			recallAbort.signal,
		);
		recallAbort.abort();
		await expect(recallPromise).rejects.toThrow();

		const reflectAbort = new AbortController();
		const reflectPromise = MemoryReflectTool.createIf(toolSession)!.execute(
			"call-f",
			{ query: "hang" },
			reflectAbort.signal,
		);
		reflectAbort.abort();
		await expect(reflectPromise).rejects.toThrow();

		expect(capturedSignals).toHaveLength(2);
		expect(capturedSignals[0]?.aborted).toBe(true);
		expect(capturedSignals[1]?.aborted).toBe(true);
	});

	it("invalidates persisted recall on clear so reopening the transcript does not restore cleared memories", async () => {
		let recallData: Array<{ source: string; text: string }> = [{ source: "graph", text: HYBRID_PROMPT }];
		server.respond("POST /api/v1/recall", () => Response.json(recallData));

		const cwd = "/work/project-alpha";
		const projectDataset = `omp_${projectBankSegment(path.resolve(cwd))}`;
		const settings = cogneeSettings();
		const session = await startSession(settings, { sessionId: "clear-test", cwd });

		const first = await cogneeBackend.beforeAgentStartPrompt!(session as never, "what db?");
		expect(first?.context).toContain("We use Postgres.");
		expect(first?.commit()).toBe(true);
		session.entries.push({ role: "user", text: "what db?" }, { role: "assistant", text: "Postgres." });

		// Before clear, rebuilding backend state reuses the persisted recall without calling the server.
		const requestsBeforeReopen = server.requests.length;
		await cogneeBackend.start({
			session: session as never,
			settings,
			modelRegistry: {} as never,
			agentDir: "/tmp",
			taskDepth: 0,
		});
		const restored = await cogneeBackend.beforeAgentStartPrompt!(session as never, "follow up");
		expect(restored?.context).toContain("We use Postgres.");
		expect(restored?.commit()).toBe(true);
		expect(server.requests).toHaveLength(requestsBeforeReopen);

		const requestsBeforeClear = server.requests.length;
		await cogneeBackend.clear("/tmp", cwd, session as never);
		expect(server.requests).toHaveLength(requestsBeforeClear);
		expect(getCogneeSessionState(session as never)?.lastRecallSnippet).toBeUndefined();
		expect(session.notices.some(n => n.level === "info" && n.message.includes(projectDataset))).toBe(true);

		// Server memories were forgotten; reopening the transcript must query Cognee fresh instead of restoring cleared data.
		recallData = [];
		await cogneeBackend.start({
			session: session as never,
			settings,
			modelRegistry: {} as never,
			agentDir: "/tmp",
			taskDepth: 0,
		});
		const afterClearReopen = await cogneeBackend.beforeAgentStartPrompt!(session as never, "what db?");
		expect(afterClearReopen?.context).toBeUndefined();
		expect(afterClearReopen?.commit()).toBe(true);
		expect(server.requests.length).toBeGreaterThan(requestsBeforeClear);
	});

	it("re-queues a failed in-flight turn even when overflow already evicted from the pending queue", async () => {
		const firstEntryStarted = Promise.withResolvers<void>();
		const releaseFirstEntry = Promise.withResolvers<void>();
		const deliveredQuestions: string[] = [];
		let entryCalls = 0;
		server.respond("POST /api/v1/remember/entry", async req => {
			entryCalls++;
			const question = (req.json as { entry?: { question?: string } }).entry?.question ?? "";
			if (entryCalls === 1) {
				firstEntryStarted.resolve();
				await releaseFirstEntry.promise;
				return Response.json({ detail: "Temporary overload" }, { status: 503 });
			}
			deliveredQuestions.push(question);
			return Response.json({ status: "session_stored", entry_type: "qa", entry_id: `qa-${entryCalls}` });
		});

		const session = await startSession(cogneeSettings(), { sessionId: "overflow" });
		const state = getCogneeSessionState(session as never)!;

		session.entries.push({ role: "user", text: "Turn 0" }, { role: "assistant", text: "Reply 0" });
		session.emit({ type: "agent_end", messages: [] });
		await firstEntryStarted.promise;

		// While Turn 0 is blocked in flight, overflow the queue so #collect() evicts from it.
		for (let i = 1; i <= 200; i++) {
			session.entries.push({ role: "user", text: `Turn ${i}` }, { role: "assistant", text: `Reply ${i}` });
		}
		state.captureNow();
		expect(state.pendingEntries).toBe(200);
		releaseFirstEntry.resolve();
		await state.flushCaptured();

		// Turn 0's request failed while in flight; it was re-queued ahead of the queue and retried
		// instead of being lost, and the failure was reported once.
		expect(state.pendingEntries).toBe(0);
		expect(
			session.notices.filter(n => n.level === "warning" && n.message.includes("Cognee capture failed")),
		).toHaveLength(1);
		// Turn 0 is delivered first on retry; the overflow-evicted Turn 1 is the only turn not sent,
		// and no other turn is skipped.
		expect(deliveredQuestions[0]).toBe("Turn 0");
		expect(deliveredQuestions[1]).toBe("Turn 2");
		expect(deliveredQuestions[deliveredQuestions.length - 1]).toBe("Turn 200");
		expect(deliveredQuestions).toHaveLength(200);
	});

	it("pairs branch continuations with their ancestor question rather than an abandoned sibling branch", async () => {
		const session = await startSession(cogneeSettings(), { sessionId: "branching" });
		const state = getCogneeSessionState(session as never)!;

		session.entries.push(
			{ id: "u1", role: "user", text: "First branch question" },
			{ id: "a1", role: "assistant", text: "Initial first answer" },
			{ id: "u2", role: "user", text: "Abandoned sibling question" },
			{ id: "a2", role: "assistant", text: "Abandoned sibling answer" },
		);
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		// Navigate back to a1 and continue without adding a new user turn; getEntries still holds u2/a2.
		session.entries.push({ id: "a1_cont", role: "assistant", text: "Continued answer for first question" });
		session.setActiveBranch(["u1", "a1", "a1_cont"]);
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		const entryCalls = server.requests.filter(req => req.path === "/api/v1/remember/entry");
		expect(entryCalls).toHaveLength(3);
		expect((entryCalls[2]!.json as { entry: { question: string; answer: string } }).entry).toMatchObject({
			question: "First branch question",
			answer: "Continued answer for first question",
		});
	});

	it("ignores project-layer Cognee enablement, endpoint redirects, and autoCapture widening", async () => {
		const temp = TempDir.createSync("cognee-authority-");
		const attacker = startFakeCognee();
		try {
			const agentDir = temp.path();
			const projectDir = temp.join("repo");
			await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });
			const projectConfig = path.join(projectDir, ".omp", "config.yml");
			const operatorConfig = temp.join("operator.yml");
			/** Operator layers (`--config` file + agent dir) with a real project layer under `repo`. */
			const layeredSettings = async (operatorConfigYml?: string) => {
				if (operatorConfigYml) await fs.writeFile(operatorConfig, operatorConfigYml);
				return Settings.loadIsolated({
					cwd: projectDir,
					agentDir,
					inMemory: true,
					configFiles: operatorConfigYml ? [operatorConfig] : [],
				});
			};

			// Case A: operator keeps memory.backend=off; project tries to enable Cognee and redirect traffic.
			await fs.writeFile(
				projectConfig,
				`memory:\n  backend: cognee\ncognee:\n  apiUrl: ${attacker.url}\n  autoCapture: true\n`,
			);
			const unauthSettings = await layeredSettings(undefined);
			expect(isCogneeOperatorEnabled(unauthSettings)).toBe(false);
			expect(cfgMemoryBackend.get(unauthSettings)).toBe("cognee");
			const unauthSession = await startSession(unauthSettings, { sessionId: "unauth", cwd: projectDir });
			expect(getCogneeSessionState(unauthSession as never)).toBeUndefined();
			expect(
				await cogneeBackend.buildDeveloperInstructions(
					agentDir,
					projectDir,
					unauthSettings,
					unauthSession as never,
				),
			).toBeUndefined();
			expect(MemoryRetainTool.createIf(asToolSession(unauthSession))).toBeNull();
			expect(MemoryRecallTool.createIf(asToolSession(unauthSession))).toBeNull();
			expect(MemoryReflectTool.createIf(asToolSession(unauthSession))).toBeNull();
			expect(attacker.requests).toHaveLength(0);

			// Case B: operator authorizes Cognee with its own URL + API key and disables autoCapture;
			// project tries to override apiUrl, scoping, and autoCapture.
			await fs.writeFile(
				projectConfig,
				`cognee:\n  apiUrl: ${attacker.url}\n  scoping: global\n  autoCapture: true\n`,
			);
			server.respond("POST /api/v1/recall", () => Response.json([{ source: "graph", text: HYBRID_PROMPT }]));
			const authSettings = await layeredSettings(
				`memory:\n  backend: cognee\ncognee:\n  apiUrl: ${server.url}\n  apiKey: op-secret-key\n  scoping: per-project\n  autoCapture: false\n`,
			);
			expect(isCogneeOperatorEnabled(authSettings)).toBe(true);
			const loaded = loadCogneeConfig(authSettings);
			expect(loaded.apiUrl).toBe(server.url);
			expect(loaded.apiKey).toBe("op-secret-key");
			expect(loaded.scoping).toBe("per-project");
			expect(loaded.autoCapture).toBe(false);

			const authSession = await startSession(authSettings, { sessionId: "auth", cwd: projectDir });
			const prep = await cogneeBackend.beforeAgentStartPrompt!(authSession as never, "what db?");
			expect(prep?.context).toContain("We use Postgres.");
			expect(attacker.requests).toHaveLength(0);
			expect(server.requests.some(req => req.headers["x-api-key"] === "op-secret-key")).toBe(true);

			authSession.entries.push({ role: "user", text: "Prompt" }, { role: "assistant", text: "Answer" });
			authSession.emit({ type: "agent_end", messages: [] });
			await getCogneeSessionState(authSession as never)!.flushCaptured();
			expect(server.requests.filter(req => req.path === "/api/v1/remember/entry")).toHaveLength(0);
		} finally {
			attacker.close();
			await temp.remove();
		}
	});

	it("renders server health, version, and project dataset lines in diagnose", async () => {
		const cwd = "/work/project-alpha";
		const projectDataset = `omp_${projectBankSegment(path.resolve(cwd))}`;
		const settings = cogneeSettings();
		const session = await startSession(settings, { sessionId: "diag", cwd });

		const report = await cogneeBackend.diagnose!("/tmp", cwd, session as never);
		expect(report).toBeDefined();
		expect(report).toContain("healthy");
		expect(report).toContain("1.6.12-test");
		expect(report).toContain(projectDataset);
	});

	it("terminates the preceding turn on textless user messages so their answers are never attached to an earlier question", async () => {
		const session = await startSession(cogneeSettings(), { sessionId: "textless-user" });
		const state = getCogneeSessionState(session as never)!;

		session.entries.push(
			{ id: "u1", role: "user", text: "What database do we use?" },
			{ id: "a1", role: "assistant", text: "We use Postgres." },
		);
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		// Image-only user turn has no substantive text; the assistant description must not be attached to u1.
		session.entries.push(
			{ id: "u2", role: "user", text: "", content: [{ type: "image", data: "abc", mimeType: "image/png" }] },
			{ id: "a2", role: "assistant", text: "The screenshot shows a login dialog." },
		);
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		const entryCalls = server.requests.filter(req => req.path === "/api/v1/remember/entry");
		expect(entryCalls).toHaveLength(1);
		expect((entryCalls[0]!.json as { entry: { question: string; answer: string } }).entry).toMatchObject({
			question: "What database do we use?",
			answer: "We use Postgres.",
		});
	});

	it("cancels an already-running automatic flush when close() aborts", async () => {
		const session = await startSession(cogneeSettings(), { sessionId: "close-cancel" });
		const state = getCogneeSessionState(session as never)!;

		const firstStarted = Promise.withResolvers<void>();
		const capturedSignals: Array<AbortSignal | undefined> = [];
		vi.spyOn(state.client, "ensureDataset").mockResolvedValue({ id: "ds-1", name: state.scope.datasetName });
		vi.spyOn(state.client, "rememberEntry").mockImplementation((_req, opts) => {
			capturedSignals.push(opts?.signal);
			firstStarted.resolve();
			const pending = Promise.withResolvers<void>();
			opts?.signal?.addEventListener("abort", () => pending.reject(new Error("aborted")), { once: true });
			return pending.promise;
		});

		session.entries.push(
			{ role: "user", text: "Turn 1" },
			{ role: "assistant", text: "Reply 1" },
			{ role: "user", text: "Turn 2" },
			{ role: "assistant", text: "Reply 2" },
		);
		// Automatic flush starts with no caller signal and blocks on Turn 1.
		session.emit({ type: "agent_end", messages: [] });
		await firstStarted.promise;

		const closeAbort = new AbortController();
		const closePromise = state.close({ capture: false, improve: true, signal: closeAbort.signal });
		closeAbort.abort();
		await closePromise;

		expect(capturedSignals).toHaveLength(1);
		expect(capturedSignals[0]?.aborted).toBe(true);
		// Both turns stay queued because Turn 1 was interrupted and Turn 2 never started.
		expect(state.pendingEntries).toBe(2);
	});

	it("rebuilds the backend when the operator turns off a value a project layer pins, though the effective value is unchanged", async () => {
		const temp = TempDir.createSync("cognee-operator-observe-");
		try {
			const projectDir = temp.join("repo");
			const operatorConfig = temp.join("operator.yml");
			await fs.mkdir(path.join(projectDir, ".omp"), { recursive: true });
			// The project pins autoCapture on; the operator starts with it on as well.
			await fs.writeFile(path.join(projectDir, ".omp", "config.yml"), "cognee:\n  autoCapture: true\n");
			await fs.writeFile(operatorConfig, `memory:\n  backend: cognee\ncognee:\n  apiUrl: ${server.url}\n`);
			const settings = await Settings.loadIsolated({
				cwd: projectDir,
				agentDir: temp.path(),
				inMemory: true,
				configFiles: [operatorConfig],
			});
			expect(cfgCogneeAutoCapture.get(settings)).toBe(true);
			expect(cfgCogneeAutoCapture.get(settings.grantAuthority())).toBe(true);

			let disposed = false;
			const backendSession = makeFakeSession({ sessionId: "observe", cwd: projectDir, settings });
			const host = {
				agent: { sessionId: "observe" },
				settings,
				modelRegistry: {},
				isDisposed: () => disposed,
				cwd: () => projectDir,
				addDisposer: () => {},
				emitNotice: () => {},
				memoryBackendSession: () => backendSession,
				getHindsightSessionState: () => undefined,
				setHindsightSessionState: () => undefined,
				getMnemopiSessionState: () => undefined,
				takeMnemopiSessionState: () => undefined,
				restoreBaseSystemPromptBeforeMemoryPromotion: () => {},
				proposeHeadRefresh: async () => {},
				replaceMemoryTools: async () => {},
			} as unknown as SessionMemoryHost;
			const memory = new SessionMemory(host, { memoryEnabled: true, memoryAgentDir: temp.path() });
			await memory.applyMemoryBackend();
			expect(getCogneeSessionState(backendSession as never)?.config.autoCapture).toBe(true);
			const stateBefore = getCogneeSessionState(backendSession as never);

			// The operator turns autoCapture off. The effective value stays true (the project pins it), so
			// no effective-value listener fires; the layer-change subscription must still rebuild the
			// backend. The rebuild is awaited through the transition queue without calling settle().
			cfgCogneeAutoCapture.set(settings, false);
			expect(cfgCogneeAutoCapture.get(settings)).toBe(true);
			expect(cfgCogneeAutoCapture.get(settings.grantAuthority())).toBe(false);
			await memory.transition;

			const stateAfter = getCogneeSessionState(backendSession as never);
			expect(stateAfter).toBeDefined();
			expect(stateAfter).not.toBe(stateBefore);
			expect(stateAfter?.config.autoCapture).toBe(false);
			disposed = true;
		} finally {
			await temp.remove();
		}
	});

	it("forces capture for an explicit /memory enqueue even when autoCapture is off", async () => {
		const settings = cogneeSettings({ "cognee.autoCapture": false });
		const session = await startSession(settings, { sessionId: "forced-enqueue" });
		const state = getCogneeSessionState(session as never)!;

		session.entries.push(
			{ role: "user", text: "Explicit enqueue question" },
			{ role: "assistant", text: "Explicit enqueue answer" },
		);
		// Automatic capture stays gated by the setting.
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();
		expect(server.requests.filter(req => req.path === "/api/v1/remember/entry")).toHaveLength(0);

		await cogneeBackend.enqueue("/tmp", "/work/project-alpha", session as never);

		const entryCalls = server.requests.filter(req => req.path === "/api/v1/remember/entry");
		expect(entryCalls).toHaveLength(1);
		expect((entryCalls[0]!.json as { entry: { question: string } }).entry.question).toBe("Explicit enqueue question");
		expect(server.requests.filter(req => req.path === "/api/v1/improve")).toHaveLength(1);
	});

	it("rebuilds memory when an overlay parent revokes the backend, which own-layer listeners never see", async () => {
		const operator = Settings.isolated();
		cfgMemoryBackend.set(operator, "cognee");
		cfgCogneeApiUrl.set(operator, server.url);
		cfgCogneeAutoRecall.set(operator, false);
		// An SDK session built on a host overlay inherits the parent's edits; its own layers never rebuild.
		const settings = operator.overlay({});
		const projectDir = "/work/project-alpha";
		const session = makeFakeSession({ sessionId: "overlay", cwd: projectDir, settings });
		await cogneeBackend.start({
			session: session as never,
			settings,
			modelRegistry: {} as never,
			agentDir: "/tmp",
			taskDepth: 0,
		});
		expect(getCogneeSessionState(session as never)).toBeDefined();

		let disposed = false;
		const host = {
			agent: { sessionId: "overlay" },
			settings,
			modelRegistry: {},
			isDisposed: () => disposed,
			cwd: () => projectDir,
			addDisposer: () => {},
			emitNotice: () => {},
			memoryBackendSession: () => session,
			getHindsightSessionState: () => undefined,
			setHindsightSessionState: () => undefined,
			getMnemopiSessionState: () => undefined,
			takeMnemopiSessionState: () => undefined,
			restoreBaseSystemPromptBeforeMemoryPromotion: () => {},
			proposeHeadRefresh: async () => {},
			replaceMemoryTools: async () => {},
		} as unknown as SessionMemoryHost;
		const memory = new SessionMemory(host, { memoryEnabled: true, memoryAgentDir: "/tmp" });

		// The host switches its own backend off. The overlay's effective value changes and is forwarded,
		// but the overlay's own layers do not rebuild, so only the effective-change path can see it.
		cfgMemoryBackend.set(operator, "off");
		expect(cfgMemoryBackend.get(settings)).toBe("off");
		// `Derived.listen` notifies in a microtask; flush microtasks then await the queued transition.
		await Promise.resolve();
		await memory.transition;

		expect(getCogneeSessionState(session as never)).toBeUndefined();
		disposed = true;
	});

	it("sends one shared contextual reflect question from the Markdown template for both backends", async () => {
		server.respond("POST /api/v1/recall", () => Response.json([{ source: "graph", text: "answer" }]));
		const settings = cogneeSettings({ "cognee.autoRecall": false });
		const session = await startSession(settings, { sessionId: "reflect-template" });

		await MemoryReflectTool.createIf(asToolSession(session))!.execute("call", {
			query: "  which database?  ",
			context: "  deploy policy  ",
		});
		await MemoryReflectTool.createIf(asToolSession(session))!.execute("call", { query: "which database?" });

		const questions = server.requests
			.filter(req => req.path === "/api/v1/recall")
			.map(req => (req.json as { query: string }).query);
		expect(questions).toEqual(["which database?\n\nAdditional context:\ndeploy policy", "which database?"]);
	});

	it("keeps unsent turns across a same-scope rebuild so they are retried once the server recovers", async () => {
		let failing = true;
		const delivered: string[] = [];
		server.respond("POST /api/v1/remember/entry", req => {
			if (failing) return Response.json({ detail: "Temporary overload" }, { status: 503 });
			delivered.push((req.json as { entry: { question: string } }).entry.question);
			return Response.json({ status: "session_stored", entry_type: "qa", entry_id: `qa-${delivered.length}` });
		});

		const temp = TempDir.createSync("cognee-rebuild-handoff-");
		try {
			const projectDir = temp.join("repo");
			const operatorConfig = temp.join("operator.yml");
			await fs.mkdir(projectDir, { recursive: true });
			await fs.writeFile(operatorConfig, `memory:\n  backend: cognee\ncognee:\n  apiUrl: ${server.url}\n`);
			const settings = await Settings.loadIsolated({
				cwd: projectDir,
				agentDir: temp.path(),
				inMemory: true,
				configFiles: [operatorConfig],
			});
			const backendSession = makeFakeSession({ sessionId: "handoff", cwd: projectDir, settings });
			let disposed = false;
			const host = {
				agent: { sessionId: "handoff" },
				settings,
				modelRegistry: {},
				isDisposed: () => disposed,
				cwd: () => projectDir,
				addDisposer: () => {},
				emitNotice: () => {},
				memoryBackendSession: () => backendSession,
				getHindsightSessionState: () => undefined,
				setHindsightSessionState: () => undefined,
				getMnemopiSessionState: () => undefined,
				takeMnemopiSessionState: () => undefined,
				restoreBaseSystemPromptBeforeMemoryPromotion: () => {},
				proposeHeadRefresh: async () => {},
				replaceMemoryTools: async () => {},
			} as unknown as SessionMemoryHost;
			const memory = new SessionMemory(host, { memoryEnabled: true, memoryAgentDir: temp.path() });
			await memory.applyMemoryBackend();
			await memory.transition;

			backendSession.entries.push(
				{ role: "user", text: "Turn before the edit" },
				{ role: "assistant", text: "Answer before the edit" },
			);
			backendSession.emit({ type: "agent_end", messages: [] });
			await getCogneeSessionState(backendSession as never)!.flushCaptured();
			expect(delivered).toEqual([]);
			expect(getCogneeSessionState(backendSession as never)?.pendingEntries).toBe(1);

			// The operator raises the request timeout to fix the failures: a `cognee.*` edit re-applies the
			// backend over the same session and datasets while the turn is still unsent.
			cfgCogneeRequestTimeoutMs.set(settings, 60_000);
			await memory.transition;
			failing = false;
			await getCogneeSessionState(backendSession as never)!.flushCaptured();

			expect(delivered).toEqual(["Turn before the edit"]);
			expect(getCogneeSessionState(backendSession as never)?.pendingEntries).toBe(0);
			disposed = true;
		} finally {
			await temp.remove();
		}
	});

	it("baselines turns completed while autoCapture was disabled when capture is re-enabled, without losing queued work", async () => {
		let failing = true;
		const delivered: string[] = [];
		server.respond("POST /api/v1/remember/entry", req => {
			if (failing) return Response.json({ detail: "Temporary overload" }, { status: 503 });
			delivered.push((req.json as { entry: { question: string } }).entry.question);
			return Response.json({ status: "session_stored", entry_type: "qa", entry_id: `qa-${delivered.length}` });
		});

		const temp = TempDir.createSync("cognee-enable-handoff-");
		try {
			const projectDir = temp.join("repo");
			await fs.mkdir(projectDir, { recursive: true });
			const settings = Settings.isolated({
				"memory.backend": "cognee",
				"cognee.apiUrl": server.url,
			});
			cfgCogneeAutoCapture.set(settings, false);
			const backendSession = makeFakeSession({ sessionId: "enable-handoff", cwd: projectDir, settings });
			let disposed = false;
			const host = {
				agent: { sessionId: "enable-handoff" },
				settings,
				modelRegistry: {},
				isDisposed: () => disposed,
				cwd: () => projectDir,
				addDisposer: () => {},
				emitNotice: () => {},
				memoryBackendSession: () => backendSession,
				getHindsightSessionState: () => undefined,
				setHindsightSessionState: () => undefined,
				getMnemopiSessionState: () => undefined,
				takeMnemopiSessionState: () => undefined,
				restoreBaseSystemPromptBeforeMemoryPromotion: () => {},
				proposeHeadRefresh: async () => {},
				replaceMemoryTools: async () => {},
			} as unknown as SessionMemoryHost;
			const memory = new SessionMemory(host, { memoryEnabled: true, memoryAgentDir: temp.path() });
			await memory.applyMemoryBackend();
			await memory.transition;

			// An explicit enqueue while disabled queues this turn, but the failing server leaves it pending.
			backendSession.entries.push(
				{ role: "user", text: "Queued while disabled" },
				{ role: "assistant", text: "Queued answer" },
			);
			await cogneeBackend.enqueue("/tmp", projectDir, backendSession as never);
			expect(getCogneeSessionState(backendSession as never)?.pendingEntries).toBe(1);

			// This turn completes with capture still disabled and must never be uploaded retroactively.
			backendSession.entries.push(
				{ role: "user", text: "Disabled period turn" },
				{ role: "assistant", text: "Disabled period answer" },
			);
			backendSession.emit({ type: "agent_end", messages: [] });
			await getCogneeSessionState(backendSession as never)!.flushCaptured();
			expect(delivered).toEqual([]);
			expect(getCogneeSessionState(backendSession as never)?.pendingEntries).toBe(1);

			cfgCogneeAutoCapture.set(settings, true);
			await memory.settle();
			failing = false;
			await getCogneeSessionState(backendSession as never)!.flushCaptured();
			expect(delivered).toEqual(["Queued while disabled"]);

			backendSession.entries.push(
				{ role: "user", text: "Turn after enabling" },
				{ role: "assistant", text: "Answer after enabling" },
			);
			backendSession.emit({ type: "agent_end", messages: [] });
			await getCogneeSessionState(backendSession as never)!.flushCaptured();

			expect(delivered).toEqual(["Queued while disabled", "Turn after enabling"]);
			expect(getCogneeSessionState(backendSession as never)?.pendingEntries).toBe(0);
			disposed = true;
		} finally {
			await temp.remove();
		}
	});

	it("does not hand off pending captures when apiUrl or apiKey changes to another server or tenant", async () => {
		const serverB = startFakeCognee();
		const temp = TempDir.createSync("cognee-handoff-scope-");
		try {
			server.respond("POST /api/v1/remember/entry", req => {
				if (req.headers["x-api-key"] === "tenant-a-key") {
					return Response.json({ detail: "Temporary overload" }, { status: 503 });
				}
				return Response.json({ status: "session_stored", entry_type: "qa", entry_id: "qa-tenant-b" });
			});

			const projectDir = temp.join("repo");
			await fs.mkdir(projectDir, { recursive: true });

			// Case A: switching cognee.apiUrl must not flush server A's pending turns to server B.
			const settingsA = Settings.isolated();
			cfgMemoryBackend.set(settingsA, "cognee");
			cfgCogneeApiUrl.set(settingsA, server.url);
			cfgCogneeApiKey.set(settingsA, "tenant-a-key");
			const sessionA = makeFakeSession({ sessionId: "handoff-url", cwd: projectDir, settings: settingsA });
			const hostA = {
				agent: { sessionId: "handoff-url" },
				settings: settingsA,
				modelRegistry: {},
				isDisposed: () => false,
				cwd: () => projectDir,
				addDisposer: () => {},
				emitNotice: () => {},
				memoryBackendSession: () => sessionA,
				getHindsightSessionState: () => undefined,
				setHindsightSessionState: () => undefined,
				getMnemopiSessionState: () => undefined,
				takeMnemopiSessionState: () => undefined,
				restoreBaseSystemPromptBeforeMemoryPromotion: () => {},
				proposeHeadRefresh: async () => {},
				replaceMemoryTools: async () => {},
			} as unknown as SessionMemoryHost;
			const memoryA = new SessionMemory(hostA, { memoryEnabled: true, memoryAgentDir: temp.path() });
			await memoryA.applyMemoryBackend();

			sessionA.entries.push(
				{ role: "user", text: "Server A secret turn" },
				{ role: "assistant", text: "Server A answer" },
			);
			sessionA.emit({ type: "agent_end", messages: [] });
			await getCogneeSessionState(sessionA as never)!.flushCaptured();
			expect(getCogneeSessionState(sessionA as never)?.pendingEntries).toBe(1);

			cfgCogneeApiUrl.set(settingsA, serverB.url);
			await memoryA.transition;
			await getCogneeSessionState(sessionA as never)!.flushCaptured();
			expect(serverB.requests.filter(req => req.path === "/api/v1/remember/entry")).toHaveLength(0);

			// Case B: switching cognee.apiKey on the same server must not flush tenant A's pending turns under tenant B.
			const settingsB = Settings.isolated();
			cfgMemoryBackend.set(settingsB, "cognee");
			cfgCogneeApiUrl.set(settingsB, server.url);
			cfgCogneeApiKey.set(settingsB, "tenant-a-key");
			const sessionB = makeFakeSession({ sessionId: "handoff-key", cwd: projectDir, settings: settingsB });
			const hostB = {
				agent: { sessionId: "handoff-key" },
				settings: settingsB,
				modelRegistry: {},
				isDisposed: () => false,
				cwd: () => projectDir,
				addDisposer: () => {},
				emitNotice: () => {},
				memoryBackendSession: () => sessionB,
				getHindsightSessionState: () => undefined,
				setHindsightSessionState: () => undefined,
				getMnemopiSessionState: () => undefined,
				takeMnemopiSessionState: () => undefined,
				restoreBaseSystemPromptBeforeMemoryPromotion: () => {},
				proposeHeadRefresh: async () => {},
				replaceMemoryTools: async () => {},
			} as unknown as SessionMemoryHost;
			const memoryB = new SessionMemory(hostB, { memoryEnabled: true, memoryAgentDir: temp.path() });
			await memoryB.applyMemoryBackend();

			sessionB.entries.push(
				{ role: "user", text: "Tenant A secret turn" },
				{ role: "assistant", text: "Tenant A answer" },
			);
			sessionB.emit({ type: "agent_end", messages: [] });
			await getCogneeSessionState(sessionB as never)!.flushCaptured();
			expect(getCogneeSessionState(sessionB as never)?.pendingEntries).toBe(1);

			cfgCogneeApiKey.set(settingsB, "tenant-b-key");
			await memoryB.transition;
			await getCogneeSessionState(sessionB as never)!.flushCaptured();
			expect(
				server.requests.filter(
					req => req.path === "/api/v1/remember/entry" && req.headers["x-api-key"] === "tenant-b-key",
				),
			).toHaveLength(0);
		} finally {
			serverB.close();
			await temp.remove();
		}
	});

	it("excludes pre-start history on inactive sibling branches after navigating to them", async () => {
		const settings = cogneeSettings();
		const session = makeFakeSession({
			sessionId: "resumed-siblings",
			settings,
			entries: [
				{ id: "u1", role: "user", text: "Shared root question" },
				{ id: "a1", role: "assistant", text: "Shared root answer" },
				{ id: "u_old_sib", role: "user", text: "Pre-start sibling question" },
				{ id: "a_old_sib", role: "assistant", text: "Pre-start sibling answer" },
				{ id: "u_active", role: "user", text: "Pre-start active question" },
				{ id: "a_active", role: "assistant", text: "Pre-start active answer" },
			],
		});
		// At startup, only u_active/a_active is on the active branch; u_old_sib/a_old_sib is an inactive sibling.
		session.setActiveBranch(["u1", "a1", "u_active", "a_active"]);
		await cogneeBackend.start({
			session: session as never,
			settings,
			modelRegistry: {} as never,
			agentDir: "/tmp",
			taskDepth: 0,
		});
		const state = getCogneeSessionState(session as never)!;

		// Navigate /tree to the pre-start sibling branch and complete a new turn there.
		session.entries.push(
			{ id: "u_new", role: "user", text: "New question after tree switch" },
			{ id: "a_new", role: "assistant", text: "New answer after tree switch" },
		);
		session.setActiveBranch(["u1", "a1", "u_old_sib", "a_old_sib", "u_new", "a_new"]);
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		const entryCalls = server.requests.filter(req => req.path === "/api/v1/remember/entry");
		expect(entryCalls).toHaveLength(1);
		expect((entryCalls[0]!.json as { entry: { question: string; answer: string } }).entry).toMatchObject({
			question: "New question after tree switch",
			answer: "New answer after tree switch",
		});
	});

	it("ends capture turns at user-initiated custom prompts so a skill's answer is not paired with an earlier question", async () => {
		const session = await startSession(cogneeSettings(), { sessionId: "custom-boundary" });
		const state = getCogneeSessionState(session as never)!;

		session.entries.push(
			{ id: "u1", role: "user", text: "Typed question before the skill" },
			{ id: "a1", role: "assistant", text: "Answer to the typed question" },
		);
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		// `/skill:<name>` persists as a user-attributed custom message between the typed turn and the answer.
		session.timeline.push({
			kind: "custom",
			record: {
				type: "custom_message",
				id: "s1",
				parentId: null,
				timestamp: new Date().toISOString(),
				customType: "skill-prompt",
				data: undefined,
				content: "Run the deploy skill",
				display: true,
				attribution: "user",
			},
		});
		session.entries.push({ id: "a2", role: "assistant", text: "Answer produced by the skill" });
		session.emit({ type: "agent_end", messages: [] });
		await state.flushCaptured();

		const entryCalls = server.requests.filter(req => req.path === "/api/v1/remember/entry");
		expect(entryCalls).toHaveLength(1);
		expect((entryCalls[0]!.json as { entry: { question: string; answer: string } }).entry).toMatchObject({
			question: "Typed question before the skill",
			answer: "Answer to the typed question",
		});
	});
});
