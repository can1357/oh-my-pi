import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { extractProfileFlags } from "@oh-my-pi/pi-coding-agent/cli/profile-bootstrap";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { ConfiguredThinkingLevel } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { classifyMultiplexer, type MultiplexerId } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { Settings } from "../../../src/config/settings";
import {
	createTerminalLauncher,
	type TerminalLaunchMultiplexer,
	type TerminalLaunchPlacement,
	type TerminalLaunchRequest,
	type TerminalLaunchResult,
	terminalLaunchCapabilities,
} from "../../../src/subprocess/terminal-launch";
import { initTheme } from "../../../src/ui/theme/service";
import { type FakeAnswer, type FakeDaemon, startFakeDaemon } from "../../tools/tern-fake-daemon";

let tempDirectory: string;
let sourceSessionFile: string;

beforeEach(async () => {
	tempDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-fork-command-"));
	sourceSessionFile = path.join(tempDirectory, "current-session.jsonl");
	await Bun.write(sourceSessionFile, '{"type":"session"}\n');
});

afterEach(async () => {
	await fs.rm(tempDirectory, { recursive: true, force: true });
});

interface ContextOptions {
	streaming?: boolean;
	confirmed?: boolean;
	persisted?: boolean;
	/** A persisted session whose file the first reply has not created yet. */
	unwritten?: boolean;
	environment?: () => NodeJS.ProcessEnv;
	classifyMultiplexer?: (env: NodeJS.ProcessEnv) => MultiplexerId | null;
	activeProfile?: string | null;
	activeModel?: { provider: string; id: string };
	agentDir?: string;
	configFiles?: readonly string[];
	settings?: Pick<Settings, "getAgentDir" | "getConfigFiles">;
	cwd?: string;
	thinkingLevel?: ConfiguredThinkingLevel;
	argv?: string[];
	promptCacheKey?: string;
	launchWarning?: string;
}

function createContext(options: ContextOptions = {}) {
	const sessionFile = options.persisted === false ? undefined : sourceSessionFile;
	let onDisk = sessionFile !== undefined && !options.unwritten;
	const flush = vi.fn(async () => undefined);
	const session = {
		isStreaming: options.streaming ?? false,
		fork: vi.fn(async () => true),
		abort: vi.fn(async () => undefined),
		flushToDisk: flush,
		sessionFile,
		sessionId: "parent-session-id",
		agent: { promptCacheKey: options.promptCacheKey },
		model: options.activeModel ?? { provider: "provider", id: "model" },
		configuredThinkingLevel: () => options.thinkingLevel,
	};
	const launchTerminal = vi.fn(async (request: TerminalLaunchRequest): Promise<TerminalLaunchResult> => ({
		multiplexer: request.multiplexer,
		placement: request.placement,
		...(options.launchWarning ? { warning: options.launchWarning } : {}),
	}));
	const showError = vi.fn();
	const showHookConfirm = vi.fn(async () => options.confirmed ?? false);
	const ctx = {
		session,
		sessionManager: {
			getHeader: vi.fn(() => undefined),
			getCwd: vi.fn(() => options.cwd ?? "/workspace/project"),
			getSessionFile: vi.fn(() => sessionFile),
			getSessionId: vi.fn(() => "parent-session-id"),
			isSessionOnDisk: vi.fn(() => onDisk),
			ensureOnDisk: vi.fn(async () => {
				onDisk = sessionFile !== undefined;
			}),
		},
		settings: options.settings ?? {
			getAgentDir: () => options.agentDir ?? "/user/agent",
			getConfigFiles: () => options.configFiles ?? [],
		},
		clearWorking: vi.fn(() => false),
		statusLine: { refresh: vi.fn() },
		present: vi.fn(),
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		showError,
		showHookConfirm,
	} as unknown as InteractiveModeContext;
	const controller = new CommandController(ctx, {
		classifyMultiplexer: options.classifyMultiplexer ?? classifyMultiplexer,
		environment: options.environment ?? (() => ({ TMUX: "server,1,0", TMUX_PANE: "%1" })),
		launchTerminal,
		resolveCliEntryCmd: () => ["omp-entry"],
		getActiveProfile: () =>
			options.activeProfile === null ? undefined : (options.activeProfile ?? "active-profile"),
		argv: () => options.argv ?? ["--model", "provider/model", "prompt text"],
	});
	/** The launched command split at the CLI entry into env args and app args. */
	const launched = () => {
		const command = launchTerminal.mock.calls[0]?.[0].command ?? [];
		const entry = command.indexOf("omp-entry");
		return { command, env: command.slice(0, entry), app: command.slice(entry + 1) };
	};
	/** Neither flushed nor launched. */
	const expectNothingLaunched = () => {
		expect(flush).not.toHaveBeenCalled();
		expect(launchTerminal).not.toHaveBeenCalled();
	};
	return {
		controller,
		ctx,
		session,
		flush,
		launchTerminal,
		showError,
		showHookConfirm,
		launched,
		expectNothingLaunched,
	};
}

