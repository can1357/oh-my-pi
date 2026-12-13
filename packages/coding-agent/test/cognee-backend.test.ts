import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { cogneeBackend } from "@oh-my-pi/pi-coding-agent/cognee/backend";
import { type CogneeParentMemory, getCogneeSessionState } from "@oh-my-pi/pi-coding-agent/cognee/state";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { MEMORY_RECALL_ENTRY_TYPE } from "@oh-my-pi/pi-coding-agent/memory-backend/recall-entry";
import { projectBankSegment } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import type { AgentSessionEventListener } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools/index";
import { MemoryRecallTool } from "@oh-my-pi/pi-coding-agent/tools/memory-recall";
import { MemoryReflectTool } from "@oh-my-pi/pi-coding-agent/tools/memory-reflect";
import { MemoryRetainTool } from "@oh-my-pi/pi-coding-agent/tools/memory-retain";
import { type FakeCognee, startFakeCognee } from "./helpers/cognee-server";

interface TranscriptEntry {
	role: "user" | "assistant";
	text: string;
	timestamp?: string;
}

interface CustomEntryRecord {
	type: "custom";
	id: string;
	parentId: string | null;
	timestamp: string;
	customType: string;
	data: unknown;
}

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
	const entries = deps.entries ?? [];
	const customEntries: CustomEntryRecord[] = [];
	const notices: Array<{ level: string; message: string; source?: string }> = [];
	const cwd = deps.cwd ?? "/work/project-alpha";

	const getMessageEntries = () =>
		entries.map((entry, index) => ({
			id: `e${index}`,
			parentId: index === 0 ? null : `e${index - 1}`,
			timestamp: entry.timestamp ?? new Date(1_700_000_000_000 + index * 1000).toISOString(),
			type: "message" as const,
			message:
				entry.role === "user"
					? { role: "user" as const, content: entry.text, timestamp: 1_700_000_000_000 + index * 1000 }
					: {
							role: "assistant" as const,
							content: [{ type: "text" as const, text: entry.text }],
							model: "x",
							provider: "x",
							api: "x",
							stopReason: "end_turn" as const,
							timestamp: 1_700_000_000_000 + index * 1000,
						},
		}));

	const session = {
		sessionId: deps.sessionId,
		memoryEnabled: true,
		settings: deps.settings,
		entries,
		customEntries,
		notices,
		sessionManager: {
			getEntries: getMessageEntries,
			getBranch: () => [...getMessageEntries(), ...customEntries],
			getHeader: () => null,
			appendCustomEntry(customType: string, data: unknown) {
				const id = `c${customEntries.length}`;
				customEntries.push({
					type: "custom",
					id,
					parentId: null,
					timestamp: new Date().toISOString(),
					customType,
					data,
				});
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

	it("enforces global scope in retain and serves recall and reflect tools", async () => {
		server.respond("POST /api/v1/recall", req => {
			const body = req.json as { only_context?: boolean; search_type?: string };
			if (body.only_context === false) {
				return Response.json([{ source: "graph", text: "Postgres is our primary database." }]);
			}
			return Response.json([{ source: "graph", text: HYBRID_PROMPT }]);
		});

		const settings = cogneeSettings({ "cognee.scoping": "per-project" });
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
		const reflected = await reflectTool.execute("call-reflect", { query: "Which DB do we use?" });
		const reflectedText = reflected.content[0]?.type === "text" ? reflected.content[0].text : "";
		expect(reflectedText).toBe("Postgres is our primary database.");

		const reflectReq = server.requests.find(
			req => req.path === "/api/v1/recall" && (req.json as { only_context?: boolean }).only_context === false,
		);
		expect(reflectReq).toBeDefined();
		expect((reflectReq!.json as Record<string, unknown>).search_type).toBeUndefined();
	});

	it("clears only the local recall cache and emits an info notice naming the dataset without calling the server", async () => {
		const cwd = "/work/project-alpha";
		const projectDataset = `omp_${projectBankSegment(path.resolve(cwd))}`;
		const settings = cogneeSettings();
		const session = await startSession(settings, { sessionId: "clear-test", cwd });
		const state = getCogneeSessionState(session as never)!;
		state.lastRecallSnippet = "<memories>cached</memories>";

		await cogneeBackend.clear("/tmp", cwd, session as never);

		expect(server.requests).toHaveLength(0);
		expect(state.lastRecallSnippet).toBeUndefined();
		expect(session.notices.some(n => n.level === "info" && n.message.includes(projectDataset))).toBe(true);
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
});
