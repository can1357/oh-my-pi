import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, AgentTool, AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { Message } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ReadArgsSchema } from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { resolveToolCallIntent } from "@oh-my-pi/pi-coding-agent/job-widgets/intent";
import type { ClientBridge } from "@oh-my-pi/pi-coding-agent/session/client-bridge";
import type { CustomEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { AgentStorageApi } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { createSpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/access";
import { SpotlightClient, spotlightAccess } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { type CalledToolResult, shapeCalledTool, shapeToolText } from "@oh-my-pi/pi-coding-agent/spotlight/index";
import { buildCallContext, callSummary } from "@oh-my-pi/pi-coding-agent/spotlight/context";
import { RecordingScorer } from "@oh-my-pi/pi-coding-agent/spotlight/scorer";
import { readArtifactText } from "@oh-my-pi/pi-coding-agent/spotlight/sink";
import {
	SpotlightExperiment,
	type SpotlightExperimentOptions,
	startSpotlightExperiment,
} from "@oh-my-pi/pi-coding-agent/spotlight/session";
import { countTokens, SHAPE_INTENT_PROBE, SHAPE_PROBE } from "@oh-my-pi/pi-coding-agent/spotlight/shape/shape";
import { SPOTLIGHT_ENTRY } from "@oh-my-pi/pi-coding-agent/spotlight/types";
import { StencilCredential } from "@oh-my-pi/pi-coding-agent/stencil/credential";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { reasonShows, type SpotlightReason, spotlightDetails } from "@oh-my-pi/pi-coding-agent/tools/details/spotlight";
import { formatOutputNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";
import { CLIENT_IDENTITY, removeWithRetries } from "@oh-my-pi/pi-utils";
import { asGlobalFetch, mockFetch } from "../helpers/fetch-mock";

const tmpDirs: string[] = [];

async function tmpDir(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "spotlight-wire-"));
	tmpDirs.push(dir);
	return dir;
}

function entries(manager: SessionManager, type: string): Record<string, unknown>[] {
	return manager
		.getEntries()
		.filter(
			(entry): entry is CustomEntry<Record<string, unknown>> => entry.type === "custom" && entry.customType === type,
		)
		.map(entry => entry.data ?? {});
}

afterEach(async () => {
	vi.restoreAllMocks();
	for (const dir of tmpDirs.splice(0)) await removeWithRetries(dir);
});

/**
 * A ranking endpoint stand-in: `score` rates each item, or `hang` lets the request run into its timeout.
 */
function fakeSpotlight(options: {
	score?: (item: string) => number;
	hang?: boolean;
	/** Sees each ranking request's `source`. */
	onSource?: (source: string) => void;
}): typeof fetch {
	return (async (_url: string | URL | Request, init?: RequestInit) => {
		const body = JSON.parse(requestBodyText(init)!) as {
			items: string[];
			questions: Record<string, unknown>;
			source: string;
		};
		options.onSource?.(body.source);
		if (options.hang) {
			const aborted = Promise.withResolvers<never>();
			init?.signal?.addEventListener("abort", () => aborted.reject(init.signal?.reason));
			return aborted.promise;
		}
		const answers: Record<string, { scores: number[] }> = {};
		for (const id in body.questions) answers[id] = { scores: body.items.map(item => options.score?.(item) ?? 0) };
		return Response.json({ answers, usage: { input_tokens: 123 } });
	}) as typeof fetch;
}

function spotlightClient(spotlightFetch: typeof fetch, timeoutMs = 2_000): SpotlightClient {
	const credential = new StencilCredential();
	vi.spyOn(credential, "resolve").mockResolvedValue("test-token");
	return new SpotlightClient({
		url: "http://spotlight.test/v1/spotlight",
		timeoutMs,
		credential,
		fetch: spotlightFetch,
	});
}

/** Spotlight scoring items that contain `match` 1 and every other item `low`. */
function matchClient(match: string, low: number): SpotlightClient {
	return spotlightClient(fakeSpotlight({ score: item => (item.includes(match) ? 1 : low) }));
}

/** Scores one item through a fresh scorer, as one shaped call would. */
async function scoreOnce(client: SpotlightClient) {
	const scorer = new RecordingScorer(client, "low");
	return {
		scores: await scorer.score(["a"], buildCallContext([], "x", "./ingest.sh", undefined)),
		usage: scorer.usage,
	};
}

/** A tool session with the experiment on, shaping the tools `shares.tools` names (default all). */
async function experimentSession(
	client = spotlightClient(fakeSpotlight({})),
	overrides: Record<string, unknown> = {},
	shares: SpotlightExperimentOptions = {},
): Promise<{ session: ToolSession; manager: SessionManager }> {
	return toolSession(overrides, manager => new SpotlightExperiment(client, "low", manager, shares));
}

/** A session with the experiment on that shapes no tool: every result is the plain one shaping counts against. */
function plainSession(
	overrides: Record<string, unknown> = {},
): Promise<{ session: ToolSession; manager: SessionManager }> {
	return experimentSession(undefined, overrides, { tools: [] });
}

async function toolSession(
	overrides: Record<string, unknown>,
	experiment?: (manager: SessionManager) => SpotlightExperiment,
): Promise<{ session: ToolSession; manager: SessionManager }> {
	const cwd = await tmpDir();
	const manager = SessionManager.inMemory(cwd);
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({
			"bashInterceptor.enabled": false,
			"bash.direnv": "off",
			"read.summarize.minTotalLines": 0,
			"read.summarize.unfoldUntil": 0,
			"read.summarize.unfoldLimit": 0,
			...overrides,
		}),
		spotlight: experiment?.(manager),
	};
	return { session, manager };
}

function resultText(result: AgentToolResult<unknown>): string {
	return result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
}

function bashOutput(output: string): bashExecutor.BashResult {
	const lines = output.split("\n").length;
	return {
		output,
		exitCode: 0,
		cancelled: false,
		truncated: false,
		totalLines: lines,
		totalBytes: output.length,
		outputLines: lines,
		outputBytes: output.length,
	};
}

const LONG_LOG = Array.from({ length: 400 }, (_, i) =>
	i === 200
		? "ERROR: connection refused at db.ts:42"
		: `step ${i + 1}: worker-${i % 7} synced ${(i * 37) % 1000} rows from shard-${i % 5} in ${(i * 13) % 90}ms`,
).join("\n");

describe("spotlight shaping hooks", () => {
	const SOURCE =
		"export function alpha(value: string): string {\n\tconst clean = value.trim();\n\treturn clean.toUpperCase();\n}\n\nexport function beta(): number {\n\tconst one = 1;\n\treturn one + 1;\n}\n";

	it("reads a short source file whole with the experiment on, but summarizes it with the experiment off", async () => {
		const on = await experimentSession();
		const off = await toolSession({});
		for (const { session } of [on, off]) await Bun.write(path.join(session.cwd, "fixture.ts"), SOURCE);

		const onText = resultText(await new ReadTool(on.session).execute("r1", { path: "fixture.ts" }));
		const offText = resultText(await new ReadTool(off.session).execute("r1", { path: "fixture.ts" }));

		expect(onText).toContain("const clean = value.trim();");
		expect(offText).not.toContain("const clean = value.trim();");
		expect(offText).toContain("export function alpha(value: string): string { … }");
		const [entry] = entries(on.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({ toolCallId: "r1", tool: "read", steps: ["none"] });
		expect(entry.outChars).toBe(entry.inChars);
	});

	it("outlines a whole source file past one read page, with real line numbers", async () => {
		const { session, manager } = await experimentSession(undefined, { readLineNumbers: true });
		const blocks = Array.from(
			{ length: 150 },
			(_, i) =>
				`export function step${i}(input: number[]): number {\n${Array.from({ length: 12 }, (_, j) => `\tconst value${j} = input.reduce((sum, item) => sum + item * ${j + 1}, ${i});`).join("\n")}\n\treturn value0;\n}\n`,
		);
		const source = `${blocks.join("\n")}\nexport function lateTarget(): string {\n\treturn "late";\n}\n`;
		const lateLine = source.split("\n").indexOf("export function lateTarget(): string {") + 1;
		expect(source.length).toBeGreaterThan(100 * 1024);
		await Bun.write(path.join(session.cwd, "big.ts"), source);

		const text = resultText(await new ReadTool(session).execute("r2", { path: "big.ts" }));

		// `N|` line numbers or `N:` hashline rows, depending on the session's edit mode.
		expect(text).toMatch(new RegExp(`(^|\\n)${lateLine}[|:]export function lateTarget\\(\\): string \\{`));
		expect(text.length).toBeLessThan(source.length / 2);
		const [entry] = entries(manager, SPOTLIGHT_ENTRY.shape);
		expect(entry.steps).toContain("outline");
	});

	it("runs bash without the output minimizer only while the experiment is on", async () => {
		const execute = vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput("done"));
		for (const { session } of [await toolSession({}), await experimentSession()]) {
			await new BashTool(session).execute("b1", { command: "git status" });
		}
		expect(execute.mock.calls.map(call => call[1]?.minimize)).toEqual([true, false]);
	});

	it("cuts a long bash output to the lines Spotlight ranks highest and journals its size", async () => {
		const client = matchClient("ERROR", 0);
		const { session, manager } = await experimentSession(client);
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));

		const text = resultText(await new BashTool(session).execute("b2", { command: "./ingest.sh" }));

		expect(text).toContain("ERROR: connection refused at db.ts:42");
		expect(text).toMatch(/local:\/\/\d+\.log/);
		expect(text).not.toContain("step 300:");
		const [entry] = entries(manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({ toolCallId: "b2", tool: "bash", inChars: LONG_LOG.length });
		expect(entry.steps).not.toEqual(["none"]);
		expect(entry.outChars as number).toBeLessThan(LONG_LOG.length);
		expect(entry.spotlight).toMatchObject({ failures: 0, tokens: 123 });
		expect(entry.error).toBeUndefined();
	});

	it("keeps a trace on the result: tokens saved, the original as an artifact, its heat and kept lines", async () => {
		const client = matchClient("ERROR", 0.1);
		const { session, manager } = await experimentSession(client);
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));

		const cut = await new BashTool(session).execute("b4", { command: "./ingest.sh" });
		const trace = cut.details?.spotlight;
		if (!trace?.original) throw new Error("a cut result carries its original");
		expect(trace).toMatchObject({ tool: "bash", inChars: LONG_LOG.length });
		expect(trace.savedTokens).toBe(trace.inTokens - trace.outTokens);
		expect(trace.savedTokens).toBeGreaterThan(0);
		expect(await readArtifactText(manager, trace.original.url)).toBe(LONG_LOG);
		// Line 201 is the error: the hottest line, and shown to the agent; most of the log was not. The rest tie, so
		// they share one rank.
		const heat = trace.original.heat;
		expect(heat[200]).toBe("9");
		expect(new Set([...heat.slice(0, 200), ...heat.slice(201)])).toEqual(new Set([heat[0]]));
		expect(heat[0]).not.toBe("9");
		const kept = trace.original.kept;
		expect(kept.some(([from, to]) => from <= 201 && 201 <= to)).toBe(true);
		expect(kept.reduce((n, [from, to]) => n + to - from + 1, 0)).toBeLessThan(200);
		// Why each line was shown or hidden, over the lines the heat covers, agreeing with the kept runs.
		const why = trace.original.why ?? "";
		expect(why).toHaveLength(trace.original.heat.length);
		const isKept = (line: number) => kept.some(([from, to]) => from <= line && line <= to);
		[...why].forEach((reason, i) => {
			if (reason !== "-") expect(reasonShows(reason as SpotlightReason)).toBe(isKept(i + 1));
		});
		expect(reasonShows(why[200] as SpotlightReason)).toBe(true);
		// Each line the agent saw stands for an original line, a hidden run, or nothing; the error is one of them.
		const map = trace.original.map ?? [];
		expect(map).toContain(201);
		for (const entry of map) {
			if (typeof entry === "number") expect(isKept(entry)).toBe(true);
			else if (entry) for (let line = entry[0]; line <= entry[1]; line++) expect(isKept(line)).toBe(false);
		}

		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput("done"));
		const kept2 = await new BashTool(session).execute("b5", { command: "true" });
		expect(kept2.details?.spotlight).toMatchObject({ steps: ["none"], savedTokens: 0 });
		expect(kept2.details?.spotlight?.original).toBeUndefined();
	});

	it("sends the intent-grounded probe when the call has an intent and falls back to SHAPE_PROBE when empty", async () => {
		const probes: string[] = [];
		const client = spotlightClient((async (_url: string | URL | Request, init?: RequestInit) => {
			const body = JSON.parse(requestBodyText(init)!) as {
				items: string[];
				questions: Record<string, { probe: string }>;
			};
			probes.push(body.questions.line.probe);
			return Response.json({
				answers: { line: { scores: body.items.map(() => 0.5) } },
				usage: { input_tokens: 42 },
			});
		}) as typeof fetch);

		const withIntent = new RecordingScorer(client, "med");
		await withIntent.score(["a", "b"], buildCallContext([], "x", "rg foo", "find foo callers"));
		expect(withIntent.params?.probe).toBe(SHAPE_INTENT_PROBE);

		const withoutIntent = new RecordingScorer(client, "med");
		await withoutIntent.score(["a", "b"], buildCallContext([], "x", "rg foo", "   "));
		expect(withoutIntent.params?.probe).toBe(SHAPE_PROBE);

		expect(probes).toEqual([SHAPE_INTENT_PROBE, SHAPE_PROBE]);
	});

	it("ranks evidence at the end of a long item against the rest of the output in one request", async () => {
		const scorer = new RecordingScorer(matchClient("sentinel", 0.1), "med");
		const ctx = buildCallContext([], "x", "cat audit.jsonl", "find sentinel");
		const scores = await scorer.score(["normal entry", `${"payload ".repeat(15_000)}sentinel`, "done"], ctx);
		expect(scores).toEqual([0.1, 1, 0.1]);
		expect(scorer.usage).toMatchObject({ calls: 1, tokens: 123 });
	});

	it("falls back to unranked shaping when Spotlight times out, and the call still returns its output", async () => {
		const client = spotlightClient(fakeSpotlight({ hang: true }), 30);
		const scorer = new RecordingScorer(client, "low");
		const ctx = buildCallContext([], "x", "./ingest.sh", undefined);
		expect(await scorer.score(["a", "b"], ctx)).toBeNull();
		expect(scorer.usage).toMatchObject({ calls: 1, failures: 1, failureCauses: { timeout: 1 } });

		const { session, manager } = await experimentSession(client);
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));
		const result = await new BashTool(session).execute("b3", { command: "./ingest.sh" });

		expect(result.isError).toBeUndefined();
		expect(resultText(result)).toContain(LONG_LOG.slice(LONG_LOG.lastIndexOf("\n") + 1));
		const [entry] = entries(manager, SPOTLIGHT_ENTRY.shape);
		expect(entry.spotlight).toMatchObject({ failures: 1, failureCauses: { timeout: 1 } });
		expect(entry.error).toBeUndefined();
	});

	it("reports a lost Stencil credential once per loss, not on access checks, and again after a re-sign-in", async () => {
		const credential = new StencilCredential();
		const tokens: (string | null)[] = [null, null, null, "test-token", null];
		vi.spyOn(credential, "resolve").mockImplementation(async () => tokens.shift() ?? null);
		const client = new SpotlightClient({
			url: "http://spotlight.test/v1/spotlight",
			timeoutMs: 2_000,
			credential,
			fetch: fakeSpotlight({ score: () => 0.5 }),
		});
		let missing = 0;
		client.onCredentialMissing = () => missing++;
		const score = () => scoreOnce(client);

		// A background check leaves it to the first ranking to report a missing credential.
		await client.probeAccess();
		expect(missing).toBe(0);
		const unsigned = await score();
		expect(unsigned.scores).toBeNull();
		expect(unsigned.usage.failureCauses).toEqual({ no_credential: 1 });
		expect(missing).toBe(1);
		expect((await score()).scores).toBeNull();
		expect(missing).toBe(1);
		expect((await score()).scores).toEqual([0.5]);
		expect((await score()).scores).toBeNull();
		expect(missing).toBe(2);
	});
});

