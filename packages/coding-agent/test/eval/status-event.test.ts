import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { getActiveRules, type Rule, setActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { disposeAllKernelSessions } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { disposePyToolBridge } from "@oh-my-pi/pi-coding-agent/eval/py/tool-bridge";
import { getActiveSkills, type Skill, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { ghidraHostSupported } from "@oh-my-pi/pi-coding-agent/ghidra/platform";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type EvalStatusEvent,
	type EvalStatusEventOf,
	type EvalStatusOp,
	type EvalStatusRecord,
	parseEvalStatusEvent,
} from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { $which, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { PYTHON_INTEGRATION } from "../helpers/codingagen-11";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

type ExpectedEvent = {
	[Op in EvalStatusOp]: { op: Op } & Partial<EvalStatusEventOf<Op>>;
}[EvalStatusOp];

interface Row {
	name: string;
	language: "js" | "py";
	before?: string;
	code: string;
	events: (root: string) => ExpectedEvent[];
	textContains?: string[];
	skip?: () => boolean;
}

const anyNumber: number = expect.any(Number);
const anyString: string = expect.any(String);

const JS_ROWS: Row[] = [
	{
		name: "write() helper reports path and bytes",
		language: "js",
		code: 'await write("js-note.txt", "hello");',
		events: root => [{ op: "write", path: path.join(root, "js-note.txt"), bytes: 5 }],
	},
	{
		name: "read() helper reports path, bytes and chars",
		language: "js",
		before: 'await write("js-read.txt", "hello");',
		code: 'await read("js-read.txt");',
		events: root => [{ op: "read", path: path.join(root, "js-read.txt"), bytes: 5, chars: 5 }],
	},
	{
		name: "env() set and get report key, value and action",
		language: "js",
		code: 'env("OMP_STATUS_EVENT_PROBE", "on"); env("OMP_STATUS_EVENT_PROBE");',
		events: () => [
			{ op: "env", key: "OMP_STATUS_EVENT_PROBE", value: "on", action: "set" },
			{ op: "env", key: "OMP_STATUS_EVENT_PROBE", value: "on", action: "get" },
		],
	},
	{
		name: "env() with no arguments lists the merged environment",
		language: "js",
		code: "env();",
		events: () => [{ op: "env", count: anyNumber, keys: expect.any(Array) }],
	},
	{
		name: "log(), phase() and tool() report their message, title and parameter names",
		language: "js",
		code: [
			'log("logged line");',
			'phase("Phase one");',
			'tool(function probe_tool(args) { return args; }, { parameters: { type: "object", properties: { a: { type: "string" } } } });',
		].join("\n"),
		events: () => [
			{ op: "log", message: "logged line" },
			{ op: "phase", title: "Phase one" },
			{ op: "tool_define", name: "probe_tool", params: ["a"] },
		],
	},
	{
		name: "sh() reports command, exit code and output",
		language: "js",
		code: 'await sh("echo shell-out");',
		events: () => [{ op: "run", cmd: "echo shell-out", code: 0, output: "shell-out\n" }],
	},
	{
		name: "sh() reports a timeout as an error",
		language: "js",
		code: 'try { await sh("sleep 3", { timeout: 0.3 }); } catch {}',
		events: () => [{ op: "run", cmd: "sleep 3", hasError: true, error: anyString }],
	},
	{
		name: "sh() carries the notice of a background job it left running",
		language: "js",
		code: 'await sh("sleep 1 &");',
		events: () => [
			{
				op: "run",
				cmd: "sleep 1 &",
				code: 0,
				shellJobNotice: expect.stringContaining("Background jobs from this command:"),
			},
		],
		textContains: ["Background jobs from this command:"],
	},
	{
		name: "tool.read() reports path, chars and preview",
		language: "js",
		before: 'await write("tool-read.txt", "alpha\\nbeta\\n");',
		code: 'await tool.read({ path: "tool-read.txt" });',
		events: () => [{ op: "read", path: "tool-read.txt", chars: 10, preview: "alpha\nbeta" }],
	},
	{
		name: "tool.write() reports path and chars",
		language: "js",
		code: 'await tool.write({ path: "tool-write.txt", content: "xyz" });',
		events: () => [{ op: "write", path: "tool-write.txt", chars: 3 }],
	},
	{
		name: "tool.grep() reports pattern, path and match count",
		language: "js",
		before: 'await write("tool-grep.txt", "alpha\\nbeta\\n");',
		code: 'await tool.grep({ pattern: "alpha", path: "tool-grep.txt" });',
		events: () => [{ op: "grep", pattern: "alpha", path: "tool-grep.txt", count: 1 }],
	},
	{
		name: "tool.glob() reports pattern, count and matches",
		language: "js",
		before: 'await write("glob-dir/a.txt", "a"); await write("glob-dir/b.txt", "b");',
		code: 'await tool.glob({ pattern: "glob-dir/*.txt" });',
		events: () => [
			{
				op: "glob",
				pattern: "glob-dir/*.txt",
				count: 2,
				matches: expect.arrayContaining(["glob-dir/a.txt", "glob-dir/b.txt"]),
			},
		],
	},
	{
		name: "tool.bash() reports command and output",
		language: "js",
		code: 'await tool.bash({ command: "echo from-bash" });',
		events: () => [{ op: "run", cmd: "echo from-bash", output: "from-bash\n" }],
	},
	{
		name: "tool.todo() reports a committed todo list",
		language: "js",
		code: 'await tool.todo({ op: "init", items: ["first", "second"] });',
		events: () => [{ op: "todo", chars: anyNumber, committed: true }],
	},
	{
		name: "tool.todo() reports rejected arguments as an error",
		language: "js",
		code: 'await tool.todo({ op: "init", phases: [] });',
		events: () => [{ op: "todo", committed: false, hasError: true, error: anyString }],
	},
	{
		name: "workpool() reports create and close with the pool name and size",
		language: "js",
		code: 'const pool = await workpool("task", { name: "status-pool" }); await pool.close();',
		events: () => [
			{ op: "workpool", action: "create", pool: "status-pool", count: anyNumber },
			{ op: "workpool", action: "close", pool: "status-pool", count: 0 },
		],
	},
	{
		name: "archive prelude reports its call detail",
		language: "js",
		code: "await archive.projects({ limit: 1 });",
		events: () => [{ op: "archive", detail: "archive.projects()" }],
	},
	{
		name: "archive prelude reports a failing call as an error",
		language: "js",
		code: 'try { await archive.session("nope-id"); } catch {}',
		events: () => [{ op: "archive", error: anyString }],
	},
	{
		name: "ratchet prelude reports init and status details and a refused approval as an error",
		language: "js",
		before:
			'await write("ratchet/cases/c1.txt", "x"); await write("ratchet/harness.js", "h"); await write("ratchet/change.txt", "c");',
		code: [
			'const flow = ratchet("status-flow");',
			'await flow.init({ cases: ["ratchet/cases"], harness: ["ratchet/harness.js"], change: ["ratchet/change.txt"] });',
			"await flow.status();",
			'try { await flow.approve("inputs", { question: "q", preview: "p" }); } catch {}',
		].join("\n"),
		events: () => [
			{ op: "ratchet", detail: 'ratchet("status-flow").init()' },
			{ op: "ratchet", detail: 'ratchet("status-flow").status()' },
			{ op: "ratchet", error: anyString },
		],
	},
	{
		name: "browser prelude reports a tabs listing without opening a browser",
		language: "js",
		code: "await browser.tabs();",
		events: () => [{ op: "browser", detail: "tabs" }],
	},
	{
		name: "computer prelude reports closing an unopened session",
		language: "js",
		code: "await computer.close();",
		events: () => [{ op: "computer", detail: "close" }],
	},
	{
		name: "dsm prelude reports a database listing",
		language: "js",
		code: "await dsm.list();",
		events: () => [{ op: "dsm", detail: "dsm.list()" }],
		skip: () => !ghidraHostSupported(),
	},
	{
		name: "commit prelude reports take and commit details of a real commit",
		language: "js",
		code: [
			'await sh("mkdir -p commit-repo && cd commit-repo && git init -q && git config user.email t@example.com && git config user.name t");',
			'await write("commit-repo/file.txt", "hello\\n");',
			'const draft = await commit.draft({ repo: "commit-repo" });',
			'await draft.take("file.txt");',
			'await draft.commit("add file");',
		].join("\n"),
		events: () => [
			{ op: "run", code: 0 },
			{ op: "write", bytes: 6 },
			{ op: "commit", detail: "commit.draft(repo=commit-repo)" },
			{ op: "commit", detail: "commit.take(file.txt)" },
			{ op: "commit", detail: 'commit.commit("add file")' },
		],
	},
];

const PY_OUTPUT_SETUP = [
	"import os, pathlib",
	'artifacts = pathlib.Path("py-artifacts")',
	"artifacts.mkdir(exist_ok=True)",
	'(artifacts / "scout.md").write_text("hello out")',
	'(artifacts / "data.md").write_text(\'{"a": [1, 2]}\')',
	'os.environ["PI_ARTIFACTS_DIR"] = str(artifacts.resolve())',
].join("\n");

function swallow(call: string): string {
	return `try:\n    ${call}\nexcept Exception:\n    pass`;
}

const PY_ROWS: Row[] = [
	{
		name: "env() set, get and list report key, value, action, count and keys",
		language: "py",
		code: 'env("OMP_PY_PROBE", "v1")\nenv("OMP_PY_PROBE")\nenv()',
		events: () => [
			{ op: "env", key: "OMP_PY_PROBE", value: "v1", action: "set" },
			{ op: "env", key: "OMP_PY_PROBE", value: "v1", action: "get" },
			{ op: "env", count: anyNumber, keys: expect.any(Array) },
		],
	},
	{
		name: "write() and read() report path, chars and preview",
		language: "py",
		code: 'write("py-note.txt", "hello")\nread("py-note.txt")',
		events: () => [
			{ op: "write", path: "py-note.txt", chars: 5 },
			{ op: "read", path: "py-note.txt", chars: 5, preview: "hello" },
		],
	},
	{
		name: "log(), phase() and @tool report message, title and parameter names",
		language: "py",
		code: 'log("py logged")\nphase("Py phase")\n@tool\ndef py_probe(a: str):\n    return a\n',
		events: () => [
			{ op: "log", message: "py logged" },
			{ op: "phase", title: "Py phase" },
			{ op: "tool_define", name: "py_probe", params: ["a"] },
		],
	},
	{
		name: "output() of one artifact reports id and chars",
		language: "py",
		code: `${PY_OUTPUT_SETUP}\noutput("scout")`,
		events: () => [{ op: "output", id: "scout", chars: 9 }],
	},
	{
		name: "output() of several artifacts reports count and total_chars",
		language: "py",
		code: `${PY_OUTPUT_SETUP}\noutput("scout", "data")`,
		events: () => [{ op: "output", count: 2, total_chars: 22 }],
	},
	{
		name: "output() of an unknown artifact reports not_found and available_count",
		language: "py",
		code: `${PY_OUTPUT_SETUP}\n${swallow('output("missing")')}`,
		events: () => [{ op: "output", not_found: ["missing"], available_count: 2 }],
	},
	{
		name: "output() without ids reports an error",
		language: "py",
		code: `${PY_OUTPUT_SETUP}\n${swallow("output()")}`,
		events: () => [{ op: "output", error: anyString }],
	},
	{
		name: "output() querying a non-JSON artifact reports id and error",
		language: "py",
		code: `${PY_OUTPUT_SETUP}\n${swallow('output("scout", query=".a")')}`,
		events: () => [{ op: "output", id: "scout", error: anyString }],
	},
	{
		name: "output() without an artifacts directory reports error and path",
		language: "py",
		code: `${PY_OUTPUT_SETUP}\nos.environ["PI_ARTIFACTS_DIR"] = "/nonexistent-omp-artifacts"\n${swallow('output("scout")')}`,
		events: () => [{ op: "output", error: anyString, path: "/nonexistent-omp-artifacts" }],
	},
	{
		name: "%cd and %pwd report the working directory",
		language: "py",
		code: "%cd .\n%pwd",
		events: root => [
			{ op: "cd", path: root },
			{ op: "pwd", path: root },
		],
	},
	{
		name: "%ls reports the listed directory and entry count",
		language: "py",
		before:
			'import os\nos.makedirs("py-sub", exist_ok=True)\nopen("py-sub/a", "w").close()\nopen("py-sub/b", "w").close()',
		code: "%ls py-sub",
		events: root => [{ op: "ls", path: path.join(root, "py-sub"), count: 2 }],
	},
	{
		name: "%time reports elapsed_ms",
		language: "py",
		code: "%time 1 + 1",
		events: () => [{ op: "time", elapsed_ms: anyNumber }],
	},
	{
		name: "%timeit reports loops and total_ms",
		language: "py",
		code: "%timeit 1 + 1",
		events: () => [{ op: "timeit", loops: anyNumber, total_ms: anyNumber }],
	},
	{
		name: "%%writefile reports path and bytes",
		language: "py",
		code: "%%writefile py-written.txt\nhello",
		events: () => [{ op: "writefile", path: "py-written.txt", bytes: 5 }],
	},
];

const PY_RESET_ROW: Row = {
	name: "%reset reports itself",
	language: "py",
	code: "%reset",
	events: () => [{ op: "reset" }],
};

let root: string;
let settingsState: SettingsTestState;
let authStorage: AuthStorage;
let session: AgentSession;
let temp: TempDir;
let priorSkills: readonly Skill[];
let priorRules: readonly Rule[];

beforeAll(async () => {
	priorSkills = getActiveSkills();
	priorRules = getActiveRules();
	settingsState = beginSettingsTest();
	temp = TempDir.createSync("eval-status-event-");
	root = fs.realpathSync(temp.path());
	setAgentDir(path.join(root, "agent"));
	authStorage = await AuthStorage.create(path.join(root, "auth.db"));
	const created = await createAgentSession({
		cwd: root,
		agentDir: path.join(root, "agent"),
		modelRegistry: new ModelRegistry(authStorage),
		sessionManager: SessionManager.inMemory(root),
		toolNames: ["eval", "read", "write", "grep", "glob", "bash", "todo"],
		settings: Settings.isolated({
			"eval.autoProvision": false,
			"compaction.enabled": false,
			"python.interpreter": Bun.env.PYTHON ?? $which("python3") ?? $which("python") ?? "",
			"ratchet.enabled": true,
			"tools.commands": true,
			"bashInterceptor.enabled": true,
			"computer.enabled": true,
		}),
		model: getBundledModel("openai", "gpt-4o-mini"),
		timedPromotion: false,
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		promptTemplates: [],
		slashCommands: [],
		enableMCP: false,
		enableLsp: false,
		skipPythonPreflight: true,
	});
	session = created.session;
});

afterAll(async () => {
	try {
		await session?.dispose();
		authStorage?.close();
		await disposeAllVmContexts();
		await disposeAllKernelSessions();
		await disposePyToolBridge();
		AgentStorage.close();
		restoreSettingsTestState(settingsState);
		temp?.removeSync();
	} finally {
		setActiveSkills(priorSkills);
		setActiveRules(priorRules);
	}
});

async function runCell(
	language: "js" | "py",
	code: string,
	timeout = 0,
): Promise<{ records: EvalStatusRecord[]; text: string; status: string | undefined }> {
	const tool = session.getToolByName("eval");
	if (!tool) throw new Error("session has no eval tool");
	const result = await tool.execute(`status-${crypto.randomUUID()}`, { language, code, timeout });
	const cell = result.details?.cells?.[0];
	const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
	return { records: cell?.statusEvents ?? [], text, status: cell?.status };
}

function expectParsedLikeRaw(records: readonly EvalStatusRecord[]): EvalStatusEvent[] {
	return records.map(record => {
		const event = parseEvalStatusEvent(record);
		expect<string | undefined>(event?.op).toBe(record.op);
		const parsed: Readonly<Record<string, unknown>> = event ?? {};
		for (const [key, value] of Object.entries(record)) {
			if (value !== undefined) expect([key, parsed[key]]).toEqual([key, value]);
		}
		if (!event) throw new Error(`no status event parsed for op ${record.op}`);
		return event;
	});
}

async function expectRow(row: Row): Promise<void> {
	if (row.before) {
		const setup = await runCell(row.language, row.before);
		expect(setup.status).toBe("complete");
	}
	const { records, text } = await runCell(row.language, row.code);
	const events = expectParsedLikeRaw(records);
	const expected = row.events(root);
	expect(events.map(event => event.op)).toEqual(expected.map(event => event.op));
	expected.forEach((want, index) => {
		expect(events[index]).toMatchObject(want);
	});
	for (const fragment of row.textContains ?? []) expect(text).toContain(fragment);
}

describe("parseEvalStatusEvent over real eval cells", () => {
	for (const row of [...JS_ROWS, ...PY_ROWS]) {
		it.skipIf((row.language === "py" && !PYTHON_INTEGRATION) || row.skip?.() === true)(
			`${row.language}: ${row.name}`,
			() => expectRow(row),
			60_000,
		);
	}
});

describe("eval watchdog pause events from bridged host calls", () => {
	for (const language of ["js", "py"] as const) {
		it.skipIf(language === "py" && !PYTHON_INTEGRATION)(
			`${language}: a bridged tool call longer than the cell timeout does not time the cell out`,
			async () => {
				const call =
					language === "js"
						? 'await tool.bash({ command: "sleep 1.5; echo woke" }); print("done");'
						: 'await tool.bash(command="sleep 1.5; echo woke")\nprint("done")';
				const { status, text } = await runCell(language, call, 1);
				expect(status).toBe("complete");
				expect(text).toContain("done");
			},
			60_000,
		);
	}
});

describe("parseEvalStatusEvent after the Python namespace is reset", () => {
	it.skipIf(!PYTHON_INTEGRATION)(`py: ${PY_RESET_ROW.name}`, () => expectRow(PY_RESET_ROW), 60_000);
});

describe("parseEvalStatusEvent on records outside the real cells above", () => {
	it("leaves ops outside the catalog (session tools, MCP labels) to generic handling", () => {
		const records: EvalStatusRecord[] = [
			{ op: "github", chars: 12 },
			{ op: "mcp__fixture__search", error: "boom" },
			{ op: "judge_batch", id: "b1" },
		];
		expect(records.map(parseEvalStatusEvent)).toEqual([undefined, undefined, undefined]);
	});

	it("drops mistyped fields and validates an agent's thinking level while keeping its progress fields", () => {
		const read = parseEvalStatusEvent({ op: "read", path: 7, chars: 3, hasError: "yes" });
		expect(read).toMatchObject({ op: "read", chars: 3 });
		expect(read).not.toHaveProperty("path", 7);
		expect(read).not.toHaveProperty("hasError", "yes");

		const dispatched = parseEvalStatusEvent({ op: "grep", mode: "execute", code: 0, pattern: "x" });
		expect(dispatched).toMatchObject({ op: "grep", mode: "execute", code: 0, pattern: "x" });
		expect(parseEvalStatusEvent({ op: "grep", code: Number.NaN })).not.toHaveProperty("code", Number.NaN);

		const agent = parseEvalStatusEvent({ op: "agent", id: "a1", resolvedThinkingLevel: "bogus", toolCount: 2 });
		if (agent?.op !== "agent") throw new Error("not an agent event");
		expect(agent.id).toBe("a1");
		expect(agent.resolvedThinkingLevel).toBeUndefined();
		expect(agent.toolCount).toBe(2);
		const thinking = parseEvalStatusEvent({ op: "agent", id: "a2", resolvedThinkingLevel: "high" });
		expect<string | undefined>(thinking?.op === "agent" ? thinking.resolvedThinkingLevel : undefined).toBe("high");

		const typed = parseEvalStatusEvent({
			op: "agent",
			id: "a3",
			status: "running",
			currentTool: "read",
			toolCount: 4,
			completionPercent: 55,
			durationMs: 1200,
			cost: 0.5,
			extra: "kept",
		});
		if (typed?.op !== "agent") throw new Error("not an agent event");
		expect(typed.status).toBe("running");
		expect<string | undefined>(typed.currentTool).toBe("read");
		expect<number | undefined>(typed.toolCount).toBe(4);
		expect<number | undefined>(typed.completionPercent).toBe(55);
		expect<number | undefined>(typed.durationMs).toBe(1200);
		expect<number | undefined>(typed.cost).toBe(0.5);
		expect(typed.extra).toBe("kept");

		for (const status of ["bogus", 7, null]) {
			const bad = parseEvalStatusEvent({ op: "agent", id: "a4", status });
			if (bad?.op !== "agent") throw new Error("not an agent event");
			expect(bad.status).toBeUndefined();
		}
		const mistyped = parseEvalStatusEvent({
			op: "agent",
			id: "a5",
			status: "failed",
			currentTool: 3,
			toolCount: "2",
			completionPercent: "x",
			cost: Number.NaN,
			durationMs: Number.POSITIVE_INFINITY,
		});
		if (mistyped?.op !== "agent") throw new Error("not an agent event");
		expect(mistyped.status).toBe("failed");
		expect(mistyped.currentTool).toBeUndefined();
		expect(mistyped.toolCount).toBeUndefined();
		expect(mistyped.completionPercent).toBeUndefined();
		expect(mistyped.cost).toBeUndefined();
		expect(mistyped.durationMs).toBeUndefined();
	});

	it("parses a pip record shaped like the runner's status emission and drops mistyped fields", () => {
		const pip = parseEvalStatusEvent({
			op: "pip",
			args: "install requests==2.32.3",
			installed: ["requests", "urllib3"],
			exit_code: 0,
		});
		if (pip?.op !== "pip") throw new Error("not a pip event");
		expect(pip.args).toBe("install requests==2.32.3");
		expect(pip.installed).toEqual(["requests", "urllib3"]);
		expect(pip.exit_code).toBe(0);

		const bootstrapFailed = parseEvalStatusEvent({
			op: "pip",
			args: "install requests",
			installed: [],
			exit_code: 1,
		});
		if (bootstrapFailed?.op !== "pip") throw new Error("not a pip event");
		expect(bootstrapFailed.installed).toEqual([]);
		expect(bootstrapFailed.exit_code).toBe(1);

		const mistyped = parseEvalStatusEvent({ op: "pip", args: 7, installed: "requests", exit_code: "0" });
		if (mistyped?.op !== "pip") throw new Error("not a pip event");
		expect(mistyped.args).toBeUndefined();
		expect(mistyped.installed).toBeUndefined();
		expect(mistyped.exit_code).toBeUndefined();
	});
});
