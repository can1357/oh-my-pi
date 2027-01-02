import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { type AssistantMessage, Effort, type Model } from "@oh-my-pi/pi-ai";
import { joinTextContent } from "@oh-my-pi/pi-ai/utils/text-content";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildMemoryToolDeveloperInstructions,
	getMemoryRoot,
	startMemoryStartupTask,
} from "@oh-my-pi/pi-coding-agent/memories";
import * as memoryStorage from "@oh-my-pi/pi-coding-agent/memories/storage";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { getAgentDbPath, logger, Snowflake, TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";
import { restoreEnvValue } from "./helpers/settings-test-state";

let sharedRoot: TempDir | undefined;

async function makeTempDir(prefix: string): Promise<string> {
	const base = sharedRoot?.path() ?? os.tmpdir();
	const dir = path.join(base, `${prefix}-${Snowflake.next()}`);
	await fs.mkdir(dir, { recursive: true });
	return dir;
}

function createModel(id = "test-model"): Model {
	return {
		provider: "openai",
		id,
		name: id,
		contextWindow: 32_000,
	} as Model;
}

function createModelRegistry(model: Model) {
	return {
		find: vi.fn(() => model),
		getAll: vi.fn(() => [model]),
		getApiKey: vi.fn(async () => "test-api-key"),
		resolver: vi.fn(() => async () => "test-api-key"),
	};
}

async function createFixture(overrides?: Record<string, unknown>) {
	const agentDir = await makeTempDir("memories-runtime-agent");
	const sessionDir = path.join(agentDir, "sessions");
	await fs.mkdir(sessionDir, { recursive: true });
	const sessionFile = path.join(sessionDir, "current-session.jsonl");
	await Bun.write(sessionFile, `${JSON.stringify({ type: "session", id: "current-thread", cwd: agentDir })}\n`);

	const settings = Settings.isolated({
		"memories.enabled": true,
		"memories.minRolloutIdleHours": 0,
		"memories.maxRolloutsPerStartup": 16,
		"memories.threadScanLimit": 64,
		"memories.phase2HeartbeatSeconds": 1,
		...overrides,
	});
	const model = createModel();
	const modelRegistry = createModelRegistry(model);
	const settled = Promise.withResolvers<void>();
	const session = {
		sessionManager: {
			getSessionFile: () => sessionFile,
			getSessionDir: () => sessionDir,
			getSessionId: () => "current-thread",
			getCwd: () => agentDir,
			getBranch: () => [],
			appendCustomEntry: () => "",
		},
		settings,
		model,
		modelRegistry,
		proposeHeadRefresh: vi.fn(async () => settled.resolve()),
	};
	const start = (taskDepth = 0) =>
		startMemoryStartupTask({
			session: session as unknown as AgentSession,
			settings,
			modelRegistry: modelRegistry as unknown as ModelRegistry,
			agentDir,
			taskDepth,
		});
	const rollout = (id: string) =>
		Bun.write(
			path.join(sessionDir, `${id}.jsonl`),
			[
				{ type: "session", id, cwd: agentDir },
				{ type: "message", message: { role: "user", content: "Remember this" } },
			]
				.map(row => JSON.stringify(row))
				.join("\n") + "\n",
		);
	const root = getMemoryRoot(agentDir, agentDir);
	return { agentDir, sessionDir, session, modelRegistry, model, start, rollout, root, whenSettled: settled.promise };
}

function answer(payload: object): AssistantMessage {
	return {
		stopReason: "end_turn",
		content: [{ type: "text", text: JSON.stringify(payload) }],
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
	} as unknown as AssistantMessage;
}

// Resolve any already-scheduled microtasks/macrotasks without a fixed wall delay.
const flushAsync = (): Promise<void> => new Promise<void>(resolve => setTimeout(resolve, 0));

// Await the pipeline's completion signal (its final `proposeHeadRefresh`)
// instead of polling, racing a generous timeout so a stalled regression fails
// loudly rather than hanging.
async function settle(promise: Promise<void>, label: string, timeoutMs = 3000): Promise<void> {
	let timer: Timer | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => reject(new Error(`Timed out waiting for ${label}`)), timeoutMs);
	});
	try {
		await Promise.race([promise, timeout]);
	} finally {
		if (timer) clearTimeout(timer);
	}
}

