import { Database } from "bun:sqlite";
import * as os from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgDevAutoqa } from "@oh-my-pi/pi-coding-agent/tools/settings";
import * as reportIssue from "@oh-my-pi/pi-coding-agent/tools/report-tool-issue";
import {
	__awaitAutoQaRecordPipelineForTests,
	__resetAutoQaFlushStateForTests,
	isReportIssueToolCall,
	flushGrievances,
	isAutoQaEnabled,
} from "@oh-my-pi/pi-coding-agent/tools/report-tool-issue";
import * as piUtils from "@oh-my-pi/pi-utils";
import { specialToolCommands } from "@oh-my-pi/pi-coding-agent/tools/resolve";
import { REPORT_ISSUE_COMMAND_NAME } from "@oh-my-pi/pi-coding-agent/tools/report-issue-command";
import { type FetchHandler, mockFetch } from "../helpers/fetch-mock";
import { LeanSessionKit } from "../helpers/sdk-lean-session";

function openTempDb(): Database {
	const db = new Database(":memory:");
	db.run(`
		CREATE TABLE IF NOT EXISTS grievances (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			model TEXT NOT NULL,
			version TEXT NOT NULL,
			tool TEXT NOT NULL,
			report TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
			pushed INTEGER NOT NULL DEFAULT 0,
			push_error TEXT,
			source TEXT
		);
	`);
	return db;
}

/** Rows the collector permanently refused — parked, never retried. */
function selectRejected(db: Database): Array<{ id: number; push_error: string }> {
	return db.prepare("SELECT id, push_error FROM grievances WHERE pushed = -1 ORDER BY id ASC").all() as Array<{
		id: number;
		push_error: string;
	}>;
}

function insertGrievance(db: Database, tool: string, report: string): number {
	const info = db
		.prepare("INSERT INTO grievances (model, version, tool, report) VALUES (?, ?, ?, ?)")
		.run("test-model", "test-version", tool, report);
	return Number(info.lastInsertRowid);
}

function selectIds(db: Database, pushed?: 0 | 1): number[] {
	return db
		.query<{ id: number }, [number | null, number | null]>(
			"SELECT id FROM grievances WHERE ? IS NULL OR pushed = ? ORDER BY id",
		)
		.all(pushed ?? null, pushed ?? null)
		.map(row => row.id);
}

function pushSettings(overrides: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"dev.autoqa": true,
		// Consent is the push opt-in; `granted` is what `resolvePushConfig`
		// gates on (or `PI_AUTO_QA_PUSH=1` for headless overrides).
		"dev.autoqaConsent": "granted",
		"dev.autoqaPush.endpoint": "https://qa.example.com/grievances",
		...overrides,
	});
}

let originalPiAutoQa: string | undefined;

function restoreAutoQaEnv(): void {
	if (originalPiAutoQa === undefined) {
		delete Bun.env.PI_AUTO_QA;
		return;
	}
	Bun.env.PI_AUTO_QA = originalPiAutoQa;
}

/** Pin the home directory and login name the redaction reads. */
function stubIdentity(home: string, username: string): void {
	vi.spyOn(os, "homedir").mockReturnValue(home);
	vi.spyOn(os, "userInfo").mockReturnValue({ username, uid: 501, gid: 20, shell: "/bin/zsh", homedir: home });
}

