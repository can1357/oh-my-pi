import { $ } from "bun";
import { afterEach, beforeEach, describe, expect, it, type Mock, setSystemTime, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, EarlierToolCall } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { closeSessionIndex } from "@oh-my-pi/pi-coding-agent/session/session-index";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgTtsrGateTimeoutMs } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import * as capability from "@oh-my-pi/pi-coding-agent/capability";
import { resetActiveSkillsForTests, setActiveSkills, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { InternalUrlRouter, VaultProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";
import * as vaultProtocol from "@oh-my-pi/pi-coding-agent/internal-urls/vault-protocol";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { sessionDirForCwd } from "@oh-my-pi/pi-coding-agent/session/session-paths";
import type { GatedCall } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
import { AstEditTool } from "@oh-my-pi/pi-coding-agent/tools/ast-edit";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { FindTool } from "@oh-my-pi/pi-coding-agent/tools/jfind";
import * as pathUtils from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { github } from "@oh-my-pi/pi-coding-agent/utils/github";
import { gitlab } from "@oh-my-pi/pi-coding-agent/utils/gitlab";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils";
import { assistant, fakeJudge, judgedRule, setup } from "./helpers/ttsr-judged-rules";
import { toolSession } from "./helpers/ucodingagen7";

let cwd: string;
let agentRegistry: AgentRegistry;
let agentDir: string;

const SESSION = "0199aaaa-1111-7000-8000-abcdefabcdef";
const OTHER_SESSION = "0199bbbb-2222-7000-8000-abcdefabcdef";

/** Writes the one-message session `id` of the project `project`. */
const writeSession = (id: string, project: string) => {
	const timestamp = new Date().toISOString();
	const lines = [
		{ type: "session", version: 3, id, timestamp, cwd: project },
		{ type: "message", id: "m1", parentId: null, timestamp, message: { role: "user", content: "hi", timestamp: 1 } },
	];
	const file = path.join(sessionDirForCwd(project), `2026-01-01_${id}.jsonl`);
	return Bun.write(file, `${lines.map(line => JSON.stringify(line)).join("\n")}\n`);
};

beforeEach(async () => {
	cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-urls-")));
	await Bun.write(path.join(cwd, "src/a.ts"), "GUARDED\n");
	agentDir = getAgentDir();
	setAgentDir(path.join(cwd, "agent"));
	agentRegistry = new AgentRegistry();
	agentRegistry.register({ id: "AuthLoader", displayName: "AuthLoader", kind: "sub", session: null });
	agentRegistry.register({ id: "Scout", displayName: "Scout", kind: "sub", parentId: "AuthLoader", session: null });
	InternalUrlRouter.resetForTests();
	VaultProtocolHandler.resetForTests();
});

afterEach(async () => {
	setSystemTime();
	vi.restoreAllMocks();
	setAgentDir(agentDir);
	resetActiveSkillsForTests();
	VaultProtocolHandler.resetForTests();
	InternalUrlRouter.resetForTests();
	// Windows deletes no folder that holds an open database.
	closeSessionIndex();
	await fs.rm(cwd, { recursive: true, force: true });
});

const readTool = () => new ReadTool(toolSession(cwd, { settings: Settings.isolated() })) as unknown as AgentTool;

/** Gates `call` with one rule and no judge, so `onJudgeError` decides whenever the rule covers it. */
const gate = (fields: Partial<Rule>, call: Partial<GatedCall>, timeoutMs = 10_000, signal?: AbortSignal) => {
	const settings = Settings.isolated({ [cfgTtsrGateTimeoutMs.id]: timeoutMs });
	const rule = judgedRule("guarded", {
		gate: "before",
		question: "Is this file guarded?",
		scope: ["tool"],
		onJudgeError: "block",
		...fields,
	});
	const { coordinator } = setup([rule], undefined, settings, [], cwd, () => ({
		cwd,
		settings,
		agentRegistry,
		agentId: "Scout",
	}));
	return coordinator.gateToolCall({ tool: readTool(), args: {}, toolCallId: "call-1", ...call }, signal);
};

describe("a gate on the file an internal URL opens", () => {
	/** `same` all open the file `globs` name, in every spelling the scheme has; `other` is one next to it. */
	const schemes: Record<string, { globs: string[]; same: string[]; other: string[] }> = {
		skill: {
			globs: ["skill://demo/SKILL.md", "skill://demo"],
			same: [
				"skill://demo",
				"skill://demo/",
				"skill://d%65mo",
				"skill://demo/SKILL.md",
				"skill://demo/./SKILL.md",
				"skill://demo/SKILL%2Emd",
			],
			other: ["skill://demo/notes.md", "skill://demo2"],
		},
		"skill file": {
			globs: ["skill://demo/docs/a.md"],
			same: [
				"skill://demo/docs/a.md",
				"skill://demo/docs//a.md",
				"skill://demo/./docs/a.md",
				"skill://demo/d%6Fcs%2Fa.md",
			],
			other: ["skill://demo/docs/b.md", "skill://demo/a.md"],
		},
		memory: {
			globs: ["memory://root/memory_summary.md", "memory://root"],
			same: [
				"memory://root",
				"memory://root/",
				"memory://r%6Fot",
				"memory://root/memory_summary.md",
				"memory://root/./memory_summary.md",
				"memory://root/memory%5Fsummary.md",
			],
			other: ["memory://root/notes.md"],
		},
		"memory file": {
			globs: ["memory://root/skills/a.md"],
			same: [
				"memory://root/skills/a.md",
				"memory://root/skills//a.md",
				"memory://root/./skills/a.md",
				"memory://root/skills%2Fa.md",
			],
			other: ["memory://root/skills/b.md"],
		},
		agent: {
			globs: ["agent://Worker"],
			same: ["agent://Worker", "agent://Worker/", "agent://W%6Frker", "agent://Worker/a/b", "agent://Worker//a"],
			other: ["agent://Worker2"],
		},
		"agent recipient": {
			globs: ["agent://AuthLoader", "agent://parent"],
			same: [
				"agent://AuthLoader",
				"agent://authloader",
				"agent://AUTHL%6Fader/",
				"agent://parent",
				"agent://Parent",
			],
			other: ["agent://AuthLoader2", "agent://Scout"],
		},
		history: {
			globs: ["history://Worker"],
			same: ["history://Worker", "history://Worker/", "history://W%6Frker"],
			other: ["history://Worker2"],
		},
		"history caller": {
			globs: ["history://Scout", "history://current"],
			same: [
				"history://Scout",
				"history://scout",
				"history://current",
				"history://CURRENT/full",
				"history://current/archive",
				"history://CURRENT/archive",
			],
			other: ["history://AuthLoader"],
		},
		"history archive": {
			globs: ["history://current/archive"],
			same: ["history://current/archive", "history://CURRENT/archive", "history://curr%65nt/archive"],
			other: ["history://current", "history://current/full", "history://Scout", "history://AuthLoader"],
		},
		session: {
			globs: [`session://${SESSION}`],
			same: [
				`session://${SESSION}`,
				`session://${SESSION.toUpperCase()}`,
				"session://0199",
				"session://0199aaaa",
				"session://0199AAAA-11?turns=1",
				"session://0199%61aaa/",
			],
			other: ["session://", "session://0198", `session://${OTHER_SESSION}`, "session://0199cccc"],
		},
		"session elsewhere": {
			globs: [`session://${OTHER_SESSION}`],
			same: [`session://${OTHER_SESSION}`, "session://0199BBBB"],
			other: ["session://0199aaaa"],
		},
		security: {
			globs: ["security://scans/s1/findings"],
			same: ["security://scans/s1/findings", "security://scans//s1/findings/", "security://sc%61ns/s%31/findings"],
			other: ["security://scans/s2/findings", "security://scans/s1"],
		},
		help: {
			globs: ["help://read/urls"],
			same: ["help://read/urls", "help://read/urls/", "HELP://read/urls"],
			other: ["help://read", "help://read/sources"],
		},
		git: {
			globs: ["git://show/HEAD:src/a.ts"],
			same: [
				"git://show/HEAD:src/a.ts",
				"git://SHOW/HEAD:src/a.ts",
				"git://show/HEAD:src/./a.ts",
				"git://show/HEAD%3Asrc%2Fa.ts",
			],
			other: ["git://show/HEAD:src/b.ts", "git://show/main:src/a.ts"],
		},
		"git commit": {
			globs: ["git://commit/v1", "git://v1"],
			same: ["git://commit/v1", "git://COMMIT/v1/", "git://v1", "git://v%31", "git://v1?stat=1"],
			other: ["git://commit/v2", "git://tag/v1"],
		},
		issue: {
			globs: ["issue://acme/widget/7", "issue://github.com/acme/widget/7", "issue://7"],
			same: [
				"issue://acme/widget/7",
				"issue://ACME/Widget/007",
				"issue://github.com/acme/widget/7?comments=0",
				"issue://www.github.com/acme/widget/7",
				"issue://foo.github.com/acme/widget/7",
				"issue://WWW.GitHub.com/acme/widget/7",
				"issue://7",
				"issue://07",
				"pr://acme/widget/7",
				"pr://7?comments=0",
			],
			other: [
				"issue://acme/widget/8",
				"issue://8",
				"issue://acme/other/7",
				"issue://www.github.com/acme/other/7",
				"issue://ghe.example.com/acme/widget/7",
				"issue://acme.ghe.com/acme/widget/7",
				"issue://notgithub.com/acme/widget/7",
				"issue://garage.github.com/acme/widget/7",
				"pr://acme/other/7",
				"pr://acme/widget/7/diff",
			],
		},
		"issue enterprise": {
			globs: ["issue://ghe.example.com/acme/widget/7"],
			same: [
				"issue://ghe.example.com/acme/widget/7",
				"issue://GHE.example.com/acme/widget/7",
				"issue://www.ghe.example.com/acme/widget/7",
				"issue://ghe.example.com:443/acme/widget/7",
				"issue://ghe.example.com./acme/widget/7",
			],
			other: [
				"issue://7",
				"issue://github.com/acme/widget/7",
				"issue://example.com/acme/widget/7",
				"issue://ghe2.example.com/acme/widget/7",
				"issue://foo.ghe.example.com/acme/widget/7",
				"issue://ghe.example.com:8443/acme/widget/7",
			],
		},
		"issue tenant": {
			globs: ["issue://acme.ghe.com/acme/widget/7"],
			same: ["issue://acme.ghe.com/acme/widget/7", "issue://api.ACME.ghe.com/acme/widget/7"],
			other: ["issue://other.ghe.com/acme/widget/7", "issue://acme.github.com/acme/widget/7"],
		},
		"pr host": {
			globs: ["pr://acme/widget/7", "pr://7"],
			same: [
				"pr://acme/widget/7",
				"pr://www.github.com/acme/widget/7?comments=0",
				"issue://acme/widget/7",
				"issue://7",
			],
			other: ["pr://ghe.example.com/acme/widget/7", "issue://ghe.example.com/acme/widget/7", "issue://8"],
		},
		"pr list": {
			globs: ["pr://acme/widget"],
			same: ["pr://acme/widget", "pr://www.github.com/acme/widget?state=all"],
			other: ["pr://ghe.example.com/acme/widget", "issue://acme/widget"],
		},
		pr: {
			globs: ["pr://acme/widget/7/diff/2", "pr://7/diff/2"],
			same: ["pr://acme/widget/7/diff/2", "pr://Acme/widget/7/diff/02", "pr://7/diff/2?at=5"],
			other: [
				"pr://acme/widget/7",
				"pr://7/diff",
				"pr://7/diff/all",
				"pr://acme/other/7/diff/2",
				"issue://acme/widget/7",
			],
		},
		mr: {
			globs: ["mr://gitlab.com/acme/widget/7", "mr://7"],
			same: [
				"mr://gitlab.com/acme/widget/7",
				"mr://GITLAB.com/Acme/widget/07",
				"mr://WWW.gitlab.com/acme/widget/7",
				"mr://gitlab.com./acme/widget/7",
				"mr://gitlab.com:443/acme/widget/7",
				"mr://gitlab.com/acme/widget.git/7",
				"mr://WWW.gitlab.com/Acme/Widget.git/07",
				"mr://gitlab.com/acme/widget/.git/7",
				"mr://7",
				"mr://7?comments=0",
			],
			other: [
				"mr://8",
				"mr://7/diff",
				"mr://gitlab.com/acme/other/7",
				"mr://gitlab.com/acme/other.git/7",
				"mr://gitlab.com/acme/widgetgit/7",
				"mr://gitlab.com:8443/acme/widget/7",
				"mr://www.gitlab.example.com/acme/widget/7",
			],
		},
		"mr list": {
			globs: ["mr://gitlab.com/acme/widget"],
			same: [
				"mr://gitlab.com/acme/widget",
				"mr://gitlab.com/acme/widget.git",
				"mr://gitlab.com/Acme/widget.git?state=all",
			],
			other: ["mr://gitlab.com/acme/other.git", "mr://gitlab.com/acme/widget.git/7"],
		},
		"mr diff": {
			globs: ["mr://gitlab.com/acme/widget/7/diff/2", "mr://7/diff/2"],
			same: ["mr://gitlab.com/acme/widget/7/diff/2", "mr://gitlab.com/acme/widget.git/7/diff/02", "mr://7/diff/2"],
			other: ["mr://gitlab.com/acme/widget.git/7/diff", "mr://gitlab.com/acme/other.git/7/diff/2"],
		},
		mcp: {
			globs: ["mcp://catalog://root/a", "catalog://root/a"],
			same: ["mcp://catalog://root/a", "catalog://root/a"],
			other: ["mcp://catalog://root/b", "catalog://root/b"],
		},
		"mcp opaque": {
			globs: ["mcp://urn:thing"],
			same: ["mcp://urn:thing", "urn:thing"],
			other: ["urn:thing2"],
		},
		"memory id": {
			globs: ["memory://m1"],
			same: ["memory://m1", "memory://m1/", "memory://m1/x"],
			other: ["memory://m2", "memory://root"],
		},
		rule: {
			globs: ["rule://style"],
			same: ["rule://style", "rule://style/", "rule://st%79le", "rule://style/x"],
			other: ["rule://style2"],
		},
		omp: {
			globs: ["omp://rulebook.md"],
			same: [
				"omp://rulebook.md",
				"omp://docs/rulebook.md",
				"omp://docs//rulebook.md",
				"omp://docs/./rulebook.md",
				"omp://rulebook%2Emd",
			],
			other: ["omp://hooks.md"],
		},
		proc: {
			globs: ["proc://web"],
			same: ["proc://web", "proc://web/", "proc://w%65b"],
			other: ["proc://web2", "proc://web/kill"],
		},
		attachment: {
			globs: ["attachment://1"],
			same: ["attachment://1", "attachment://%31"],
			other: ["attachment://2"],
		},
		cfg: {
			globs: ["cfg://ttsr/enabled"],
			same: ["cfg://ttsr/enabled", "cfg://ttsr.enabled", "cfg://TTSR//enabled", "cfg://ttsr/enabled/save"],
			other: ["cfg://ttsr/judge"],
		},
		local: {
			globs: ["local://plans/a.ts"],
			same: ["local://plans/a.ts", "local://plans//a.ts", "local://plans/./a.ts", "local://pl%61ns/a%2Ets"],
			other: ["local://plans/b.ts"],
		},
		vault: {
			globs: ["vault://Work/notes/a.md"],
			same: [
				"vault://Work/notes/a.md",
				"vault://Work/notes//a.md",
				"vault://Work/./notes/a.md",
				"vault://W%6Frk/notes/a%2Emd",
			],
			other: ["vault://Work/notes/b.md"],
		},
		ssh: {
			globs: ["ssh://host/etc/a.ts"],
			same: ["ssh://host/etc/a.ts", "ssh://host//etc/a.ts", "ssh://host/./etc/a.ts", "ssh://HOST/%65tc/a%2Ets"],
			other: ["ssh://host/etc/b.ts"],
		},
		"ssh directory": {
			globs: ["ssh://host/etc/app", "ssh://host/etc/app/"],
			same: [
				"ssh://host/etc/app",
				"ssh://host/etc/app/",
				"ssh://host/etc/app/.",
				"ssh://host/etc/app/%2E",
				"ssh://host/etc//app/./",
			],
			other: ["ssh://host/etc", "ssh://host/etc/app2", "ssh://host/etc/app/a", "ssh://host/etc/app/.."],
		},
		"ssh root": {
			globs: ["ssh://host/"],
			same: ["ssh://host/", "ssh://host/.", "ssh://host//"],
			other: ["ssh://host/etc", "ssh://host/~/"],
		},
		"ssh user": {
			globs: ["ssh://root@host/etc/a.ts"],
			same: ["ssh://root@host/etc/a.ts", "ssh://r%6Fot@h%6fst/etc/a.ts", "ssh://root%40host/etc/a.ts"],
			other: ["ssh://host/etc/a.ts", "ssh://Root@host/etc/a.ts", "ssh://root2%40host/etc/a.ts"],
		},
		"ssh reserved": {
			globs: ["ssh://a%3Ab@prod%3Aeu/etc/a.ts"],
			same: [
				"ssh://a%3Ab@prod%3Aeu/etc/a.ts",
				"ssh://a%3ab@prod%3aeu/etc/a.ts",
				"ssh://%61%3Ab@pr%6Fd%3Aeu/etc/a.ts",
			],
			other: ["ssh://a@prod%3Aeu/etc/a.ts", "ssh://a%3Ab@prod/etc/a.ts"],
		},
	};

	beforeEach(async () => {
		vi.spyOn(github, "text").mockResolvedValue("https://github.com/acme/widget");
		vi.spyOn(gitlab, "json").mockResolvedValue({ web_url: "https://gitlab.com/acme/widget" });
		await writeSession(SESSION, cwd);
		await writeSession(OTHER_SESSION, path.join(cwd, "elsewhere"));
		vi.spyOn(vaultProtocol, "isVaultEnabled").mockReturnValue(true);
		VaultProtocolHandler.setObsidianBinaryForTests(null);
		const baseDir = path.join(cwd, "skills/demo");
		setActiveSkills([
			{ name: "demo", description: "", filePath: path.join(baseDir, "SKILL.md"), baseDir, source: "test" } as Skill,
		]);
	});

	it("lists every scheme whose handler names its files", () => {
		const router = InternalUrlRouter.instance();
		const naming = [...router.specs().keys()].filter(scheme => router.getHandler(scheme)?.openedNames);
		const listed = Object.keys(schemes).map(row => row.split(" ")[0]);
		expect([...new Set(listed)].sort()).toEqual(naming.sort());
	});

	it.each(Object.keys(schemes))("[gate-101] matches every spelling of one %s alike", async row => {
		const { globs, same, other } = schemes[row];
		const scheme = row.split(" ")[0];
		const refused = async (url: string, glob: string) => {
			const verdict = await gate({ globs: [glob] }, { args: { path: url } });
			return verdict.refusal !== undefined;
		};
		const wrong: string[] = [];
		for (const glob of globs) {
			const selected = InternalUrlRouter.instance().spec(scheme)?.selectors === "lines" ? [`${same[0]}:1-2`] : [];
			for (const url of [...same, ...selected, `@${same[0]}`, `[${same[0]}#1A2B]`]) {
				if (!(await refused(url, glob))) wrong.push(`${url} passes ${glob}`);
			}
			for (const url of other) if (await refused(url, glob)) wrong.push(`${url} is held by ${glob}`);
		}
		expect(wrong).toEqual([]);
	});

	it("[gate-102] names the skill file each spelling really opens", async () => {
		await Bun.write(path.join(cwd, "skills/demo/SKILL.md"), "main\n");
		await Bun.write(path.join(cwd, "skills/demo/docs/a.md"), "docs\n");
		const router = InternalUrlRouter.instance();
		for (const url of schemes.skill.same) {
			expect(await router.locate(url)).toBe(path.join(cwd, "skills/demo/SKILL.md"));
		}
		for (const url of schemes["skill file"].same) {
			expect(await router.locate(url)).toBe(path.join(cwd, "skills/demo/docs/a.md"));
		}
		// `//` right after the name spells an absolute path, which opens nothing.
		await expect(router.locate("skill://demo//SKILL.md")).rejects.toThrow("Absolute paths are not allowed");
	});

	it("[gate-104] keeps a configured host named like a user and host apart from them", async () => {
		const items = [{ name: "root@host", host: "10.0.0.9" }];
		vi.spyOn(capability, "loadCapability").mockResolvedValue({ items } as never);
		const call = { args: { path: "ssh://root%40host/etc/a.ts" } };
		expect((await gate({ globs: ["ssh://root@host/etc/a.ts"] }, call)).refusal).toBeUndefined();
		expect((await gate({ globs: ["ssh://root%40host/etc/a.ts"] }, call)).refusal).toBeDefined();
	});

	it("[gate-105] keeps a rule that a forge URL could name while the default repository is not known", async () => {
		vi.spyOn(github, "text").mockRejectedValue(new Error("HTTP 502"));
		vi.spyOn(gitlab, "json").mockRejectedValue(new Error("HTTP 502"));
		const wrong = async (place: string) => {
			const found: string[] = [];
			for (const [path, glob, held] of [
				["issue://7", "issue://acme/widget/7", true],
				["issue://acme/widget/7", "issue://7", true],
				["pr://acme/widget/7", "pr://7", true],
				["mr://7", "mr://gitlab.com/acme/widget/7", true],
				["mr://gitlab.com/acme/widget/7", "mr://7", true],
				// A URL with a repository opens that one, whatever the default is.
				["issue://acme/other/7", "issue://acme/widget/7", false],
				["pr://acme/other/7", "pr://acme/widget/7", false],
				["mr://gitlab.com/acme/other/7", "mr://gitlab.com/acme/widget/7", false],
			] as const) {
				const refused = (await gate({ globs: [glob] }, { args: { path } })).refusal !== undefined;
				if (refused !== held) found.push(`${place}: ${path} under ${glob}`);
			}
			return found;
		};
		// `issue://7` opens an issue of the `GH_REPO` repository even outside a git repository or without a remote.
		expect(await wrong("no repository")).toEqual([]);
		await $`git init -q ${cwd}`.quiet();
		expect(await wrong("no remote")).toEqual([]);
		await $`git -C ${cwd} remote add origin https://example.com/acme/widget.git`.quiet();
		expect(await wrong("unknown host")).toEqual([]);
	});

	it("[gate-106] lets a forge URL pass a gate no name of it can match when the lookup fails", async () => {
		vi.spyOn(github, "text").mockRejectedValue(new Error("HTTP 502"));
		vi.spyOn(gitlab, "json").mockRejectedValue(new Error("HTTP 502"));
		const urls = ["issue://acme/widget/7", "issue://7", "pr://7/diff/2", "mr://7", "mr://gitlab.com/acme/widget/7"];
		const covered = async (glob: string) => {
			const passed = urls.map(async path => (await gate({ globs: [glob] }, { args: { path } })).covered && path);
			return (await Promise.all(passed)).filter(Boolean);
		};
		for (const glob of ["*.ts", "**/*.ts", "src/**", "**/{a,b}.ts"]) expect(await covered(glob)).toEqual([]);
		// Globs that a name of the URL can match are still kept.
		expect(await covered("**/7")).toEqual(urls.filter(url => !url.includes("diff")));
		expect(await covered("pr://**")).toEqual(["issue://acme/widget/7", "issue://7", "pr://7/diff/2"]);
		expect(await covered("pr://acme/other/7")).toEqual(["issue://7"]);
	});

	it("[gate-222] keeps a failed lookup of one listed file from holding a rule on another", async () => {
		const search = vi.spyOn(pathUtils, "findUniqueWorkspaceSuffix").mockResolvedValue(undefined);
		await $`git init -q ${cwd}`.quiet();
		await $`git -C ${cwd} remote add origin https://github.com/acme/widget.git`.quiet();
		const secret = "issue://acme/secret/7";
		const covered = async (path: string, fields: Partial<Rule>) =>
			(await gate(fields, { args: { path } }, 500)).covered;
		const glab = vi.spyOn(gitlab, "json");
		for (const answer of [
			() => Promise.reject(new Error("no GitLab remote")),
			() => Promise.withResolvers<never>().promise,
		]) {
			glab.mockReset().mockImplementation(answer);
			for (const path of ["issue://acme/widget/7;mr://7", "issue://7;mr://7", "gone.ts;issue://7"]) {
				for (const glob of [secret, "issue://acme/secret/**"]) {
					expect([path, glob, await covered(path, { globs: [glob] })]).toEqual([path, glob, false]);
				}
				expect(await covered(path, { scope: [`tool:read(${secret})`] })).toBe(false);
			}
			// No name of the other files can match, so nothing asks for them.
			expect(glab).not.toHaveBeenCalled();
			expect(search).not.toHaveBeenCalled();

			// The issue is another one, so the rule is out whatever the merge request turns out to be.
			const both = { scope: [`tool:read(${secret})`], globs: ["mr://gitlab.com/acme/widget/7"] };
			expect(await covered("issue://7;mr://7", both)).toBe(false);
			// The file whose lookup fails could still be the one a rule names.
			const either = { globs: [secret, "mr://gitlab.com/acme/widget/7"] };
			expect(await covered("issue://7;mr://7", either)).toBe(true);
			expect(await covered("issue://7;mr://8", either)).toBe(false);
		}
	});

	it("[gate-223] holds no rule on another repository while the default repository is still looked up", async () => {
		const hangs = () => Promise.withResolvers<never>().promise;
		const gh = vi.spyOn(github, "text").mockImplementation(hangs);
		const glab = vi.spyOn(gitlab, "json").mockImplementation(hangs);
		// The gate's time is over at once: a rule that waits for a lookup is left to onJudgeError.
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort());
		const held: string[] = [];
		for (const [path, ...globs] of [
			["issue://acme/other/7", "issue://acme/widget/7", "pr://acme/widget/7", "issue://acme/widget/*"],
			["pr://acme/other/7", "pr://acme/widget/7", "issue://acme/widget/7", "pr://acme/widget/**"],
			["pr://acme/other/7/diff/2", "pr://acme/widget/7/diff/2"],
			["pr://acme/other", "pr://acme/widget"],
			["mr://gitlab.com/acme/other/7", "mr://gitlab.com/acme/widget/7", "mr://gitlab.com/acme/widget/**"],
		]) {
			for (const glob of globs) {
				if ((await gate({ globs: [glob] }, { args: { path } })).covered) held.push(`${path} under ${glob}`);
			}
		}
		expect(held).toEqual([]);
		// None of them has a name to wait for.
		expect(gh).not.toHaveBeenCalled();
		expect(glab).not.toHaveBeenCalled();

		// The short form is still open, so a rule on it stays with onJudgeError.
		for (const [path, glob] of [
			["issue://acme/other/7", "issue://7"],
			["issue://acme/other/7", "pr://7"],
			["pr://acme/other/7/diff/2", "pr://7/diff/2"],
			["mr://gitlab.com/acme/other/7", "mr://7"],
		]) {
			expect([path, (await gate({ globs: [glob] }, { args: { path } })).covered]).toEqual([path, true]);
		}
	});

	it("[gate-103] names an agent by its registered id in any case", async () => {
		const agentRegistry = new AgentRegistry();
		agentRegistry.register({ id: "AuthLoader", displayName: "AuthLoader", kind: "sub", session: null });
		const names = InternalUrlRouter.instance().openedNames("history://authloader", { agentRegistry });
		expect(names).toEqual(["history://AuthLoader"]);
	});
});

describe("a gate on a vault:// URL", () => {
	const args = { path: "vault://_/notes/a.md" };
	const globs = ["vault://Work/notes/*.md"];
	let spawn: Mock<typeof vaultProtocol.spawnObsidian>;
	const answers = async (_bin: string, command: string[]) => ({
		stdout: command[0] === "vaults" ? `Work\t${cwd}\n` : `path\t${cwd}\n`,
		stderr: "",
		exitCode: 0,
	});

	beforeEach(() => {
		vi.spyOn(vaultProtocol, "isVaultEnabled").mockReturnValue(true);
		vi.spyOn(vaultProtocol, "resolveObsidianBinary").mockReturnValue("/test/obsidian");
		spawn = vi.spyOn(vaultProtocol, "spawnObsidian").mockImplementation(answers);
		InternalUrlRouter.resetForTests();
	});

	it("[gate-104] leaves a rule whose vault names never arrive to onJudgeError at the gate's timeout", async () => {
		spawn.mockImplementation(() => Promise.withResolvers<never>().promise);
		expect((await gate({ globs }, { args }, 30)).refusal).toContain("guarded guidance");
		VaultProtocolHandler.resetForTests();
		expect(await gate({ globs, onJudgeError: "allow" }, { args }, 30)).toEqual({ covered: true });
	});

	it("[gate-105] asks a failing CLI again only after a minute, and then sees the vault", async () => {
		const start = Date.now();
		setSystemTime(start);
		spawn.mockImplementation(async () => ({ stdout: "", stderr: "not running", exitCode: 1 }));
		await gate({ globs }, { args });
		const asked = spawn.mock.calls.length;
		expect(asked).toBeGreaterThan(0);
		expect((await gate({ globs }, { args })).refusal).toContain("guarded guidance");
		expect(spawn.mock.calls.length).toBe(asked);

		spawn.mockImplementation(answers);
		setSystemTime(start + 60_001);
		expect((await gate({ globs }, { args })).refusal).toContain("guarded guidance");
		expect(spawn.mock.calls.length).toBeGreaterThan(asked);
		expect(await gate({ globs: ["vault://Other/**"] }, { args })).toEqual({ covered: false });
	});

	it("[gate-106] sees a vault added after a successful lookup within a minute", async () => {
		const start = Date.now();
		setSystemTime(start);
		expect(await gate({ globs: ["vault://New/**"] }, { args })).toEqual({ covered: false });
		spawn.mockImplementation(async (bin: string, command: string[]) => {
			const answer = await answers(bin, command);
			return command[0] === "vaults" ? { ...answer, stdout: `${answer.stdout}New\t${cwd}\n` } : answer;
		});
		setSystemTime(start + 60_001);
		expect((await gate({ globs: ["vault://New/**"] }, { args })).refusal).toContain("guarded guidance");
	});

	it("[gate-107] never starts the CLI for other files or rules the names cannot match", async () => {
		await gate({ globs }, { args: { path: "src/a.ts" } });
		await gate({ globs }, { args: { path: "local://notes/a.md" } });
		await gate({ globs: ["src/**/*.ts"] }, { args });
		await gate({ scope: ["tool:read(ssh://host/**)"] }, { args });
		expect(spawn).not.toHaveBeenCalled();
	});

	it("[gate-108] rejects when the call is aborted during the lookup, and asks again next time", async () => {
		spawn.mockImplementation(() => Promise.withResolvers<never>().promise);
		const abort = new AbortController();
		const pending = gate({ globs }, { args }, 10_000, abort.signal);
		abort.abort();
		await expect(pending).rejects.toThrow();
		spawn.mockImplementation(answers);
		expect((await gate({ globs }, { args })).refusal).toContain("guarded guidance");
	});
});

describe("a gate on a read or search in a batch", () => {
	const guarded = { globs: ["src/*.ts"] };
	const bash: EarlierToolCall = {
		id: "call-0",
		name: "bash",
		args: { command: "ln -s src/a.ts link.md" },
		tool: { name: "bash" } as AgentTool,
		effect: "exec",
	};
	/** `earlier` as the batch answers it: `settled` once `matches` picks one of `calls`. */
	const batch = (calls: EarlierToolCall[], settled: () => Promise<void>) => {
		const waited: string[] = [];
		const earlier: GatedCall["earlier"] = matches => {
			const picked = calls.filter(matches);
			waited.push(...picked.map(call => call.id));
			return picked.length > 0 ? settled() : undefined;
		};
		return { earlier, waited };
	};
	const session = () => toolSession(cwd, { settings: Settings.isolated() });
	const calls: Record<string, () => { tool: AgentTool; args: Record<string, unknown> }> = {
		read: () => ({ tool: readTool(), args: { path: "link.md" } }),
		grep: () => ({ tool: new GrepTool(session()) as unknown as AgentTool, args: { pattern: "x", path: "link.md" } }),
		ast_grep: () => ({
			tool: new AstGrepTool(session()) as unknown as AgentTool,
			args: { pat: "x", path: "link.md" },
		}),
		glob: () => ({ tool: new GlobTool(session()) as unknown as AgentTool, args: { path: "link.md" } }),
		find: () => ({
			tool: new FindTool(session()) as unknown as AgentTool,
			args: { query: "x", grep_keywords: [], path: "link.md" },
		}),
		ast_edit: () => ({
			tool: new AstEditTool(session()) as unknown as AgentTool,
			args: { ops: [{ pat: "x", out: "y" }], paths: ["link.md"] },
		}),
	};

	it.skipIf(process.platform === "win32").each(Object.keys(calls))(
		"[gate-109] judges a %s through a link an earlier call of its batch makes",
		async name => {
			const { earlier } = batch([bash], () => fs.symlink("src/a.ts", path.join(cwd, "link.md")));
			expect((await gate(guarded, { ...calls[name](), earlier })).refusal).toContain("guarded guidance");
		},
	);

	it("[gate-110] does not wait for an earlier read, which the read does not wait for either", async () => {
		const first: EarlierToolCall = {
			id: "call-0",
			name: "read",
			args: { path: "src/a.ts" },
			tool: readTool(),
			effect: "read",
		};
		const { earlier, waited } = batch([first], () => Promise.withResolvers<void>().promise);
		const verdict = await gate(guarded, { args: { path: "src/a.ts" }, earlier });
		expect(verdict.refusal).toContain("guarded guidance");
		expect(waited).toEqual([]);
	});

	/** Expires every timeout already running while the earlier call runs, as one longer than the gate's would. */
	const longCall = (run: () => Promise<void>) => {
		const timeouts: AbortController[] = [];
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const timeout = new AbortController();
			timeouts.push(timeout);
			return timeout.signal;
		});
		return batch([bash], async () => {
			for (const timeout of timeouts) timeout.abort(new DOMException("timed out", "TimeoutError"));
			await run();
		});
	};
	const judgedRead = async (target: string, yes: number, fields: Partial<Rule>, earlier: GatedCall["earlier"]) => {
		const question = "Is this file guarded?";
		const rule = judgedRule("guarded", { gate: "before", question, scope: ["tool:read"], ...guarded, ...fields });
		const { judge, requests } = fakeJudge({ [question]: yes });
		const { coordinator } = setup([rule], judge, Settings.isolated(), [], cwd);
		const args = { path: target };
		const verdict = await coordinator.gateToolCall({ tool: readTool(), args, toolCallId: "call-1", earlier });
		return { refused: verdict.refusal !== undefined, covered: verdict.covered, asked: requests.length };
	};

	it.each(["allow", "block"] as const)(
		"[gate-111] asks the judge about a read after an earlier call longer than the gate's timeout (onJudgeError %s)",
		async onJudgeError => {
			const { earlier } = longCall(async () => {});
			expect(await judgedRead("src/a.ts", 1, { onJudgeError }, earlier)).toEqual({
				refused: true,
				covered: true,
				asked: 1,
			});
			expect(await judgedRead("src/a.ts", 0, { onJudgeError }, earlier)).toEqual({
				refused: false,
				covered: true,
				asked: 1,
			});
		},
	);

	it.skipIf(process.platform === "win32")(
		"[gate-114] judges a read through a link that a call longer than the gate's timeout makes",
		async () => {
			const { earlier } = longCall(() => fs.symlink("src/a.ts", path.join(cwd, "link.md")));
			expect(await judgedRead("link.md", 1, {}, earlier)).toEqual({ refused: true, covered: true, asked: 1 });
			expect(await judgedRead("README.md", 1, {}, longCall(async () => {}).earlier)).toEqual({
				refused: false,
				covered: false,
				asked: 0,
			});
		},
	);

	it("[gate-112] neither refuses nor runs a read whose call is aborted while it waits", async () => {
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		const rule = judgedRule("guarded", {
			gate: "before",
			question: "q?",
			scope: ["tool:read"],
			onJudgeError: "block",
			...guarded,
		});
		const { coordinator, events } = setup([rule], undefined, settings, [], cwd);
		const read = readTool();
		const execute = vi.spyOn(read, "execute");
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			cwd,
			SessionManager.inMemory(),
			{} as ModelRegistry,
		);
		const wrapped = new ExtensionToolWrapper(read, runner) as ExtensionToolWrapper<any>;
		const waiting = Promise.withResolvers<void>();
		const context = {
			settings,
			toolGuard: {
				check: async (call: GatedCall, signal?: AbortSignal) =>
					(await coordinator.gateToolCall(call, signal)).refusal,
			},
			toolCall: {
				batchId: "batch-1",
				index: 1,
				total: 2,
				toolCalls: [
					{ id: "call-0", name: "bash" },
					{ id: "call-1", name: "read" },
				],
				earlierSettled: (matches: (call: EarlierToolCall) => boolean) => {
					if (!matches(bash)) return undefined;
					waiting.resolve();
					return Promise.withResolvers<void>().promise;
				},
			},
		} as unknown as AgentToolContext;
		const abort = new AbortController();
		const outcome = wrapped.execute("call-1", { path: "src/a.ts" }, abort.signal, undefined, context).then(
			() => "ran",
			(error: Error) => error.message,
		);
		await waiting.promise;
		abort.abort();
		expect(await outcome).not.toMatch(/^ran$|guarded guidance/);
		expect(execute).not.toHaveBeenCalled();
		expect(events).toEqual([]);
	});
});

