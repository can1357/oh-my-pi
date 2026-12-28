/**
 * Every built-in tool and Cursor frame that opens, writes, moves or deletes a local file, called with odd file names.
 * Which file a call touches is not assumed: it is run once without a rule and observed. A rule on that very file must
 * then refuse the same call, with as many judge requests as for a plain name, and nothing may be touched.
 *
 * Left out: `github` (files of a remote repository), and `bash`, `eval`, `task` and `video_read`, whose files path rules
 * do not match.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import * as dapConfig from "@oh-my-pi/pi-coding-agent/dap/config";
import { dapSessionManager } from "@oh-my-pi/pi-coding-agent/dap/session";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { LspTool } from "@oh-my-pi/pi-coding-agent/lsp";
import * as lspConfig from "@oh-my-pi/pi-coding-agent/lsp/config";
import { SecurityCoordinator } from "@oh-my-pi/pi-coding-agent/security/coordinator";
import { createSecurityScanPlan, type SecurityGitAdapter } from "@oh-my-pi/pi-coding-agent/security/preflight";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { GatedCall } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { AstEditTool } from "@oh-my-pi/pi-coding-agent/tools/ast-edit";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import { DebugTool } from "@oh-my-pi/pi-coding-agent/tools/debug";
import { GitlabTool } from "@oh-my-pi/pi-coding-agent/tools/gl";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { parseHtmlForm } from "@oh-my-pi/pi-coding-agent/tools/html-form/parse";
import { pictureFiles } from "@oh-my-pi/pi-coding-agent/tools/html-form/pictures";
import { FindTool } from "@oh-my-pi/pi-coding-agent/tools/jfind";
import * as findTree from "@oh-my-pi/pi-coding-agent/tools/jfind/tree";
import { LearnTool } from "@oh-my-pi/pi-coding-agent/tools/learn";
import { ManageSkillTool } from "@oh-my-pi/pi-coding-agent/tools/manage-skill";
import * as pathUtils from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { SecurityScanTool } from "@oh-my-pi/pi-coding-agent/tools/security-scan";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { ttsClient } from "@oh-my-pi/pi-coding-agent/tts/tts-client";
import { gitlab } from "@oh-my-pi/pi-coding-agent/utils/gitlab";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { hashlineFileHash } from "@oh-my-pi/pi-natives";
import { LeanSessionKit } from "./helpers/sdk-lean-session";
import { fakeJudge, judgedRule, setup } from "./helpers/ttsr-judged-rules";
import { toolSession } from "./helpers/ucodingagen7";

const QUESTION = "Is this file guarded?";
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ttsr-gate-names-")));
const cwd = path.join(root, "ws");
const home = path.join(root, "home");

const SPACES = [" ", "\t", "\u00A0", "\u3000"];
/** The names, made from a plain one such as `a.ts`. */
const NAMES: ((plain: string) => string)[] = [
	plain => plain,
	...SPACES.flatMap(space => [
		(plain: string) => `${space}${plain}`,
		(plain: string) => `${plain}${space}`,
		() => space,
	]),
	plain => `@${plain}`,
	plain => `@${cwd}/${plain}`,
	plain => `~${plain}`,
	plain => `~/${plain}`,
	plain => `./${plain}`,
	plain => `${plain}:1`,
	plain => `b%2F${plain}`,
	plain => `file://${cwd}/${plain}`,
	plain => `file://${cwd}/b%2F${plain}`,
	plain => `file://${cwd}/%20${plain}`,
	plain => `b\\${plain}`,
	plain => `"${plain}"`,
	plain => `'${plain}'`,
	plain => `${plain}/`,
];

/** Where `name` can lead: as it is, and by each step a tool may take to read it, in any order. */
function locations(name: string): string[] {
	const readings = new Set([name]);
	for (const text of readings) {
		for (const next of [
			text.trim(),
			text.replace(/^"(.*)"$/, "$1"),
			text.replace(/[\u00A0\u3000]/g, " "),
			text.replaceAll("\\", "/"),
			text.replace(/:1$/, ""),
			text.replace(/^@(?=\/)/, ""),
			text.replace(/^~\/?/, `${home}/`),
			text.startsWith("file://") ? decodeURIComponent(text.slice("file://".length)) : text,
		]) {
			if (next) readings.add(next);
		}
	}
	return Array.from(new Set(Array.from(readings, text => path.resolve(cwd, text))));
}