beforeAll(async () => {
	sharedRoot = await TempDir.create(`memories-runtime-${Snowflake.next()}`);
});

afterAll(async () => {
	if (sharedRoot) {
		await Bun.sleep(0);
		await sharedRoot.remove();
	}
	sharedRoot = undefined;
});

let savedXdgData: string | undefined;
let savedXdgState: string | undefined;

beforeEach(() => {
	savedXdgData = process.env.XDG_DATA_HOME;
	savedXdgState = process.env.XDG_STATE_HOME;
	process.env.XDG_DATA_HOME = "/nonexistent-xdg-data";
	process.env.XDG_STATE_HOME = "/nonexistent-xdg-state";
});

afterEach(() => {
	vi.restoreAllMocks();
	restoreEnvValue("XDG_DATA_HOME", savedXdgData);
	restoreEnvValue("XDG_STATE_HOME", savedXdgState);
});

describe("memories runtime", () => {
	test.each([
		["legacy setting off", { "memories.enabled": false }, 0],
		["backend off overrides legacy enabled", { "memory.backend": "off", "memories.enabled": true }, 0],
		["subagent", {}, 1],
	] as const)("skips memory startup for %s", async (_name, settings, depth) => {
		const fx = await createFixture(settings);
		const open = vi.spyOn(memoryStorage, "openMemoryDb");
		fx.start(depth);
		expect(open).not.toHaveBeenCalled();
	});

	test("startup gating skips when DB is unavailable", async () => {
		const fx = await createFixture();
		vi.spyOn(memoryStorage, "openMemoryDb").mockImplementation(() => {
			throw new Error("db unavailable");
		});
		const stage1Spy = vi.spyOn(ai, "completeSimple");

		fx.start();

		await flushAsync();
		expect(stage1Spy).not.toHaveBeenCalled();
	});

	for (const provider of ["openai", "synthetic", "kimi-code"]) {
		test(`persistent 429 defers ${provider} stage1 after one bounded HTTP retry budget`, async () => {
			const fx = await createFixture();
			const model = buildModel({
				id: `memory-429-${provider}`,
				name: "Memory 429",
				api: "openai-completions",
				provider,
				baseUrl: "https://api.openai.test/v1",
				reasoning: false,
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 32_000,
				maxTokens: 4096,
				...(provider === "kimi-code" ? { compat: { kimiApiFormat: "openai" } } : {}),
			});
			fx.session.model = model;
			fx.modelRegistry.getAll = vi.fn(() => [model]);
			await fx.rollout("thread-429");
			const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
				asGlobalFetch(() =>
					Response.json(
						{ error: { message: "rate limited", type: "rate_limit_error" } },
						{
							status: 429,
							headers: { "retry-after": "0" },
						},
					),
				),
			);

			fx.start();
			await settle(fx.whenSettled, "rate-limited memory extraction");

			expect(fetchSpy).toHaveBeenCalledTimes(3);
			expect(await Bun.file(path.join(getMemoryRoot(fx.agentDir, fx.agentDir), "raw_memories.md")).exists()).toBe(
				false,
			);
		});
	}

	test("logs each failed stage1 claim with the underlying reason", async () => {
		const fx = await createFixture({ "memories.maxRolloutsPerStartup": 4 });

		// Seed a thread whose rolloutPath does not exist on disk -> Bun.file().text()
		// throws ENOENT inside runStage1Job before the model is ever reached.
		const missingRollout = path.join(fx.sessionDir, "thread-missing.jsonl");
		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.upsertThreads(db, [
			{
				id: "thread-missing",
				updatedAt: Math.floor(Date.now() / 1000),
				rolloutPath: missingRollout,
				cwd: fx.agentDir,
				sourceKind: "cli",
			},
		]);
		memoryStorage.closeMemoryDb(db);

		const completeSpy = vi.spyOn(ai, "completeSimple");
		const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});

		fx.start();

		// Wait until the failure is recorded in the DB so we know phase1 finished.
		const start = Date.now();
		let lastError: string | null = null;
		while (Date.now() - start < 3000) {
			const probe = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
			const row = probe
				.prepare("SELECT last_error, status FROM jobs WHERE kind = 'memory_stage1' AND job_key = ?")
				.get("thread-missing") as { last_error?: string; status?: string } | undefined;
			memoryStorage.closeMemoryDb(probe);
			if (row?.status === "error" && row.last_error) {
				lastError = row.last_error;
				break;
			}
			await Bun.sleep(20);
		}

		expect(lastError).not.toBeNull();
		// The model was never invoked: this is a setup-time failure.
		expect(completeSpy).not.toHaveBeenCalled();

		// A logger.error call must surface the reason for this failed claim.
		const matching = errorSpy.mock.calls.find(call => {
			const ctx = call[1];
			if (!ctx || typeof ctx !== "object") return false;
			const record = ctx as Record<string, unknown>;
			const threadId = record.threadId;
			const reason = record.reason;
			return threadId === "thread-missing" && typeof reason === "string" && reason.length > 0;
		});
		expect(matching).toBeDefined();
	});

	test("runs both phases, clamps effort (#1480), and writes consolidated outputs", async () => {
		const fx = await createFixture();
		const model: Model = {
			...fx.model,
			reasoning: true,
			thinking: { mode: "effort", efforts: [Effort.High, Effort.XHigh] },
		};
		fx.session.model = model;
		fx.modelRegistry.find = vi.fn(() => model);
		fx.modelRegistry.getAll = vi.fn(() => [model]);
		await fx.rollout("thread-a");
		const files = {
			"MEMORY.md": "# Memory\n\nConsolidated body",
			"memory_summary.md": "Consolidated summary",
			"skills/deploy-playbook/SKILL.md": "# Deploy\nUse blue/green.",
		};
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValueOnce(
				answer({ rollout_summary: "Rollout summary", rollout_slug: "alpha", raw_memory: "Raw memory" }),
			)
			.mockResolvedValueOnce(
				answer({
					memory_md: files["MEMORY.md"],
					memory_summary: files["memory_summary.md"],
					skills: [{ name: "deploy-playbook", content: files["skills/deploy-playbook/SKILL.md"] }],
				}),
			);
		fx.start();
		await settle(fx.whenSettled, "phase1->phase2 pipeline");
		for (const [file, expected] of Object.entries(files)) {
			expect((await Bun.file(path.join(fx.root, file)).text()).trim()).toBe(expected);
		}
		expect(fx.session.proposeHeadRefresh).toHaveBeenCalledTimes(1);
		expect(complete.mock.calls.map(call => [call[2]?.reasoning, call[2]?.cacheRetention])).toEqual([
			[Effort.High, "none"],
			[Effort.High, "none"],
		]);
	});

	test("dialogue stage1 input sends conversation-only text and its prompt label", async () => {
		const fx = await createFixture({
			"memories.stage1Input": "dialogue",
			"memories.phase1InputTokenLimit": 1000,
		});
		const turns = Array.from({ length: 20 }, (_, i) => `dialogue turn ${i}: decision ${i}`);
		const toolMarker = "TOOL_OUTPUT_ONLY";
		const rows = [
			{ type: "session", id: "thread-dialogue", cwd: fx.agentDir },
			...turns.flatMap((text, i) => [
				{ type: "message", message: { role: i % 2 ? "assistant" : "user", content: [{ type: "text", text }] } },
				{
					type: "message",
					message: {
						role: "toolResult",
						toolName: "bash",
						content: [{ type: "text", text: `${toolMarker} ${"x".repeat(5000)}` }],
					},
				},
			]),
		];
		await Bun.write(
			path.join(fx.sessionDir, "thread-dialogue.jsonl"),
			`${rows.map(row => JSON.stringify(row)).join("\n")}\n`,
		);

		const prompts: string[] = [];
		vi.spyOn(ai, "completeSimple")
			.mockImplementationOnce(async (_model, context) => {
				const message = context.messages[0];
				if (!message || message.role !== "user") throw new Error("expected stage-1 user prompt");
				const content = message.content;
				prompts.push(typeof content === "string" ? content : joinTextContent(content));
				return answer({ raw_memory: "Raw memory", rollout_summary: "Rollout summary", rollout_slug: null });
			})
			.mockImplementationOnce(async () =>
				answer({ memory_md: "# Memory\n\nBody", memory_summary: "Summary", skills: [] }),
			);

		fx.start();
		await settle(fx.whenSettled, "dialogue stage1 pipeline");

		expect(prompts).toHaveLength(1);
		const prompt = prompts[0];
		expect(prompt).toContain("Conversation (JSON): what the user and the assistant said");
		expect(prompt).not.toContain("Persistable response items");
		expect(prompt).toContain(turns[0]);
		expect(prompt).toContain(turns[10]);
		expect(prompt).toContain(turns[19]);
		expect(prompt).not.toContain(toolMarker);
	});

	test("phase2 sync prunes stale summaries and preserves raw memory ordering", async () => {
		const fx = await createFixture();
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			answer({
				memory_md: "# Memory\n\nMerged",
				memory_summary: "Merged summary",
				skills: [{ name: "ops", content: "# Ops\nRunbook" }],
			}),
		);

		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.upsertThreads(db, [
			{
				id: "thread-a",
				updatedAt: 100,
				rolloutPath: "/tmp/a.jsonl",
				cwd: fx.agentDir,
				sourceKind: "cli",
			},
			{
				id: "thread-b",
				updatedAt: 200,
				rolloutPath: "/tmp/b.jsonl",
				cwd: fx.agentDir,
				sourceKind: "cli",
			},
		]);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("thread-a", 100, "raw-a", "summary-a", "alpha", 100);
		db.prepare(
			"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
		).run("thread-b", 200, "raw-b", "summary-b", "beta", 200);
		memoryStorage.enqueueGlobalWatermark(db, 200, fx.agentDir, {
			forceDirtyWhenNotAdvanced: true,
		});
		memoryStorage.closeMemoryDb(db);

		const memoryRoot = fx.root;
		await fs.mkdir(path.join(memoryRoot, "rollout_summaries"), { recursive: true });
		await Bun.write(path.join(memoryRoot, "rollout_summaries", "old.md"), "stale");

		fx.start();

		await settle(fx.whenSettled, "phase2 sync/prune");
		const files = await fs.readdir(path.join(memoryRoot, "rollout_summaries"));
		expect(files.includes("old.md")).toBe(false);
		expect(files).toEqual(expect.arrayContaining(["thread-a-alpha.md", "thread-b-beta.md"]));
		const raw = await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8");
		expect(raw.indexOf("## thread-b")).toBeLessThan(raw.indexOf("## thread-a"));
	});

	test("phase2 input drops the oldest raw memories as whole entries when over budget", async () => {
		const fx = await createFixture();
		const complete = vi
			.spyOn(ai, "completeSimple")
			.mockResolvedValue(answer({ memory_md: "# Memory\n\nMerged", memory_summary: "Merged summary", skills: [] }));
		// Three ~30k-char entries overflow the ~80k-char phase 2 raw-memory budget.
		const entries = [
			["thread-old", 100],
			["thread-mid", 200],
			["thread-new", 300],
		] as const;
		const rawMemory = (id: string) => `BEGIN-${id}\n${"x".repeat(30_000)}\nEND-${id}`;
		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.upsertThreads(
			db,
			entries.map(([id, updatedAt]) => ({
				id,
				updatedAt,
				rolloutPath: `/tmp/${id}.jsonl`,
				cwd: fx.agentDir,
				sourceKind: "cli",
			})),
		);
		for (const [id, updatedAt] of entries) {
			db.prepare(
				"INSERT INTO stage1_outputs (thread_id, source_updated_at, raw_memory, rollout_summary, rollout_slug, generated_at) VALUES (?, ?, ?, ?, ?, ?)",
			).run(id, updatedAt, rawMemory(id), `summary-${id}`, null, updatedAt);
		}
		memoryStorage.enqueueGlobalWatermark(db, 300, fx.agentDir, { forceDirtyWhenNotAdvanced: true });
		memoryStorage.closeMemoryDb(db);

		fx.start();
		await settle(fx.whenSettled, "phase2 bounded raw memories");

		const content = complete.mock.calls[0]?.[1].messages[0]?.content;
		const input = Array.isArray(content) && content[0]?.type === "text" ? content[0].text : "";
		expect(input).toContain(rawMemory("thread-new"));
		expect(input).toContain(rawMemory("thread-mid"));
		expect(input).not.toContain("BEGIN-thread-old");
		expect(input).not.toContain("END-thread-old");
		// The on-disk corpus stays complete; only the model input is bounded.
		expect(await Bun.file(path.join(fx.root, "raw_memories.md")).text()).toContain("END-thread-old");
	});

	test("phase2 empty-input cleanup removes consolidated files and skills dir", async () => {
		const fx = await createFixture();
		const memoryRoot = fx.root;
		await fs.mkdir(path.join(memoryRoot, "skills", "legacy"), { recursive: true });
		await Bun.write(path.join(memoryRoot, "MEMORY.md"), "legacy memory");
		await Bun.write(path.join(memoryRoot, "memory_summary.md"), "legacy summary");
		await Bun.write(path.join(memoryRoot, "skills", "legacy", "SKILL.md"), "legacy skill");

		const db = memoryStorage.openMemoryDb(getAgentDbPath(fx.agentDir));
		memoryStorage.enqueueGlobalWatermark(db, 300, fx.agentDir, {
			forceDirtyWhenNotAdvanced: true,
		});
		memoryStorage.closeMemoryDb(db);

		fx.start();

		await settle(fx.whenSettled, "phase2 empty-input cleanup");
		expect(await Bun.file(path.join(memoryRoot, "MEMORY.md")).exists()).toBe(false);
		expect(await Bun.file(path.join(memoryRoot, "memory_summary.md")).exists()).toBe(false);
		expect(await Bun.file(path.join(memoryRoot, "skills")).exists()).toBe(false);
		expect((await fs.readFile(path.join(memoryRoot, "raw_memories.md"), "utf8")).trim()).toBe(
			"# Raw Memories\n\nNo raw memories yet.",
		);
	});
});

