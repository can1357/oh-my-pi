import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	onActiveRulesChange,
	type Rule,
	resetActiveRulesForTests,
	setActiveRules,
} from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetActiveSkillsForTests, type Skill, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { RuleProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/rule-protocol";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { runBun } from "./helpers/Ucodingagen30";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

function skill(name: string): Skill {
	return {
		name,
		description: `${name} skill`,
		filePath: `/skills/${name}/SKILL.md`,
		baseDir: `/skills/${name}`,
		source: "test",
	};
}

function rule(name: string): Rule {
	return {
		name,
		path: `/rules/${name}.md`,
		content: `# ${name}`,
		description: `${name} rule`,
		_source: { provider: "test", providerName: "Test", path: `/rules/${name}.md`, level: "project" },
	};
}

/** The `skill://` and `rule://` completions of a caller that names no session, such as the TUI's autocomplete. */
async function unscoped(): Promise<{ skills: string[]; rules: string[] }> {
	return {
		skills: (await new SkillProtocolHandler().complete()).map(entry => entry.value),
		rules: (await new RuleProtocolHandler().complete()).map(entry => entry.value),
	};
}

/** What `rule://<name>` resolves to for a caller that names no session: the rule's content, or the error. */
function resolveRule(name: string): Promise<string> {
	return InternalUrlRouter.instance()
		.resolve(`rule://${name}`)
		.then(
			resource => String(resource.content),
			(error: Error) => error.message,
		);
}

describe("skill:// and rule:// lists a top-level session publishes", () => {
	const tempDirs: string[] = [];
	const live: AgentSession[] = [];
	const before = { skills: ["before"], rules: ["before"] };
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;

	beforeAll(async () => {
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage);
	});

	afterAll(() => {
		authStorage.close();
	});

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		setActiveSkills([skill("before")]);
		setActiveRules([rule("before")]);
	});

	afterEach(async () => {
		try {
			for (const session of live.splice(0)) await session.dispose();
			await AgentLifecycleManager.global().dispose();
		} finally {
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			vi.restoreAllMocks();
			resetActiveSkillsForTests();
			resetActiveRulesForTests();
			for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
		}
	});

	/** Starts a top-level session whose own skill and rule are `<name>-skill` and `<name>-rule`. */
	async function open(name: string, options: Partial<CreateAgentSessionOptions> = {}): Promise<AgentSession> {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-skill-rule-lists-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: path.join(tempDir, "agent"),
			authStorage,
			modelRegistry,
			settings: Settings.isolated(),
			sessionManager: SessionManager.inMemory(cwd),
			skills: [skill(`${name}-skill`)],
			rules: [rule(`${name}-rule`)],
			toolNames: [],
			agentId: name,
			agentDisplayName: name,
			...options,
		});
		live.push(session);
		return session;
	}

	async function end(session: AgentSession): Promise<void> {
		live.splice(live.indexOf(session), 1);
		await session.dispose();
	}

	/** Registers a `session_shutdown` hook that records what `rule://<name>` resolves to. */
	function onShutdownResolve(name: string, seen: { rule?: string }): CreateAgentSessionOptions["extensions"] {
		return [
			api => {
				api.on("session_shutdown", async () => {
					seen.rule = await resolveRule(name);
				});
			},
		];
	}

	it.each([
		{
			failure: "is replaced after taking its agent id",
			error: 'Agent "late" was replaced during session initialization.',
			options: (): Partial<CreateAgentSessionOptions> => {
				const agentRegistry = new AgentRegistry();
				spyOn(agentRegistry, "attachSession").mockReturnValue(false);
				return { agentRegistry };
			},
		},
		{
			failure: "fails its initial system prompt build after taking its agent id",
			error: "prompt refused",
			options: (): Partial<CreateAgentSessionOptions> => ({
				systemPrompt: () => {
					throw new Error("prompt refused");
				},
			}),
		},
	])("keeps the live session's lists when a later startup $failure", async ({ error, options }) => {
		await open("host");

		await expect(open("late", options())).rejects.toThrow(error);

		expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("puts back the lists published before a session when it ends", async () => {
		const first = await open("first");
		const second = await open("second");
		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });

		await end(second);
		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });

		await end(first);
		expect(await unscoped()).toEqual(before);
	});

	it("leaves the lists another session published since when a session ends", async () => {
		const first = await open("first");
		await open("second");

		await end(first);

		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });
	});

	it("leaves a newer session's skills when an older session that shares its skill list ends", async () => {
		const shared = [skill("shared")];
		const first = await open("first", { skills: shared });
		await open("second", { skills: shared });

		await end(first);

		expect(await unscoped()).toEqual({ skills: ["shared"], rules: ["second-rule"] });
	});

	it("puts back only the list still its own when a session ends", async () => {
		const session = await open("only");
		setActiveRules([rule("other")]);

		await end(session);

		expect(await unscoped()).toEqual({ skills: ["before"], rules: ["other"] });
	});

	it("lets a session's shutdown hooks resolve its own rules", async () => {
		const seen: { rule?: string } = {};
		const session = await open("only", { extensions: onShutdownResolve("only-rule", seen) });

		await end(session);

		expect(seen.rule).toBe("# only-rule");
		expect(await unscoped()).toEqual(before);
	});

	it("puts back the lists published before a session whose disposal rejects", async () => {
		await open("first");
		const second = await open("second");
		spyOn(second.sessionManager, "close").mockRejectedValue(new Error("session file write failed"));
		live.splice(live.indexOf(second), 1);

		await expect(second.dispose()).rejects.toThrow("session file write failed");

		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
	});

	it("puts back the lists published before a session whose disposer throws", async () => {
		await open("first");
		const second = await open("second");
		second.addDisposer(() => {
			throw new Error("disposer failed");
		});
		live.splice(live.indexOf(second), 1);

		await expect(second.dispose()).rejects.toThrow("disposer failed");

		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
	});

	it("keeps a session's lists until its teardown settles when an overlapping dispose rejects", async () => {
		await open("first");
		const inHook = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const seen: { rule?: string } = {};
		const holder: { session?: AgentSession } = {};
		const second = await open("second", {
			extensions: [
				api => {
					api.on("session_shutdown", async () => {
						// A disposer registered during teardown runs, and throws, in the next dispose call's `beginDispose`.
						holder.session?.addDisposer(() => {
							throw new Error("disposer failed");
						});
						inHook.resolve();
						await release.promise;
						seen.rule = await resolveRule("second-rule");
					});
				},
			],
		});
		holder.session = second;
		live.splice(live.indexOf(second), 1);

		const teardown = second.dispose();
		await inHook.promise;
		await expect(second.dispose()).rejects.toThrow("disposer failed");
		const duringTeardown = await unscoped();
		release.resolve();
		await teardown;

		expect(duringTeardown).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });
		expect(seen.rule).toBe("# second-rule");
		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
	});

	it("keeps a session's lists during shutdown when startup cleanup overlaps a rejected dispose", async () => {
		await open("first");
		const refreshStarted = Promise.withResolvers<AgentSession>();
		const rejectRefresh = Promise.withResolvers<void>();
		const inHook = Promise.withResolvers<void>();
		const releaseHook = Promise.withResolvers<void>();
		const seen: { rule?: string } = {};
		let catalogChanged = false;
		const holder: { session?: AgentSession } = {};
		const tool = { name: "mcp__probe" } as ReturnType<MCPManager["getTools"]>[number];
		spyOn(MCPManager.prototype, "getTools").mockImplementation(() => (catalogChanged ? [tool] : []));
		spyOn(AgentSession.prototype, "refreshMCPTools").mockImplementation(function (this: AgentSession) {
			refreshStarted.resolve(this);
			return rejectRefresh.promise;
		});

		const startup = open("second", {
			enableMCP: true,
			extensions: [
				api => {
					catalogChanged = true;
					api.on("session_shutdown", async () => {
						holder.session?.addDisposer(() => {
							throw new Error("disposer failed");
						});
						inHook.resolve();
						await releaseHook.promise;
						seen.rule = await resolveRule("second-rule");
					});
				},
			],
		}).then(
			() => undefined,
			(error: Error) => error.message,
		);
		const second = await refreshStarted.promise;
		holder.session = second;
		const teardown = second.dispose();
		await inHook.promise;
		rejectRefresh.reject(new Error("startup refresh failed"));
		try {
			expect(await startup).toBe("startup refresh failed");
			expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });
		} finally {
			releaseHook.resolve();
			await teardown;
		}
		expect(seen.rule).toBe("# second-rule");
		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });
	});

	it("lets a startup that fails after taking its agent id run its shutdown hooks on its own rules", async () => {
		await open("host");
		const seen: { rule?: string } = {};
		const agentRegistry = new AgentRegistry();
		spyOn(agentRegistry, "attachSession").mockReturnValue(false);

		await expect(open("late", { agentRegistry, extensions: onShutdownResolve("late-rule", seen) })).rejects.toThrow(
			'Agent "late" was replaced during session initialization.',
		);

		expect(seen.rule).toBe("# late-rule");
	});

	it("lets a starting session's own extension factory resolve its rules and list its skills", async () => {
		await open("host");
		const seen: { rule?: string; skills?: string[] } = {};

		await open("starting", {
			extensions: [
				async () => {
					seen.rule = await resolveRule("starting-rule");
					seen.skills = (await unscoped()).skills;
				},
			],
		});

		expect(seen).toEqual({ rule: "# starting-rule", skills: ["starting-skill"] });
	});

	// A session that republished over a live newer session leaves its list when it ends: a hand-back is only an exact
	// undo, so it never overwrites a publish another session made later.
	it("keeps a republished older session's rules when it ends while a newer session stays live", async () => {
		const a = await open("a", { rules: [rule("shared"), rule("a-only")] });
		await open("b", { rules: [rule("shared"), rule("b-only")] });
		await a.proposeHeadRefresh();
		// A republished over B, so A is the live publisher again; this guards that the rebuild republished A's rules.
		expect((await unscoped()).rules.sort()).toEqual(["a-only", "shared"]);

		await end(a);

		// B is still live and also exposes "shared"; A's hand-back must not drop the live list.
		expect(await resolveRule("shared")).toBe("# shared");
		expect((await unscoped()).rules.sort()).toEqual(["a-only", "shared"]);
	});

	it("keeps a reloaded older session's skills when it ends while a newer session stays live", async () => {
		const planted = (session: AgentSession, ...names: string[]): void => {
			for (const name of names) {
				const dir = path.join(session.sessionManager.getCwd(), ".omp", "skills", name);
				fs.mkdirSync(dir, { recursive: true });
				fs.writeFileSync(
					path.join(dir, "SKILL.md"),
					`---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}\n`,
				);
			}
		};
		const a = await open("a", { skills: undefined });
		const b = await open("b", { skills: undefined });
		planted(b, "shared");
		await b.refreshSkills();
		planted(a, "shared", "a-only");
		await a.refreshSkills();
		// A reloaded over B, so A is the live publisher again; this guards that the reload republished A's skills.
		expect((await unscoped()).skills.sort()).toEqual(["a-only", "shared"]);

		await end(a);

		expect((await unscoped()).skills.sort()).toEqual(["a-only", "shared"]);
	});

	it("hands the starting lists back after an exact undo of a failed later startup", async () => {
		const h = await open("h");
		const agentRegistry = new AgentRegistry();
		spyOn(agentRegistry, "attachSession").mockReturnValue(false);

		await expect(open("late", { agentRegistry })).rejects.toThrow(
			'Agent "late" was replaced during session initialization.',
		);
		// L's hand-back restored H's lists exactly, so H is still the latest publish on each list.
		expect(await unscoped()).toEqual({ skills: ["h-skill"], rules: ["h-rule"] });

		await end(h);

		// Because L's publish was undone exactly, H still hands its own publish back to the starting lists.
		expect(await unscoped()).toEqual(before);
	});

	it("does not treat a publish from inside an observer as the session's own", async () => {
		const hostRules = [rule("host-observer")];
		const unsubscribe = onActiveRulesChange(() => {
			// One-shot: a host publishes over the session from inside the session's own first rules publish.
			unsubscribe();
			setActiveRules(hostRules);
		});

		const a = await open("a");
		await end(a);

		// A's generation was captured before the observer ran, so A does not take the observer's publish for its own.
		expect((await unscoped()).rules).toEqual(["host-observer"]);
	});

	it("keeps the live session's lists when a rules observer throws during a later startup that fails", async () => {
		await open("host");
		const agentRegistry = new AgentRegistry();
		spyOn(agentRegistry, "attachSession").mockReturnValue(false);
		const unsubscribe = onActiveRulesChange(() => {
			unsubscribe();
			// A thrown value with no string conversion.
			throw Object.create(null);
		});

		const failure = await open("late", { agentRegistry }).then(
			() => undefined,
			(error: unknown) => error,
		);

		expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toBe('Agent "late" was replaced during session initialization.');
	});

	it("keeps the live session's lists when a rules observer throws an error with a BigInt cause during a later startup that fails", async () => {
		await open("host");
		const agentRegistry = new AgentRegistry();
		spyOn(agentRegistry, "attachSession").mockReturnValue(false);
		const unsubscribe = onActiveRulesChange(() => {
			unsubscribe();
			throw new Error("observer failed", { cause: 1n });
		});

		await expect(open("late", { agentRegistry })).rejects.toThrow(
			'Agent "late" was replaced during session initialization.',
		);

		expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("writes a rules observer's error with a BigInt cause to the log file", async () => {
		// `JSON.stringify` throws on a BigInt, so a log record that serializes this error's `cause` is lost. The probe
		// runs in its own process, with its own log directory and level, so this process's logger is left as it is.
		const root = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-skill-rule-lists-log-${Snowflake.next()}-`));
		tempDirs.push(root);
		const logDir = path.join(root, "logs");
		fs.mkdirSync(logDir);
		const probe = path.join(import.meta.dir, "fixtures", "active-rules-observer-log-probe.ts");

		const { exitCode, stderr } = await runBun([probe, logDir], path.resolve(import.meta.dir, "../../.."), {
			...process.env,
			HOME: root,
			TMPDIR: root,
			OMP_LOG_LEVEL: "warn",
		});

		expect(exitCode, stderr).toBe(0);
		const records = fs
			.readdirSync(logDir)
			.flatMap(name => fs.readFileSync(path.join(logDir, name), "utf8").split("\n"))
			.filter(line => line.length > 0)
			.map(line => JSON.parse(line) as Record<string, unknown>);
		expect(records).toContainEqual(
			expect.objectContaining({
				level: "warn",
				message: "Rules: active-rules listener failed",
				error: "Error: observer failed",
			}),
		);
	});
});