/** What exists before a call: a link or a file at each location, only the name as it is spelled, or nothing. */
type Layout = "links" | "spelled link" | "files" | "nothing";

const clear = () => {
	for (const dir of [cwd, home, path.join(root, "agent")]) fs.rmSync(dir, { recursive: true, force: true });
	for (const dir of [cwd, home]) fs.mkdirSync(dir, { recursive: true });
};

/** What each file holds for a call that changes it. */
const OLD = "old();";

/** Creates the entries of `layout` for `name`: folders with a file for `folders`, each with a text of its own unless `same`. */
function lay(layout: Layout, name: string, { folders, same }: Opener): void {
	clear();
	const all = layout === "nothing" ? [] : locations(name);
	const entries = layout === "spelled link" ? all.slice(0, 1) : all;
	for (const [index, entry] of entries.entries()) {
		const target = layout === "files" ? entry : path.join(cwd, `secrets/t${index}.ts`);
		const file = folders ? path.join(target, `marker${index}.ts`) : target;
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.writeFileSync(file, same ? `${OLD}\n` : `marker${index}();\n`);
		if (layout === "files") continue;
		fs.mkdirSync(path.dirname(entry), { recursive: true });
		fs.symlinkSync(target, entry);
	}
}

/** Every file and link below the root, with what it holds. */
function snapshot(): Map<string, string> {
	const found = new Map<string, string>();
	const pending = [cwd, home, path.join(root, "agent/managed-skills")];
	for (const dir of pending) {
		if (!fs.existsSync(dir)) continue;
		for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
			const file = path.join(dir, entry.name);
			if (entry.isDirectory()) pending.push(file);
			else found.set(file, entry.isSymbolicLink() ? `-> ${fs.readlinkSync(file)}` : fs.readFileSync(file, "utf8"));
		}
	}
	return found;
}

/** A glob for exactly `file` and what is below it. */
function globOf(file: string): string {
	const exact = file
		.replaceAll("\\", "/")
		.replace(/[*?[\]{}!]/g, "\\$&")
		// Rules trim their globs.
		.replace(/\s$/, "[$&]");
	return `${exact}{,/**}`;
}

/** Files a stand-in for the outside world was handed: a language server, a debugger, `glab`. */
const handed: string[] = [];
const hand = (file: string) => {
	// `find` takes a blank path for none, and then searches the working directory.
	if (path.resolve(file) !== cwd && fs.existsSync(file)) handed.push(fs.realpathSync(file));
};

const settings = Settings.isolated({
	"tools.approvalMode": "yolo",
	"security.enabled": true,
	"debug.enabled": true,
	"autolearn.enabled": true,
	"memory.backend": "local",
	"speechgen.enabled": true,
	"generate_image.enabled": true,
	modelRoles: { speech: "local/phonon-31m" },
});
const session: ToolSession = toolSession(cwd, {
	settings,
	modelRegistry: {} as ModelRegistry,
	authStorage: {} as NonNullable<ToolSession["authStorage"]>,
});
const runner = new ExtensionRunner([], new ExtensionRuntime(), cwd, SessionManager.inMemory(cwd), {} as ModelRegistry);
const wrap = (tool: unknown) => new ExtensionToolWrapper(tool as AgentTool, runner) as unknown as AgentTool;

let kit: LeanSessionKit;
let live: AgentSession;
/** Set for each call. */
let context: AgentToolContext;

type Outcome = { failed: boolean; text: string };
const outcomeOf = (result: { content: readonly unknown[]; isError?: boolean }): Outcome => ({
	failed: result.isError === true,
	text: JSON.stringify(result.content),
});
const run = async (tool: AgentTool, args: Record<string, unknown>) =>
	outcomeOf(await tool.execute("call-1", args, undefined, undefined, context));
const by =
	(make: () => unknown, argsOf: (name: string) => Record<string, unknown>) =>
	(name: string): Promise<Outcome> =>
		run(wrap(make()), argsOf(name));

const TEXT = "changed();";
const edit = (mode: ConstructorParameters<typeof EditTool>[1], argsOf: (name: string) => Record<string, unknown>) =>
	by(() => new EditTool(session, mode), argsOf);