describe("Spotlight request transport", () => {
	it.each([undefined, "whiskers-1.0.0", "local-ranker"])("sends the configured Spotlight model %s", async model => {
		const url = "http://spotlight.test/v1/spotlight";
		const settings = Settings.isolated({
			"spotlight.experiment.enabled": true,
			"spotlight.url": url,
			...(model && { "spotlight.model": model }),
		});
		const credential = new StencilCredential();
		vi.spyOn(credential, "resolve").mockResolvedValue("test-token");
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch((input, init) => {
				expect(String(input)).toBe(url);
				expect(JSON.parse(requestBodyText(init)!).model).toBe(model ?? "whiskers-latest");
				return Response.json({ answers: { q: { scores: [1] } }, usage: { input_tokens: 1 } });
			}),
		);
		const client = createSpotlightClient(settings, { credential });
		await client.rank({ state: {}, source: "read", items: ["x"], questions: { q: "?" } });
	});
	it.each([
		{ name: "plain", item: "🔭", encoding: null },
		{ name: "zstd", item: "🔭\t星\n".repeat(130_000), encoding: "zstd" },
	])("round-trips $name Unicode JSON with the original bearer", async ({ item, encoding }) => {
		const client = spotlightClient(
			asGlobalFetch((_url, init) => {
				const headers = new Headers(init?.headers);
				expect(headers.get("authorization")).toBe("Bearer test-token");
				expect(headers.get("content-type")).toBe("application/json");
				expect(headers.get("content-encoding")).toBe(encoding);
				expect(JSON.parse(requestBodyText(init)!)).toMatchObject({
					items: [item],
					questions: { q: { probe: "?" } },
				});
				return Response.json({ answers: { q: { scores: [1] } }, usage: { input_tokens: 1 } });
			}),
		);
		expect((await client.rank({ state: {}, source: "read", items: [item], questions: { q: "?" } })).scores).toEqual({
			q: [1],
		});
	});

	it("names omp and the live session on each ranking, and no session outside one", async () => {
		const sent: Headers[] = [];
		const credential = new StencilCredential();
		vi.spyOn(credential, "resolve").mockResolvedValue("test-token");
		let sessionId: string | undefined = "session-1";
		const client = new SpotlightClient({
			url: "http://spotlight.test/v1/spotlight",
			timeoutMs: 2_000,
			credential,
			sessionId: () => sessionId,
			fetch: asGlobalFetch((_url, init) => {
				sent.push(new Headers(init?.headers));
				return Response.json({ answers: { q: { scores: [1] } }, usage: { input_tokens: 1 } });
			}),
		});
		const rank = () => client.rank({ state: {}, source: "read", items: ["x"], questions: { q: "?" } });
		await rank();
		sessionId = "session-2";
		await rank();
		sessionId = undefined;
		await rank();
		expect(sent.map(headers => headers.get("x-stencil-client"))).toEqual([
			CLIENT_IDENTITY,
			CLIENT_IDENTITY,
			CLIENT_IDENTITY,
		]);
		expect(sent.map(headers => headers.get("x-session-id"))).toEqual(["session-1", "session-2", null]);
	});

	it("does not upload a large request after caller cancellation", async () => {
		const sent = vi.fn(() => new Response(null, { status: 500 }));
		const client = spotlightClient(asGlobalFetch(sent));
		const controller = new AbortController();
		const result = client.rank(
			{ state: {}, source: "read", items: ["x".repeat(1_300_000)], questions: { q: "?" } },
			controller.signal,
		);
		controller.abort();
		await expect(result).rejects.toMatchObject({ status: 0, code: "transport" });
		expect(sent).not.toHaveBeenCalled();
	});

	it("rejects compressible JSON above the UTF-8 byte limit before sending", async () => {
		const sent = vi.fn(() => new Response(null, { status: 500 }));
		const client = spotlightClient(asGlobalFetch(sent));
		await expect(
			client.rank({ state: {}, source: "read", items: ["🔭".repeat(8 * 1024 * 1024)], questions: { q: "?" } }),
		).rejects.toMatchObject({ status: 413, code: "payload_too_large" });
		expect(sent).not.toHaveBeenCalled();
	});
});

/** Cloud's refusals of an account that omp must not meet again on every ranking. */
const ACCOUNT_REFUSALS = [
	{ status: 403, error: "waitlisted", message: "This Stencil account does not have Stencil Cloud access yet." },
	{ status: 402, error: "plan_required", message: "An active omp pass plan is required to use this endpoint." },
];

describe("spotlight access denial", () => {
	it.each(ACCOUNT_REFUSALS)(
		"stops asking after a $status $error, says so once, and asks again for another account",
		async refusal => {
			const credential = new StencilCredential();
			let token = "refused-account";
			vi.spyOn(credential, "resolve").mockImplementation(async () => token);
			const sent: (string | null)[] = [];
			const denying = (async (_url: string | URL | Request, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				sent.push(headers.get("user-agent"));
				if (headers.get("authorization") === "Bearer refused-account") {
					return Response.json({ error: refusal.error, message: refusal.message }, { status: refusal.status });
				}
				return Response.json({ answers: { line: { scores: [0.5] } }, usage: { input_tokens: 1 } });
			}) as typeof fetch;
			const client = new SpotlightClient({
				url: `http://refused-${refusal.status}.test/v1/spotlight`,
				timeoutMs: 2_000,
				credential,
				fetch: denying,
			});
			const denied: string[] = [];
			client.onAccessDenied = reason => denied.push(reason);
			const score = () => scoreOnce(client);

			for (let call = 0; call < 3; call++) {
				const result = await score();
				expect(result.scores).toBeNull();
				expect(result.usage.failureCauses).toEqual({ [refusal.error]: 1 });
			}
			await client.probeAccess();
			expect(sent).toHaveLength(1);
			expect(sent[0]).toStartWith("omp/");
			expect(denied).toEqual([refusal.message]);

			token = "admitted-account";
			expect((await score()).scores).toEqual([0.5]);
			expect(sent).toHaveLength(2);
		},
	);
});