/** `flag`'s single value in `args`. */
function flagValue(args: readonly string[], flag: string): string | undefined {
	expect(args.filter(arg => arg === flag)).toHaveLength(1);
	return args[args.indexOf(flag) + 1];
}

function findPosixShellPlacement(): { multiplexer: TerminalLaunchMultiplexer; placement: TerminalLaunchPlacement } {
	for (const multiplexer in terminalLaunchCapabilities) {
		const capabilities = terminalLaunchCapabilities[multiplexer as MultiplexerId];
		if (!capabilities.supported) continue;
		for (const placement of ["pane", "window"] as const) {
			const capability = (capabilities as Partial<Record<TerminalLaunchPlacement, object>>)[placement];
			if (capability && "shellGrammar" in capability && capability.shellGrammar === "posix") {
				return { multiplexer: multiplexer as TerminalLaunchMultiplexer, placement };
			}
		}
	}
	throw new Error("expected a launch placement that declares POSIX shell grammar");
}

const POSIX_SHELL_PLACEMENT = findPosixShellPlacement();

describe("/fork terminal placement", () => {
	it("preflights unavailable launch capabilities before busy or persistence checks", async () => {
		const unsupported = Object.entries(terminalLaunchCapabilities).find(
			([, capabilities]) => !capabilities.supported,
		)?.[0];
		if (!unsupported) throw new Error("expected an unsupported multiplexer");
		for (const multiplexer of [null, unsupported as MultiplexerId]) {
			const fixture = createContext({ classifyMultiplexer: () => multiplexer, streaming: true, persisted: false });
			await fixture.controller.handleForkCommand("pane");
			expect(fixture.ctx.showError).toHaveBeenCalledTimes(1);
			expect(fixture.ctx.showHookConfirm).not.toHaveBeenCalled();
			fixture.expectNothingLaunched();
		}
	});

	it.each([
		[
			"POSIX shell placement",
			{ classifyMultiplexer: () => POSIX_SHELL_PLACEMENT.multiplexer },
			POSIX_SHELL_PLACEMENT.placement,
		],
		["busy fork", { streaming: true }, "window"],
	] as const)("confirms a %s before flushing; declining leaves it unlaunched", async (_label, options, placement) => {
		const declined = createContext(options);
		await declined.controller.handleForkCommand(placement);
		expect(declined.showHookConfirm).toHaveBeenCalledTimes(1);
		declined.expectNothingLaunched();

		const accepted = createContext({ ...options, confirmed: true });
		await accepted.controller.handleForkCommand(placement);
		expect(accepted.showHookConfirm.mock.invocationCallOrder[0]).toBeLessThan(
			accepted.flush.mock.invocationCallOrder[0]!,
		);
		expect(accepted.flush.mock.invocationCallOrder[0]).toBeLessThan(
			accepted.launchTerminal.mock.invocationCallOrder[0]!,
		);
		// A busy parent keeps running untouched.
		expect(accepted.session.fork).not.toHaveBeenCalled();
		if ("classifyMultiplexer" in options) {
			expect(accepted.launchTerminal.mock.calls[0]?.[0]).toHaveProperty("shellGrammar", "posix");
		}
	});

	it("flushes and launches an absolute persisted source with the active profile", async () => {
		const { controller, launchTerminal, flush, ctx, session, launched } = createContext();
		await controller.handleForkCommand("pane");
		expect(ctx.showHookConfirm).not.toHaveBeenCalled();
		expect(flush.mock.invocationCallOrder[0]).toBeLessThan(launchTerminal.mock.invocationCallOrder[0]!);
		expect(launchTerminal.mock.calls[0]?.[0]).toMatchObject({ multiplexer: "tmux", placement: "pane" });
		const { env, app } = launched();
		expect(env[0]).toBe("env");
		for (const assignment of [
			"PI_CODING_AGENT_DIR=/user/agent",
			"OMP_PROFILE=active-profile",
			"PI_PROFILE=active-profile",
		]) {
			expect(env).toContain(assignment);
		}
		expect(app).toEqual([
			"--profile",
			"active-profile",
			"--model",
			"provider/model",
			"--prompt-cache-key",
			"parent-session-id",
			"--fork",
			path.resolve(sourceSessionFile),
		]);
		expect(ctx.showStatus).toHaveBeenCalledTimes(1);
		expect(session.fork).not.toHaveBeenCalled();
	});

	it("places a fork from a Herdr desktop terminal through the Herdr provider", async () => {
		const { controller, launchTerminal, ctx } = createContext({ environment: () => ({ HC_TERMINAL_ID: "t3" }) });
		await controller.handleForkCommand("window");
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(launchTerminal.mock.calls[0]?.[0]).toMatchObject({ multiplexer: "herdr", placement: "window" });
	});

	it("reports a launcher warning instead of claiming a visible placement", async () => {
		const { controller, ctx } = createContext({ launchWarning: "it started in the background." });
		await controller.handleForkCommand("pane");
		expect(ctx.showStatus).not.toHaveBeenCalled();
		expect(ctx.showWarning).toHaveBeenCalledTimes(1);
		expect(ctx.showError).not.toHaveBeenCalled();
	});

	it("drops a startup --goal and pins the parent's prompt-cache key over a startup one", async () => {
		const { controller, launched } = createContext({
			promptCacheKey: "pinned-parent-key",
			argv: ["--goal", "ship the release", "--prompt-cache-key", "startup-key", "--no-tools"],
		});
		await controller.handleForkCommand("pane");
		const { app } = launched();
		expect(app).toContain("--no-tools");
		for (const dropped of ["--goal", "ship the release", "startup-key"]) expect(app).not.toContain(dropped);
		expect(flagValue(app, "--prompt-cache-key")).toBe("pinned-parent-key");
	});

	it("drops the launcher's --resume-prefix, whose wrapper the fork child does not run under", async () => {
		const { controller, launched } = createContext({
			argv: ["--resume-prefix", '["tern-kata","agent","--"]', "--no-tools"],
		});
		await controller.handleForkCommand("pane");
		const { app } = launched();
		expect(app).toContain("--no-tools");
		for (const dropped of ["--resume-prefix", '["tern-kata","agent","--"]']) expect(app).not.toContain(dropped);
	});

	it("unsets scope variables the parent lacks instead of exporting them empty", async () => {
		const sessionsDir = path.join(tempDirectory, "env sessions");
		const { controller, launched } = createContext({
			activeProfile: null,
			environment: () =>
				({ TMUX: "server,1,0", TMUX_PANE: "%1", PI_CODING_AGENT_SESSION_DIR: sessionsDir }) as NodeJS.ProcessEnv,
		});
		await controller.handleForkCommand("pane");
		const { env } = launched();
		for (const name of ["XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "OMP_PROFILE", "PI_PROFILE"]) {
			expect(env[env.indexOf(name) - 1]).toBe("-u");
			expect(env.some(arg => arg.startsWith(`${name}=`))).toBe(false);
		}
		expect(env).toContain(`PI_CODING_AGENT_SESSION_DIR=${sessionsDir}`);
		// `env` rejects `-u` after the first assignment.
		expect(env.lastIndexOf("-u")).toBeLessThan(env.findIndex(arg => arg.includes("=")));
	});

	it("replaces stale profile and session-source arguments with current values", async () => {
		const { ctx, launchTerminal, launched } = createContext();
		const controller = new CommandController(ctx, {
			environment: () => ({ ZELLIJ: "session" }),
			launchTerminal,
			resolveCliEntryCmd: () => ["omp-entry"],
			getActiveProfile: () => "active-profile",
			argv: () => ["--profile", "launch-profile", "--fork", "stale-source", "prompt"],
		});
		await controller.handleForkCommand("window");
		expect(launchTerminal.mock.calls[0]?.[0]).toMatchObject({ multiplexer: "zellij", placement: "window" });
		const { command } = launched();
		expect(flagValue(command, "--profile")).toBe("active-profile");
		expect(command).not.toContain("launch-profile");
		expect(command.slice(-2)).toEqual(["--fork", path.resolve(sourceSessionFile)]);
	});

	it("uses the active model and effective config environment instead of startup values", async () => {
		const dirs = Object.fromEntries(
			["custom agent", "xdg data", "xdg state", "xdg cache", "config files.yml"].map(name => [
				name,
				path.join(tempDirectory, name),
			]),
		);
		const configFiles = dirs["config files.yml"]!;
		const { controller, launched } = createContext({
			activeProfile: null,
			agentDir: dirs["custom agent"],
			configFiles: [configFiles],
			activeModel: { provider: "current-provider", id: "model-b" },
			environment: () =>
				({
					TMUX: "server,1,0",
					TMUX_PANE: "%1",
					OMP_PROFILE: "stale-server-profile",
					PI_PROFILE: "stale-server-profile",
					PI_CODING_AGENT_DIR: "/stale/server/agent",
					PI_CONFIG_FILES: configFiles,
					XDG_DATA_HOME: dirs["xdg data"],
					XDG_STATE_HOME: dirs["xdg state"],
					XDG_CACHE_HOME: dirs["xdg cache"],
				}) as NodeJS.ProcessEnv,
			argv: [
				"--provider",
				"old-provider",
				"--model",
				"old-provider/model-a",
				"--profile",
				"old-profile",
				"--fork",
				"stale-session",
				"prompt",
			],
		});
		await controller.handleForkCommand("pane");

		const { command, app } = launched();
		for (const assignment of [
			`PI_CODING_AGENT_DIR=${dirs["custom agent"]}`,
			`PI_CONFIG_FILES=${configFiles}`,
			`XDG_DATA_HOME=${dirs["xdg data"]}`,
			`XDG_STATE_HOME=${dirs["xdg state"]}`,
			`XDG_CACHE_HOME=${dirs["xdg cache"]}`,
		]) {
			expect(command).toContain(assignment);
		}
		for (const stale of [
			"/stale/server/agent",
			"stale-server-profile",
			"old-profile",
			"old-provider",
			"old-provider/model-a",
		]) {
			expect(command).not.toContain(stale);
		}
		expect(flagValue(app, "--model")).toBe("current-provider/model-b");
		expect(command.slice(-2)).toEqual(["--fork", path.resolve(sourceSessionFile)]);
	});

	it("launches after a cwd move with the original overlay and configured thinking selector", async () => {
		const oldCwd = path.join(tempDirectory, "old project");
		const newCwd = path.join(tempDirectory, "new project");
		const agentDir = path.join(tempDirectory, "agent");
		const overlayPath = path.join(oldCwd, "overlay.yml");
		for (const dir of [oldCwd, newCwd, agentDir]) await fs.mkdir(dir, { recursive: true });
		await Bun.write(overlayPath, "defaultThinkingLevel: high\n");
		const settings = await Settings.loadReadOnly({ cwd: oldCwd, agentDir, configFiles: ["./overlay.yml"] });
		await settings.reloadForCwd(newCwd);

		const staleConfigPath = path.join(tempDirectory, "stale server overlay.yml");
		const secret = "environment-secret-not-forwarded";
		const { controller, launchTerminal, launched } = createContext({
			settings,
			cwd: newCwd,
			activeProfile: null,
			thinkingLevel: "auto",
			environment: () =>
				({
					TMUX: "server,1,0",
					TMUX_PANE: "%1",
					PI_CONFIG_FILES: staleConfigPath,
					OPENAI_API_KEY: secret,
				}) as NodeJS.ProcessEnv,
			argv: ["--cwd", oldCwd, "--config", "./stale-startup-overlay.yml", "--thinking", "low", "prompt"],
		});
		await controller.handleForkCommand("pane");

		expect(launchTerminal.mock.calls[0]?.[0].cwd).toBe(newCwd);
		const { command, app } = launched();
		const configFilesEnv = command.find(arg => arg.startsWith("PI_CONFIG_FILES="));
		expect(configFilesEnv?.slice("PI_CONFIG_FILES=".length).split(path.delimiter)).toContain(overlayPath);
		expect(configFilesEnv).not.toContain(staleConfigPath);
		expect(command.join("\0")).not.toContain(secret);
		for (const stale of ["--cwd", oldCwd, "--config", "./stale-startup-overlay.yml", "low"])
			expect(app).not.toContain(stale);
		expect(flagValue(app, "--thinking")).toBe("auto");
	});

	it("refuses to expose a startup API key, even after a boolean --plan, which a fork otherwise preserves", async () => {
		const secret = "do-not-include-this-key";
		for (const argv of [
			["--model", "provider/model", "--api-key", secret, "prompt"],
			["--plan", "--api-key", secret, "prompt"],
		]) {
			const blocked = createContext({ argv });
			await blocked.controller.handleForkCommand("pane");
			const error = blocked.showError.mock.calls[0]?.[0];
			expect(error).toContain("--api-key");
			expect(error).not.toContain(secret);
			blocked.expectNothingLaunched();
		}

		const forked = createContext({ argv: ["--plan", "--model", "old-provider/model-a", "prompt"] });
		await forked.controller.handleForkCommand("pane");
		const extracted = extractProfileFlags(forked.launched().app);
		expect(extracted.profile).toBe("active-profile");
		const startupChild = parseArgs(extracted.argv);
		expect(startupChild.model).toBe("provider/model");
		expect(startupChild.messages).toEqual([]);
		const extChild = parseArgs(extracted.argv, new Map([["plan", { type: "boolean" }]]));
		expect(extChild.unknownFlags.get("plan")).toBe(true);
		expect(extChild.model).toBe("provider/model");
	});

	it("rejects placement forks without a persisted transcript", async () => {
		const { controller, ctx, expectNothingLaunched } = createContext({ persisted: false });
		await controller.handleForkCommand("window");
		expect(ctx.showError).toHaveBeenCalledTimes(1);
		expectNothingLaunched();
	});

	it("shows a multiplexer capability error from the real launcher", async () => {
		const { ctx } = createContext();
		const environment = () => ({ TMUX: "server,1,0" });
		const controller = new CommandController(ctx, {
			environment,
			launchTerminal: createTerminalLauncher({ environment }),
			resolveCliEntryCmd: () => ["omp-entry"],
			getActiveProfile: () => undefined,
			argv: () => [],
		});
		await controller.handleForkCommand("pane");
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("TMUX_PANE"));
	});
});

