import { afterEach, beforeEach, describe, expect, it, type Mock, setSystemTime, vi } from "bun:test";
import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, AgentToolContext, EarlierToolCall } from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgTtsrGateTimeoutMs } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { resetActiveSkillsForTests, setActiveSkills, type Skill } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { InternalUrlRouter, VaultProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";
import * as vaultProtocol from "@oh-my-pi/pi-coding-agent/internal-urls/vault-protocol";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { GatedCall } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
import { AstEditTool } from "@oh-my-pi/pi-coding-agent/tools/ast-edit";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { assistant, fakeJudge, judgedRule, setup } from "./helpers/ttsr-judged-rules";
import { toolSession } from "./helpers/ucodingagen7";

let cwd: string;

beforeEach(async () => {
	cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-urls-")));
	await Bun.write(path.join(cwd, "src/a.ts"), "GUARDED\n");
	InternalUrlRouter.resetForTests();
	VaultProtocolHandler.resetForTests();
});

afterEach(async () => {
	setSystemTime();
	vi.restoreAllMocks();
	resetActiveSkillsForTests();
	VaultProtocolHandler.resetForTests();
	InternalUrlRouter.resetForTests();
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
	const { coordinator } = setup([rule], undefined, settings, [], cwd);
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
		history: {
			globs: ["history://Worker"],
			same: ["history://Worker", "history://Worker/", "history://W%6Frker"],
			other: ["history://Worker2"],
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
	};

	beforeEach(() => {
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
