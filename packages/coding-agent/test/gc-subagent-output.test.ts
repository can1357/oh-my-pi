import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { type GcCommandFlags, runGcCommand } from "@oh-my-pi/pi-coding-agent/cli/gc-cli";
import {
	applySubagentOutput,
	EXPIRED_OUTPUT_MARKER,
	planSubagentOutput,
} from "@oh-my-pi/pi-coding-agent/cli/gc-subagent-output";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, spillUrl } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const TS = "2026-01-01T00:00:00.000Z";
const BIG = "subagent output line\n".repeat(50);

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

const INIT = { type: "session_init", systemPrompt: ["sys"], task: "do it", tools: ["bash"] };

/** A transcript: header, `before` entries, then `messages`, chained by parent id. */
function transcript(messages: Entry[], before: Entry[] = [], header: Entry = {}): string {
	const entries = [...before, ...messages.map(message => ({ type: "message", message }))];
	const records = [
		{ type: "session", version: 3, id: Bun.randomUUIDv7(), timestamp: TS, cwd: "/tmp", ...header },
		...entries.map((entry, i) => ({ id: `e${i}`, parentId: i ? `e${i - 1}` : null, timestamp: TS, ...entry })),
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

const has = (name: string) => Bun.file(path.join(family(), name)).exists();
function messagesOf(text: string): any[] {
	return text
		.trim()
		.split("\n")
		.map(line => JSON.parse(line))
		.flatMap(record => (record.type === "message" ? [record.message] : []));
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
			wouldDeleteLogs: 1,
			deletedLogs: 0,
			logBytes: 4,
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

	test("expires subagent output but keeps the root's, answers, messages, failures and their logs", async () => {
		const rootText = transcript([user("hi"), call("r"), result("r", 0), say("bye")]);
		const nested = finished(call("n"), result("n", 4));
		await writeFamily({
			"": rootText,
			"Sub.jsonl": finished(
				say("thinking aloud"),
				call("ok"),
				result("ok", 1),
				call("bad"),
				result("bad", 2, { isError: true }),
				call("slow"),
				result("slow", 3, {
					details: { timedOut: true, meta: { truncation: { direction: "tail", artifactId: "3" } } },
				}),
				call("lsp", "lsp"),
				result("lsp", undefined, { toolName: "lsp", details: { action: "hover", success: false } }),
				call("todo", "todo"),
				result("todo", undefined, { toolName: "todo", details: { op: "init", phases: [] } }),
			),
			"Sub.md": "done",
			"Sub/Sub.Child.jsonl": nested,
			...Object.fromEntries([0, 1, 2, 3, 4].map(id => [`local/${id}.log`, `log ${id}`])),
		});
		const original = await readMessages("Sub.jsonl");
		await fs.chmod(path.join(family(), "Sub.jsonl"), 0o600);
		const mtime = (await fs.stat(path.join(family(), "Sub.jsonl"))).mtimeMs;

		const applied = await expireGc();

		expect(applied.subagentOutput).toMatchObject({
			scanned: 1,
			wouldExpire: 2,
			expired: 2,
			records: 2,
			wouldDeleteLogs: 2,
			deletedLogs: 2,
			errors: [],
		});
		expect(stdout.join("")).toContain("subagent output: 2/2 transcripts");
		expect(await Bun.file(`${family()}.jsonl`).text()).toBe(rootText);
		expect(await Promise.all([0, 1, 2, 3, 4].map(id => has(`local/${id}.log`)))).toEqual([
			true,
			false,
			true,
			true,
			false,
		]);
		expect(await Bun.file(path.join(family(), "Sub.md")).text()).toBe("done");
		const after = await readMessages("Sub.jsonl");
		const expired = after.findIndex(message => message.toolCallId === "ok");
		expect(after[expired]).toMatchObject({
			role: "toolResult",
			toolCallId: "ok",
			isError: false,
			content: [{ type: "text", text: EXPIRED_OUTPUT_MARKER }],
		});
		expect(after.toSpliced(expired, 1)).toEqual(original.toSpliced(expired, 1));
		const stat = await fs.stat(path.join(family(), "Sub.jsonl"));
		expect(stat.mode & 0o777).toBe(0o600);
		expect(Math.abs(stat.mtimeMs - mtime)).toBeLessThan(1);

		const before = await snapshot();
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0, records: 0, wouldDeleteLogs: 0 });
		expect(await snapshot()).toEqual(before);
	});

	test("an expired subagent opens, pairs every call, and never reuses a deleted log's number", async () => {
		await writeFamily({
			"Sub.jsonl": finished(call("a"), result("a", 1)),
			"local/1.log": "full",
			"local/2.log": "unclaimed",
			"local/99.log": "",
		});
		await expireGc();
		expect(await has("local/1.log")).toBe(false);

		const manager = await SessionManager.open(path.join(family(), "Sub.jsonl"), undefined, undefined, {
			suppressBreadcrumb: true,
		});
		const { messages } = manager.buildSessionContext();
		const calls = messages.flatMap(message =>
			message.role === "assistant"
				? message.content.flatMap(part => (part.type === "toolCall" ? [part.id] : []))
				: [],
		);
		const results = messages.flatMap(message => (message.role === "toolResult" ? [message.toolCallId] : []));
		expect(calls).toEqual(["a", "answer"]);
		expect(results).toEqual(calls);
		await manager.close();

		const owner = await SessionManager.open(`${family()}.jsonl`, undefined, undefined, { suppressBreadcrumb: true });
		expect(await owner.getArtifactPath("1")).toBeNull();
		expect((await owner.allocateArtifactPath()).id).toBe("100");
		await owner.close();
	});

	test.each([
		["the root", { "": transcript([user(`see ${spillUrl(1)}`), say("ok")]) }],
		["the root, by path", { "": transcript([user("see /x/root/local/1.log"), say("ok")]) }],
		["an answer file", { "Sub.md": `see ${spillUrl(1)}` }],
		[
			"another subagent's call",
			{
				"B.jsonl": finished({
					...call("b"),
					content: [{ type: "toolCall", id: "b", name: "read", arguments: { path: spillUrl(1) } }],
				}),
			},
		],
		["a second claim", { "B.jsonl": finished(call("b"), result("b", 1)) }],
		["its own message", { "Sub.jsonl": finished(call("a"), result("a", 1), say(`see ${spillUrl(1)}`)) }],
		["an unlisted transcript", { "__advisor.jsonl": transcript([user(spillUrl(1)), say("ok")]) }],
		["a second spill folder", { "Old/local/7.log": "other" }],
	])("keeps a log, and the result that claims it, when named by %s", async (_name, files) => {
		await writeFamily({
			"Sub.jsonl": finished(call("a"), result("a", 1)),
			"local/1.log": "full",
			...(files as Record<string, string>),
		});
		const before = await snapshot();
		expect((await expireGc()).subagentOutput).toMatchObject({ expired: 0, deletedLogs: 0, errors: [] });
		expect(await snapshot()).toEqual(before);
	});

	test.each([
		["a /tan clone", transcript([user("go"), call("a"), result("a", 1), say("ok")], [], { forkTrigger: "tan" })],
		["an older clone", transcript([user("go"), call("a"), result("a", 1), say("ok")])],
		["an unfinished run", subagent(user("go"), call("a"), result("a", 1))],
		["an aborted run", subagent(user("go"), call("a"), result("a", 1), { ...say("x"), stopReason: "aborted" })],
	])("keeps the output of %s", async (_name, text) => {
		await writeFamily({ "Sub.jsonl": text, "local/1.log": "full" });
		const before = await snapshot();
		expect((await expireGc()).subagentOutput).toMatchObject({ wouldExpire: 0 });
		expect(await snapshot()).toEqual(before);
	});

	test("keeps the highest-numbered log, so its number is not reused", async () => {
		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a", 100)), "local/100.log": "full" });
		expect((await expireGc()).subagentOutput).toMatchObject({ expired: 0, deletedLogs: 0 });
		expect(await has("local/100.log")).toBe(true);
	});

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
		expect(await has("local/1.log")).toBe(true);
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

	test("refuses a transcript or log that changed after planning, and hard-linked ones", async () => {
		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a", 1)), "local/1.log": "full" });
		const sub = path.join(family(), "Sub.jsonl");
		const log = path.join(family(), "local/1.log");
		const files = [`${family()}.jsonl`, sub, log, path.join(family(), "local/99.log")];
		const storage = new FileSessionStorage(getSessionsDir(root));

		const [plan] = await planSubagentOutput(`${family()}.jsonl`, files);
		await fs.appendFile(sub, "\n");
		expect(await applySubagentOutput(plan!, storage)).toBeUndefined();
		expect(await Bun.file(log).text()).toBe("full");

		const [replanned] = await planSubagentOutput(`${family()}.jsonl`, files);
		await Bun.write(log, "rewritten");
		expect(await applySubagentOutput(replanned!, storage)).toEqual({ deletedLogs: 0 });
		expect(await Bun.file(log).text()).toBe("rewritten");

		await writeFamily({ "Sub.jsonl": finished(call("a"), result("a", 1)) });
		await fs.link(sub, path.join(root, "linked"));
		expect(await planSubagentOutput(`${family()}.jsonl`, files)).toEqual([]);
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

		expect((await expireGc()).subagentOutput).toMatchObject({ scanned: 1, expired: 2, deletedLogs: 2, errors: [] });
		const text = gunzipSync(await Bun.file(path.join(archived, "Zipped.jsonl.gz")).bytes()).toString();
		expect(messagesOf(text).find(message => message.toolCallId === "a").content[0].text).toBe(EXPIRED_OUTPUT_MARKER);
	});
});
