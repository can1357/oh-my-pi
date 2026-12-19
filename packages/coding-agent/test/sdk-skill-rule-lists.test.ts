import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type Rule, resetActiveRulesForTests, setActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetActiveSkillsForTests, type Skill, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { RuleProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/rule-protocol";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { Snowflake } from "@oh-my-pi/pi-utils";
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
			for (const tempDir of tempDirs.splice(0)) fs.rmSync(tempDir, { recursive: true, force: true });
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

	it("lets an extension factory whose returned promise does its work when awaited resolve its own rules", async () => {
		await open("host");
		let lookup: Promise<string> | undefined;
		class Lazy extends Promise<void> {
			// oxlint-disable-next-line unicorn/no-thenable -- a `Promise` subclass whose `then()` does work is the case under test
			override then<A = void, B = never>(
				onFulfilled?: ((value: void) => A | PromiseLike<A>) | null,
				onRejected?: ((reason: unknown) => B | PromiseLike<B>) | null,
			): Promise<A | B> {
				lookup ??= resolveRule("starting-rule");
				return super.then(onFulfilled, onRejected);
			}
		}

		await open("starting", { extensions: [() => Lazy.resolve()] });

		expect(await lookup).toBe("# starting-rule");
	});

	it("lets a custom tool factory whose returned promise does its work when awaited resolve its own rules", async () => {
		await open("host");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-skill-rule-lists-tool-${Snowflake.next()}-`));
		tempDirs.push(dir);
		const probe: { resolveRule: typeof resolveRule; lookup?: Promise<string> } = { resolveRule };
		const tool = path.join(dir, "lazy-tool.js");
		fs.writeFileSync(
			tool,
			[
				"export default function () {",
				"\tconst probe = globalThis.__skillRuleListsProbe;",
				"\tclass Lazy extends Promise {",
				'\t\tthen(onFulfilled, onRejected) { probe.lookup ??= probe.resolveRule("starting-rule"); return super.then(onFulfilled, onRejected); }',
				"\t}",
				'\treturn Lazy.resolve({ name: "lazy_probe", description: "probe", parameters: { type: "object", properties: {} }, execute: async () => ({ content: [] }) });',
				"}",
				"",
			].join("\n"),
		);
		Object.assign(globalThis, { __skillRuleListsProbe: probe });
		try {
			await open("starting", { preloadedCustomToolPaths: [{ path: tool }] });

			expect(await probe.lookup).toBe("# starting-rule");
		} finally {
			Reflect.deleteProperty(globalThis, "__skillRuleListsProbe");
		}
	});

	it("gives work a factory leaves running the published lists once the factory loading ended", async () => {
		await open("host");
		const later = Promise.withResolvers<void>();
		let lookup: Promise<string> | undefined;
		const refuse = () => {
			throw new Error("prompt refused");
		};

		await expect(
			open("starting", {
				extensions: [
					() => {
						lookup = later.promise.then(() => resolveRule("host-rule"));
					},
				],
				systemPrompt: refuse,
			}),
		).rejects.toThrow("prompt refused");
		later.resolve();

		expect(await lookup).toBe("# host-rule");
	});

	it("lets a session started inside another session's factory run its shutdown hooks on its own rules", async () => {
		await open("host");
		const seen: { rule?: string } = {};
		let failure: string | undefined;

		await open("outer", {
			extensions: [
				async () => {
					const agentRegistry = new AgentRegistry();
					spyOn(agentRegistry, "attachSession").mockReturnValue(false);
					failure = await open("inner", { agentRegistry, extensions: onShutdownResolve("inner-rule", seen) }).then(
						() => undefined,
						(error: Error) => error.message,
					);
				},
			],
		});

		expect(failure).toBe('Agent "inner" was replaced during session initialization.');
		expect(seen.rule).toBe("# inner-rule");
	});
});
