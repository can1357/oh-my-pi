import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resetActiveRulesForTests } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resetActiveSkillsForTests } from "@oh-my-pi/pi-coding-agent/extensibility/skills";
import {
	LocalProtocolHandler,
	type LocalProtocolOptions,
} from "@oh-my-pi/pi-coding-agent/internal-urls/local-protocol";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

/** The name each `local://` mapping and MCP manager below was made for. */
const names = new WeakMap<object, string>();

function named<T extends object>(name: string, value: T): T {
	names.set(value, name);
	return value;
}

function mapping(name: string): LocalProtocolOptions {
	return named(name, { getArtifactsDir: () => `/artifacts/${name}`, getSessionId: () => name });
}

function manager(name: string): MCPManager {
	return named(name, new MCPManager(os.tmpdir()));
}

/** Whose `local://` mapping (a TUI link) and MCP manager (`mcp://`) a caller that names no session reaches. */
interface Reached {
	local: string | undefined;
	mcp: string | undefined;
}

function unscoped(): Reached {
	const local = LocalProtocolHandler.resolveOptions();
	const mcp = MCPManager.instance();
	return { local: local && names.get(local), mcp: mcp && names.get(mcp) };
}

describe("local:// override and MCP manager a top-level session installs", () => {
	const tempDirs: string[] = [];
	const live: AgentSession[] = [];
	const before = { local: "before", mcp: "before" };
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
		LocalProtocolHandler.setOverride(mapping("before"));
		MCPManager.setInstance(manager("before"));
	});

	afterEach(async () => {
		try {
			for (const session of live.splice(0)) await session.dispose();
			await AgentLifecycleManager.global().dispose();
		} finally {
			AgentLifecycleManager.resetGlobalForTests();
			AgentRegistry.resetGlobalForTests();
			vi.restoreAllMocks();
			LocalProtocolHandler.resetOverrideForTests();
			MCPManager.resetForTests();
			// The sessions also publish their skill and rule lists; leave none behind for later files.
			resetActiveSkillsForTests();
			resetActiveRulesForTests();
			for (const tempDir of tempDirs.splice(0)) removeSyncWithRetries(tempDir);
		}
	});

	/** Starts top-level session `name` with a `local://` mapping and an MCP manager of its own, unless `options` replaces them. */
	async function open(
		name: string,
		options: Partial<CreateAgentSessionOptions> | ((cwd: string) => Partial<CreateAgentSessionOptions>) = {},
	): Promise<AgentSession> {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-mcp-handback-${Snowflake.next()}-`));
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
			toolNames: [],
			agentId: name,
			agentDisplayName: name,
			enableMCP: true,
			localProtocolOptions: mapping(name),
			mcpManager: manager(name),
			...(typeof options === "function" ? options(cwd) : options),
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
			failure: "cannot restore its saved model",
			error: "Could not restore model missing-provider/missing-model",
			options: (cwd: string): Partial<CreateAgentSessionOptions> => {
				const sessionManager = SessionManager.inMemory(cwd);
				sessionManager.appendModelChange("missing-provider/missing-model");
				return { sessionManager, hasUI: false };
			},
		},
		{
			failure: "is refused its agent id",
			error: "already owned by another session generation",
			// The registration refuses the id that an inline extension takes during startup, after both installs and
			// before the session exists.
			options: (): Partial<CreateAgentSessionOptions> => {
				const agentRegistry = new AgentRegistry();
				const takeId = () => {
					agentRegistry.register({ id: "late", displayName: "late", kind: "main", session: null, status: "idle" });
				};
				return { agentRegistry, expectedAgentRef: null, extensions: [takeId] };
			},
		},
		{
			failure: "is replaced after taking its agent id",
			error: 'Agent "late" was replaced during session initialization.',
			// The session exists by then, so its teardown runs before the startup-failure cleanup hands the values back.
			options: (): Partial<CreateAgentSessionOptions> => {
				const agentRegistry = new AgentRegistry();
				spyOn(agentRegistry, "attachSession").mockReturnValue(false);
				return { agentRegistry };
			},
		},
	])(
		"keeps the live session's local:// override and MCP manager when a later startup $failure",
		async ({ error, options }) => {
			const host = await open("host");

			await expect(open("late", options)).rejects.toThrow(error);
			expect(unscoped()).toEqual({ local: "host", mcp: "host" });

			// The failed startup's hand-back was an exact undo, so the host still hands its own install back.
			await end(host);
			expect(unscoped()).toEqual(before);
		},
	);

	it("hands back the MCP manager a failed startup discovered before its cleanup disconnects it", async () => {
		// Discovery also reads user-level MCP config through the process agent dir and os.homedir(): point both at an
		// empty home, so the startup creates its own manager and connects no server.
		const home = fs.mkdtempSync(path.join(os.tmpdir(), `pi-sdk-local-mcp-handback-home-${Snowflake.next()}-`));
		tempDirs.push(home);
		fs.mkdirSync(path.join(home, ".omp", "agent"), { recursive: true });
		const restoreDirs = __saveDirsForTests();
		try {
			setAgentDir(path.join(home, ".omp", "agent"));
			spyOn(os, "homedir").mockReturnValue(home);
			const disconnects: Reached[] = [];
			const disconnectAll = MCPManager.prototype.disconnectAll;
			spyOn(MCPManager.prototype, "disconnectAll").mockImplementation(function (this: MCPManager) {
				// The manager discovery created is the only one this suite did not name.
				if (!names.has(this)) disconnects.push(unscoped());
				return disconnectAll.call(this);
			});
			await open("host");

			await expect(
				open("late", cwd => {
					const sessionManager = SessionManager.inMemory(cwd);
					sessionManager.appendModelChange("missing-provider/missing-model");
					return { sessionManager, hasUI: false, mcpManager: undefined };
				}),
			).rejects.toThrow("Could not restore model missing-provider/missing-model");

			expect(disconnects).toEqual([{ local: "host", mcp: "host" }]);
		} finally {
			// Rebuilding the dirs resolver under the homedir spy would pin it to the deleted home.
			vi.restoreAllMocks();
			restoreDirs();
		}
	});

	it("puts back the local:// override and MCP manager installed before a session when it ends", async () => {
		const first = await open("first");
		const second = await open("second");
		expect(unscoped()).toEqual({ local: "second", mcp: "second" });

		await end(second);
		expect(unscoped()).toEqual({ local: "first", mcp: "first" });

		await end(first);
		expect(unscoped()).toEqual(before);
	});

	it("keeps a session's local:// override and MCP manager for a retried dispose after a disposer throws", async () => {
		await open("first");
		const seen: { hook?: Reached } = {};
		const second = await open("second", {
			extensions: [
				api => {
					api.on("session_shutdown", () => {
						seen.hook = unscoped();
					});
				},
			],
		});
		second.addDisposer(() => {
			throw new Error("disposer failed");
		});
		live.splice(live.indexOf(second), 1);

		// The disposer throws before the teardown starts, so the session's shutdown hooks have not run yet.
		await expect(second.dispose()).rejects.toThrow("disposer failed");
		await second.dispose();

		expect(seen.hook).toEqual({ local: "second", mcp: "second" });
		expect(unscoped()).toEqual({ local: "first", mcp: "first" });
	});

	it.each([
		{
			replaced: "local:// override",
			install: () => LocalProtocolHandler.setOverride(mapping("other")),
			expected: { local: "other", mcp: "before" },
		},
		{
			replaced: "MCP manager",
			install: () => MCPManager.setInstance(manager("other")),
			expected: { local: "before", mcp: "other" },
		},
	])(
		"puts back only what is still its own when a session ends after the host replaced its $replaced",
		async ({ install, expected }) => {
			const session = await open("only");
			install();

			await end(session);

			expect(unscoped()).toEqual(expected);
		},
	);

	it("keeps the MCP manager a deferred load installs while a session runs when the session ends", async () => {
		MCPManager.setInstance(undefined);
		const loaded = Promise.withResolvers<MCPManager>();
		MCPManager.setDeferredInstance(() => loaded.promise);
		// The load starts with no manager installed, and finishes after the session installed its own.
		const loading = MCPManager.load();
		const session = await open("only");
		loaded.resolve(manager("loaded"));
		await loading;

		await end(session);

		expect(unscoped().mcp).toBe("loaded");
	});

	it("leaves a newer session's local:// override and MCP manager when an older session that shares them ends", async () => {
		const shared = { localProtocolOptions: mapping("shared"), mcpManager: manager("shared") };
		const first = await open("first", shared);
		await open("second", shared);

		await end(first);

		expect(unscoped()).toEqual({ local: "shared", mcp: "shared" });
	});

	it("lets a session's shutdown hooks read its own local:// mapping, and hands its MCP manager back before disconnecting it", async () => {
		const seen: { hook?: Reached; disconnect?: Reached } = {};
		const disconnectAll = MCPManager.prototype.disconnectAll;
		spyOn(MCPManager.prototype, "disconnectAll").mockImplementation(function (this: MCPManager) {
			if (names.get(this) === "own") seen.disconnect = unscoped();
			return disconnectAll.call(this);
		});
		const session = await open("own", {
			// The session creates the manager it owns; deferred interactive startup leaves it unconnected.
			mcpManager: undefined,
			hasUI: true,
			deferInteractiveStartupWork: true,
			extensions: [
				api => {
					api.on("session_shutdown", () => {
						seen.hook = unscoped();
					});
				},
			],
		});
		const owned = MCPManager.instance();
		if (owned) named("own", owned);

		await end(session);

		expect(seen).toEqual({ hook: { local: "own", mcp: "own" }, disconnect: { local: "own", mcp: "before" } });
		expect(unscoped()).toEqual(before);
	});

	// A hand-back is only an exact undo, as it is for the skill and rule lists, which a session does publish again: it
	// never overwrites an install another session made later. No session installs these two values twice today; this
	// row has a session's installer install them again over a newer session's.
	it("keeps the values an older session installed again over a live newer session when it ends", async () => {
		const own = { localProtocolOptions: mapping("a"), mcpManager: manager("a") };
		const a = await open("a", own);
		const installers = { local: LocalProtocolHandler.getOverrideInstaller(), mcp: MCPManager.getInstanceInstaller() };
		await open("b");
		LocalProtocolHandler.setOverride(own.localProtocolOptions, installers.local);
		MCPManager.setInstance(own.mcpManager, installers.mcp);
		expect(unscoped()).toEqual({ local: "a", mcp: "a" });

		await end(a);

		// B is still live; A's hand-back must not bring back the values from before A.
		expect(unscoped()).toEqual({ local: "a", mcp: "a" });
	});
});