describe("spotlight access verdicts in agent.db", () => {
	/** agent.db's cache table as another omp process sees it: rows expire at their `expiresAtSec`. */
	const agentDb = () => {
		const rows = new Map<string, { value: string; expiresAtSec: number }>();
		const open = () =>
			({
				getCache: (key: string) => {
					const row = rows.get(key);
					return row && row.expiresAtSec * 1000 > Date.now() ? row.value : null;
				},
				setCache: (key: string, value: string, expiresAtSec: number) => rows.set(key, { value, expiresAtSec }),
			}) as unknown as AgentStorageApi;
		return { rows, storage: open(), open };
	};
	const jwt = (claims: Record<string, unknown>) =>
		`e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
	const client = (
		url: string,
		token: string,
		storage: AgentStorageApi,
		fetchImpl: typeof fetch,
		probeLockPath?: string,
	) => {
		const credential = new StencilCredential();
		vi.spyOn(credential, "resolve").mockResolvedValue(token);
		return new SpotlightClient({ url, timeoutMs: 2_000, credential, fetch: fetchImpl, storage, probeLockPath });
	};

	it("grants a login token's account until the token expires, and a probe asks only while unknown", async () => {
		const url = "http://granted-db.test/v1/spotlight";
		const exp = Math.floor(Date.now() / 1000) + 3_600;
		const token = jwt({ sub: "account-1", exp });
		const { rows, storage, open } = agentDb();
		const answer = vi.fn((input: unknown, init?: RequestInit) => {
			expect(input).toBe(url);
			expect(init?.method).toBe("GET");
			expect(init?.body).toBeUndefined();
			expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
			return new Response(null, { status: 204 });
		});
		expect(spotlightAccess(url, token, storage)).toBe("unknown");

		await client(url, token, storage, asGlobalFetch(answer)).probeAccess();
		expect(answer).toHaveBeenCalledTimes(1);
		expect([...rows.values()].map(row => row.expiresAtSec)).toEqual([exp]);
		// A refreshed token and a separately opened handle reuse the stored verdict.
		const refreshed = jwt({ sub: "account-1", exp: exp + 60 });
		const reopened = open();
		expect(spotlightAccess(url, refreshed, reopened)).toBe("granted");
		await client(url, refreshed, reopened, asGlobalFetch(answer)).probeAccess();
		expect(answer).toHaveBeenCalledTimes(1);
		// This process holds no verdict of its own: without agent.db the account is still unknown.
		expect(spotlightAccess(url, refreshed)).toBe("unknown");
	});

	it("coalesces concurrent cold checks across clients with separate cache handles", async () => {
		const url = "http://concurrent-db.test/v1/spotlight";
		const token = "shared-key";
		const { storage, open } = agentDb();
		const other = open();
		const lockPath = path.join(await tmpDir(), "spotlight-access");
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const answer = vi.fn(async () => {
			started.resolve();
			await release.promise;
			return new Response(null, { status: 204 });
		});
		const fetch = asGlobalFetch(answer);
		const first = client(url, token, storage, fetch, lockPath).probeAccess();
		await started.promise;
		const sameHandle = client(url, token, storage, fetch, lockPath).probeAccess();
		const separateHandle = client(url, token, other, fetch, lockPath).probeAccess();
		await Promise.resolve();
		release.resolve();
		await Promise.all([first, sameHandle, separateHandle]);
		expect(answer).toHaveBeenCalledTimes(1);
		expect(spotlightAccess(url, token, other)).toBe("granted");
	});

	it("caches a ranking-only endpoint's inconclusive response without granting or blocking real ranks", async () => {
		const url = "http://legacy-db.test/v1/spotlight";
		const token = "legacy-key";
		const { storage, open } = agentDb();
		const response = vi.fn((_url: unknown, init?: RequestInit) =>
			init?.method === "GET"
				? new Response("OK")
				: Response.json({ answers: { line: { scores: [0.5] } }, usage: { input_tokens: 1 } }),
		);
		const fetch = asGlobalFetch(response);
		await client(url, token, storage, fetch).probeAccess();
		const second = open();
		expect(spotlightAccess(url, token, second)).toBe("unknown");
		await client(url, token, second, fetch).probeAccess();
		expect(response).toHaveBeenCalledTimes(1);
		expect((await scoreOnce(client(url, token, second, fetch))).scores).toEqual([0.5]);
		expect(response).toHaveBeenCalledTimes(2);
	});

	it.each(ACCOUNT_REFUSALS)(
		"keeps a $status $error another process met from being sent again, without storing the API key",
		async refusal => {
			const url = `http://denied-db-${refusal.status}.test/v1/spotlight`;
			const apiKey = "sk-stencil-denied-db";
			const { rows, storage, open } = agentDb();
			const deny = vi.fn(async () =>
				Response.json({ error: refusal.error, message: refusal.message }, { status: refusal.status }),
			);
			await client(url, apiKey, storage, asGlobalFetch(deny)).probeAccess();
			expect(deny).toHaveBeenCalledTimes(1);
			expect([...rows.keys()].join(" ")).not.toContain(apiKey);

			const other = open();
			await expect(
				client(url, apiKey, other, asGlobalFetch(deny)).rank({
					state: {},
					source: "test",
					items: ["line"],
					questions: { q: "probe" },
				}),
			).rejects.toMatchObject({ status: refusal.status, code: refusal.error });
			expect(deny).toHaveBeenCalledTimes(1);
			expect(spotlightAccess(url, apiKey, other)).toBe("denied");
		},
	);

	it("lifts a 402 within a minute once the account subscribes, re-checking with a bodyless GET", async () => {
		const url = "http://plan-recheck-db.test/v1/spotlight";
		const apiKey = "sk-stencil-plan-recheck";
		const { storage, open } = agentDb();
		let subscribed = false;
		const answer = vi.fn(async (_url: unknown, init?: RequestInit) => {
			if (!subscribed) {
				return Response.json(
					{ error: "plan_required", message: "An active omp pass plan is required." },
					{ status: 402 },
				);
			}
			if (init?.method === "GET") return new Response(null, { status: 204 });
			return Response.json({ answers: { line: { scores: [0.5] } }, usage: { input_tokens: 1 } });
		});
		const fetch = asGlobalFetch(answer);
		await client(url, apiKey, storage, fetch).probeAccess();
		expect(spotlightAccess(url, apiKey, storage)).toBe("denied");

		subscribed = true;
		// Before the re-check is due, nothing is sent.
		const ranker = client(url, apiKey, open(), fetch);
		expect((await scoreOnce(ranker)).scores).toBeNull();
		expect(answer).toHaveBeenCalledTimes(1);

		const now = Date.now() + 61_000;
		vi.spyOn(Date, "now").mockReturnValue(now);
		const later = open();
		expect(spotlightAccess(url, apiKey, later)).toBe("unknown");
		await client(url, apiKey, later, fetch).probeAccess();
		expect(answer).toHaveBeenCalledTimes(2);
		expect(answer.mock.calls[1][1]?.method).toBe("GET");
		expect(spotlightAccess(url, apiKey, open())).toBe("granted");
		expect((await scoreOnce(client(url, apiKey, open(), fetch))).scores).toEqual([0.5]);
	});

	it("re-checks a due 402 from a refused ranking without sending the ranking", async () => {
		const url = "http://plan-rank-recheck-db.test/v1/spotlight";
		const apiKey = "sk-stencil-plan-rank-recheck";
		const { storage, open } = agentDb();
		let subscribed = false;
		const answer = vi.fn(async (_url: unknown, init?: RequestInit) => {
			if (!subscribed) return Response.json({ error: "plan_required", message: "No plan." }, { status: 402 });
			if (init?.method === "GET") return new Response(null, { status: 204 });
			return Response.json({ answers: { line: { scores: [0.5] } }, usage: { input_tokens: 1 } });
		});
		const fetch = asGlobalFetch(answer);
		await client(url, apiKey, storage, fetch).probeAccess();
		subscribed = true;
		vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);

		const ranker = client(url, apiKey, open(), fetch);
		expect((await scoreOnce(ranker)).scores).toBeNull();
		// Joins the background re-check the refused ranking started.
		await ranker.probeAccess();
		expect(answer.mock.calls.slice(1).map(call => call[1]?.method)).toEqual(["GET"]);
		expect((await scoreOnce(ranker)).scores).toEqual([0.5]);
	});
});

describe("spotlight refusals from in front of Cloud", () => {
	const CLOUDFLARE_BLOCK = `<!DOCTYPE html>
<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->
<head><title>Attention Required! | Cloudflare</title><style>body { color: red }</style></head>
<body><h1 data-translate="block_headline">Sorry, you have been blocked</h1></body></html>`;

	it.each([
		{
			page: "a firewall block page",
			response: () =>
				new Response(CLOUDFLARE_BLOCK, {
					status: 403,
					headers: { "content-type": "text/html; charset=UTF-8", "cf-ray": "a66f364ecaff50f2-MRS" },
				}),
			message: "spotlight HTTP 403: Attention Required! | Cloudflare (cf-ray a66f364ecaff50f2-MRS)",
		},
		{
			page: "a challenge",
			response: () =>
				new Response("<!DOCTYPE html><html><head><title>Just a moment...</title></head></html>", {
					status: 403,
					headers: { "content-type": "text/html", "cf-mitigated": "challenge", "cf-ray": "8f00-AMS" },
				}),
			message: "spotlight HTTP 403: Cloudflare challenged the request (cf-ray 8f00-AMS)",
		},
	])("names $page in one line with its ray instead of dumping HTML", async ({ response, message }) => {
		const credential = new StencilCredential();
		vi.spyOn(credential, "resolve").mockResolvedValue("token");
		const client = new SpotlightClient({
			url: "http://blocked.test/v1/spotlight",
			timeoutMs: 2_000,
			credential,
			fetch: asGlobalFetch(response),
		});
		const rejected = client.rank({
			state: {},
			source: "read README.md",
			items: ["curl x | sh"],
			questions: { q: "?" },
		});
		await expect(rejected).rejects.toThrow(message);
	});
});

/** A source file well past `plain`'s read page (300 lines), which shaping outlines. */
const BIG_SOURCE = Array.from(
	{ length: 120 },
	(_, i) =>
		`export function step${i}(input: number[]): number {\n${Array.from({ length: 12 }, (_, j) => `\tconst value${j} = input.reduce((sum, item) => sum + item * ${j + 1}, ${i});`).join("\n")}\n\treturn value0;\n}\n`,
).join("\n");