describe("/fork inside Tern", () => {
	let daemon: FakeDaemon | undefined;

	beforeAll(() => initTheme());
	afterEach(async () => {
		await daemon?.close();
		daemon = undefined;
	});

	/** A fake Tern answering forks with `answer`, and a context in its pane 5. */
	async function inTern(answer: FakeAnswer, options: ContextOptions = {}, extraEnv: NodeJS.ProcessEnv = {}) {
		daemon = await startFakeDaemon(() => ({ ok: {} }), { welcome: { ops: ["browser", "fork"] }, fork: () => answer });
		const environment = { TERN_PANE_SOCKET: daemon.socketPath, TERN_PANE: "5", ...extraEnv };
		return { tern: daemon, ...createContext({ ...options, environment: () => environment }) };
	}

	const declined: FakeAnswer = { error: { kind: "not_agent", message: "no session file" } };

	it("forks into a new pane while a turn is running, leaving the running session in place", async () => {
		const { tern, controller, ctx, session } = await inTern({ ok: { block: 9 } }, { streaming: true });
		await controller.handleForkCommand();
		expect(tern.forks).toEqual([{ id: 1, op: { block: 5 } }]);
		expect(session.flushToDisk).toHaveBeenCalledTimes(1);
		expect(session.fork).not.toHaveBeenCalled();
		expect(ctx.showWarning).not.toHaveBeenCalled();
		expect(ctx.present).toHaveBeenCalledTimes(1);
	});

	it("forks into a new pane during the first turn, before the first reply writes the session file", async () => {
		const { tern, controller, ctx, session } = await inTern(
			{ ok: { block: 9 } },
			{ streaming: true, unwritten: true },
		);
		await controller.handleForkCommand();
		expect(tern.forks).toEqual([{ id: 1, op: { block: 5 } }]);
		expect(ctx.sessionManager.isSessionOnDisk()).toBe(true);
		expect(session.abort).not.toHaveBeenCalled();
		expect(session.fork).not.toHaveBeenCalled();
	});

	it("aborts the running turn and forks in place when Tern declines the fork", async () => {
		const { tern, controller, ctx, session } = await inTern(declined, { streaming: true });
		await controller.handleForkCommand();
		expect(tern.forks).toHaveLength(1);
		expect(session.abort.mock.invocationCallOrder[0]).toBeLessThan(session.fork.mock.invocationCallOrder[0]!);
		expect(session.fork).toHaveBeenCalledTimes(1);
		expect(ctx.showWarning).not.toHaveBeenCalled();
	});

	it("opens /fork window as a Tern tab when no multiplexer is detected", async () => {
		const { tern, controller, ctx, session, launchTerminal } = await inTern({ ok: { block: 9, tab: 4 } });
		await controller.handleForkCommand("window");
		expect(tern.forks).toEqual([{ id: 1, op: { block: 5, tab: true } }]);
		expect(launchTerminal).not.toHaveBeenCalled();
		expect(session.fork).not.toHaveBeenCalled();
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(ctx.present).toHaveBeenCalledTimes(1);
	});

	it("reports Tern's refusal of /fork window instead of forking in place", async () => {
		const { controller, ctx, session, launchTerminal } = await inTern(declined);
		await controller.handleForkCommand("window");
		expect(ctx.showError).toHaveBeenCalledWith(expect.stringContaining("no session file"));
		expect(session.fork).not.toHaveBeenCalled();
		expect(launchTerminal).not.toHaveBeenCalled();
	});

	it("prefers a multiplexer running inside Tern for /fork window", async () => {
		const { tern, controller, launchTerminal } = await inTern(
			{ ok: { block: 9 } },
			{},
			{ TMUX: "server,1,0", TMUX_PANE: "%1" },
		);
		await controller.handleForkCommand("window");
		expect(launchTerminal).toHaveBeenCalledTimes(1);
		expect(tern.forks).toHaveLength(0);
	});
});

