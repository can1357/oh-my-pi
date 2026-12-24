import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { type GcCommandFlags, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { applySubagentOutput, planSubagentOutput } from "@oh-my-pi/pi-coding-agent/cli/gc-subagent-output";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ToolResultMessage } from "@oh-my-pi/pi-ai";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { LocalProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { getSessionsDir, spillUrl, spillUrlIds } from "@oh-my-pi/pi-utils";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../src/ui/tools";
import { toolPresenter } from "../src/ui/tools/registry";
import { ToolCall } from "../src/ui/transcript/tool-block";
import { plainToolRows } from "./ui/tools/screens";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const TS = "2026-01-01T00:00:00.000Z";
const BIG = "subagent output line\n".repeat(50);

type Entry = Record<string, unknown>;

/** The oldest build whose transcripts the phase touches. */
const CUTOFF = "19.8.14";

let root = "";
let settingsState: SettingsTestState | undefined;
let stdout: string[] = [];

beforeEach(async () => {
	settingsState = beginSettingsTest();
	root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-gc-subagent-"));
	stdout = [];
	spyOn(process.stdout, "write").mockImplementation(chunk => stdout.push(String(chunk)) > 0);
});

afterEach(async () => {
	restoreSettingsTestState(settingsState);
	await fs.rm(root, { recursive: true, force: true });
});

const expireGc = (flags: GcCommandFlags = {}) =>
	runGcCommand({ flags: { agentDir: root, subagentOutput: true, apply: true, ...flags } });

const user = (text: string): Entry => ({ role: "user", content: text, timestamp: 1 });
const say = (text: string): Entry => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "openai-completions",
	provider: "test",
	model: "test",
	usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } },
	stopReason: "stop",
	timestamp: 2,
});
const call = (id: string, name = "bash"): Entry => ({
	...say(""),
	content: [{ type: "toolCall", id, name, arguments: {} }],
	stopReason: "toolUse",
});
/** A tool result whose full output was saved as spill `log`. */
const result = (id: string, log?: number, extra: Entry = {}): Entry => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "bash",
	content: [{ type: "text", text: log === undefined ? BIG : `${BIG}Read ${spillUrl(log)} for full output` }],
	details: log === undefined ? {} : { meta: { truncation: { direction: "tail", artifactId: String(log) } } },
	isError: false,
	timestamp: 3,
	...extra,
});
const yielded = (data: string): Entry =>
	result("answer", undefined, {
		toolName: "yield",
		content: [{ type: "text", text: "Result submitted." }],
		details: { data, status: "success" },
	});

const named = (id: string, name: string, args: Entry): Entry => ({
	...call(id, name),
	content: [{ type: "toolCall", id, name, arguments: args }],
});

const INIT = { type: "session_init", systemPrompt: ["sys"], task: "do it", tools: ["bash"] };

/** A transcript: header, `before` entries, then `messages`, chained by parent id and stamped by {@link CUTOFF}. */
function transcript(messages: Entry[], before: Entry[] = [], header: Entry = {}): string {
	const entries = [...before, ...messages.map(message => ({ type: "message", message }))];
	const records = [
		{ type: "session", version: 3, id: Bun.randomUUIDv7(), timestamp: TS, cwd: "/tmp", ...header },
		...entries.map((entry, i) => ({
			id: `e${i}`,
			parentId: i ? `e${i - 1}` : null,
			timestamp: TS,
			runtime: { version: CUTOFF },
			...entry,
		})),
	];
	return records.map(record => `${JSON.stringify(record)}\n`).join("");
}

const subagent = (...messages: Entry[]) => transcript(messages, [INIT], { forkTrigger: "task" });
const finished = (...messages: Entry[]) => subagent(user("go"), ...messages, call("answer", "yield"), yielded("done"));

/** `text` with entry `index` (all when omitted) stamped `runtime` instead. */
const stamped = (text: string, runtime: unknown, index?: number): string =>
	text
		.trimEnd()
		.split("\n")
		.map((line, i) =>
			i === 0 || (index !== undefined && i !== index + 1) ? line : JSON.stringify({ ...JSON.parse(line), runtime }),
		)
		.map(line => `${line}\n`)
		.join("");