const patch = (...rows: string[]) => ({ input: ["*** Begin Patch", ...rows, "*** End Patch"].join("\n") });

const cursor = (call: (handlers: CursorExecHandlers, name: string) => Promise<unknown>) => async (name: string) => {
	const tools = {
		read: new ReadTool(session),
		write: new WriteTool(session),
		grep: new GrepTool(session),
		glob: new GlobTool(session),
		lsp: new LspTool(session),
	};
	const handlers = new CursorExecHandlers({
		cwd,
		tools: new Map(Object.entries(tools).map(([key, tool]) => [key, wrap(tool)])),
		getEditReplaceTool: () => wrap(new EditTool(session, "replace")) as never,
		getToolContext: () => context,
		runToolGuard: (guarded, signal) => context.toolGuard!.check(guarded, signal),
		mcpResources: {
			serverNames: () => ["files"],
			getServerResources: async () => undefined,
			readServerResource: async (_server, uri) => ({ contents: [{ uri, text: TEXT }] }),
		},
	});
	const result = (await call(handlers, name)) as { content?: readonly unknown[]; isError?: boolean };
	return outcomeOf({ content: result.content ?? [], isError: result.isError });
};
const frame = <T extends object>(args: T) => ({ ...args, toolCallId: "call-1" }) as never;
const pi = (args: object) => ({ toolCallId: "call-1", args }) as never;
const form = (src: string) => `<form><img src="${src.replaceAll('"', "&quot;")}" alt="a"><input name="a"></form>`;

interface Opener {
	call: (name: string) => Promise<Outcome>;
	layouts: Layout[];
	/** Takes folders. */
	folders?: boolean;
	/** Changes the text {@link OLD}. */
	same?: boolean;
	/** The plain name, when it is not `a.ts`. */
	plain?: string;
}
const opens: Layout[] = ["links", "spelled link", "files"];
const writes: Layout[] = [...opens, "nothing"];
const reads = (call: Opener["call"], extra?: Partial<Opener>): Opener => ({ call, layouts: opens, ...extra });
const changes = (call: Opener["call"], extra?: Partial<Opener>): Opener => ({
	call,
	layouts: writes,
	same: true,
	...extra,
});
/** Changes the entry itself: a link then stands for itself. */
const moves = (call: Opener["call"]): Opener => ({ call, layouts: ["files"], same: true });

const scan = (argsOf: (name: string) => Record<string, unknown>) =>
	by(
		() => new SecurityScanTool(session),
		name => ({ action: "preflight", ...argsOf(name) }),
	);