describe("/new terminal placement", () => {
	it("launches a fresh omp in a new pane without saving, forking or touching this session", async () => {
		const { controller, launchTerminal, flush, ctx, session, launched } = createContext();
		await controller.handleNewTerminalCommand("pane");
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(ctx.showHookConfirm).not.toHaveBeenCalled();
		expect(flush).not.toHaveBeenCalled();
		expect(session.fork).not.toHaveBeenCalled();
		expect(session.abort).not.toHaveBeenCalled();
		expect(launchTerminal.mock.calls[0]?.[0]).toMatchObject({ multiplexer: "tmux", placement: "pane" });
		const { app } = launched();
		expect(app).not.toContain("--fork");
		const optionValue = (flag: string) => app[app.indexOf(flag) + 1];
		expect(app).toHaveLength(6);
		expect(optionValue("--profile")).toBe("active-profile");
		expect(optionValue("--model")).toBe("provider/model");
		expect(optionValue("--session-id")).toMatch(/^[0-9a-f-]{36}$/);
		expect(ctx.showStatus).toHaveBeenCalledTimes(1);
	});

	it("asks before opening a new session while a response runs, and launches nothing when declined", async () => {
		const declined = createContext({ streaming: true });
		await declined.controller.handleNewTerminalCommand("window");
		expect(declined.showHookConfirm).toHaveBeenCalledWith(expect.any(String), expect.any(String), undefined, {
			kind: "user",
		});
		expect(declined.showHookConfirm).toHaveBeenCalledTimes(1);
		expect(declined.launchTerminal).not.toHaveBeenCalled();
		expect(declined.session.abort).not.toHaveBeenCalled();

		const accepted = createContext({ streaming: true, confirmed: true });
		await accepted.controller.handleNewTerminalCommand("window");
		expect(accepted.launchTerminal).toHaveBeenCalledTimes(1);
		expect(accepted.session.abort).not.toHaveBeenCalled();
		expect(accepted.session.fork).not.toHaveBeenCalled();
	});

	it("opens a fresh session in a window even when the current session is not persisted", async () => {
		const { controller, launchTerminal, ctx } = createContext({ persisted: false });
		await controller.handleNewTerminalCommand("window");
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(launchTerminal.mock.calls[0]?.[0]).toMatchObject({ placement: "window" });
	});

	it("drops session selectors from the relaunch argv so the child cannot resume an old session", async () => {
		const { controller, launched } = createContext({
			argv: ["--resume", "old-session", "--continue", "--model", "provider/model", "prompt text"],
		});
		await controller.handleNewTerminalCommand("pane");
		const { app } = launched();
		expect(app).not.toContain("--resume");
		expect(app).not.toContain("--continue");
		expect(app).not.toContain("old-session");
		expect(app).not.toContain("prompt text");
	});

	it("reports an unsupported multiplexer as a warning and launches nothing", async () => {
		const { controller, launchTerminal, ctx } = createContext({ classifyMultiplexer: () => null });
		await controller.handleNewTerminalCommand("pane");
		expect(ctx.showError).not.toHaveBeenCalled();
		expect(ctx.showWarning).toHaveBeenCalledTimes(1);
		expect(launchTerminal).not.toHaveBeenCalled();
	});

	it("drops the startup provider session id so the child mints its own, while /fork keeps it", async () => {
		const argv = ["--provider-session-id", "parent-provider-session", "--model", "provider/model", "prompt text"];
		const fresh = createContext({ argv });
		await fresh.controller.handleNewTerminalCommand("pane");
		expect(fresh.launched().app).not.toContain("parent-provider-session");
		expect(parseArgs(fresh.launched().app).providerSessionId).toBeUndefined();

		const forked = createContext({ argv });
		await forked.controller.handleForkCommand("pane");
		expect(parseArgs(forked.launched().app).providerSessionId).toBe("parent-provider-session");
	});

	it("starts the child under a fresh session id, never the startup one, so auto-resume cannot reopen an old transcript", async () => {
		const parentSessionId = "00000000-0000-7000-8000-000000000001";
		const { controller, launched } = createContext({
			argv: ["--session-id", parentSessionId, "--model", "provider/model", "prompt text"],
		});
		await controller.handleNewTerminalCommand("pane");
		const child = parseArgs(launched().app);
		expect(child.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(child.sessionId).not.toBe(parentSessionId);
		expect(child.resume).toBeUndefined();
		expect(launched().app).not.toContain(parentSessionId);
	});

	it("refuses --api-key and an unconfirmed POSIX destination for /fork and /new alike, launching nothing", async () => {
		const secret = "do-not-include-this-key";
		const commands = [
			{ run: (controller: CommandController) => controller.handleForkCommand("pane"), report: "showError" as const },
			{
				run: (controller: CommandController) => controller.handleNewTerminalCommand("pane"),
				report: "showWarning" as const,
			},
		];
		for (const { run, report } of commands) {
			const apiKey = createContext({ argv: ["--api-key", secret, "prompt"] });
			await run(apiKey.controller);
			const reporter = report === "showError" ? apiKey.ctx.showError : apiKey.ctx.showWarning;
			expect(reporter).toHaveBeenCalledWith(expect.stringContaining("--api-key"));
			expect(reporter).not.toHaveBeenCalledWith(expect.stringContaining(secret));
			apiKey.expectNothingLaunched();

			const posix = createContext({ classifyMultiplexer: () => "cmux" });
			await run(posix.controller);
			expect(posix.ctx.showHookConfirm).toHaveBeenCalledWith(
				expect.any(String),
				expect.any(String),
				undefined,
				{ kind: "user" },
			);
			posix.expectNothingLaunched();
		}
	});
});