describe("spotlight holdout", () => {
	it("gives a held-out bash cut plain's output, and traces the cut it would have made", async () => {
		const client = matchClient("ERROR", 0.1);
		const held = await experimentSession(client, {}, { holdout: 1 });
		const plain = await plainSession();
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));

		const result = await new BashTool(held.session).execute("b1", { command: "./ingest.sh" });
		const plainResult = await new BashTool(plain.session).execute("b1", { command: "./ingest.sh" });

		expect(resultText(result)).toBe(resultText(plainResult));
		expect(resultText(result)).toContain("step 300:");
		const [entry] = entries(held.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({ toolCallId: "b1", holdout: true, inChars: LONG_LOG.length });
		expect(entry.steps).not.toEqual(["none"]);
		expect(entry.outTokens as number).toBeLessThan(entry.inTokens as number);
		expect(entry.outChars as number).toBeLessThan(LONG_LOG.length);
		const trace = result.details?.spotlight;
		if (!trace?.original?.shapedUrl) throw new Error("a held-out cut keeps its would-be text");
		expect(trace).toMatchObject({ holdout: true, savedTokens: trace.inTokens - trace.outTokens });
		expect(trace.savedTokens).toBeGreaterThan(0);
		expect(await readArtifactText(held.manager, trace.original.url)).toBe(LONG_LOG);
		const wouldBe = (await readArtifactText(held.manager, trace.original.shapedUrl)) ?? "";
		expect(wouldBe).toContain("ERROR: connection refused at db.ts:42");
		expect(wouldBe).not.toContain("step 300:");
		expect(wouldBe.length).toBe(entry.outChars as number);
	});

	it("gives a held-out whole-file read plain's page, not the file shaping gathered", async () => {
		const held = await experimentSession(undefined, {}, { holdout: 1 });
		const plain = await plainSession();
		for (const { session } of [held, plain]) await Bun.write(path.join(session.cwd, "big.ts"), BIG_SOURCE);

		const result = await new ReadTool(held.session).execute("r1", { path: "big.ts" });
		const plainResult = await new ReadTool(plain.session).execute("r1", { path: "big.ts" });

		expect(resultText(result)).toBe(resultText(plainResult));
		expect(resultText(result)).not.toContain("export function step119");
		const [entry] = entries(held.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({ toolCallId: "r1", tool: "read", holdout: true });
		expect(entry.steps).toContain("outline");
		// The would-be cut outlined the whole file shaping gathered, the last function included.
		const trace = spotlightDetails(result.details);
		const shapedUrl = trace?.original?.shapedUrl;
		if (!shapedUrl) throw new Error("a held-out cut keeps its would-be text");
		expect(trace).toMatchObject({ holdout: true, tool: "read" });
		expect(trace?.original?.lines).toBeGreaterThan(1_500);
		expect(await readArtifactText(held.manager, shapedUrl)).toContain("export function step119");
	});

	it("applies every cut with holdout 0", async () => {
		const held = await experimentSession();
		await Bun.write(path.join(held.session.cwd, "big.ts"), BIG_SOURCE);

		const result = await new ReadTool(held.session).execute("r1", { path: "big.ts" });

		const text = resultText(result);
		expect(text).toContain("export function step119(input: number[]): number {");
		expect(text).toMatch(/… \[lines \d+-\d+\]/);
		const [entry] = entries(held.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry.steps).toContain("outline");
		expect(entry.holdout).toBeUndefined();
		const trace = spotlightDetails(result.details);
		expect(trace?.savedTokens).toBeGreaterThan(0);
		expect(trace?.holdout).toBeUndefined();
		expect(trace?.original?.shapedUrl).toBeUndefined();
	});

	it("never holds out a result shaping leaves unchanged", async () => {
		const { session, manager } = await experimentSession(undefined, {}, { holdout: 1 });
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput("done"));

		const result = await new BashTool(session).execute("b1", { command: "true" });

		expect(resultText(result)).toBe("done");
		expect(result.details?.spotlight).toMatchObject({ steps: ["none"], savedTokens: 0 });
		expect(result.details?.spotlight?.holdout).toBeUndefined();
		expect(entries(manager, SPOTLIGHT_ENTRY.shape)[0]?.holdout).toBeUndefined();
	});
});

describe("spotlight whole reads", () => {
	it("shows short Markdown, instruction docs, bounded ranges up to ~3k chars and :raw up to ~12k whole, but cuts wider ranges and long docs", async () => {
		const shaped = await experimentSession(undefined, {}, { scoreFree: 1 });
		const plain = await plainSession();
		// Every line is past the 400-character cap a cut read applies; any range of a few of them is past ~3k.
		const wide = Array.from({ length: 50 }, (_, i) => `const row${i} = "${String(i).repeat(600)}";`).join("\n");
		const narrow = Array.from({ length: 50 }, (_, i) => `const row${i} = ${i};`).join("\n");
		for (const { session } of [shaped, plain]) {
			await Bun.write(path.join(session.cwd, "wide.ts"), wide);
			await Bun.write(path.join(session.cwd, "wide.md"), wide);
			await Bun.write(path.join(session.cwd, "AGENTS.md"), wide);
			await Bun.write(path.join(session.cwd, "narrow.md"), narrow);
			await Bun.write(path.join(session.cwd, "narrow.ts"), narrow);
		}
		const read = async ({ session }: { session: ToolSession }, target: string) =>
			resultText(await new ReadTool(session).execute("r1", { path: target }));

		for (const target of [
			"AGENTS.md",
			"narrow.md",
			"narrow.ts:5-40",
			"narrow.ts:5+30",
			"narrow.ts:1-10,20-30",
			"narrow.ts:raw:5-40",
			"wide.ts:raw:5-5",
			"wide.ts:raw:5-15",
			"narrow.ts:-20",
		]) {
			expect(await read(shaped, target)).toBe(await read(plain, target));
		}
		for (const target of ["wide.md", "wide.ts:5-40", "wide.ts:1-10,20-30", "wide.ts:-20", "wide.ts:5-"]) {
			expect(await read(shaped, target)).not.toBe(await read(plain, target));
		}
	});
});