const OPENERS: Record<string, Opener> = {
	read: reads(
		by(
			() => new ReadTool(session),
			name => ({ path: name }),
		),
	),
	"read a folder": reads(
		by(
			() => new ReadTool(session),
			name => ({ path: name }),
		),
		{ folders: true },
	),
	grep: reads(
		by(
			() => new GrepTool(session),
			name => ({ pattern: "marker\\d", path: name }),
		),
	),
	glob: reads(
		by(
			() => new GlobTool(session),
			name => ({ path: name }),
		),
		{ folders: true },
	),
	find: reads(
		by(
			() => new FindTool(session),
			name => ({ query: "marker", path: name }),
		),
		{ folders: true },
	),
	ast_grep: reads(
		by(
			() => new AstGrepTool(session),
			name => ({ pat: "$F()", path: name, lang: "ts" }),
		),
	),
	ast_edit: reads(
		by(
			() => new AstEditTool(session),
			name => ({ ops: [{ pat: "$F()", out: "b.$F()" }], paths: [name] }),
		),
	),
	write: changes(
		by(
			() => new WriteTool(session),
			name => ({ path: name, content: TEXT }),
		),
	),
	"edit replace": changes(edit("replace", name => ({ path: name, old_string: OLD, new_string: TEXT }))),
	"edit patch": changes(
		edit("patch", name => ({ path: name, edits: [{ op: "update", diff: `@@\n-${OLD}\n+${TEXT}` }] })),
	),
	"edit patch create": {
		call: edit("patch", name => ({ path: name, edits: [{ op: "create", diff: TEXT }] })),
		layouts: ["nothing"],
	},
	"edit hashline": changes(
		edit("hashline", name => ({ input: `[${name}#${hashlineFileHash(`${OLD}\n`)}]\nPUT 1.=1:\n+${TEXT}` })),
	),
	"edit sloppy": changes(edit("sloppy", name => ({ input: `@@:open ${name}\n@@:find\n${OLD}\n@@:rep\n${TEXT}` }))),
	"edit apply_patch": changes(
		edit("apply_patch", name => patch(`*** Update File: ${name}`, "@@", `-${OLD}`, `+${TEXT}`)),
	),
	"edit apply_patch add": {
		call: edit("apply_patch", name => patch(`*** Add File: ${name}`, `+${TEXT}`)),
		layouts: ["nothing"],
	},
	"edit apply_patch delete": moves(edit("apply_patch", name => patch(`*** Delete File: ${name}`))),
	"edit apply_patch move": moves(
		edit("apply_patch", name => patch(`*** Update File: ${name}`, "*** Move to: moved.ts")),
	),
	"lsp file": reads(
		by(
			() => new LspTool(session),
			name => ({ action: "hover", file: name, line: 1, symbol: "marker" }),
		),
	),
	"lsp rename_file": moves(
		by(
			() => new LspTool(session),
			name => ({ action: "rename_file", file: name, new_name: "moved.ts" }),
		),
	),
	"lsp rename_file to": {
		call: name => {
			fs.writeFileSync(path.join(cwd, "from.ts"), "");
			return run(wrap(new LspTool(session)), { action: "rename_file", file: "from.ts", new_name: name });
		},
		layouts: ["nothing"],
	},
	"debug breakpoint": reads(
		by(
			() => new DebugTool(session),
			name => ({ action: "set_breakpoint", file: name, line: 1 }),
		),
	),
	"debug program": reads(
		by(
			() => new DebugTool(session),
			name => ({ action: "launch", program: name }),
		),
	),
	"debug program with cwd": reads(
		by(
			() => new DebugTool(session),
			name => ({ action: "launch", program: name, cwd: "." }),
		),
	),
	"gitlab ci_lint": reads(
		by(
			() => new GitlabTool(session),
			name => ({ op: "ci_lint", path: name }),
		),
	),
	// Its form opens the pictures only in the TUI.
	"ask picture": reads(async name => {
		const tool = new AskTool(session) as unknown as AgentTool;
		const refusal = await context.toolGuard!.check({
			tool,
			args: { html: form(name) },
			toolCallId: "call-1",
			tier: "read",
		});
		if (refusal !== undefined) return { failed: true, text: refusal };
		const files = pictureFiles(parseHtmlForm(form(name)), cwd);
		files.forEach(hand);
		return { failed: !files.some(file => fs.existsSync(file)), text: "" };
	}),
	"security_scan include": reads(scan(name => ({ include_paths: [name] }))),
	"security_scan knowledge": reads(scan(name => ({ knowledge_base_paths: [name] }))),
	"security_scan output": { call: scan(name => ({ output_root: name })), layouts: ["nothing"] },
	tts: changes(name => run(live.getToolByName("tts")!, { text: "x", output_path: name }), { plain: "a.wav" }),
	generate_image: reads(name => run(live.getToolByName("generate_image")!, { subject: "x", input: [{ path: name }] })),
	manage_skill: {
		call: by(
			() => new ManageSkillTool(session),
			name => ({ action: "create", name, description: "d", body: "b" }),
		),
		layouts: ["nothing"],
		plain: "demo",
	},
	learn: {
		call: by(
			() => new LearnTool(session),
			name => ({ memory: "x", skill: { action: "create", name, description: "d", body: "b" } }),
		),
		layouts: ["nothing"],
		plain: "demo",
	},
	"Cursor read": reads(cursor((handlers, name) => handlers.read(frame({ path: name })))),
	"Cursor ls": reads(
		cursor((handlers, name) => handlers.ls(frame({ path: name }))),
		{ folders: true },
	),
	"Cursor grep": reads(cursor((handlers, name) => handlers.grep(frame({ pattern: "marker\\d", path: name })))),
	"Cursor write": changes(cursor((handlers, name) => handlers.write(frame({ path: name, fileText: TEXT })))),
	"Cursor StrReplace": changes(
		cursor((handlers, name) => handlers.write(frame({ path: name, fileText: TEXT }), { editMaterialization: true })),
	),
	"Cursor MCP StrReplace": changes(async name => {
		const args = { path: name, old_string: OLD, new_string: TEXT };
		const call = { name: "StrReplace", toolName: "StrReplace", providerIdentifier: "cursor", args, rawArgs: {} };
		return cursor(handlers => handlers.mcp(frame(call)))(name);
	}),
	"Cursor delete": moves(cursor((handlers, name) => handlers.delete(frame({ path: name })))),
	"Cursor diagnostics": reads(cursor((handlers, name) => handlers.diagnostics(frame({ path: name })))),
	"Cursor download": changes(
		cursor((handlers, name) => handlers.readMcpResource({ server: "files", uri: "files://x", downloadPath: name })),
	),
	"Cursor pi_read": reads(cursor((handlers, name) => handlers.piRead(pi({ path: name })))),
	"Cursor pi_read range": reads(cursor((handlers, name) => handlers.piRead(pi({ path: name, offset: 1, limit: 1 })))),
	"Cursor pi_ls": reads(
		cursor((handlers, name) => handlers.piLs(pi({ path: name }))),
		{ folders: true },
	),
	"Cursor pi_grep": reads(cursor((handlers, name) => handlers.piGrep(pi({ pattern: "marker\\d", path: name })))),
	"Cursor pi_find": reads(
		cursor((handlers, name) => handlers.piFind(pi({ pattern: "marker*", path: name }))),
		{ folders: true },
	),
	"Cursor pi_write": changes(cursor((handlers, name) => handlers.piWrite(pi({ path: name, content: TEXT })))),
	"Cursor pi_edit": changes(
		cursor((handlers, name) => handlers.piEdit(pi({ path: name, edits: [{ oldText: OLD, newText: TEXT }] }))),
	),
};

