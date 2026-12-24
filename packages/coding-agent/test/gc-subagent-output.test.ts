import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { type GcCommandFlags, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import { applySubagentOutput, planSubagentOutput } from "@oh-my-pi/pi-coding-agent/cli/gc-subagent-output";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ImageContent, TextContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { getAgentTombstonePath } from "@oh-my-pi/pi-coding-agent/registry/agent-tombstone";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { SHAKE_DELTA_TYPE, shakePlanDelta } from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import { getSessionsDir, spillUrl } from "@oh-my-pi/pi-utils";
import { staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../src/ui/tools";
import "../src/ui/styles/transcript/read-group";
import { printRows } from "../src/ui/print-rows";
import { toolPresenter } from "../src/ui/tools/registry";
import { ReadGroup, ReadGroupBlock } from "../src/ui/transcript/read-group";
import { ToolCall } from "../src/ui/transcript/tool-block";
import { plainToolRows } from "./ui/tools/screens";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const TS = "2026-01-01T00:00:00.000Z";
const BIG = "subagent output line\n".repeat(200);

type Entry = Record<string, unknown>;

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
/** A tool result whose metadata names spill `log` as its full output. */
const result = (id: string, log?: number, extra: Entry = {}): Entry => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "bash",
	content: [{ type: "text", text: BIG }],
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

const OWES_YIELD = { ...INIT, outputSchema: { type: "object" } };

const toEntry = (message: Entry): Entry => ({ type: "message", message });

/** A transcript: header, `before` entries, then `messages`, chained by parent id. */
function transcript(messages: Entry[], before: Entry[] = [], header: Entry = {}): string {
	const entries = [...before, ...messages.map(toEntry)];
	const records = [
		{ type: "session", version: 3, id: Bun.randomUUIDv7(), timestamp: TS, cwd: "/tmp", ...header },
		...entries.map((entry, i) => ({
			id: `e${i}`,
			parentId: i ? `e${i - 1}` : null,
			timestamp: TS,
			runtime: { version: "19.8.14" },
			...entry,
		})),
	];
	return records.map(record => `${JSON.stringify(record)}\n`).join("");
}

const subagent = (...messages: Entry[]) => transcript(messages, [INIT], { forkTrigger: "task" });
const finished = (...messages: Entry[]) => subagent(user("go"), ...messages, call("answer", "yield"), yielded("done"));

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
/** What is left of a result of `text`: the marker, naming `logs`, and the end. */
const expired = (text: string, ...logs: number[]): TextContent[] => [
	{
		type: "text",
		text: `[Output expired: omp gc removed this old subagent tool output and kept only its end${logs.length ? `. Logs it referred to: ${logs.map(spillUrl).join(", ")}` : ""}]`,
	},
	{ type: "text", text: text.slice(-2000) },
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
/** The expanded card a reopened transcript shows for the result of call `id`. */
function cardOf(messages: readonly AgentMessage[], id: string, args: Entry): string {
	const { toolName, content, details, isError } = toolResultOf(messages, id);
	if (toolName === "read") {
		const group = new ReadGroup({ showContentPreview: true });
		group.updateArgs(args, id);
		group.updateResult({ content, details, isError }, false, id);
		group.setExpanded(true);
		return Bun.stripANSI(printRows(() => ReadGroupBlock({ group })(), 100, { hyperlinks: false }).join("\n"));
	}
	const card = new ToolCall({ id, name: toolName, presenter: toolPresenter(toolName), args });
	card.updateResult({ content, details, isError }, false);
	card.setExpanded(true);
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
		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a")) }, 29);
		const config = path.join(root, "config.yml");
		await Bun.write(config, "gc:\n  subagentOutput: true\n");
		expect((await runGcCommand({ flags: { agentDir: root } })).subagentOutput).toMatchObject({ wouldExpire: 0 });
		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a")) }, 31, family("older"));
		expect((await runGcCommand({ flags: { agentDir: root } })).subagentOutput).toMatchObject({ wouldExpire: 1 });
		await Bun.write(config, "gc:\n  subagentOutput: true\n  subagentOutputAfterDays: 10\n");
		expect((await runGcCommand({ flags: { agentDir: root } })).subagentOutput).toMatchObject({ wouldExpire: 2 });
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
			"Sub/Sub.Child.jsonl": finished(
				call("n"),
				result("n", undefined, { content: [{ type: "text", text: `${BIG}Read ${spillUrl(4)}` }] }),
			),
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
		expect(messages[ok]).toMatchObject({ toolCallId: "ok", isError: false, content: expired(BIG, 1) });
		expect(messages.toSpliced(ok, 1)).toEqual(original.toSpliced(ok, 1));
		const child = await readMessages("Sub/Sub.Child.jsonl");
		expect(toolResultOf(child, "n").content).toEqual(expired(`${BIG}Read ${spillUrl(4)}`, 4));
		const stat = await fs.stat(sub);
		expect(stat.mode & 0o777).toBe(0o600);
		expect(Math.abs(stat.mtimeMs - mtimeMs)).toBeLessThan(1);

		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0, records: 0 });
		expect(await snapshot()).toEqual(after);
	});

	test.each([
		["a /tan clone", transcript([user("go"), call("a"), result("a", 1), say("ok")], [], { forkTrigger: "tan" })],
		["a transcript without a fork trigger", transcript([user("go"), call("a"), result("a", 1), say("ok")], [INIT])],
		["an unfinished run", subagent(user("go"), call("a"), result("a", 1))],
		["a transcript with a damaged line", `${finished(call("a"), result("a", 1))}KLUv/QRYsealed\n`],
		["a newer session format", finished(call("a"), result("a", 1)).replace('"version":3', '"version":999')],
		["an aborted run", subagent(user("go"), call("a"), result("a", 1), { ...say("x"), stopReason: "aborted" })],
		[
			"a transcript without a session_init",
			transcript([user("go"), call("a"), result("a", 1), say("ok")], [], { forkTrigger: "task" }),
		],
		[
			"a run that never yielded the result it owed",
			transcript([user("go"), call("a"), result("a", 1), say("ok")], [OWES_YIELD], { forkTrigger: "task" }),
		],
		[
			"a run that gave up with an error",
			subagent(
				user("go"),
				call("a"),
				result("a", 1),
				call("answer", "yield"),
				result("answer", undefined, {
					toolName: "yield",
					content: [{ type: "text", text: "Task aborted: x" }],
					details: { status: "aborted", error: "x" },
				}),
			),
		],
	])("keeps the output of %s", async (_name, text) => {
		await writeFamily({ "Sub.jsonl": text });
		const before = await snapshot();
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0 });
		expect(await snapshot()).toEqual(before);
	});

	const texts = (...parts: string[]): TextContent[] => parts.map(text => ({ type: "text", text }));
	const image: ImageContent = { type: "image", data: "aGk=", mimeType: "image/png" };
	const ERROR = "Error: the build failed\nexit status 3\n";
	const PAIR = "\u{1f600}";
	test.each<[string, ToolResultMessage["content"], ToolResultMessage["content"]]>([
		["an error it ends with", texts(BIG + ERROR), expired(BIG + ERROR)],
		[
			"the joined end of several text blocks",
			[...texts(BIG, "one"), image, ...texts("two")],
			[...expired(`${BIG}\none\ntwo`), image],
		],
		["no half of a character", texts(`${BIG}${PAIR}${"x".repeat(1999)}`), expired("x".repeat(1999))],
		[
			"a whole character at the cut",
			texts(`${BIG}${PAIR}${"x".repeat(1998)}`),
			expired(`${PAIR}${"x".repeat(1998)}`),
		],
		["all of a result no longer than the end kept", texts("y".repeat(2000)), texts("y".repeat(2000))],
	])("keeps %s, and a second run changes nothing", async (_name, content, kept) => {
		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a", undefined, { content })) });
		await expireGc();
		expect(toolResultOf(await reopen("Sub.jsonl"), "a").content).toEqual(kept);
		const after = await snapshot();
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0, errors: [] });
		expect(await snapshot()).toEqual(after);
	});

	test("keeps a short result whole, however large its details", async () => {
		const short = result("a", undefined, {
			content: texts("short"),
			details: { trace: { history: [{ text: BIG }] } },
		});
		await writeFamily({ "Sub.jsonl": finished(call("a"), short) });
		const before = await snapshot();
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0, errors: [] });
		expect(await snapshot()).toEqual(before);
	});

	test("a result the model already sees shortened stays so on resume", async () => {
		const placeholder = `[shaken ~1500 tokens — recover: ${spillUrl(7)} (region 1)]`;
		const before = [INIT, ...[user("go"), call("a"), result("a"), call("b"), result("b")].map(toEntry)];
		const entry = { id: "e3", parentId: "e2", timestamp: TS, ...before[3] } as unknown as SessionMessageEntry;
		const data = shakePlanDelta([
			{
				region: {
					kind: "toolResult",
					entry,
					entryIndex: 3,
					turnIndex: 1,
					inProtectTail: false,
					tokens: 1500,
					originalText: BIG,
					label: "bash",
					toolCallId: "a",
					toolName: "bash",
					toolArgsSummary: "",
					isError: false,
					useless: false,
					superseded: false,
				},
				level: "elide",
				regionNumber: 1,
				score: 0,
				replacement: placeholder,
				replacementTokens: 15,
			},
		]);
		const shake = { type: "custom", customType: SHAKE_DELTA_TYPE, data };
		await writeFamily({
			"Sub.jsonl": transcript([call("answer", "yield"), yielded("done")], [...before, shake], {
				forkTrigger: "task",
			}),
		});
		await expireGc();
		const messages = await reopen("Sub.jsonl");
		expect(toolResultOf(messages, "a").content).toEqual(texts(placeholder));
		expect(toolResultOf(messages, "b").content).toEqual(expired(BIG));
	});

	test.each(["search", "Read"])("keeps the output of another tool named %s", async toolName => {
		await writeFamily({ "Sub.jsonl": finished(call("a", toolName), result("a", undefined, { toolName })) });
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0 });
		expect(toolResultOf(await readMessages("Sub.jsonl"), "a").content).toEqual(texts(BIG));
	});

	test("a resumed model reads the marker on its own line, then the kept end", async () => {
		const content = [...texts(BIG), image];
		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a", 1, { content })) });
		await expireGc();
		const [marker, end] = expired(BIG, 1);
		const sent = convertToLlm(await reopen("Sub.jsonl"));
		expect(toolResultOf(sent, "a").content).toEqual([...texts(`${marker!.text}\n${end!.text}`), image]);
	});

	test("a run that owes a yield expires only while that yield is its last turn", async () => {
		const done = [user("go"), call("a"), result("a"), call("answer", "yield"), yielded("done")];
		const init = { forkTrigger: "task" };
		await writeFamily({
			"Done.jsonl": transcript(done, [OWES_YIELD], init),
			// A reused worker's next batch, or a reply after a late job result, that never yielded again.
			"Reused.jsonl": transcript([...done, user("next"), call("b"), result("b"), say("so")], [OWES_YIELD], init),
		});
		const before = await snapshot();
		expect((await expireGc()).subagentOutput).toMatchObject({ expired: 1, records: 1, errors: [] });
		const after = await snapshot();
		const changed = Object.keys(before).filter(file => after[file] !== before[file]);
		expect(changed.map(file => path.basename(file))).toEqual(["Done.jsonl"]);
	});

	test("keeps only the Spotlight data that still describes a text", async () => {
		const original = { url: spillUrl(1), lines: 3, start: 1, heat: "9", kept: [[1, 1]], map: [1, null] };
		const spotlight = { tool: "bash", steps: ["window"], savedTokens: 5, original };
		const heldOut = { ...spotlight, holdout: true, original: { ...original, shapedUrl: spillUrl(2) } };
		await writeFamily({
			"Sub.jsonl": finished(
				call("a"),
				result("a", undefined, { details: { spotlight } }),
				call("b"),
				result("b", undefined, { details: { spotlight: heldOut } }),
			),
		});
		await expireGc();
		const messages = await readMessages("Sub.jsonl");
		const { map: _, ...rest } = original;
		expect(toolResultOf(messages, "a").details).toEqual({ spotlight: { ...spotlight, original: rest } });
		// A held-out result's map indexes the text in its own log.
		expect(toolResultOf(messages, "b").details).toEqual({ spotlight: heldOut });
	});

	test("an expired read still names the files it read", async () => {
		const suffixResolution = { from: "a.ts", to: "packages/x/a.ts" };
		const displayReadTargets = ["packages/x/a.ts", "packages/x/b.ts"];
		const displayReadTargetLinks = ["/work/packages/x/a.ts", "/work/packages/x/b.ts"];
		await writeFamily({
			"Sub.jsonl": finished(
				call("a", "read"),
				result("a", undefined, { toolName: "read", details: { suffixResolution } }),
				call("b", "read"),
				result("b", undefined, { toolName: "read", details: { displayReadTargets, displayReadTargetLinks } }),
			),
		});
		expect((await expireGc()).subagentOutput).toMatchObject({ records: 2 });
		const messages = await reopen("Sub.jsonl");
		expect(cardOf(messages, "a", { path: "a.ts" })).toContain("packages/x/a.ts");
		// The transcript links each file by the path at its index.
		expect(toolResultOf(messages, "b").details).toEqual({ displayReadTargets, displayReadTargetLinks });
	});

	test("expires a transcript an earlier build wrote", async () => {
		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a")).replaceAll("19.8.14", "19.8.13") });
		expect((await expireGc()).subagentOutput).toMatchObject({ expired: 1, errors: [] });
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
			"a tool command that timed out",
			{ toolCommands: [{ tool: "bash", mode: "execute", exitCode: 0, inner: { timedOut: true } }] },
		],
		["a fetch that failed", { kind: "url", method: "failed" }],
		["an incomplete search", { coverage: "partial" }],
		["a search that skipped a path", { matchCount: 1, missingPaths: ["gone"] }],
		["a search that could not parse a file", { matchCount: 1, parseErrors: ["a.ts: parse error"] }],
		["a job read", { proc: { job: { id: "j", status: "completed" } } }],
		[
			"a job stream read",
			{
				contentType: "text/plain",
				totalLines: 200,
				meta: { source: { type: "internal", value: "proc://j/streams/1" }, pagedSource: true },
			},
		],
		[
			"a list read that includes a job",
			{
				notes: ["Note: interpreted as 2 paths: src/one.ts, proc://j"],
				displayReadTargets: ["src/one.ts", "proc://j"],
				displayReadTargetLinks: ["/work/src/one.ts", null],
			},
		],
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

	const COPY = "SECRET copy";
	const search = {
		response: { provider: "exa", answer: COPY, sources: [{ title: "t", url: "https://x.test", snippet: COPY }] },
	};
	test.each<[string, Entry, Entry]>([
		[
			"eval",
			{ language: "js", code: "one()" },
			{ cells: [{ index: 0, code: "one()", output: COPY, status: "complete" }], language: "js" },
		],
		["grep", { pattern: "x" }, { matchCount: 1, fileCount: 1, files: [COPY], displayContent: COPY }],
		[
			"read",
			{ path: "docs/a.md:100-400" },
			{ contentType: "text/markdown", displayContent: { text: COPY, startLine: 100 } },
		],
		[
			"bash",
			{ command: "run" },
			{
				trace: { history: [{ text: COPY }] },
				wallTimeMs: 5,
				toolCommands: [{ tool: "web_search", mode: "execute", exitCode: 0, inner: search }],
			},
		],
	])(
		"an expired %s result keeps no other copy of its text, and its reopened card shows the marker and the end",
		async (toolName, args, details) => {
			await writeFamily({
				"Sub.jsonl": finished(
					named("a", toolName, args),
					result("a", undefined, { toolName, details, content: texts(BIG + ERROR) }),
				),
			});
			expect((await expireGc()).subagentOutput).toMatchObject({ records: 1, errors: [] });
			expect(await Bun.file(path.join(family(), "Sub.jsonl")).text()).not.toContain(COPY);
			const card = cardOf(await reopen("Sub.jsonl"), "a", args);
			expect(card.split("[Output expired")).toHaveLength(2);
			expect(card).toContain("exit status 3");
		},
	);

	test("output that only quotes the marker keeps its tool's card", async () => {
		const [marker, end] = expired(BIG).map(block => block.text);
		const details = { matchCount: 1, fileCount: 1, displayContent: "1:x" };
		for (const quote of [[`${marker}\n${end}`], [`x ${marker}`, end!], [marker!], [`${marker}\n[x]`, end!]]) {
			const quoting = result("a", undefined, { toolName: "grep", content: texts(...quote), details });
			await writeFamily({ "Sub.jsonl": finished(named("a", "grep", { pattern: "x" }), quoting) });
			expect(cardOf(await reopen("Sub.jsonl"), "a", { pattern: "x" })).toContain("Grep: x");
		}
	});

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
		expect(toolResultOf(messagesOf(text), "a").content).toEqual(expired(BIG, 1));
	});
});