it("[gate-113] looks at no file and names no URL for calls while no rule gates before", async () => {
	const disk = (["realpathSync", "statSync", "lstatSync", "existsSync", "accessSync"] as const).map(name =>
		vi.spyOn(fsSync, name),
	);
	const router = InternalUrlRouter.instance();
	const naming = vi.spyOn(router, "openedNames");
	const read = readTool();
	const earlier = vi.fn(() => undefined);
	const run = async (fields: Partial<Rule>) => {
		const { coordinator } = setup([judgedRule("r", fields)], undefined, Settings.isolated(), [read], cwd);
		for (const spy of [...disk, naming]) spy.mockClear();
		for (const target of ["src/a.ts:1-2;README.md", "skill://demo//SKILL.md", "vault://_/a.md"]) {
			const block: ToolCall = { type: "toolCall", id: "call-1", name: "read", arguments: { path: target } };
			const message = assistant([block]);
			await coordinator.checkMessageUpdate({
				type: "message_update",
				message,
				assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: block, partial: message },
			});
			await coordinator.gateToolCall({ tool: read, args: block.arguments, toolCallId: "call-1", earlier });
		}
		return { disk: disk.reduce((sum, spy) => sum + spy.mock.calls.length, 0), named: naming.mock.calls.length };
	};

	expect(await run({ scope: ["tool:read(src/*.ts)"], condition: ["NEVER"] })).toEqual({ disk: 0, named: 0 });
	expect(earlier).not.toHaveBeenCalled();
	const gated = await run({ scope: ["tool:read(src/*.ts)"], gate: "before", question: "q?" });
	expect(gated.disk).toBeGreaterThan(0);
	expect(gated.named).toBeGreaterThan(0);
});