const family = (id = "root") => path.join(getSessionsDir(root), "project", id);

/** Writes a family's files, by path below its folder, all last written `ageDays` ago; `files[""]` is the root transcript. */
async function writeFamily(files: Record<string, string | Uint8Array>, ageDays = 120, dir = family()): Promise<void> {
	const at = new Date(Date.now() - ageDays * 86_400_000);
	const all = { "": transcript([user("hi"), say("bye")]), "local/99.log": "newest", ...files };
	for (const [name, content] of Object.entries(all)) {
		const file = name === "" ? `${dir}.jsonl` : path.join(dir, name);
		await Bun.write(file, content);
		await fs.utimes(file, at, at);
	}
}

/** Every session file's bytes and mtime. */
async function snapshot(): Promise<Record<string, string>> {
	const files: Record<string, string> = {};
	const base = path.dirname(getSessionsDir(root));
	for await (const name of new Bun.Glob("{sessions,archive}/**/*").scan({ cwd: base, dot: true })) {
		const file = path.join(base, name);
		files[name] = `${(await fs.stat(file)).mtimeMs}:${Buffer.from(await Bun.file(file).bytes()).toString("base64")}`;
	}
	return files;
}

function messagesOf(text: string): AgentMessage[] {
	return parseSessionContent(text).entries.flatMap(entry => (entry.type === "message" ? [entry.message] : []));
}
function toolResultOf(messages: readonly AgentMessage[], id: string): ToolResultMessage {
	for (const message of messages) if (message.role === "toolResult" && message.toolCallId === id) return message;
	throw new Error(`No tool result ${id}`);
}
const EXPIRED = "[Output expired: omp gc removed this old subagent tool output";
const expired = (...logs: number[]) => [
	{ type: "text", text: `${EXPIRED}${logs.length ? `. Logs it referred to: ${logs.map(spillUrl).join(", ")}` : ""}]` },
];
/** Messages of a transcript as a resume rebuilds them. */
async function reopen(name: string): Promise<AgentMessage[]> {
	const manager = await SessionManager.open(path.join(family(), name), undefined, undefined, {
		suppressBreadcrumb: true,
	});
	const { messages } = manager.buildSessionContext();
	await manager.close();
	return messages;
}
/** The card a reopened transcript shows for the result of call `id`. */
function cardOf(messages: readonly AgentMessage[], id: string, args: Entry): string {
	const { toolName, content, details, isError } = toolResultOf(messages, id);
	const card = new ToolCall({ id, name: toolName, presenter: toolPresenter(toolName), args });
	card.updateResult({ content, details, isError }, false);
	return plainToolRows(card, staticEnvironment(loadThemeSync("dark"))).join("\n");
}
const readMessages = async (name: string) => messagesOf(await Bun.file(path.join(family(), name)).text());