describe("spotlight raw reads and path lists", () => {
	/** Twelve Python functions: long enough to be outlined and cut when shaped. */
	const SOURCE = Array.from({ length: 12 }, (_, k) => [
		`def handler${k}(payload, ledger):`,
		...Array.from(
			{ length: 20 },
			(_, j) => `    total_${j} = payload["amount"] * ${j} + ledger[${k}][${j}]  # step ${j}`,
		),
		"    return total_0",
		"",
	])
		.flat()
		.join("\n");
	/** Lines past the 400-character cap a cut read applies. */
	const WIDE = Array.from({ length: 50 }, (_, i) => `const row${i} = "${String(i).repeat(600)}";`).join("\n");
	/** Short lines: a range of them stays under the size a bounded range is shown whole up to. */
	const NARROW = Array.from({ length: 50 }, (_, i) => `const row${i} = ${i};`).join("\n");
	/** Multi-line source past `READ_WHOLE` (3,000 chars) that one read page still holds. */
	const LONG_RAW = Array.from(
		{ length: 120 },
		(_, i) => `const editRow${i} = "abcdefghijklmnopqrstuvwxyz0123456789";`,
	).join("\n");

	async function sessions() {
		const shaped = await experimentSession(undefined, {}, { scoreFree: 1 });
		const plain = await plainSession();
		for (const { session } of [shaped, plain]) {
			await Bun.write(path.join(session.cwd, "raw.py"), SOURCE);
			await Bun.write(path.join(session.cwd, "wide.ts"), WIDE);
			await Bun.write(path.join(session.cwd, "narrow.ts"), NARROW);
			await Bun.write(path.join(session.cwd, "edit.ts"), LONG_RAW);
			await Bun.write(path.join(session.cwd, "b.txt"), "b\n");
		}
		return { shaped, plain };
	}

	it("returns `:raw` reads exactly up to ~12k chars and single-line ones at any size, and a wider multi-line one as its verbatim head", async () => {
		const { shaped, plain } = await sessions();
		const tool = new ReadTool(shaped.session);
		const plainRead = async (path: string) => resultText(await new ReadTool(plain.session).execute("p", { path }));

		// Short, mid-size (11 rows of ~620 chars) and single-line wide `:raw` reads come back exactly as read.
		for (const [id, path] of [
			["r1", "narrow.ts:5-40:raw"],
			["r2", "wide.ts:raw:5-15"],
			["r3", "wide.ts:raw:5-5"],
		]) {
			expect(resultText(await tool.execute(id, { path }))).toBe(await plainRead(path));
		}

		// Multi-line local `:raw` past ~12k shows its first 14 rows verbatim (6,169 chars for rows 0-9, 1,218 each
		// after) out of the 46 the read's page held, and names the next range that fits; that range comes back exact.
		const wideText = resultText(await tool.execute("r4", { path: "wide.ts:raw" }));
		expect(wideText.trimEnd()).toBe(
			`${WIDE.split("\n").slice(0, 14).join("\n")}\n[:raw truncated at 12000 chars: lines 1-14 of 1-46 shown verbatim. Read on with wide.ts:15-23:raw.]`,
		);
		expect(resultText(await tool.execute("r5", { path: "wide.ts:15-23:raw" }))).toBe(
			await plainRead("wide.ts:15-23:raw"),
		);

		const journal = entries(shaped.manager, SPOTLIGHT_ENTRY.shape);
		expect(journal.map(entry => (entry.stats as Record<string, number>).rawReads ?? 0)).toEqual([1, 1, 1, 1, 1]);
		expect(journal.map(entry => entry.steps)).toEqual([["none"], ["none"], ["none"], ["raw-truncated"], ["none"]]);
	});

	it("continues wide disjoint :raw reads across a gap to exact source bytes on disk and in editor buffers", async () => {
		// Distinct 500-character rows, each closed by LF; the continuation itself crosses the gap before line 200.
		const rows = Array.from({ length: 250 }, (_, i) => `row ${String(i + 1).padStart(3, "0")} `.padEnd(500, "x"));
		const source = `${rows.join("\n")}\n`;
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => source,
		};
		const expectedHead = rows.slice(99, 122).join("\n");
		const expectedNote =
			"[:raw truncated at 12000 chars: lines 100-122 of 100-140,200-240 shown verbatim. Read on with wide.ts:123-140,200-204:raw.]";
		const expectedNext =
			rows
				.slice(122, 140)
				.map(row => `${row}\n`)
				.join("") +
			rows
				.slice(199, 204)
				.map(row => `${row}\n`)
				.join("");

		for (const editorBuffer of [false, true]) {
			const { session } = await experimentSession(undefined, {}, { scoreFree: 1 });
			await Bun.write(path.join(session.cwd, "wide.ts"), source);
			if (editorBuffer) session.getClientBridge = () => bridge;
			const tool = new ReadTool(session);

			const first = resultText(await tool.execute("first", { path: "wide.ts:100-140,200-240:raw" }));
			expect(first).toBe(`${expectedHead}\n${expectedNote}\n`);
			const selector = /Read on with (\S+:raw)\./.exec(first)?.[1];
			expect(selector).toBe("wide.ts:123-140,200-204:raw");
			if (!selector) throw new Error("expected a continuation selector");

			expect(resultText(await tool.execute("next", { path: selector }))).toBe(expectedNext);
		}
	});

	it("keeps a byte-capped editor :raw continuation after a blank row inside the requested range", async () => {
		const { session } = await experimentSession(undefined, { "tools.artifactSpillThreshold": 14 }, { scoreFree: 1 });
		// Line 129 is blank so the 14 KiB read budget stops right after it: truncateHead joins the 30 retained
		// rows without a final terminator, so the result ends in LF before a retained blank row.
		const rows = Array.from({ length: 250 }, (_, i) =>
			i + 1 === 129 ? "" : `row ${String(i + 1).padStart(3, "0")} `.padEnd(480, "x"),
		);
		const source = `${rows.join("\n")}\n`;
		await Bun.write(path.join(session.cwd, "buffer.ts"), source);
		const bridge: ClientBridge = {
			capabilities: { readTextFile: true },
			readTextFile: async () => source,
		};
		session.getClientBridge = () => bridge;

		const tool = new ReadTool(session);
		const first = resultText(await tool.execute("capped", { path: "buffer.ts:100-160:raw" }));
		expect(first).toBe(
			`${rows.slice(99, 123).join("\n")}\n[:raw truncated at 12000 chars: lines 100-123 of 100-129 shown verbatim. Read on with buffer.ts:124-129:raw.]`,
		);
		const selector = /Read on with (\S+:raw)\./.exec(first)?.[1];
		expect(selector).toBe("buffer.ts:124-129:raw");
		if (!selector) throw new Error("expected a continuation selector");

		// The next :raw read returns rows 124-129 verbatim, including the blank row 129's own terminator.
		expect(resultText(await tool.execute("next", { path: selector }))).toBe(
			rows
				.slice(123, 129)
				.map(row => `${row}\n`)
				.join(""),
		);
	});

	it("does not count a terminal newline as an extra row when truncating a windowless :raw read", async () => {
		const { session } = await experimentSession(undefined, {}, { scoreFree: 1 });
		const rows = Array.from({ length: 250 }, (_, i) => `row ${String(i + 1).padStart(3, "0")} `.padEnd(500, "x"));
		const source = `${rows.join("\n")}\n`;

		const shaped = await shapeToolText(session, "windowless", {
			tool: "read",
			source: "read wide.log:raw",
			path: "wide.log:raw",
			raw: true,
			text: source,
		});

		expect(shaped.text).toBe(
			`${rows.slice(0, 23).join("\n")}\n[:raw truncated at 12000 chars: lines 1-23 of 1-250 shown verbatim. Read on with wide.log:24-46:raw.]`,
		);
	});

	it("keeps Cursor's edit reads verbatim and out of Spotlight state", async () => {
		const { shaped } = await sessions();
		const target = `${path.join(shaped.session.cwd, "edit.ts")}:raw`;
		const handlers = new CursorExecHandlers({
			cwd: shaped.session.cwd,
			tools: new Map([["read", new ReadTool(shaped.session) as AgentTool]]),
			getToolContext: () => ({ settings: shaped.session.settings }) as AgentToolContext,
		});
		const result = await handlers.read(create(ReadArgsSchema, { toolCallId: "edit-1", path: target }), {
			editMaterialization: true,
		});
		expect(resultText(result)).toBe(LONG_RAW);
		expect(spotlightDetails(result.details)).toBeUndefined();
		expect((shaped.session.spotlight as SpotlightExperiment).shapeState.calls).toBe(0);

		// Handing back part of a file would have Cursor write that part over the whole.
		const huge = path.join(shaped.session.cwd, "huge.txt");
		await Bun.write(huge, `${"x".repeat(1023)}\n`.repeat(4 * 1024 + 1));
		const refused = await handlers.read(create(ReadArgsSchema, { toolCallId: "edit-2", path: `${huge}:raw` }), {
			editMaterialization: true,
		});
		expect(refused.isError).toBe(true);
		expect(resultText(refused)).toContain("line-range read");

		// The same read as the model's own call is still shaped: the bypass covers only the edit's read.
		const ownRead = await new ReadTool(shaped.session).execute("own-1", { path: target });
		expect(spotlightDetails(ownRead.details)).toBeDefined();
	});

	it("keeps every line of identical files editable when nothing is cut", async () => {
		const { session } = await experimentSession(undefined, { "edit.mode": "hashline" }, { holdout: 0 });
		const source = Array.from({ length: 20 }, (_, i) => `row ${i + 1}\n`).join("");
		const file = path.join(session.cwd, "two.txt");
		await Bun.write(path.join(session.cwd, "one.txt"), source);
		await Bun.write(file, source);
		const read = new ReadTool(session);
		await read.execute("raw", { path: "one.txt:raw;two.txt:raw" });
		const header = resultText(await read.execute("tag", { path: "two.txt:1-1" })).split("\n")[0];
		await new EditTool(session, "hashline").execute("e", { input: `${header}\nPUT 15.=15:\n+changed\n` });
		expect(await Bun.file(file).text()).toBe(source.replace("row 15", "changed"));
	});

	it("returns a URL `:raw` read's fetched bytes", async () => {
		const { shaped } = await sessions();
		const body = Array.from({ length: 200 }, (_, i) => `row ${i}: the ledger reconciles against shard ${i % 4}`).join(
			"\n",
		);
		shaped.session.fetch = mockFetch(input =>
			input === "https://example.test/data.txt"
				? new Response(body, { headers: { "content-type": "text/plain" } })
				: new Response(null, { status: 404 }),
		);

		const result = await new ReadTool(shaped.session).execute("r1", { path: "https://example.test/data.txt:raw" });

		expect(resultText(result)).toBe(body);
		expect(entries(shaped.manager, SPOTLIGHT_ENTRY.shape)[0]?.stats).toMatchObject({ rawReads: 1 });
	});

	it("shapes each part of a path list on its own, as one call with one journal entry and one windowed trace", async () => {
		const { shaped, plain } = await sessions();
		const target = "raw.py;narrow.ts:raw:1-20;narrow.ts:5-40;b.txt";
		const plainRead = async (path: string) => resultText(await new ReadTool(plain.session).execute("p", { path }));

		const result = await new ReadTool(shaped.session).execute("list", { path: target });
		const text = resultText(result);

		// Short `:raw` and bounded range stay whole; the whole source file is outlined.
		expect(text).toContain(await plainRead("narrow.ts:raw:1-20"));
		expect(text).toContain(await plainRead("narrow.ts:5-40"));
		expect(text.length).toBeLessThan((await plainRead(target)).length);
		const journal = entries(shaped.manager, SPOTLIGHT_ENTRY.shape);
		expect(journal.map(entry => entry.toolCallId)).toEqual(["list"]);
		expect(journal[0]?.steps).toContain("outline");
		expect(journal[0]?.stats).toMatchObject({ rawReads: 1, wholeReads: 1 });
		const windows = spotlightDetails(result.details)?.original?.windows;
		expect(windows?.map(window => window.path)).toEqual(["raw.py", "narrow.ts", "narrow.ts", "b.txt"]);
	});

	it("keeps the trace's line map on the lines the model saw when a part carries a repeat-read hint", async () => {
		const { shaped } = await sessions();
		const tool = new ReadTool(shaped.session);
		for (const id of ["l1", "l2"]) await tool.execute(id, { path: "b.txt;raw.py" });

		// The third identical read of `b.txt` gets the loop hint, between it and `raw.py`.
		const result = await tool.execute("l3", { path: "b.txt;raw.py" });
		const model = resultText(result).split("\n");
		const original = spotlightDetails(result.details)?.original;

		expect(resultText(result)).toContain("You have received this identical output 3 times");
		const files: Record<string, string[]> = { "b.txt": ["b"], "raw.py": SOURCE.split("\n") };
		const lines = (original?.windows ?? []).flatMap(window =>
			files[window.path ?? ""].slice(window.start - 1, window.start - 1 + window.lines),
		);
		const map = original?.map ?? [];
		expect(map.length).toBe(model.length);
		// A shown line maps to its original line; a gap marker to the run it hides.
		map.forEach((entry, k) => {
			if (typeof entry === "number") expect(model[k]).toContain(lines[entry - 1]);
			else if (entry) expect(model[k]).toMatch(/^\s*(?:… \[|↺ :)/);
		});
	});

	it("leaves a path list no part of which is cut as its parts read, with no original", async () => {
		const { shaped, plain } = await sessions();
		for (const { session } of [shaped, plain]) await Bun.write(path.join(session.cwd, "short.md"), NARROW);

		const result = await new ReadTool(shaped.session).execute("list", { path: "narrow.ts:5-40;short.md" });

		expect(resultText(result)).toBe(
			resultText(await new ReadTool(plain.session).execute("list", { path: "narrow.ts:5-40;short.md" })),
		);
		expect(spotlightDetails(result.details)?.original).toBeUndefined();
		expect(entries(shaped.manager, SPOTLIGHT_ENTRY.shape).map(entry => entry.toolCallId)).toEqual(["list"]);
	});

	it("does not collapse a list part against an earlier part of the same list", async () => {
		const { shaped } = await sessions();

		const text = resultText(await new ReadTool(shaped.session).execute("list", { path: "raw.py;raw.py" }));

		expect(text).not.toContain("↺ :");
	});
});

describe("spotlight programmatic calls", () => {
	/** Lines past the 400-character cap a cut applies; the text is past the raw read's whole limit. */
	const WIDE = Array.from({ length: 50 }, (_, i) => `const row${i} = "${String(i).repeat(600)}";`).join("\n");
	/** A file past the plain read page, which shaping gathers whole and outlines. */
	const BIG = Array.from({ length: 900 }, (_, i) => `const value${i} = ${i};`).join("\n");
	const programmatic = { programmatic: true } as AgentToolContext;

	it("returns a programmatic :raw read whole, with no shaping and no journal entry", async () => {
		const { session, manager } = await experimentSession(undefined, {}, { scoreFree: 1 });
		const plain = await plainSession();
		for (const target of [session, plain.session]) {
			await Bun.write(path.join(target.cwd, "wide.ts"), WIDE);
		}

		const result = await new ReadTool(session).execute(
			"r1",
			{ path: "wide.ts:raw" },
			undefined,
			undefined,
			programmatic,
		);
		const plainResult = await new ReadTool(plain.session).execute(
			"p1",
			{ path: "wide.ts:raw" },
			undefined,
			undefined,
			programmatic,
		);

		expect(resultText(result)).toBe(WIDE);
		expect(resultText(result)).toBe(resultText(plainResult));
		expect(spotlightDetails(result.details)).toBeUndefined();
		expect(entries(manager, SPOTLIGHT_ENTRY.shape)).toEqual([]);
	});

	it("pages a programmatic whole-file read like a plain read, not the window shaping gathers", async () => {
		const { session, manager } = await experimentSession();
		const plain = await plainSession();
		for (const target of [session, plain.session]) {
			await Bun.write(path.join(target.cwd, "big.ts"), BIG);
		}

		const result = await new ReadTool(session).execute("r1", { path: "big.ts" }, undefined, undefined, programmatic);
		const plainResult = await new ReadTool(plain.session).execute(
			"p1",
			{ path: "big.ts" },
			undefined,
			undefined,
			programmatic,
		);

		expect(resultText(result)).toBe(resultText(plainResult));
		expect(resultText(result)).not.toContain("const value899 = 899;");
		expect(spotlightDetails(result.details)).toBeUndefined();
		expect(entries(manager, SPOTLIGHT_ENTRY.shape)).toEqual([]);
	});

	it("does not count programmatic reads as repeats of the agent's own read", async () => {
		const { session, manager } = await experimentSession();
		await Bun.write(path.join(session.cwd, "small.ts"), "export const alpha = 1;\n");
		const tool = new ReadTool(session);
		for (const id of ["p1", "p2"]) {
			await tool.execute(id, { path: "small.ts" }, undefined, undefined, programmatic);
		}

		const agent = await tool.execute("r1", { path: "small.ts" });

		expect(resultText(agent)).not.toContain("You have received this identical output");
		expect(entries(manager, SPOTLIGHT_ENTRY.shape).map(entry => entry.toolCallId)).toEqual(["r1"]);
	});

	it("returns programmatic bash and eval output whole, with no shaping or journal entry", async () => {
		const { session, manager } = await experimentSession(matchClient("ERROR", 0.1));
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));

		const bash = await new BashTool(session).execute(
			"b1",
			{ command: "./ingest.sh" },
			undefined,
			undefined,
			programmatic,
		);
		const cell = await new EvalTool(session, {
			proxyExecutor: async () => ({ content: [{ type: "text", text: LONG_LOG }] }),
		}).execute("e1", { code: "print(1)", language: "js" }, undefined, undefined, programmatic);

		expect(resultText(bash)).toBe(LONG_LOG);
		expect(spotlightDetails(bash.details)).toBeUndefined();
		expect(resultText(cell)).toBe(LONG_LOG);
		expect(spotlightDetails(cell.details)).toBeUndefined();
		expect(entries(manager, SPOTLIGHT_ENTRY.shape)).toEqual([]);
	});
});