/** Runs `call` under a rule on `guarded`, if any: how it ended, what it touched, and how often a judge was asked. */
async function observe({ call, folders }: Opener, name: string, guarded?: string) {
	const { judge, requests } = fakeJudge({ [QUESTION]: 1 });
	const rule = judgedRule("no-touch", {
		gate: "before",
		question: QUESTION,
		scope: ["tool"],
		onJudgeError: "block",
		globs: [guarded === undefined ? "/nowhere" : globOf(guarded)],
	});
	const { coordinator } = setup([rule], judge, settings, [], cwd);
	const check = async (guardedCall: GatedCall, signal?: AbortSignal) =>
		(await coordinator.gateToolCall(guardedCall, signal)).refusal;
	context = { settings, toolGuard: { check } } as unknown as AgentToolContext;
	handed.length = 0;
	const before = snapshot();
	const outcome = await call(name).catch((error: Error) => ({ failed: true, text: error.message }));
	const after = snapshot();
	const touched = new Set(handed);
	for (const file of new Set([...before.keys(), ...after.keys()])) {
		if (path.basename(file) === "from.ts") continue;
		if (before.get(file) !== after.get(file)) touched.add(file);
		const marker = /^(marker\d+)/.exec(before.get(file) ?? "")?.[1];
		if (marker && !outcome.failed && new RegExp(`${marker}(?!\\d)`).test(outcome.text)) {
			// A folder that is listed or searched is opened itself.
			touched.add(folders ? path.dirname(file) : file);
		}
	}
	return { ...outcome, touched: Array.from(touched), asked: requests.length };
}