describe("omp gc subagent output", () => {
	test("is off by default, and a dry run changes nothing", async () => {
		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a", 1)), "local/1.log": "full" });
		const before = await snapshot();

		const off = await runGcCommand({
			flags: { agentDir: root, apply: true, json: true, retainNewestGlobal: 20 },
		});
		expect(off.subagentOutput).toBeUndefined();
		expect(stdout.join("")).not.toContain("subagentOutput");
		expect(await snapshot()).toEqual(before);

		const dryRun = await expireGc({ apply: false });
		expect(dryRun.subagentOutput).toMatchObject({
			wouldExpire: 1,
			expired: 0,
			records: 1,
		});
		expect(await snapshot()).toEqual(before);
	});

	test("gc.subagentOutput adds the phase, and gc.subagentOutputAfterDays sets its age", async () => {
		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a")) }, 20);
		const config = path.join(root, "config.yml");
		await Bun.write(config, "gc:\n  subagentOutput: true\n");
		expect((await runGcCommand({ flags: { agentDir: root } })).subagentOutput).toMatchObject({ wouldExpire: 0 });
		await Bun.write(config, "gc:\n  subagentOutput: true\n  subagentOutputAfterDays: 10\n");
		expect((await runGcCommand({ flags: { agentDir: root } })).subagentOutput).toMatchObject({ wouldExpire: 1 });
	});

	test("replaces only the output of finished subagents, and touches no other file", async () => {
		await writeFamily({
			"": transcript([user("hi"), call("r"), result("r", 0), say("bye")]),
			"Sub.jsonl": finished(
				say("thinking aloud"),
				call("ok"),
				result("ok", 1),
				call("bad"),
				result("bad", 2, { isError: true }),
				call("slow"),
				result("slow", 3, { details: { timedOut: true } }),
				call("todo", "todo"),
				result("todo", undefined, { toolName: "todo", details: { op: "init", phases: [] } }),
			),
			"Sub.md": "done",
			"Sub/Sub.Child.jsonl": finished(call("n"), result("n", 4)),
			"__advisor.jsonl": finished(call("adv"), result("adv")).replace('"task"', '"linked"'),
			...Object.fromEntries([0, 1, 2, 3, 4].map(id => [`local/${id}.log`, `log ${id}`])),
		});
		const before = await snapshot();
		const original = await readMessages("Sub.jsonl");
		const sub = path.join(family(), "Sub.jsonl");
		await fs.chmod(sub, 0o600);
		const { mtimeMs } = await fs.stat(sub);

		expect((await expireGc()).subagentOutput).toMatchObject({
			scanned: 1,
			wouldExpire: 2,
			expired: 2,
			records: 2,
			errors: [],
		});
		expect(stdout.join("")).toContain("subagent output: 2/2 transcripts");
		const after = await snapshot();
		const changed = Object.keys(before).filter(name => after[name] !== before[name]);
		expect(changed.map(name => path.basename(name)).sort()).toEqual(["Sub.Child.jsonl", "Sub.jsonl"]);
		expect(Object.keys(after).sort()).toEqual(Object.keys(before).sort());

		const messages = await readMessages("Sub.jsonl");
		const ok = messages.indexOf(toolResultOf(messages, "ok"));
		expect(messages[ok]).toMatchObject({ toolCallId: "ok", isError: false, content: expired(1) });
		expect(messages.toSpliced(ok, 1)).toEqual(original.toSpliced(ok, 1));
		const stat = await fs.stat(sub);
		expect(stat.mode & 0o777).toBe(0o600);
		expect(Math.abs(stat.mtimeMs - mtimeMs)).toBeLessThan(1);

		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0, records: 0 });
		expect(await snapshot()).toEqual(after);
	});

	test("a reopened transcript pairs every call, and the logs its markers and metadata name open", async () => {
		await writeFamily({
			"Sub.jsonl": finished(
				call("a"),
				result("a", 1),
				call("s"),
				result("s", undefined, {
					details: { spotlight: { tool: "bash", savedTokens: 5, original: { url: spillUrl(2) } } },
				}),
				call("m"),
				result("m", undefined, { details: { meta: { minimized: { filter: "f", artifactId: "3" } } } }),
			),
			...Object.fromEntries([1, 2, 3].map(id => [`local/${id}.log`, `full ${id}`])),
		});
		await expireGc();
		const messages = await reopen("Sub.jsonl");
		const calls = messages.flatMap(message =>
			message.role === "assistant"
				? message.content.flatMap(part => (part.type === "toolCall" ? [part.id] : []))
				: [],
		);
		expect(calls).toEqual(["a", "s", "m", "answer"]);
		expect(messages.flatMap(m => (m.role === "toolResult" ? [m.toolCallId] : []))).toEqual(calls);
		expect(toolResultOf(messages, "a").details).toEqual({
			meta: { truncation: { direction: "tail", artifactId: "1" } },
		});
		expect(toolResultOf(messages, "s").details).toMatchObject({ spotlight: { original: { url: spillUrl(2) } } });
		for (const [id, log] of [
			["a", 1],
			["s", 2],
			["m", 3],
		] as const) {
			const { content } = toolResultOf(messages, id);
			expect(content).toMatchObject(expired(log));
			const [named] = spillUrlIds(JSON.stringify(content));
			const resource = await new LocalProtocolHandler().resolve(parseInternalUrl(spillUrl(named!)), {
				localProtocolOptions: { getArtifactsDir: () => family(), getSessionId: () => "root" },
			});
			expect(resource.content).toBe(`full ${log}`);
		}
	});

	test.each([
		["a /tan clone", transcript([user("go"), call("a"), result("a", 1), say("ok")], [], { forkTrigger: "tan" })],
		["a transcript without a fork trigger", transcript([user("go"), call("a"), result("a", 1), say("ok")], [INIT])],
		["an unfinished run", subagent(user("go"), call("a"), result("a", 1))],
		["a transcript with a damaged line", `${finished(call("a"), result("a", 1))}KLUv/QRYsealed\n`],
		["a newer session format", finished(call("a"), result("a", 1)).replace('"version":3', '"version":999')],
		["an aborted run", subagent(user("go"), call("a"), result("a", 1), { ...say("x"), stopReason: "aborted" })],
	])("keeps the output of %s", async (_name, text) => {
		await writeFamily({ "Sub.jsonl": text });
		const before = await snapshot();
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0 });
		expect(await snapshot()).toEqual(before);
	});

	// Older builds stored nothing in `details` that tells these from a complete result.
	test.each<[string, Entry]>([
		[
			"glob",
			{
				content: [{ type: "text", text: `${BIG}glob timed out after 5s; returning 50 partial matches` }],
				details: { fileCount: 50, files: ["a.ts"], truncated: true },
			},
		],
		[
			"find",
			{
				content: [{ type: "text", text: `${BIG}3 of 9 requests failed: judge overloaded` }],
				details: { query: "q", hits: [], stats: { requests: 9, errors: 3 } },
			},
		],
	])("keeps a %s result an older build cut short", async (toolName, extra) => {
		const text = finished(call("a", toolName), result("a", undefined, { toolName, ...extra }));
		await writeFamily({ "Sub.jsonl": stamped(text, { version: "18.6.0" }) });
		const before = await snapshot();
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0, errors: [] });
		expect(await snapshot()).toEqual(before);
	});

	test.each<[string, unknown, number | undefined]>([
		["one entry by an older build", { version: "19.8.13" }, 0],
		["one entry by an unknown build", undefined, 0],
		["no known build", undefined, undefined],
		["a build with an unreadable version", { version: "dev" }, undefined],
		["a build with no version", { commit: "abc" }, undefined],
		["a prerelease of the cutoff", { version: `${CUTOFF}-canary.1` }, undefined],
	])("keeps a whole transcript with %s", async (_name, runtime, index) => {
		const text = finished(call("a"), result("a", 1), call("b"), result("b"));
		await writeFamily({
			"Sub.jsonl": stamped(text, runtime, index),
			"New.jsonl": stamped(text, { version: "20.0.0" }),
		});
		const before = await snapshot();
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 1, expired: 1, errors: [] });
		const after = await snapshot();
		expect(Object.keys(before).filter(name => after[name] !== before[name])).toEqual([
			"sessions/project/root/New.jsonl",
		]);
	});

	test("keeps the output of a killed subagent", async () => {
		await writeFamily({
			"Sub.jsonl": finished(call("a"), result("a")),
			[path.basename(getAgentTombstonePath("Sub.jsonl"))]: "",
		});
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0 });
	});

	test("skips a transcript it cannot read, and the family only when that is the root", async () => {
		const sealed = Bun.zstdCompressSync(finished(call("b"), result("b")));
		const sub = finished(call("a"), result("a"));
		await writeFamily({ "Sub.jsonl": sub, "B.jsonl": sealed, "Bad.jsonl.gz": "not gzip" });
		await writeFamily({ "": sealed, "Sub.jsonl": sub }, 120, family("other"));
		const before = await snapshot();
		const { subagentOutput } = await expireGc();
		expect(subagentOutput).toMatchObject({ scanned: 2, wouldExpire: 1, expired: 1 });
		expect(subagentOutput?.errors).toEqual([expect.stringContaining("Bad.jsonl.gz")]);
		const after = await snapshot();
		expect(Object.keys(before).filter(name => after[name] !== before[name])).toEqual([
			"sessions/project/root/Sub.jsonl",
		]);
	});

	test.each([
		["a service start", { service: { name: "web", state: "running", ready: true, timedOut: false } }],
		[
			"a service that was not ready in time",
			{ service: { name: "web", state: "running", ready: true, timedOut: true } },
		],
		[
			"a tool command that timed out",
			{ toolCommands: [{ tool: "bash", mode: "execute", exitCode: 0, inner: { timedOut: true } }] },
		],
		["a fetch that failed", { kind: "url", method: "failed" }],
		["an incomplete search", { coverage: "partial" }],
		["a page cut at the size cap", { kind: "url", method: "text", notes: ["content is incomplete"] }],
		["a search that skipped a path", { matchCount: 1, missingPaths: ["gone"] }],
		["a read in which one part failed", { notes: ["Could not read b.ts: not found"] }],
		["a job read", { proc: { job: { id: "j", status: "completed" } } }],
		[
			"a command of a tool whose results stay",
			{ toolCommands: [{ tool: "github", mode: "execute", exitCode: 0, inner: { watch: { failedLogs: [] } } }] },
		],
		["an image only its details name", { cells: [{ status: "complete", views: [`blob:sha256:${"a".repeat(64)}`] }] }],
	])("keeps the text of %s", async (_name, details) => {
		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a", undefined, { details })) });
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0 });
		expect(toolResultOf(await readMessages("Sub.jsonl"), "a").content).toMatchObject([{ text: BIG }]);
	});

	test.each([
		["grep", `${BIG}Skipped 2 unreadable large file(s); target them directly with \`read\``],
		["grep", `${BIG}Multiline search read only the first 4MB of large files`],
		["lsp", `${BIG}a.ts: server is still indexing; diagnostics may be incomplete`],
		["ast_grep", `${BIG}No grammar for zig`],
		["read", `[Cannot read pdf file: ${BIG}]`],
		["read", `${BIG}\n[Cannot read docx file: conversion failed]\n${BIG}`],
	])("keeps the text of a %s result that only its text calls incomplete", async (toolName, text) => {
		const content = [{ type: "text", text }];
		await writeFamily({
			"Sub.jsonl": finished(
				call("a", toolName),
				result("a", undefined, { toolName, content, details: { success: true } }),
			),
		});
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0, errors: [] });
	});

	const COPY = "SECRET copy";
	const search = {
		response: { provider: "exa", answer: COPY, sources: [{ title: "t", url: "https://x.test", snippet: COPY }] },
	};
	const cells = ["one()", "two()"].map((code, index) => ({
		index,
		code,
		language: "js",
		output: COPY,
		status: "complete",
	}));
	test.each<[string, Entry, Entry]>([
		["eval", { language: "js", code: "one()" }, { cells, language: "js" }],
		[
			"bash",
			{ command: "run" },
			{
				trace: { history: [{ text: COPY }] },
				wallTimeMs: 5,
				toolCommands: [{ tool: "web_search", mode: "execute", exitCode: 0, inner: search }],
			},
		],
		["web_search", { query: "q" }, search],
		["read", { path: "a.ts" }, { displayContent: { text: COPY, startLine: 1 }, readTarget: { path: "a.ts" } }],
		["glob", { path: "*.ts" }, { fileCount: 1, files: [COPY] }],
		[
			"find",
			{ query: "q" },
			{ query: "q", coverage: "complete", hits: [{ rel: "a.ts", ranges: [{ snippet: COPY }] }] },
		],
	])(
		"an expired %s result keeps no copy of its text, and its reopened card renders",
		async (toolName, args, details) => {
			await writeFamily({
				"Sub.jsonl": finished(named("a", toolName, args), result("a", undefined, { toolName, details })),
			});
			expect((await expireGc()).subagentOutput).toMatchObject({ records: 1, errors: [] });
			expect(await Bun.file(path.join(family(), "Sub.jsonl")).text()).not.toContain(COPY);
			const card = cardOf(await reopen("Sub.jsonl"), "a", args);
			expect(card.split("[Output expired")).toHaveLength(2);
			if (toolName === "eval") expect(card).toContain("two()");
		},
	);

	test.each(["fails", "is skipped"])(
		"a rewrite that %s leaves its transcript alone and not the others",
		async outcome => {
			const text = finished(call("a"), result("a"));
			await writeFamily({ "A.jsonl": text, "B.jsonl": text, "C.jsonl": text });
			const replace = FileSessionStorage.prototype.replaceSessionFileSync;
			spyOn(FileSessionStorage.prototype, "replaceSessionFileSync").mockImplementation(function (
				this: FileSessionStorage,
				...args
			) {
				if (path.basename(args[0]) !== "B.jsonl") return replace.apply(this, args);
				if (outcome === "fails") throw new Error("disk full");
				return false;
			});
			const { subagentOutput } = await expireGc();
			expect(subagentOutput).toMatchObject({ wouldExpire: 3, expired: 2 });
			expect(subagentOutput?.errors).toHaveLength(outcome === "fails" ? 1 : 0);
			const texts = await Promise.all(
				["A", "B", "C"].map(id => Bun.file(path.join(family(), `${id}.jsonl`)).text()),
			);
			expect(texts.map(current => current === text)).toEqual([false, true, false]);
			expect(await fs.readdir(family())).toHaveLength(4);
		},
	);

	test("keeps a family whose artifact folder is a link to another's", async () => {
		await writeFamily(
			{ "Sub.jsonl": finished(call("a"), result("a", 1)), "local/1.log": "full" },
			120,
			path.join(root, "real"),
		);
		await writeFamily({}, 120, family("other"));
		await fs.rename(path.join(root, "real.jsonl"), `${family()}.jsonl`);
		await fs.symlink(path.join(root, "real"), family());
		expect((await expireGc()).subagentOutput).toMatchObject({ scanned: 2, wouldExpire: 0, errors: [] });
	});

	test("keeps a family with one recent file or a held lease", async () => {
		const files = { "Sub.jsonl": finished(call("a"), result("a", 1)), "local/1.log": "full" };
		await writeFamily(files);
		const now = new Date();
		await fs.utimes(path.join(family(), "local/99.log"), now, now);
		await writeFamily(
			{ ...files, "Busy.jsonl": transcript([user("x"), say("y")], [INIT], { id: "busy", forkTrigger: "task" }) },
			120,
			family("leased"),
		);
		const release = new FileSessionStorage(getSessionsDir(root)).claimSession(
			"busy",
			path.join(family("leased"), "Busy.jsonl"),
		);
		if (!release) throw new Error("Expected to claim the lease");
		const before = await snapshot();
		try {
			expect((await expireGc()).subagentOutput).toMatchObject({ scanned: 2, skippedLive: 1, wouldExpire: 0 });
		} finally {
			release();
		}
		expect(await snapshot()).toEqual(before);
	});

	test("refuses a transcript that changed after planning, and a hard-linked one", async () => {
		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a")) });
		const sub = path.join(family(), "Sub.jsonl");
		const [plan] = await planSubagentOutput(`${family()}.jsonl`, []);
		await fs.appendFile(sub, "\n");
		const changed = await Bun.file(sub).text();
		expect(await applySubagentOutput(plan!, new FileSessionStorage(getSessionsDir(root)))).toBe(false);
		expect(await Bun.file(sub).text()).toBe(changed);

		await fs.link(sub, path.join(root, "linked"));
		expect(await planSubagentOutput(`${family()}.jsonl`, [])).toEqual([]);
	});

	test("expires gzip and plain subagent transcripts of an archived family", async () => {
		const archived = path.join(root, "archive", "sessions", "project", "old");
		await writeFamily(
			{
				"Zipped.jsonl.gz": gzipSync(finished(call("a"), result("a", 1))),
				"Plain.jsonl": finished(call("b"), result("b", 2)),
				"local/1.log": "one",
				"local/2.log": "two",
			},
			120,
			archived,
		);
		await Bun.write(`${archived}.jsonl.gz`, gzipSync(await Bun.file(`${archived}.jsonl`).text()));
		await fs.rm(`${archived}.jsonl`);
		const old = new Date(Date.now() - 120 * 86_400_000);
		await fs.utimes(`${archived}.jsonl.gz`, old, old);

		expect((await expireGc()).subagentOutput).toMatchObject({ scanned: 1, expired: 2, errors: [] });
		const text = gunzipSync(await Bun.file(path.join(archived, "Zipped.jsonl.gz")).bytes()).toString();
		expect(toolResultOf(messagesOf(text), "a").content).toMatchObject(expired(1));
	});
});