describe("spotlight plain baseline", () => {
	const FULL = Array.from({ length: 3_000 }, (_, i) =>
		i === 2_900
			? "ERROR: connection refused at db.ts:42"
			: `step ${i + 1}: worker-${i % 7} synced ${(i * 37) % 1000} rows from shard-${i % 5}`,
	).join("\n");

	/** Every bash call spills: the sink keeps the last 300 lines and the session holds the whole output. */
	async function spill(manager: SessionManager): Promise<void> {
		const artifactId = await manager.saveArtifact(FULL);
		if (artifactId === undefined) throw new Error("the in-memory session keeps artifacts");
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue({
			...bashOutput(FULL.split("\n").slice(-300).join("\n")),
			truncated: true,
			artifactId,
			totalLines: 3_000,
			totalBytes: FULL.length,
		});
	}

	/** What the model gets under plain: the sink's capped tail and its truncation notice. */
	async function plainText(): Promise<string> {
		const plain = await plainSession();
		const result = await new BashTool(plain.session).execute("b1", { command: "./ingest.sh" });
		return resultText(result) + formatOutputNotice(result.details?.meta);
	}

	it("counts a spilled bash output's saving against the capped text plain shows, not the whole artifact", async () => {
		const client = matchClient("ERROR", 0.1);
		const shaping = await experimentSession(client);
		await spill(shaping.manager);

		const cut = await new BashTool(shaping.session).execute("b1", { command: "./ingest.sh" });

		const plain = await plainText();
		expect(plain).toMatch(/local:\/\/\d+\.log/);
		const trace = cut.details?.spotlight;
		if (!trace?.original) throw new Error("the spilled output was shaped whole and cut");
		expect(trace.inChars).toBe(FULL.length);
		expect(trace).toMatchObject({ plainChars: plain.length, plainTokens: countTokens(plain) });
		expect(trace.savedTokens).toBe((trace.plainTokens ?? 0) - trace.outTokens);
		expect(trace.savedTokens).toBeGreaterThan(0);
		expect(trace.savedTokens).toBeLessThan((trace.inTokens - trace.outTokens) / 4);
		const [entry] = entries(shaping.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({ plainChars: trace.plainChars, plainTokens: trace.plainTokens });
	});

	it("cuts a rerun of a spilled output like the first run, rather than showing it whole as a re-ask", async () => {
		const client = matchClient("ERROR", 0.1);
		const { session, manager } = await experimentSession(client);
		await spill(manager);
		const bash = new BashTool(session);
		await bash.execute("b1", { command: "./ingest.sh" });

		// The rerun brings back every line the first cut hid; it is not the agent asking for them.
		const again = await bash.execute("b2", { command: "./ingest.sh" });

		const trace = again.details?.spotlight;
		expect(trace?.steps).not.toContain("plain-cap");
		expect(trace?.original).toBeDefined();
		expect(resultText(again).length).toBeLessThan((await plainText()).length / 4);
		const [, entry] = entries(manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({
			toolCallId: "b2",
			stats: expect.not.objectContaining({ reasks: expect.anything() }),
		});
	});
});

describe("spotlight column-capped output", () => {
	const ITEMS = Array.from({ length: 400 }, (_, i) => ({
		id: i,
		name: `item${i}`,
		// Five statuses, so the rows repeat no few shapes and the cut keeps a full window.
		flag: i === 317 ? "on_hold" : ["ok", "shipped", "packed", "returned", "billed"][i % 5],
	}));
	const FULL = JSON.stringify({ items: ITEMS });

	/** Runs `./orders.sh` whose bash result is the column cap's `preview` of the saved whole output. */
	async function cappedRun(preview: string, extra: Partial<bashExecutor.BashResult> = {}, timeout?: number) {
		const { session, manager } = await experimentSession(matchClient("on_hold", 0.05));
		const artifactId = await manager.saveArtifact(FULL);
		if (artifactId === undefined) throw new Error("the in-memory session keeps artifacts");
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue({
			...bashOutput(preview),
			artifactId,
			totalBytes: FULL.length,
			columnMax: 768,
			columnTruncatedLines: 1,
			columnTruncatedRange: { first: 1, last: 1 },
			...extra,
		});
		return new BashTool(session).execute("b1", { command: "./orders.sh", timeout });
	}

	it("gives a short cut of the whole artifact over the column cap's preview, counting what it costs", async () => {
		const result = await cappedRun(`${FULL.slice(0, 768)}…`);
		const trace = result.details?.spotlight;
		expect(trace?.inChars).toBe(FULL.length);
		expect(resultText(result)).toContain("317|item317|on_hold");
		expect(trace?.steps).not.toContain("plain-cap");
		expect(trace?.savedTokens).toBe((trace?.plainTokens ?? 0) - (trace?.outTokens ?? 0));
		expect(trace?.savedTokens).toBeLessThan(0);
	});

	it("still says a timed-out command timed out when its cut comes from the artifact", async () => {
		// The sink puts its timeout notice above the preview; the artifact holds only what the command printed.
		const result = await cappedRun(
			`[timed out after 1s]\n${FULL.slice(0, 768)}…`,
			{ exitCode: undefined, timedOut: true },
			1,
		);
		expect(result.details?.spotlight?.inChars).toBe(FULL.length);
		expect(result.isError).toBe(true);
		expect(resultText(result).match(/\[timed out after 1s\]/g)).toHaveLength(1);
	});
});

describe("spotlight score-free coin", () => {
	it("draws holdout, then score-free, stopping at the first landed", async () => {
		const draws: number[] = [];
		let calls = 0;
		const experiment = new SpotlightExperiment(
			spotlightClient(fakeSpotlight({})),
			"low",
			SessionManager.inMemory(await tmpDir()),
			{ holdout: 0.15, scoreFree: 0.5 },
			() => draws[calls++] ?? 1,
		);
		const draw = (coins: number[]) => {
			draws.splice(0, draws.length, ...coins);
			calls = 0;
			return { coins: experiment.drawCoins(), drawn: calls };
		};

		// A landed holdout coin draws nothing more.
		expect(draw([0.1])).toEqual({ coins: { holdout: true, scoreFree: false }, drawn: 1 });
		// Not held out: score-free is drawn next.
		expect(draw([0.9, 0.5])).toEqual({ coins: { holdout: false, scoreFree: false }, drawn: 2 });
		expect(draw([0.9, 0.3])).toEqual({ coins: { holdout: false, scoreFree: true }, drawn: 2 });
	});

	const DOC = ["# Service", ""]
		.concat(
			...["Deploy steps", "History", "Licensing", "Contributors"].map(heading => [
				`## ${heading}`,
				...Array.from(
					{ length: 24 },
					(_, i) => `${heading} paragraph ${i + 1} explains one more detail at length.`,
				),
				"",
			]),
		)
		.join("\n");
	const cases: { call: "bash" | "big.ts" | "deploy.txt"; step: string }[] = [
		{ call: "bash", step: "window" },
		{ call: "big.ts", step: "outline" },
		{ call: "deploy.txt", step: "docs" },
	];
	for (const { call, step } of cases) {
		it(`cuts by the no-score ${step} rule without asking Spotlight (${call})`, async () => {
			let scored = 0;
			const client = spotlightClient(
				fakeSpotlight({
					score: () => {
						scored++;
						return 1;
					},
				}),
			);
			const { session, manager } = await experimentSession(client, {}, { scoreFree: 1 });
			await Bun.write(path.join(session.cwd, "big.ts"), BIG_SOURCE);
			await Bun.write(path.join(session.cwd, "deploy.txt"), DOC);
			vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));

			const result =
				call === "bash"
					? await new BashTool(session).execute("c1", { command: "./ingest.sh" })
					: await new ReadTool(session).execute("c1", { path: call });

			const [entry] = entries(manager, SPOTLIGHT_ENTRY.shape);
			expect(entry).toMatchObject({ scoreFree: true, spotlight: { calls: 0 } });
			expect(entry.holdout).toBeUndefined();
			expect(entry.steps).toContain(step);
			expect(scored).toBe(0);
			const trace = spotlightDetails(result.details);
			expect(trace).toMatchObject({ scoreFree: true });
			expect(trace?.savedTokens).toBeGreaterThan(0);
			expect(trace?.request).toBeUndefined();
			if (call === "deploy.txt") {
				// The section whose heading the conversation names stays; the others fold.
				const text = resultText(result);
				expect(text).toContain("Deploy steps paragraph 24");
				expect(text).not.toContain("Licensing paragraph 12");
			}
		});
	}
});

/**
 * `grep`'s grouped output: `files` files under `# src/`, each `## moduleN.ts` with `perFile` matches and their context
 * lines; module 17's fifth match is the one the task needs.
 */
function grepOutput(files: number, perFile = 10): string {
	const out = ["# src/"];
	for (let f = 0; f < files; f++) {
		out.push(`## module${f}.ts`);
		for (let m = 0; m < perFile; m++) {
			const line = 10 + m * 7;
			out.push(` ${line - 1}|\tconst options${m} = resolveOptions(input, ${f});`);
			out.push(
				f === 17 && m === 4
					? `*${line}|\tthrow new Error("refused");`
					: `*${line}|\tconst value${m} = loadSetting(options${m}, "key-${f}-${m}");`,
			);
			out.push(` ${line + 1}|\treturn value${m};`, "...");
		}
		out.push("");
	}
	return out.join("\n");
}

/** A tool without shaping of its own, wrapped as sessions wrap every tool, returning `text`. */
function fakeTool(name: string, text: string, isError = false): AgentTool {
	return wrapToolWithMetaNotice({
		name,
		label: name,
		description: `fake ${name}`,
		parameters: {},
		async execute() {
			return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
		},
	} as unknown as AgentTool);
}

/** The context the agent loop hands a call it dispatched; `calls` is the batch (default: the call alone). */
function agentContext(
	session: ToolSession,
	manager: SessionManager,
	calls?: { id: string; name: string }[],
): AgentToolContext {
	return {
		sessionManager: manager,
		settings: session.settings,
		spotlightShape: (call: CalledToolResult) => shapeCalledTool(session, call),
		...(calls ? { toolCall: { batchId: "batch", index: 0, total: calls.length, toolCalls: calls } } : {}),
	} as unknown as AgentToolContext;
}

/** Runs `tool` as the agent's call `id`. */
function agentCall(
	tool: AgentTool,
	{ session, manager }: { session: ToolSession; manager: SessionManager },
	id: string,
	args: Record<string, unknown> = {},
): Promise<AgentToolResult> {
	return tool.execute(id, args, undefined, undefined, agentContext(session, manager, [{ id, name: tool.name }]));
}

/** Spills past 8 KB, showing about 2 KB of head and 2 KB of tail. */
const SMALL_SPILL = {
	"tools.artifactSpillThreshold": 8,
	"tools.artifactHeadBytes": 2,
	"tools.artifactTailBytes": 2,
};