describe("buildMemoryToolDeveloperInstructions", () => {
	async function instructions(overrides = {}) {
		const agentDir = await makeTempDir("memory-instructions");
		const settings = Settings.isolated({ "memory.backend": "local", ...overrides });
		const cwd = settings.getCwd();
		const root = getMemoryRoot(agentDir, cwd);
		return {
			root,
			write: (file: string, text: string) => Bun.write(path.join(root, file), text),
			build: () => buildMemoryToolDeveloperInstructions(agentDir, cwd, settings),
		};
	}

	test("returns undefined for missing or whitespace-only summaries", async () => {
		const { write, build } = await instructions();
		expect(await build()).toBeUndefined();
		await write("memory_summary.md", "  \n\t");
		expect(await build()).toBeUndefined();
	});

	test("renders learned lessons without summary guidance", async () => {
		const { write, build } = await instructions();
		await write("learned.md", "- Check the project memory root.\n");
		const payload = await build();
		expect(payload).toContain("Check the project memory root.");
		expect(payload).not.toContain("memory_summary.md");
	});

	test("renders truncation guidance with the portable memory URL", async () => {
		const { root, write, build } = await instructions({ "memories.summaryInjectionTokenLimit": 8 });
		await write("memory_summary.md", `${"A".repeat(120)}\n${"B".repeat(120)}\n${"C".repeat(120)}`);
		const payload = await build();
		expect(payload).toContain("memory://root/memory_summary.md");
		expect(payload).not.toContain(root);
		expect(payload).toContain("...[truncated]...");
	});
});