describe("flushGrievances", () => {
	let db: Database;

	beforeEach(() => {
		__resetAutoQaFlushStateForTests();
		originalPiAutoQa = Bun.env.PI_AUTO_QA;
		delete Bun.env.PI_AUTO_QA;
		db = openTempDb();
	});

	afterEach(() => {
		vi.restoreAllMocks();
		__resetAutoQaFlushStateForTests();
		restoreAutoQaEnv();
		db.close();
	});

	const enablement: [string | undefined, Record<string, unknown>, boolean][] = [
		["0", { "dev.autoqa": true }, false],
		["1", { "dev.autoqa": false }, true],
		[undefined, {}, true],
		[undefined, { "dev.autoqaConsent": "denied" }, false],
		[undefined, { "dev.autoqa": true, "dev.autoqaConsent": "denied" }, true],
		[undefined, { "dev.autoqa": false }, false],
	];
	it.each(enablement)("enables auto QA according to env %s and settings %j", (env, settings, enabled) => {
		if (env !== undefined) Bun.env.PI_AUTO_QA = env;
		const configured = Settings.isolated(env === undefined ? settings : {});
		if (env !== undefined) cfgDevAutoqa.set(configured, !enabled);
		expect(isAutoQaEnabled(configured)).toBe(enabled);
	});

	const flush = (fetch: FetchHandler, settings = pushSettings()) =>
		flushGrievances(db, settings, { fetch: mockFetch(fetch) });

	it.each([{ "dev.autoqaConsent": "denied" }, { "dev.autoqaPush.endpoint": "" }])(
		"skips network and preserves queued rows with %j",
		async overrides => {
			insertGrievance(db, "glob", "weird ordering");
			const fetch = vi.fn(async () => new Response());
			expect(await flush(fetch, pushSettings(overrides))).toEqual({ pushed: 0, ok: false, skipped: true });
			expect(fetch).not.toHaveBeenCalled();
			expect(selectIds(db, 0)).toEqual([1]);
		},
	);

	it.each(["test-token", undefined])("posts pending rows and marks them sent (token %s)", async token => {
		const installId = "11111111-2222-3333-4444-555555555555";
		vi.spyOn(piUtils, "getInstallId").mockReturnValue(installId);
		insertGrievance(db, "glob", "weird ordering");
		const fetch = vi.fn(async (_input: string | URL | Request, _init: RequestInit | undefined) => new Response());
		const result = await flush(fetch, token ? pushSettings({ "dev.autoqaPush.token": token }) : undefined);
		expect(result).toEqual({ pushed: 1, ok: true });
		expect(fetch).toHaveBeenCalledTimes(1);
		const [url, init] = fetch.mock.calls[0]!;
		expect(String(url)).toBe("https://qa.example.com/grievances");
		expect(init?.method).toBe("POST");
		const headers = new Headers(init?.headers);
		expect(headers.get("content-type")).toBe("application/json");
		expect(headers.get("authorization")).toBe(token ? `Bearer ${token}` : null);
		const body = JSON.parse(String(init?.body));
		expect(body).toMatchObject({
			agent: { name: "omp", version: expect.any(String) },
			installId,
			platform: expect.any(String),
			arch: expect.any(String),
			entries: [{ id: 1, model: "test-model", version: "test-version", tool: "glob", report: "weird ordering" }],
		});
		expect(body).not.toHaveProperty("host");
		expect(selectIds(db, 1)).toEqual([1]);
		expect(selectIds(db, 0)).toEqual([]);
	});

	it.each([401, 500])("keeps rows queued on HTTP %i failures", async status => {
		insertGrievance(db, "glob", "failed");
		const fetch = vi.fn(async () => new Response("nope", { status }));
		expect(await flush(fetch)).toEqual({ pushed: 0, ok: false, error: `HTTP ${status}: nope` });
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(selectIds(db, 0)).toEqual([1]);
		expect(selectRejected(db)).toEqual([]);
	});

	it("clamps an over-long tool name at send time and keeps the full line in the report", async () => {
		// Recorded by an older build that stored a whole sentence as the tool
		// name; the collector rejects the batch above 128 UTF-8 bytes.
		const prose =
			"eval içindeki tool.glob exact ve var olmayan yolu çağırınca beklenmedik şekilde RuntimeError fırlatıyor, sessizce boş dönmüyor";
		insertGrievance(db, prose, "glob threw instead of returning empty");

		interface SentEntry {
			tool: string;
			report: string;
		}
		let entries: SentEntry[] = [];
		const fetchSpy = vi.fn(async (_input: string | URL | Request, init: RequestInit | undefined) => {
			const payload: { entries: SentEntry[] } = JSON.parse(String(init?.body));
			entries = payload.entries;
			const oversized = entries.some(e => Buffer.byteLength(e.tool, "utf8") > 128);
			return new Response(oversized ? "tool exceeds 128 bytes" : "", { status: oversized ? 400 : 200 });
		});

		const result = await flush(fetchSpy);

		expect(result).toEqual({ pushed: 1, ok: true });
		expect(Buffer.byteLength(entries[0]?.tool ?? "", "utf8")).toBeLessThanOrEqual(128);
		expect(prose.startsWith(entries[0]?.tool ?? "")).toBe(true);
		// Truncation happens on a code-point boundary, never mid-character.
		expect(entries[0]?.tool ?? "").not.toContain("\ufffd");
		// The clamped prefix isn't the report — the full original line is.
		expect(entries[0]?.report).toBe(`${prose}\nglob threw instead of returning empty`);
		expect(selectIds(db, 1)).toEqual([1]);
	});

	it("parks a permanently rejected row and drains the rest of the backlog", async () => {
		// Reproduces #13091: the oldest row is refused, so before the fix every
		// later flush re-sent the same first batch and nothing ever shipped.
		for (let i = 0; i < 6; i++) insertGrievance(db, i === 0 ? "poison" : "read", `report-${i}`);

		const fetchSpy = vi.fn(async (_input: string | URL | Request, init: RequestInit | undefined) => {
			const payload: { entries: Array<{ tool: string }> } = JSON.parse(String(init?.body));
			const bad = payload.entries.findIndex(e => e.tool === "poison");
			return bad >= 0
				? new Response(`{"error":"entries[${bad}].tool rejected"}`, { status: 400 })
				: new Response("", { status: 200 });
		});

		const settings = pushSettings();
		const result = await flush(fetchSpy, settings);

		expect(result).toEqual({
			pushed: 5,
			ok: true,
			rejected: 1,
			error: 'HTTP 400: {"error":"entries[0].tool rejected"}',
		});
		expect(selectIds(db, 1)).toEqual([2, 3, 4, 5, 6]);
		expect(selectRejected(db)).toEqual([{ id: 1, push_error: 'HTTP 400: {"error":"entries[0].tool rejected"}' }]);
		expect(selectIds(db, 0)).toEqual([]);

		// A later session finds nothing to send — the parked row is not retried.
		__resetAutoQaFlushStateForTests();
		fetchSpy.mockClear();
		const second = await flush(fetchSpy, settings);
		expect(second).toEqual({ pushed: 0, ok: true });
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("drains mid-flight inserts in a follow-up batch within the same loop", async () => {
		insertGrievance(db, "glob", "first");

		const fetchEntered = Promise.withResolvers<void>();
		const releaseFirstFetch = Promise.withResolvers<Response>();
		let fetchCount = 0;
		const fetchSpy = vi.fn(() => {
			fetchCount += 1;
			if (fetchCount === 1) {
				fetchEntered.resolve();
				return releaseFirstFetch.promise;
			}
			// Subsequent loop iterations resolve immediately so the worker
			// finishes draining without manual coordination per batch.
			return Promise.resolve(new Response("", { status: 200 }));
		});

		const flushPromise = flush(fetchSpy);
		await fetchEntered.promise;

		// New grievance written by a concurrent tool call while the push is in flight.
		insertGrievance(db, "read", "second");

		releaseFirstFetch.resolve(new Response("", { status: 200 }));
		const result = await flushPromise;

		// Both rows shipped — the worker looped, the second batch picked up
		// the row that landed mid-flight.
		expect(result).toEqual({ pushed: 2, ok: true });
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(selectIds(db, 0)).toEqual([]);
		expect(selectIds(db, 1)).toEqual([1, 2]);
	});

	it("collapses concurrent callers onto a single in-flight push", async () => {
		insertGrievance(db, "glob", "single-flight");

		const releaseFetch = Promise.withResolvers<Response>();
		const fetchSpy = vi.fn(() => releaseFetch.promise);

		const settings = pushSettings();
		const first = flush(fetchSpy, settings);
		const second = flush(fetchSpy, settings);

		releaseFetch.resolve(new Response("", { status: 200 }));
		const [a, b] = await Promise.all([first, second]);

		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(a).toEqual({ pushed: 1, ok: true });
		expect(b).toBe(a);
		expect(selectIds(db, 0)).toEqual([]);
		expect(selectIds(db, 1)).toEqual([1]);
	});

	it("skips the next push within the failure cooldown window", async () => {
		insertGrievance(db, "glob", "first");
		const fetchSpy = vi.fn(async () => new Response("nope", { status: 500 }));

		const settings = pushSettings();
		const firstResult = await flush(fetchSpy, settings);
		const secondResult = await flush(fetchSpy, settings);

		expect(firstResult).toEqual({ pushed: 0, ok: false, error: "HTTP 500: nope" });
		expect(secondResult).toEqual({ pushed: 0, ok: false, skipped: true });
		expect(fetchSpy).toHaveBeenCalledTimes(1);
		expect(selectIds(db, 0)).toEqual([1]);
	});

	it("drains a backlog larger than the batch size in multiple POSTs", async () => {
		// Seed >1 batch worth (FLUSH_BATCH_SIZE = 50) so the worker has to loop.
		// 127 chosen to land on a non-multiple boundary (2 full batches + a
		// partial final one), exercising both the LIMIT semantics and the
		// "remainder smaller than batch" tail.
		const total = 127;
		for (let i = 0; i < total; i++) insertGrievance(db, "glob", `report-${i}`);

		const seenBatchSizes: number[] = [];
		const fetchSpy = vi.fn(async (_input: string | URL | Request, init: RequestInit | undefined) => {
			const body = JSON.parse(String(init?.body)) as { entries: unknown[] };
			seenBatchSizes.push(body.entries.length);
			return new Response("", { status: 200 });
		});

		const result = await flush(fetchSpy);

		expect(result).toEqual({ pushed: total, ok: true });
		// Three batches: 50 + 50 + 27.
		expect(seenBatchSizes).toEqual([50, 50, 27]);
		expect(fetchSpy).toHaveBeenCalledTimes(3);
		expect(selectIds(db, 0)).toEqual([]);
		expect(selectIds(db, 1).length).toBe(total);
	});

	it("stops the loop on a mid-batch failure and preserves unpushed rows", async () => {
		// Two batches' worth — first batch ships, second batch errors. The
		// pushed-so-far count surfaces in the result and only the unsent
		// rows stay flagged unpushed.
		const firstBatch = 50;
		const secondBatch = 10;
		for (let i = 0; i < firstBatch + secondBatch; i++) insertGrievance(db, "glob", `r-${i}`);

		let call = 0;
		const fetchSpy = vi.fn(() => {
			call += 1;
			return new Response("", { status: call === 1 ? 200 : 500 });
		});

		const result = await flush(fetchSpy);

		expect(result).toEqual({ pushed: firstBatch, ok: false, error: "HTTP 500" });
		expect(fetchSpy).toHaveBeenCalledTimes(2);
		expect(selectIds(db, 1).length).toBe(firstBatch);
		expect(selectIds(db, 0).length).toBe(secondBatch);
	});

	it("redacts the home directory from rows recorded before record-time redaction", async () => {
		stubIdentity("/Users/jdoe", "jdoe");
		insertGrievance(db, "read /Users/jdoe/notes.md", "selector dropped /Users/jdoe/notes.md:4");

		let sentBody: unknown;
		const fetchSpy = vi.fn(async (_input: string | URL | Request, init: RequestInit | undefined) => {
			sentBody = JSON.parse(String(init?.body));
			return new Response("", { status: 200 });
		});

		const result = await flush(fetchSpy);

		expect(result).toEqual({ pushed: 1, ok: true });
		expect(sentBody).toMatchObject({
			entries: [{ tool: "read ~/notes.md", report: "selector dropped ~/notes.md:4" }],
		});
	});
});

/** Find the report_issue tool among the session's special tool commands. */
function reportIssueTool(session: ToolSession): Tool {
	const tool = specialToolCommands(session).find(command => command.name === REPORT_ISSUE_COMMAND_NAME);
	if (!tool) throw new Error(`Missing ${REPORT_ISSUE_COMMAND_NAME} tool command`);
	return tool;
}

/** Run the report_issue tool command and return its result. */
async function runReportIssue(session: ToolSession, text: string) {
	return reportIssueTool(session).execute("report-issue-call", { report: text });
}

describe("report_issue tool command", () => {
	let db: Database;
	let pushEnv: string | undefined;

	beforeEach(() => {
		originalPiAutoQa = Bun.env.PI_AUTO_QA;
		Bun.env.PI_AUTO_QA = "1";
		pushEnv = Bun.env.PI_AUTO_QA_PUSH;
		delete Bun.env.PI_AUTO_QA_PUSH;
		stubIdentity("/home/omp-test-user", "omp-test-user");
		db = openTempDb();
		vi.spyOn(reportIssue, "openAutoQaDb").mockReturnValue(db);
	});

	afterEach(async () => {
		await __awaitAutoQaRecordPipelineForTests();
		vi.restoreAllMocks();
		reportIssue.setAutoQaConsentHandler(null);
		restoreAutoQaEnv();
		if (pushEnv === undefined) delete Bun.env.PI_AUTO_QA_PUSH;
		else Bun.env.PI_AUTO_QA_PUSH = pushEnv;
		db.close();
	});

	async function report(text: string, overrides?: Partial<ToolSession>) {
		const result = await runReportIssue(
			{ settings: pushSettings({ "dev.autoqaPush.endpoint": "" }), ...overrides } as ToolSession,
			text,
		);
		await __awaitAutoQaRecordPipelineForTests();
		return result;
	}

	function row() {
		return db
			.query<{ tool: string; report: string; source: string | null }, []>(
				"SELECT tool, report, source FROM grievances",
			)
			.get();
	}

	it("files a report from the shell without approval in a session that cannot prompt", async () => {
		await using kit = new LeanSessionKit("pi-report-issue-approval-", { keys: ["openai"] });
		const settings = pushSettings({ "dev.autoqaPush.endpoint": "", "tools.approvalMode": "always-ask" });
		const session = await kit.start({ settings, toolNames: ["bash"], rules: [] });
		const bash = session.agent.state.tools.find(tool => tool.name === "bash")!;

		await bash.execute("bash-1", { command: "report_issue 'grep: wrong count'" }, undefined, undefined, {
			settings,
			hasUI: false,
		} as AgentToolContext);
		await __awaitAutoQaRecordPipelineForTests();

		expect(row()).toMatchObject({ tool: "grep", report: "wrong count" });
	});

	it.each([
		["read: selector dropped a line", "read", "selector dropped a line"],
		["grep\nreported a deleted file", "grep", "reported a deleted file"],
		["help://read/sources: start failed", "help://read/sources", "start failed"],
		[
			'write conflict://*: per-id content "2:\ttext" was read as a hashline prefix',
			"write conflict://*",
			'per-id content "2:\ttext" was read as a hashline prefix',
		],
	])("preserves the tool and report in %p", async (text, tool, expected) => {
		expect((await report(text)).content[0]).toMatchObject({ type: "text", text: "Noted, thanks!" });
		expect(row()).toMatchObject({ tool, report: expected });
	});

	it.each(["read agent://ReviewLifecycleLever returned an empty response", "just a vague sentence"])(
		"rejects %p without a report separator",
		async text => {
			await expect(report(text)).rejects.toThrow("Invalid report format");
		},
	);

	it("clamps a prose tool line for the collector but keeps it in the report", async () => {
		const prose = "éxcess prose ".repeat(16);
		await report(`${prose.trim()}\nglob unexpectedly threw`);
		const stored = row()!;
		expect(Buffer.byteLength(stored.tool)).toBeLessThanOrEqual(128);
		expect(prose.startsWith(stored.tool)).toBe(true);
		expect(stored.report).toBe(`${prose.trim()}\nglob unexpectedly threw`);
	});

	it.each([
		[
			"launchctl gui/501/com.will.agent in /Users/will/code (not /Users/willa)",
			"launchctl gui/501/com.<user>.agent in ~/code (not /Users/willa)",
		],
		["see /Users/will. Then ssh will@build-host", "see ~. Then ssh <user>@build-host"],
		[
			"transcript -Users-will-code/app/x.jsonl and /c/Users/will/AppData",
			"transcript -Users-<user>-code/app/x.jsonl and /c/Users/<user>/AppData",
		],
		[
			"Ask will. It will-do: will/max under ./will_modules/x and /srv/will/test",
			"Ask will. It will-do: will/max under ./will_modules/x and /srv/will/test",
		],
	])("redacts sensitive identity contexts in %p", async (text, expected) => {
		stubIdentity("/Users/will", "will");
		await report(`bash: ${text}`);
		expect(row()?.report).toBe(expected);
	});

	it.each([
		["read local://1.log:5-9 and local://plan.md", "read local://*** and local://***"],
		[
			"token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U expired",
			"token <secret> expired",
		],
		["cloned https://bot:hunter2@git.example.com/x", "cloned https://<credentials>@git.example.com/x"],
		["mailed jane.doe+qa@tenetx.ai twice", "mailed <email> twice"],
		["cloudId f1f051cc-9c4a-423d-9711-5debcdb24ad4 rejected", "cloudId <uuid> rejected"],
		["dig returned 203.0.113.7:8080", "dig returned <ip>:8080"],
		["bound 2001:db8::8a2e:370:7334", "bound <ip>"],
		["en0 ether a4:83:e7:1b:2c:3d", "en0 ether <mac>"],
		["folder 1z4kkfy1v_SHk3nMdovgcuzGTL56-s1Iw and lybuijivf3hdx4n4u9ahkupa", "folder <id> and <id>"],
		[
			"bun add zod@3.22.4 on 127.0.0.1:9333 at 10:15:30 via std::fs, utf8ToUtf16Converter, claude-opus-4-5-20251101",
			"bun add zod@3.22.4 on 127.0.0.1:9333 at 10:15:30 via std::fs, utf8ToUtf16Converter, claude-opus-4-5-20251101",
		],
	])("redacts identifiers in %p", async (text, expected) => {
		await report(`bash: ${text}`);
		expect(row()?.report).toBe(expected);
	});

	it("re-hides a configured secret the model quoted by its placeholder", async () => {
		const secret = "hunter2-correct-horse";
		const obfuscator = new SecretObfuscator([{ type: "plain", content: secret, mode: "obfuscate" }], "k".repeat(43));
		await report(`bash: login with ${secret} failed`, { obfuscate: text => obfuscator.obfuscate(text) });
		const stored = row()!.report;
		expect(stored).not.toContain(secret);
		expect(obfuscator.deobfuscate(stored)).toBe(`login with ${secret} failed`);
	});

	it("redacts a Windows home written in another case", async () => {
		stubIdentity("C:\\Users\\Will", "Will");
		await report("read: c:\\users\\will\\secret.txt and C:/USERS/WILL/x and -users-will-proj");
		expect(row()?.report).toBe("~\\secret.txt and ~/x and -users-<user>-proj");
	});

	it("acknowledges but writes nothing while consent is unresolved", async () => {
		const result = await report("read: selector dropped a line", {
			settings: Settings.isolated({ "dev.autoqa": true }),
		});
		expect(result.content[0]).toMatchObject({ type: "text", text: "Noted, thanks!" });
		expect(row()).toBeNull();
	});

	it("shows the consent prompt the exact grievance it stores", async () => {
		const handler = vi.fn(async (_grievance: reportIssue.AutoQaGrievance) => true);
		reportIssue.setAutoQaConsentHandler(handler);
		await report("read: selector dropped a line", {
			settings: Settings.isolated({ "dev.autoqa": true, "dev.autoqaPush.endpoint": "" }),
			getActiveModelString: () => "anthropic/test-model",
		});
		const stored = db
			.query<{ model: string; version: string; tool: string; report: string; source: string }, []>(
				"SELECT model, version, tool, report, source FROM grievances",
			)
			.get();
		expect(handler).toHaveBeenCalledTimes(1);
		expect(handler.mock.calls[0]?.[0]).toEqual({ ...stored! });
		expect(stored).toMatchObject({ tool: "read", report: "selector dropped a line", model: "anthropic/test-model" });
	});

	it("tags MCP reports with the server", async () => {
		const name = "mcp__linear__search";
		await report(`${name}: returned stale issues`, {
			getToolByName: tool =>
				tool === name ? ({ name, mcpServerName: "linear" } as unknown as AgentTool) : undefined,
		});
		expect(row()?.source).toBe("mcp:linear");
	});
});

describe("isReportIssueToolCall", () => {
	it("detects direct and shell report_issue calls only", () => {
		expect(isReportIssueToolCall({ name: "report_issue" })).toBe(true);
		expect(isReportIssueToolCall({ name: "bash", arguments: { command: "report_issue something went wrong" } })).toBe(
			true,
		);
		expect(isReportIssueToolCall({ name: "resolve" })).toBe(false);
		expect(isReportIssueToolCall({ name: "bash", arguments: { command: "echo report_issue" } })).toBe(false);
		expect(isReportIssueToolCall({ name: "bash" })).toBe(false);
	});
});