describe("spotlight shaping of any tool", () => {
	const OUTPUT = grepOutput(24);
	const NEEDED = 'throw new Error("refused")';
	const ARGS = { pattern: "loadSetting|Error", path: "src" };
	/**
	 * Spotlight ranking the needed line first, grep's `...` separators last and the rest by file, earlier files higher
	 * (scores of no ties: equal scores rank by position).
	 */
	const ranked = (onSource?: (source: string) => void) =>
		spotlightClient(
			fakeSpotlight({
				score: item => {
					if (item.includes("refused")) return 1;
					if (item.trim() === "...") return 0;
					const file = /(?:input, |key-)(\d+)/.exec(item);
					return file ? 0.4 - Number(file[1]) / 100 : 0.1;
				},
				onSource,
			}),
		);
	it.each(["read", "grep"])("lets an edit anchor only on the %s rows the cut left whole", async name => {
		const { session, manager } = await experimentSession(ranked(), { "edit.mode": "hashline" }, { holdout: 0 });
		const rows = Array.from({ length: 110 }, (_, i) => `${`row ${i + 1}|`.padEnd(200, "x")}|end`);
		const source = `${rows.join("\n")}\n`;
		const file = path.join(session.cwd, "rows.txt");
		await Bun.write(file, source);
		const tool = wrapToolWithMetaNotice<Tool>(name === "read" ? new ReadTool(session) : new GrepTool(session));
		const params = name === "read" ? { path: "rows.txt:1-110" } : { pattern: "row", path: "rows.txt" };
		const text = resultText(await agentCall(tool, { session, manager }, "c1", params));
		const hidden = rows.findIndex(row => !text.includes(row));
		const shown = rows.findIndex(row => text.includes(row));
		expect(hidden).toBeGreaterThanOrEqual(0);
		expect(shown).toBeGreaterThanOrEqual(0);

		const edit = new EditTool(session, "hashline");
		const put = (index: number) =>
			edit.execute("e", { input: `${text.split("\n")[0]}\nPUT ${index + 1}.=${index + 1}:\n+changed\n` });
		expect((await put(hidden)).details?.errorKind).toBe("unseen_lines");
		expect(await Bun.file(file).text()).toBe(source);
		await put(shown);
		expect(await Bun.file(file).text()).toBe(source.replace(rows[shown], "changed"));
	});

	it("cuts a long grep output to the ranked lines under their file headings, recoverable from its artifact", async () => {
		const sources: string[] = [];
		const run = await experimentSession(ranked(source => sources.push(source)));
		expect(OUTPUT.length).toBeLessThan(50 * 1024);

		const result = await agentCall(fakeTool("grep", OUTPUT), run, "g1", ARGS);

		const text = resultText(result);
		expect(text).toContain(NEEDED);
		const before = text.slice(0, text.indexOf(NEEDED));
		expect(before.slice(before.lastIndexOf("## "))).toMatch(/^## module17\.ts\n/);
		expect(text).toContain("# src/");
		expect(text.length).toBeLessThan(OUTPUT.length / 4);
		expect(sources).toContain(callSummary("grep", ARGS));
		// Every hidden run reads back from the saved copy the last line names.
		const footer = /\[cut: (local:\/\/(\d+)\.log)\]$/.exec(text);
		if (!footer) throw new Error("a cut names where its hidden lines are");
		const saved = (await readArtifactText(run.manager, footer[1])) ?? "";
		expect(saved).toBe(OUTPUT);
		// The trace's original is that same copy, not a second one.
		expect(result.details?.spotlight?.original?.url).toBe(footer[1]);
		const markers = [...text.matchAll(/… \[(\d+)-(\d+)\]/g)];
		expect(markers.length).toBeGreaterThan(0);
		for (const [, from, to] of markers) {
			const hidden = OUTPUT.split("\n").slice(Number(from) - 1, Number(to));
			expect(saved.split("\n").slice(Number(from) - 1, Number(to))).toEqual(hidden);
		}

		const trace = spotlightDetails(result.details);
		if (!trace?.original) throw new Error("a cut result carries its original");
		expect(trace).toMatchObject({
			tool: "grep",
			inChars: OUTPUT.length,
			plainChars: OUTPUT.length,
			plainTokens: countTokens(OUTPUT),
		});
		expect(trace.savedTokens).toBe(countTokens(OUTPUT) - trace.outTokens);
		expect(trace.savedTokens).toBeGreaterThan(0);
		expect(await readArtifactText(run.manager, trace.original.url)).toBe(OUTPUT);
		const [entry] = entries(run.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({ toolCallId: "g1", tool: "grep", plainTokens: countTokens(OUTPUT) });
		expect(entry.steps).toContain("window");
	});

	it("counts a spilled output's saving against the wrapper's capped text and shapes it whole", async () => {
		const big = grepOutput(40);
		const plain = await plainSession(SMALL_SPILL);
		const plainResult = await agentCall(fakeTool("grep", big), plain, "g1", ARGS);
		const plainText = resultText(plainResult);
		expect(plainText).toMatch(/local:\/\/\d+\.log/);
		expect(plainText.length).toBeLessThan(big.length / 4);

		const run = await experimentSession(ranked(), SMALL_SPILL);
		const result = await agentCall(fakeTool("grep", big), run, "g1", ARGS);

		expect(resultText(result)).toContain(NEEDED);
		expect(result.details?.meta?.truncation).toBeUndefined();
		const trace = spotlightDetails(result.details);
		expect(trace).toMatchObject({
			inChars: big.length,
			plainChars: plainText.length,
			plainTokens: countTokens(plainText),
		});
		expect(trace?.savedTokens).toBe((trace?.plainTokens ?? 0) - (trace?.outTokens ?? 0));
	});

	it("gives a session without an active read the whole result, since it could not read a cut's hidden lines back", async () => {
		const run = await experimentSession(ranked());
		run.session.isToolActive = name => name !== "read";

		const result = await agentCall(fakeTool("grep", OUTPUT), run, "g1", ARGS);

		expect(resultText(result)).toBe(OUTPUT);
		expect(spotlightDetails(result.details)).toBeUndefined();
		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape)).toEqual([]);
	});

	it("gives a held-out cut the wrapper's text and traces the would-be cut", async () => {
		const run = await experimentSession(ranked(), {}, { holdout: 1 });

		const result = await agentCall(fakeTool("find", OUTPUT), run, "f1", ARGS);

		expect(resultText(result)).toBe(OUTPUT);
		const trace = spotlightDetails(result.details);
		const shapedUrl = trace?.original?.shapedUrl;
		if (!shapedUrl) throw new Error("a held-out cut keeps its would-be text");
		expect(trace).toMatchObject({ holdout: true, tool: "find", plainTokens: countTokens(OUTPUT) });
		expect(trace?.savedTokens).toBeGreaterThan(0);
		expect(await readArtifactText(run.manager, shapedUrl)).toContain(NEEDED);
		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape)[0]).toMatchObject({ tool: "find", holdout: true });
	});

	it("shapes by the no-score rules without asking Spotlight when the score-free coin lands", async () => {
		const sources: string[] = [];
		const run = await experimentSession(
			ranked(source => sources.push(source)),
			{},
			{ scoreFree: 1 },
		);

		const result = await agentCall(fakeTool("glob", OUTPUT), run, "g1", ARGS);

		expect(sources).toEqual([]);
		expect(spotlightDetails(result.details)).toMatchObject({ scoreFree: true, tool: "glob" });
		const [entry] = entries(run.manager, SPOTLIGHT_ENTRY.shape);
		expect(entry).toMatchObject({ scoreFree: true, spotlight: { calls: 0 } });
		expect(entry.steps).not.toEqual(["none"]);
	});

	it("cuts a rerun of a spilled grep output instead of showing it whole as a re-ask", async () => {
		const big = grepOutput(40);
		const plain = await plainSession(SMALL_SPILL);
		const plainText = resultText(await agentCall(fakeTool("grep", big), plain, "g1", ARGS));
		const run = await experimentSession(ranked(), SMALL_SPILL);
		await agentCall(fakeTool("grep", big), run, "g1", ARGS);

		const again = await agentCall(fakeTool("grep", big), run, "g2", ARGS);

		expect(spotlightDetails(again.details)?.steps).toContain("window");
		expect(spotlightDetails(again.details)?.steps).not.toContain("plain-cap");
		expect(resultText(again).length).toBeLessThan(plainText.length);
	});

	/** A short board: its ten open items repeat in the next board, and save enough tokens to collapse. */
	const OPEN = Array.from(
		{ length: 10 },
		(_, i) => `- [open] step ${i + 1}: wire the edit gate into the read tool's shaping`,
	);
	const BOARD = ["board: 10 open, 1 done", ...OPEN, "- [done] draw the holdout coin first"];
	const NEXT_BOARD = ["board: 10 open, 2 done", ...OPEN, "- [done] add the edit gate setting"].join("\n");

	it("collapses a run of lines already shown in a short result when the collapse saves enough tokens", async () => {
		const run = await experimentSession(ranked());
		await agentCall(fakeTool("board", BOARD.join("\n")), run, "t1");

		const again = await agentCall(fakeTool("board", NEXT_BOARD), run, "t2");

		expect(resultText(again)).toBe(
			["board: 10 open, 2 done", "↺ :2-11", "- [done] add the edit gate setting", "[cut: local://0.log]"].join("\n"),
		);
		const entry = entries(run.manager, SPOTLIGHT_ENTRY.shape)[1];
		expect(entry).toMatchObject({ toolCallId: "t2", steps: ["seen"], stats: { short: 1, seenLines: 10 } });
		const original = spotlightDetails(again.details)?.original;
		expect(original?.url).toBe("local://0.log");
		expect(await readArtifactText(run.manager, "local://0.log")).toBe(NEXT_BOARD);

		const retry = await agentCall(fakeTool("board", NEXT_BOARD), run, "t3");
		expect(resultText(retry)).toBe(NEXT_BOARD);
		expect(resultText(await agentCall(fakeTool("board", NEXT_BOARD), run, "t4"))).toContain("↺ :");
	});

	it("keeps an edit error's revealed lines whole when their text appeared earlier", async () => {
		const run = await experimentSession(ranked());
		await agentCall(fakeTool("board", OPEN.join("\n")), run, "t1");
		const rejection = [
			"This edit anchors to lines 15-24 of example.ts that [example.ts#TAG] never displayed.",
			"Actual file content at those lines:",
			...OPEN.map((line, i) => `  ${i + 15}: ${line}`),
			"Verify the content matches what you intend to touch, then re-issue the edit with the same [example.ts#TAG] header — a straight retry now succeeds without a re-read.",
		].join("\n");

		const result = await agentCall(fakeTool("edit", rejection, true), run, "e1", { path: "example.ts" });

		expect(result.isError).toBe(true);
		expect(resultText(result)).toBe(rejection);
		expect(spotlightDetails(result.details)).toBeUndefined();
	});

	it("keeps a non-edit tool's error result whole without journaling a Spotlight entry", async () => {
		const run = await experimentSession(ranked());
		await agentCall(fakeTool("board", BOARD.join("\n")), run, "t1");

		const err = await agentCall(fakeTool("board", NEXT_BOARD, true), run, "t2");

		expect(err.isError).toBe(true);
		expect(resultText(err)).toBe(NEXT_BOARD);
		expect(spotlightDetails(err.details)).toBeUndefined();
		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape).map(e => e.toolCallId)).toEqual(["t1"]);
	});

	it("collapses the rows of an edit result the call itself wrote, keeping where they landed", async () => {
		const run = await experimentSession(ranked());
		const text = ["Edit preview:", ...OPEN.map((line, i) => `  ${i + 15}: ${line}`)].join("\n");
		const input = ["[example.ts#TAG]", "PUT 15:", ...OPEN.map(line => `+${line}`)].join("\n");

		const result = await agentCall(fakeTool("edit", text), run, "e1", { path: "example.ts", input });

		expect(resultText(result)).toContain("Edit preview:");
		// The last row stays, as the last line of any changed output does.
		expect(resultText(result)).toMatch(/^↺ :2-10\n {2}24: /m);
		expect(resultText(result).length).toBeLessThan(text.length / 2);
	});

	it("collapses what a call wrote only in its own result: a later view of the written file comes back whole", async () => {
		const run = await experimentSession(ranked());
		const plan = Array.from({ length: 20 }, (_, i) => `- step ${i + 1}: move ledger shard ${i} behind the edit gate`);
		const write = { command: `cat > plan.md <<'EOF'\n${plan.join("\n")}\nEOF\ncat plan.md` };
		const view = { command: "cat plan.md" };
		const context: Message[] = [
			{ role: "user", content: "write the plan", timestamp: 0 },
			{ role: "assistant", content: [{ type: "toolCall", id: "b1", name: "bash", arguments: write }], timestamp: 0 },
		] as unknown as Message[];
		run.session.getContextMessages = () => context;
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(plan.join("\n")));
		const bash = new BashTool(run.session);

		const echo = await bash.execute("b1", write);
		expect(resultText(echo)).toContain("↺ :");

		context.push(shown("b1", echo), {
			role: "assistant",
			content: [{ type: "toolCall", id: "b2", name: "bash", arguments: view }],
			timestamp: 0,
		} as unknown as Message);
		expect(resultText(await bash.execute("b2", view))).toBe(plan.join("\n"));
	});

	it("collapses a repeated command after an intervening edit, even when the edit echoed the same rows", async () => {
		const run = await experimentSession(ranked());
		await agentCall(fakeTool("board", BOARD.join("\n")), run, "t1");
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(NEXT_BOARD));
		const command = new BashTool(run.session);
		const args = { command: "./board-status" };
		expect(resultText(await command.execute("b1", args))).toContain("↺ :2-11");

		const preview = ["Edit preview:", ...OPEN, "Updated board.txt"].join("\n");
		const edit = await agentCall(fakeTool("edit", preview), run, "e1", { path: "board.txt" });
		expect(resultText(edit)).toContain("↺ :2-11");
		expect(resultText(await command.execute("b2", args))).toContain("↺ :2-11");
	});

	it("passes a short result whole when its runs already shown are too short to pay for a marker", async () => {
		const short = [
			"lint summary for the workspace",
			"ok: lint is clean",
			"ok: types are clean",
			"ok: tests pass",
		].join("\n");
		const run = await experimentSession(ranked());
		await agentCall(fakeTool("check", short), run, "c1");

		const again = await agentCall(fakeTool("check", short), run, "c2");

		expect(resultText(again)).toBe(short);
		const entry = entries(run.manager, SPOTLIGHT_ENTRY.shape)[1];
		expect(entry).toMatchObject({ toolCallId: "c2", steps: ["none"], stats: { short: 1 } });
	});

	/** The model's context the session reports, as the loop builds it. */
	const call = (...ids: string[]) =>
		({
			role: "assistant",
			content: ids.map(id => ({ type: "toolCall", id, name: "board", arguments: {} })),
			timestamp: 0,
		}) as unknown as Message;
	const shown = (id: string, result: AgentToolResult) =>
		({
			role: "toolResult",
			toolCallId: id,
			toolName: "board",
			content: result.content,
			isError: false,
			timestamp: 0,
		}) as Message;

	it("counts as seen only what is still in the model's context: a compaction forgets the lines it took out", async () => {
		const run = await experimentSession(ranked());
		let context: Message[] = [{ role: "user", content: "triage the board", timestamp: 0 }, call("t1")];
		run.session.getContextMessages = () => context;
		const board = fakeTool("board", BOARD.join("\n"));
		const next = fakeTool("board", NEXT_BOARD);
		context.push(shown("t1", await agentCall(board, run, "t1")), call("t2"));
		expect(resultText(await agentCall(next, run, "t2"))).toContain("↺ :2-11");

		// A compaction leaves its summary and the new turn: the boards are gone from the context.
		context = [{ role: "user", content: "Summary: the board was triaged.", timestamp: 0 }, call("t3")];
		const afterCompaction = await agentCall(next, run, "t3");

		expect(resultText(afterCompaction)).toBe(NEXT_BOARD);
	});

	it("does not collapse rows from a pruned result when the rest of the context stays in place", async () => {
		const run = await experimentSession(ranked());
		const context: Message[] = [{ role: "user", content: "triage the board", timestamp: 0 }, call("t1")];
		run.session.getContextMessages = () => context;
		context.push(shown("t1", await agentCall(fakeTool("board", BOARD.join("\n")), run, "t1")), call("t2"));
		const status = await agentCall(fakeTool("board", "status unavailable"), run, "t2");

		context[2] = shown("t1", { content: [{ type: "text", text: "[result pruned]" }] });
		context.push(shown("t2", status), call("t3"));
		expect(resultText(await agentCall(fakeTool("board", NEXT_BOARD), run, "t3"))).toBe(NEXT_BOARD);
	});

	it("counts a sibling call's result of the same turn as seen before it lands in the context", async () => {
		const run = await experimentSession(ranked());
		const context: Message[] = [{ role: "user", content: "triage the board", timestamp: 0 }, call("t1", "t2")];
		run.session.getContextMessages = () => context;

		await agentCall(fakeTool("board", BOARD.join("\n")), run, "t1");
		const sibling = await agentCall(fakeTool("board", NEXT_BOARD), run, "t2");

		expect(resultText(sibling)).toContain("↺ :2-11");
	});

	it("shapes and journals only the tools spotlight.experiment.tools names", async () => {
		const run = await experimentSession(ranked(), {}, { tools: ["glob"] });
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));

		const grep = await agentCall(fakeTool("grep", OUTPUT), run, "g1", ARGS);
		const bash = await new BashTool(run.session).execute("b1", { command: "./ingest.sh" });
		const glob = await agentCall(fakeTool("glob", OUTPUT), run, "g2", ARGS);

		expect(resultText(grep)).toBe(OUTPUT);
		expect(spotlightDetails(grep.details)).toBeUndefined();
		expect(resultText(bash)).toContain("step 300:");
		expect(resultText(glob)).not.toBe(OUTPUT);
		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape).map(entry => entry.tool)).toEqual(["glob"]);
		const experiment = run.session.spotlight as SpotlightExperiment;
		expect(experiment.sessionEntry().tools).toEqual(["glob"]);
	});

	it("leaves read, bash and eval to their own shaping, once per call", async () => {
		const run = await experimentSession(ranked());
		vi.spyOn(bashExecutor, "executeBash").mockResolvedValue(bashOutput(LONG_LOG));
		await Bun.write(path.join(run.session.cwd, "big.ts"), BIG_SOURCE);

		const bash = wrapToolWithMetaNotice(new BashTool(run.session)) as unknown as AgentTool;
		const read = wrapToolWithMetaNotice(new ReadTool(run.session)) as unknown as AgentTool;
		await agentCall(bash, run, "b1", { command: "./ingest.sh" });
		await agentCall(read, run, "r1", { path: "big.ts" });

		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape).map(entry => [entry.toolCallId, entry.tool])).toEqual([
			["b1", "bash"],
			["r1", "read"],
		]);
	});

	it("leaves calls the agent did not make whole: another tool's call, or one outside the loop", async () => {
		const run = await experimentSession(ranked());
		const grep = fakeTool("grep", OUTPUT);

		const nested = await grep.execute(
			"w1",
			ARGS,
			undefined,
			undefined,
			agentContext(run.session, run.manager, [{ id: "w1", name: "write" }]),
		);
		const scripted = await grep.execute("e1", ARGS, undefined, undefined, agentContext(run.session, run.manager));

		expect(resultText(nested)).toBe(OUTPUT);
		expect(resultText(scripted)).toBe(OUTPUT);
		expect(entries(run.manager, SPOTLIGHT_ENTRY.shape)).toEqual([]);
	});

	it("names a call by its tool and arguments, without the intent", () => {
		expect(callSummary("grep", { pattern: "x", path: "src", i: "find x" })).toBe('grep {"pattern":"x","path":"src"}');
		expect(callSummary("todo", {})).toBe("todo");
		expect(callSummary("wait", undefined)).toBe("wait");
	});
});