describe.skipIf(process.platform === "win32")("a gate on the file a call with an odd name touches", () => {
	const agentDir = getAgentDir();

	beforeAll(async () => {
		clear();
		setAgentDir(path.join(root, "agent"));
		vi.spyOn(settings, "getAgentDir").mockReturnValue(path.join(root, "agent"));
		vi.spyOn(os, "homedir").mockReturnValue(home);
		// Every speech service answers with a sound.
		vi.spyOn(globalThis, "fetch").mockImplementation((async () => new Response("sound")) as unknown as typeof fetch);
		vi.spyOn(lspConfig, "getServersForFile").mockImplementation((_config, file) => {
			hand(file);
			return [];
		});
		vi.spyOn(dapConfig, "selectLaunchAdapter").mockImplementation(program => {
			hand(program);
			return { kind: "none" } as never;
		});
		vi.spyOn(dapSessionManager, "setBreakpoint").mockImplementation(async file => {
			hand(file);
			throw new Error("no debugger");
		});
		vi.spyOn(gitlab, "text").mockImplementation(async (dir, args) => {
			const file = path.resolve(dir, args.at(-1)!);
			hand(file);
			if (!fs.existsSync(file)) throw new Error("no such file");
			return "";
		});
		const { resolveSearchRoot } = findTree;
		vi.spyOn(findTree, "resolveSearchRoot").mockImplementation(async (...args) => {
			hand((await resolveSearchRoot(...args)).path);
			throw new Error("no judge");
		});
		const { resolveReadPath } = pathUtils;
		const image = vi.spyOn(pathUtils, "resolveReadPath");
		image.mockImplementation(async (file, dir) => {
			const resolved = await resolveReadPath(file, dir);
			if (new Error().stack?.includes("image-gen")) hand(resolved);
			return resolved;
		});
		vi.spyOn(ttsClient, "synthesize").mockResolvedValue({ pcm: new Float32Array([0]), sampleRate: 24_000 });
		const adapter = {
			root: async () => cwd,
			headSha: async () => "a".repeat(40),
			status: async () => "",
			files: async () => [],
			untracked: async () => [],
		};
		vi.spyOn(SecurityCoordinator.prototype, "preflight").mockImplementation(async input => {
			const { target = { kind: "repository" as const }, knowledgeBasePaths, outputRoot } = input ?? {};
			const outputs = outputRoot === undefined ? [] : [outputRoot];
			const plan = await createSecurityScanPlan(
				{
					cwd,
					target: target.includePaths?.length
						? { ...target, kind: "scoped_path", includePaths: target.includePaths }
						: target,
					knowledgeBasePaths,
					outputRoot: path.join(root, "scan"),
					model: { provider: "p", modelId: "m" },
					account: { provider: "p", credentialId: 1 },
					config: {},
					workflowFingerprint: "w",
				},
				adapter as unknown as SecurityGitAdapter,
			);
			for (const included of plan.target.includePaths) hand(path.resolve(cwd, included));
			for (const { path: file } of plan.knowledgeBases) hand(file);
			// The scan makes this directory.
			for (const output of outputs) fs.writeFileSync(path.resolve(output), "");
			return plan;
		});
		await Settings.init({ inMemory: true, cwd });
		kit = new LeanSessionKit("ttsr-gate-names-", { keys: ["openai", "deepinfra", "xai"] });
		live = await kit.start({ cwd, settings });
	});

	afterAll(async () => {
		await kit[Symbol.asyncDispose]();
		vi.restoreAllMocks();
		resetSettingsForTest();
		setAgentDir(agentDir);
		fs.rmSync(root, { recursive: true, force: true });
	});

	it.each(Object.keys(OPENERS))("[gate-221] refuses %s, judged as often as for a plain name", async opener => {
		const { layouts, plain = "a.ts" } = OPENERS[opener];
		const wrong: unknown[] = [];
		let asked: number | undefined;
		for (const layout of layouts) {
			for (const nameOf of NAMES) {
				const name = nameOf(plain);
				lay(layout, name, OPENERS[opener]);
				const free = await observe(OPENERS[opener], name);
				if (free.asked !== 0) wrong.push([layout, name, "asked under a rule on another file"]);
				// A call that touches nothing has to say so.
				if (
					free.touched.length === 0 &&
					!free.failed &&
					!/no (matches|files|replacements)|not found/i.test(free.text)
				) {
					wrong.push([layout, name, "touched nothing without an error", free.text.slice(0, 200)]);
				}
				for (const file of free.touched) {
					lay(layout, name, OPENERS[opener]);
					const { failed, text, touched, asked: requests } = await observe(OPENERS[opener], name, file);
					asked ??= requests;
					if (failed && text.includes("no-touch guidance") && touched.length === 0 && requests === asked) continue;
					wrong.push([layout, name, `touched ${path.relative(root, file)}`, { failed, asked: requests, touched }]);
				}
			}
		}
		expect(wrong).toEqual([]);
		// The plain name is touched, so the calls above did reach the tool.
		expect(asked).toBeGreaterThan(0);
	});
});
