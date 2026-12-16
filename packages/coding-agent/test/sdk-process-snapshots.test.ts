import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { type Rule, resetActiveRulesForTests, setActiveRules } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { resetActiveSkillsForTests, type Skill, setActiveSkills } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import { RuleProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/rule-protocol";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { SkillProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/skill-protocol";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { resetProcessSnapshotsForTests } from "@oh-my-pi/pi-coding-agent/session/process-snapshots";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { __saveDirsForTests, removeSyncWithRetries, Snowflake, setAgentDir } from "@oh-my-pi/pi-utils";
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

/** What `skill://` and `rule://` complete for a caller that names no session. */
interface Completions {
	skills: string[];
	rules: string[];
}

/** The `skill://` and `rule://` completions of a caller that names no session, such as the TUI's autocomplete. */
async function unscoped(): Promise<Completions> {
	return {
		skills: (await new SkillProtocolHandler().complete()).map(entry => entry.value),
		rules: (await new RuleProtocolHandler().complete()).map(entry => entry.value),
	};
}

describe("skill:// and rule:// lists a top-level session publishes", () => {
	const tempDirs: string[] = [];
	const live: AgentSession[] = [];
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	const before = { skills: ["before"], rules: ["before"] };
	let restoreDirs: (() => void) | undefined;
	let originalClaudeConfigDir: string | undefined;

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
		IrcBus.resetGlobalForTests();
		// An earlier test file in the same process may have left a session undisposed.
		resetProcessSnapshotsForTests();
		// Keep the developer's own skills out of the sessions that discover theirs.
		const home = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-home-${Snowflake.next()}-`));
		tempDirs.push(home);
		spyOn(os, "homedir").mockReturnValue(home);
		restoreDirs = __saveDirsForTests();
		setAgentDir(path.join(home, ".omp", "agent"));
		originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
		delete process.env.CLAUDE_CONFIG_DIR;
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
			IrcBus.resetGlobalForTests();
			vi.restoreAllMocks();
			restoreDirs?.();
			if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
			else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
			resetProcessSnapshotsForTests();
			resetActiveSkillsForTests();
			resetActiveRulesForTests();
			for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
		}
	});

	/** Starts a top-level session whose own skill and rule are `<name>-skill` and `<name>-rule`. */
	async function open(name: string, options: Partial<CreateAgentSessionOptions> = {}): Promise<AgentSession> {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-${Snowflake.next()}-`));
		tempDirs.push(tempDir);
		const cwd = path.join(tempDir, "project");
		fs.mkdirSync(cwd, { recursive: true });
		const { session } = await createAgentSession({
			...bareSessionOptions(),
			cwd,
			agentDir: path.join(tempDir, "agent"),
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

	it("hands the lists back to the earlier session when the newer one ends", async () => {
		const first = await open("first");
		const second = await open("second");
		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });

		await end(second);
		expect(await unscoped()).toEqual({ skills: ["first-skill"], rules: ["first-rule"] });

		await end(first);
		expect(await unscoped()).toEqual(before);
	});

	it("lets the only session's shutdown hooks resolve its own rules", async () => {
		let seen: string | undefined;
		const session = await open("only", {
			extensions: [
				api => {
					api.on("session_shutdown", async () => {
						seen = await InternalUrlRouter.instance()
							.resolve("rule://only-rule")
							.then(
								resource => String(resource.content),
								(error: Error) => error.message,
							);
					});
				},
			],
		});

		await end(session);

		expect(seen).toBe("# only-rule");
		expect(await unscoped()).toEqual(before);
	});

	it("keeps the newer session's lists when an older session rebuilds its prompt", async () => {
		const first = await open("first");
		await open("second");

		await first.proposeHeadRefresh();

		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });
	});

	it("keeps the newer session's lists when an older session reloads its skills", async () => {
		// Without explicit skills the session discovers them, so its reload finds a skill written after it started.
		const first = await open("first", { skills: undefined });
		const second = await open("second");
		const skillDir = path.join(first.sessionManager.getCwd(), ".omp", "skills", "first-reloaded");
		fs.mkdirSync(skillDir, { recursive: true });
		fs.writeFileSync(
			path.join(skillDir, "SKILL.md"),
			"---\nname: first-reloaded\ndescription: reloaded\n---\nbody\n",
		);

		await first.refreshSkills();

		expect(await unscoped()).toEqual({ skills: ["second-skill"], rules: ["second-rule"] });

		await end(second);
		expect((await unscoped()).skills).toEqual(["first-reloaded"]);
	});

	it("keeps a rule list set outside the sessions when the session that held the lists ends", async () => {
		// A worker thread mirrors its host's rules with `setActiveRules` while a session there holds the lists.
		const session = await open("worker");
		setActiveRules([rule("mirrored")]);

		await end(session);

		expect(await unscoped()).toEqual({ skills: ["before"], rules: ["mirrored"] });
	});

	it("lets a starting session's own extension factory resolve its lists while another session holds them", async () => {
		await open("host");
		const seen: { rule?: string; skills?: string[] } = {};
		// An SDK extension factory runs before its session holds its agent id, and names no session.
		const factory: ExtensionFactory = async () => {
			seen.rule = await InternalUrlRouter.instance()
				.resolve("rule://starting-rule")
				.then(
					resource => String(resource.content),
					(error: Error) => error.message,
				);
			seen.skills = (await new SkillProtocolHandler().complete()).map(entry => entry.value);
		};

		await open("starting", { extensions: [factory] });

		expect(seen).toEqual({ rule: "# starting-rule", skills: ["starting-skill"] });
	});

	it("lets a session started inside another session's factory read its own lists once it holds them", async () => {
		await open("host");
		let seenByInnerPrompt: Promise<Completions> | undefined;
		const factory: ExtensionFactory = async () => {
			await open("inner", {
				// The initial build runs after the inner session holds its lists.
				systemPrompt: defaultPrompt => {
					seenByInnerPrompt ??= unscoped();
					return defaultPrompt;
				},
			});
		};

		await open("outer", { extensions: [factory] });

		expect(await seenByInnerPrompt).toEqual({ skills: ["inner-skill"], rules: ["inner-rule"] });
	});

	it("does not keep a starting session's lists for work a file extension leaves running while the next loads", async () => {
		await open("host");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-ext-${Snowflake.next()}-`));
		tempDirs.push(dir);
		// The first extension leaves a lookup waiting; the second releases it and waits for it while it loads.
		const probe: { gate: PromiseWithResolvers<void>; unscoped: typeof unscoped; lookup?: Promise<Completions> } = {
			gate: Promise.withResolvers<void>(),
			unscoped,
		};
		const first = path.join(dir, "first.js");
		const second = path.join(dir, "second.js");
		fs.writeFileSync(
			first,
			"export default function () { const p = globalThis.__snapshotsProbe; p.lookup = p.gate.promise.then(p.unscoped); }\n",
		);
		fs.writeFileSync(
			second,
			"export default async function () { const p = globalThis.__snapshotsProbe; p.gate.resolve(); await p.lookup; }\n",
		);
		Object.assign(globalThis, { __snapshotsProbe: probe });
		try {
			await open("starting", { additionalExtensionPaths: [first, second] });

			expect(await probe.lookup).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
		} finally {
			Reflect.deleteProperty(globalThis, "__snapshotsProbe");
		}
	});

	it("does not keep a starting session's lists for a callback a synchronous factory queues", async () => {
		await open("host");
		let lookup: Promise<Completions> | undefined;
		const factory: ExtensionFactory = () => {
			lookup = Promise.resolve().then(unscoped);
		};

		await open("starting", { extensions: [factory] });

		expect(await lookup).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("does not keep a starting session's lists for a callback an asynchronous factory queues as it returns", async () => {
		await open("host");
		let lookup: Promise<Completions> | undefined;
		// The factory's promise is already fulfilled when the callback runs, before its cleanup does.
		const factory: ExtensionFactory = async () => {
			lookup = Promise.resolve().then(unscoped);
		};

		await open("starting", { extensions: [factory] });

		expect(await lookup).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("keeps a starting session's lists for a factory from another realm until its promise settles", async () => {
		await open("host");
		const probe: { unscoped: typeof unscoped; seen?: Completions } = { unscoped };
		// `node:vm` gives the factory, and the promise it returns, another realm's `Promise`.
		const makeFactory = vm.runInNewContext(
			"(probe) => async () => { await null; probe.seen = await probe.unscoped(); }",
		) as (target: typeof probe) => ExtensionFactory;

		await open("starting", { extensions: [makeFactory(probe)] });

		expect(probe.seen).toEqual({ skills: ["starting-skill"], rules: ["starting-rule"] });
	});

	type Then = (resolve: (value: undefined) => void) => void;

	/** A `then` that resolves `rule://starting-rule` into `seen.rule`, settles, and queues a lookup after settling. */
	function resolvingThen(seen: { rule?: string; afterSettling?: Promise<Completions> }): Then {
		return resolve => {
			void InternalUrlRouter.instance()
				.resolve("rule://starting-rule")
				.then(
					resource => String(resource.content),
					(error: Error) => error.message,
				)
				.then(text => {
					seen.rule = text;
					resolve(undefined);
					seen.afterSettling = Promise.resolve().then(unscoped);
				});
		};
	}

	// A JavaScript factory may return any promise-like object; the loader awaits it, reading `then` once.
	it.each([
		{ shape: "an object with a `then` method", make: (then: Then) => ({ then }) },
		{
			shape: "a Proxy that supplies `then` only through its `get` trap",
			make: (then: Then) => new Proxy({}, { get: (_target, key) => (key === "then" ? then : undefined) }),
		},
		{
			shape: "an object whose `then` getter supplies a callable on its first read only",
			make: (then: Then) => {
				let reads = 0;
				return {
					get then() {
						reads += 1;
						return reads === 1 ? then : undefined;
					},
				};
			},
		},
	])("keeps a starting session's lists for a factory that returns $shape until it settles", async ({ make }) => {
		await open("host");
		const seen: { rule?: string; afterSettling?: Promise<Completions> } = {};
		const factory = (() => make(resolvingThen(seen))) as unknown as ExtensionFactory;

		await open("starting", { extensions: [factory] });

		expect(seen.rule).toBe("# starting-rule");
		expect(await seen.afterSettling).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("leaves no starting session's lists active when a factory's `then` getter throws", async () => {
		await open("host");
		const later = Promise.withResolvers<void>();
		let lookup: Promise<Completions> | undefined;
		const factory = (() => {
			lookup = later.promise.then(unscoped);
			return {
				get then(): never {
					throw new Error("then refused");
				},
			};
		}) as unknown as ExtensionFactory;

		await open("starting", { extensions: [factory] }).catch(() => undefined);
		later.resolve();

		expect(await lookup).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	/** What resolving `rule://<name>` without a context gives: the rule's content, or the error message. */
	const resolveRule = (name: string): Promise<string> =>
		InternalUrlRouter.instance()
			.resolve(`rule://${name}`)
			.then(
				resource => String(resource.content),
				(error: Error) => error.message,
			);

	it("loads a factory whose native promise has a throwing `finally` getter, as `await` does", async () => {
		await open("host");
		let rule: string | undefined;
		const factory: ExtensionFactory = () => {
			const loading = (async () => {
				rule = await resolveRule("starting-rule");
			})();
			Object.defineProperty(loading, "finally", {
				get() {
					throw new Error("finally refused");
				},
			});
			return loading;
		};

		await open("starting", { extensions: [factory] });

		expect(rule).toBe("# starting-rule");
	});

	it("reads `then` once on the value a factory's promise-like return settles with, as `await` does", async () => {
		await open("host");
		let reads = 0;
		const settledWith = {
			get then() {
				reads += 1;
				return undefined;
			},
		};
		const factory = (() => ({
			then(resolve: (value: unknown) => void) {
				resolve(settledWith);
			},
		})) as unknown as ExtensionFactory;

		await open("starting", { extensions: [factory] });

		expect(reads).toBe(1);
	});

	it("lets a session that an outer factory starts and disposes run its shutdown hooks on its own lists", async () => {
		await open("host");
		let seenByInnerShutdown: string | undefined;
		let seenByOuterAfter: string | undefined;
		const factory: ExtensionFactory = async () => {
			const inner = await open("inner", {
				extensions: [
					api => {
						api.on("session_shutdown", async () => {
							seenByInnerShutdown = await resolveRule("inner-rule");
						});
					},
				],
			});
			await end(inner);
			seenByOuterAfter = await resolveRule("outer-rule");
		};

		await open("outer", { extensions: [factory] });

		expect(seenByInnerShutdown).toBe("# inner-rule");
		expect(seenByOuterAfter).toBe("# outer-rule");
	});

	it("does not show an outer factory's lists to the options of a session it starts", async () => {
		await open("host");
		let seenByRoots: Promise<Completions> | undefined;
		const factory: ExtensionFactory = async () => {
			await open("inner", {
				extensionRoots: () => {
					seenByRoots ??= unscoped();
					return { explicit: [], mode: "explicit-only", configured: [], configuredLevel: "user" };
				},
			});
		};

		await open("outer", { extensions: [factory] });

		expect(await seenByRoots).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("does not show a starting session's lists to a custom tool read after its factory returns", async () => {
		await open("host");
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-snapshots-tool-${Snowflake.next()}-`));
		tempDirs.push(dir);
		const probe: { unscoped: typeof unscoped; lookup?: Promise<Completions> } = { unscoped };
		const tool = path.join(dir, "probe-tool.js");
		// The loader reads `description` to validate the tool, after the factory has returned.
		fs.writeFileSync(
			tool,
			[
				"export default function () {",
				"\tconst p = globalThis.__snapshotsProbe;",
				"\treturn {",
				'\t\tname: "snapshots_probe",',
				'\t\tget description() { p.lookup ??= p.unscoped(); return "probe"; },',
				'\t\tparameters: { type: "object", properties: {} },',
				"\t\texecute: async () => ({ content: [] }),",
				"\t};",
				"}",
				"",
			].join("\n"),
		);
		Object.assign(globalThis, { __snapshotsProbe: probe });
		try {
			await open("starting", { preloadedCustomToolPaths: [{ path: tool }] });

			expect(await probe.lookup).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
		} finally {
			Reflect.deleteProperty(globalThis, "__snapshotsProbe");
		}
	});

	it("gives a subagent's factories its parent's lists, also when it has a depth and no task prefix", async () => {
		await open("host");
		let seen: Promise<Completions> | undefined;
		const factory: ExtensionFactory = () => {
			seen = unscoped();
		};

		await open("child", { taskDepth: 1, extensions: [factory] });

		expect(await seen).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("hands the lists back when a session started inside another session's factory fails", async () => {
		await open("host");
		const refuse = () => {
			throw new Error("inner prompt refused");
		};
		const factory: ExtensionFactory = async () => {
			await open("inner", { systemPrompt: refuse });
		};

		await expect(open("outer", { extensions: [factory] })).rejects.toThrow("inner prompt refused");

		expect(await unscoped()).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("does not keep a starting session's lists for work its factory leaves running", async () => {
		await open("host");
		const later = Promise.withResolvers<void>();
		let lookup: Promise<Completions> | undefined;
		const factory: ExtensionFactory = () => {
			lookup = later.promise.then(unscoped);
		};
		const refuse = () => {
			throw new Error("prompt refused");
		};

		await expect(open("failed", { extensions: [factory], systemPrompt: refuse })).rejects.toThrow("prompt refused");
		later.resolve();

		expect(await lookup).toEqual({ skills: ["host-skill"], rules: ["host-rule"] });
	});

	it("keeps the host's lists while a helper session that binds no process state runs", async () => {
		await open("host");
		const fromHost = { skills: ["host-skill"], rules: ["host-rule"] };
		// The agents hub's agent generator brings an empty skill list; a `/security` scan discovers its own.
		const generator = await open("generator", { bindProcessState: false, skills: [] });
		const scan = await open("scan", { bindProcessState: false, skills: undefined });
		expect(await unscoped()).toEqual(fromHost);

		await scan.proposeHeadRefresh();
		await scan.refreshSkills();
		expect(await unscoped()).toEqual(fromHost);

		await end(generator);
		await end(scan);
		expect(await unscoped()).toEqual(fromHost);
	});
});