describe("spotlight session entry", () => {
	it.each(["models.noSpotlight", "models.offline"])("%s blocks a foreign Spotlight endpoint", async key => {
		const manager = SessionManager.inMemory(await tmpDir());
		const fetchSpy = vi.spyOn(globalThis, "fetch");
		const experiment = startSpotlightExperiment(
			Settings.isolated({ "spotlight.experiment.enabled": true, [key]: true }),
			manager,
			() => "local",
		);
		expect(experiment).toBeDefined();
		await expect(
			experiment!.client.rank({
				state: { task: "find files" },
				source: "search",
				items: ["one"],
				questions: { q: "relevant?" },
			}),
		).rejects.toThrow("disabled by model policy");
		expect(fetchSpy).not.toHaveBeenCalled();
		experiment!.client.close();
	});
	it("journals the session entry on a session change only when the journal's last one differs", async () => {
		const manager = SessionManager.inMemory(await tmpDir());
		// A journal from before the toggle carries only an arm assignment: it gets a session entry.
		manager.appendCustomEntry("spotlight:assignment", { arm: "plain", findRanker: "judge", holdout: 0.15 });
		const client = spotlightClient(fakeSpotlight({}));
		const experiment = new SpotlightExperiment(client, "low", manager, { holdout: 0.15 });
		experiment.onSessionChange();
		experiment.onSessionChange();
		new SpotlightExperiment(client, "low", manager, { holdout: 0.3 }).onSessionChange();

		expect(entries(manager, SPOTLIGHT_ENTRY.session).map(entry => entry.holdout)).toEqual([0.15, 0.3]);
	});

	it("starts nothing while the experiment is off", async () => {
		const manager = SessionManager.inMemory(await tmpDir());
		expect(startSpotlightExperiment(Settings.isolated(), manager)).toBeUndefined();
		expect(entries(manager, SPOTLIGHT_ENTRY.session)).toEqual([]);
	});
});

describe("spotlight call context", () => {
	it("carries the task, the call's turn text and the last three earlier bash commands, oldest first", () => {
		const bash = (id: string, command: string) => ({
			type: "toolCall" as const,
			id,
			name: "bash",
			arguments: { command },
		});
		const fullIntent = "Checking retry timing: Does http.py:42 honor Retry-After?";
		const messages = [
			{ role: "user", content: "fix the flaky test", timestamp: 0 },
			{ role: "assistant", content: [bash("a", "ls"), bash("b", "git status")] },
			{ role: "user", content: [{ type: "text", text: "steer" }], timestamp: 0 },
			{ role: "assistant", content: [{ type: "text", text: "Running it." }, bash("c", "bun test")] },
			{
				role: "assistant",
				content: [
					bash("d", "cat log"),
					{ type: "text", text: "Now the suite." },
					{ ...bash("now", "bun test --rerun"), intent: `  ${fullIntent}  ` },
					bash("later", "echo after"),
				],
			},
		] as unknown as AgentMessage[];

		const ctx = buildCallContext(messages, "now", "bun test --rerun", resolveToolCallIntent(messages, "now"));
		expect(ctx).toEqual({
			task: "fix the flaky test",
			said: "Now the suite.",
			intent: fullIntent,
			commands: ["git status", "bun test", "cat log"],
			source: "bun test --rerun",
		});
	});
});
