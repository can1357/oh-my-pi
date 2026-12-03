/**
 * CLI launch contract for `--session-id`: a missing or flag-looking value is a usage error,
 * `--mode acp` refuses the flag, `--goal` rejects an id that resolves to a stored session, and a
 * launch that another launch beats to a new id is refused as the id check refuses it.
 */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { CliUsageError } from "@oh-my-pi/pi-coding-agent/cli/usage-error";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { loadSessionFile, readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TERMINAL_OWNER_ENV } from "@oh-my-pi/pi-coding-agent/tools/browser/terminal-owner";
import { setInteractiveHost, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const racePreload = path.join(import.meta.dir, "fixtures", "session-id-race-preload.ts");
const STOP = "session constructed";

interface Constructed {
	sessionId: string;
	entries: number;
}

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` -> explicit-only) process-wide.
afterEach(() => clearOmpExtensionCliRoots());

/** The environment of a CLI launch with an isolated home. */
function cliEnv(home: string): Record<string, string | undefined> {
	return {
		...process.env,
		HOME: home,
		PI_CODING_AGENT_DIR: path.join(home, "agent"),
		XDG_CONFIG_HOME: path.join(home, "config"),
		XDG_DATA_HOME: path.join(home, "data"),
		XDG_STATE_HOME: path.join(home, "state"),
		XDG_CACHE_HOME: path.join(home, "cache"),
		PI_NO_TITLE: "1",
	};
}

interface CliLaunch {
	proc: Pick<Bun.Subprocess, "exitCode" | "kill">;
	/** Settles once a launch started with a {@link RaceRole} pauses; rejects when it exits first. */
	paused: Promise<void>;
	done: Promise<{ exitCode: number; stderr: string }>;
}

/** How `fixtures/session-id-race-preload.ts` pauses a launch at its claim; `signals` holds the go file. */
interface RaceRole {
	role: "loser" | "winner";
	sessionId: string;
	signals: string;
}

/** Starts the CLI with an isolated home and `sessionDir` as its session store and cwd. */
function startCli(args: string[], sessionDir: string, home: string, race?: RaceRole): CliLaunch {
	const preload = race ? ["--preload", racePreload] : [];
	const raceEnv = race
		? { OMP_RACE_ROLE: race.role, OMP_RACE_SESSION_ID: race.sessionId, OMP_RACE_SIGNALS: race.signals }
		: {};
	const proc = Bun.spawn(
		[process.execPath, ...preload, cliEntry, "--no-extensions", "--session-dir", sessionDir, ...args],
		{ cwd: sessionDir, env: { ...cliEnv(home), ...raceEnv }, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
	);
	// The preload prints `<role> paused` when it pauses. Stdout is read to its end, so the launch never blocks on it.
	const pausedLine = race && `${race.role} paused\n`;
	const seen = Promise.withResolvers<void>();
	const stdout = (async () => {
		let text = "";
		for await (const bytes of proc.stdout) {
			text += new TextDecoder().decode(bytes);
			if (pausedLine && text.includes(pausedLine)) seen.resolve();
		}
	})();
	const done = Promise.all([proc.exited, new Response(proc.stderr).text(), stdout]).then(([exitCode, stderr]) => ({
		exitCode,
		stderr,
	}));
	if (!race) return { proc, paused: Promise.resolve(), done };
	const exitedFirst = done.then(({ exitCode, stderr }) => {
		throw new Error(`launch exited ${exitCode} before it paused: ${stderr}`);
	});
	return { proc, paused: Promise.race([seen.promise, exitedFirst]), done };
}

/** Runs the CLI with an isolated home and `sessionDir` as its session store and cwd. */
function launchCli(args: string[], sessionDir: string, home: string): Promise<{ exitCode: number; stderr: string }> {
	return startCli(args, sessionDir, home).done;
}

/** The header ids of the session files in `sessionDir`, sorted. */
async function storedSessionIds(sessionDir: string): Promise<(string | undefined)[]> {
	const files = (await fs.promises.readdir(sessionDir)).filter(name => name.endsWith(".jsonl"));
	const ids = await Promise.all(files.map(file => readSessionHeaderId(path.join(sessionDir, file))));
	return ids.sort();
}

/** The text of each user message stored in `file`. */
async function userTexts(file: string): Promise<string[]> {
	const { entries } = await loadSessionFile(file);
	return entries.flatMap(entry => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const { content } = entry.message;
		if (typeof content === "string") return [content];
		return [content.map(part => (part.type === "text" ? part.text : "")).join("")];
	});
}

/** Local OpenAI-compatible model `fake/fake-model` for launches using `agentDir`. */
async function startModel(agentDir: string): Promise<{ requests: number; [Symbol.dispose](): void }> {
	const state = { requests: 0 };
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			if (url.pathname.endsWith("/models")) {
				return Response.json({ object: "list", data: [{ id: "fake-model", object: "model", owned_by: "fake" }] });
			}
			if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
			const body = (await request.json()) as { stream?: boolean };
			state.requests++;
			const base = { id: "chatcmpl-fake", created: 0, model: "fake-model" };
			const usage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
			if (body.stream !== true) {
				return Response.json({
					...base,
					object: "chat.completion",
					choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
					usage,
				});
			}
			const chunk = { ...base, object: "chat.completion.chunk" };
			const events = [
				{ ...chunk, choices: [{ index: 0, delta: { role: "assistant", content: "pong" }, finish_reason: null }] },
				{ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
				{ ...chunk, choices: [], usage },
			].map(event => `data: ${JSON.stringify(event)}\n\n`);
			return new Response(`${events.join("")}data: [DONE]\n\n`, {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	await Bun.write(
		path.join(agentDir, "models.yml"),
		[
			"providers:",
			"  fake:",
			`    baseUrl: http://127.0.0.1:${server.port}/v1`,
			"    auth: none",
			"    api: openai-completions",
			"    models:",
			"      - id: fake-model",
			"        name: Fake Model",
			"        reasoning: false",
			"",
		].join("\n"),
	);
	return {
		get requests() {
			return state.requests;
		},
		[Symbol.dispose]: () => server.stop(true),
	};
}

/** Stores a one-turn session under `sessionId`, releases its lease, and returns its file. */
async function storeSession(cwd: string, sessionDir: string, sessionId: string): Promise<string> {
	const manager = SessionManager.create(cwd, sessionDir, undefined, { sessionId });
	manager.appendMessage({ role: "user", content: "an earlier conversation", timestamp: Date.now() });
	await manager.rewriteEntries();
	await manager.close();
	return manager.getSessionFile()!;
}

interface RaceEnd {
	exitCode: number;
	stderr: string;
	modelRequests: number;
}

/**
 * Two launches of `-p hello` with the same new `--session-id`. The loser passes the id check first and pauses before
 * its claim; the winner then starts, finds the id unused, claims it, and pauses before writing; then the loser goes on
 * to its claim. Each launch has its own home and model. Returns how each ended and the ids of the session files left in
 * `sessionDir`.
 */
async function raceForSessionId(
	sessionDir: string,
	sessionId: string,
	loserArgs: string[],
): Promise<{ loser: RaceEnd; winner: RaceEnd; storedSessionIds: (string | undefined)[] }> {
	using loserHome = TempDir.createSync("@omp-session-id-race-loser-");
	using winnerHome = TempDir.createSync("@omp-session-id-race-winner-");
	using signals = TempDir.createSync("@omp-session-id-race-signals-");
	using loserModel = await startModel(loserHome.join("agent"));
	using winnerModel = await startModel(winnerHome.join("agent"));
	const prompt = ["--model", "fake/fake-model", "-p", "hello", "--session-id", sessionId];
	const loser = startCli([...loserArgs, ...prompt], sessionDir, loserHome.path(), {
		role: "loser",
		sessionId,
		signals: signals.path(),
	});
	let winner: CliLaunch | undefined;
	try {
		await loser.paused;
		winner = startCli(prompt, sessionDir, winnerHome.path(), { role: "winner", sessionId, signals: signals.path() });
		await winner.paused;
		await Bun.write(signals.join("loser-go"), "");
		const loserEnd = await loser.done;
		await Bun.write(signals.join("winner-go"), "");
		const winnerEnd = await winner.done;
		return {
			loser: { ...loserEnd, modelRequests: loserModel.requests },
			winner: { ...winnerEnd, modelRequests: winnerModel.requests },
			storedSessionIds: await storedSessionIds(sessionDir),
		};
	} finally {
		if (loser.proc.exitCode === null) loser.proc.kill();
		if (winner && winner.proc.exitCode === null) winner.proc.kill();
	}
}

/** Runs `runRootCommand` interactively up to session construction. */
async function launchInteractive(rawArgs: string[]): Promise<{ thrown: unknown; constructed: Constructed[] }> {
	using authDir = TempDir.createSync("@omp-session-id-goal-auth-");
	const authStorage = await AuthStorage.create(path.join(authDir.path(), "auth.db"));
	const constructed: Constructed[] = [];
	const parsed = { ...parseArgs(rawArgs), noExtensions: true, noSkills: true, noRules: true, noLsp: true };
	const previousHost = setInteractiveHost(false);
	const previousTerminalOwner = process.env[TERMINAL_OWNER_ENV];
	const originalIsTTY = process.stdin.isTTY;
	Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
	vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
		throw new Error(`process.exit(${code})`);
	}) as typeof process.exit);
	vi.spyOn(process.stdout, "write").mockImplementation(() => true);
	vi.spyOn(process.stderr, "write").mockImplementation(() => true);
	try {
		await runRootCommand(parsed, rawArgs, {
			settings: Settings.isolated({ "marketplace.autoUpdate": "off", "goal.enabled": true }),
			discoverAuthStorage: async () => authStorage,
			createAgentSession: async options => {
				const manager = options!.sessionManager!;
				constructed.push({ sessionId: manager.getSessionId(), entries: manager.getEntries().length });
				await manager.close();
				throw new Error(STOP);
			},
		});
		return { thrown: undefined, constructed };
	} catch (error) {
		return { thrown: error, constructed };
	} finally {
		vi.restoreAllMocks();
		Object.defineProperty(process.stdin, "isTTY", { value: originalIsTTY, configurable: true });
		setInteractiveHost(previousHost);
		// The interactive launch claimed the terminal (`claimTerminal`) in this process's env.
		if (previousTerminalOwner === undefined) delete process.env[TERMINAL_OWNER_ENV];
		else process.env[TERMINAL_OWNER_ENV] = previousTerminalOwner;
		authStorage.close();
	}
}

describe("--session-id missing value", () => {
	it("records an invalid flag value for bare --session-id and a flag-looking successor", () => {
		const bare = parseArgs(["--session-id"]);
		expect(bare.sessionId).toBeUndefined();
		expect(bare.invalidFlagValues).toContain("--session-id requires a session id.");

		const flagNext = parseArgs(["--session-id", "-p", "hello"]);
		expect(flagNext.sessionId).toBeUndefined();
		expect(flagNext.print).toBeFalsy();
		expect(flagNext.invalidFlagValues).toContain("--session-id requires a session id.");
	});

	it("stores the session under the given id when --session-id has a UUID value", async () => {
		using home = TempDir.createSync("@omp-session-id-novalue-home-");
		using dir = TempDir.createSync("@omp-session-id-novalue-");
		using model = await startModel(path.join(home.path(), "agent"));
		const id = crypto.randomUUID();
		const result = await launchCli(
			["--model", "fake/fake-model", "-p", "hello", "--session-id", id],
			dir.path(),
			home.path(),
		);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(model.requests).toBeGreaterThan(0);
		const files = (await fs.promises.readdir(dir.path())).filter(name => name.endsWith(".jsonl"));
		expect(files).toHaveLength(1);
		expect(await readSessionHeaderId(path.join(dir.path(), files[0]!))).toBe(id);
	}, 60_000);

	it("refuses --session-id as the last argument with exit 2 instead of minting a session", async () => {
		using home = TempDir.createSync("@omp-session-id-novalue-home-");
		using dir = TempDir.createSync("@omp-session-id-novalue-");
		using model = await startModel(path.join(home.path(), "agent"));
		const result = await launchCli(
			["--model", "fake/fake-model", "-p", "hello", "--session-id"],
			dir.path(),
			home.path(),
		);
		const stored = await storedSessionIds(dir.path());
		expect({ exitCode: result.exitCode, modelRequests: model.requests, storedSessionIds: stored }).toEqual({
			exitCode: 2,
			modelRequests: 0,
			storedSessionIds: [],
		});
		expect(result.stderr).toContain("--session-id requires a session id.");
	}, 60_000);
});

describe("--session-id beside --mode acp", () => {
	it("refuses --mode acp --session-id as a CLI usage error before starting ACP", async () => {
		using launchDir = TempDir.createSync("@omp-session-id-acp-");
		using workspace = TempDir.createSync("@omp-session-id-acp-workspace-");
		const settings = await Settings.loadIsolated({ cwd: launchDir.path(), agentDir: launchDir.join("agent") });
		const authStorage = createInMemoryAuthStorage();
		const id = crypto.randomUUID();
		const rawArgs = ["--mode", "acp", "--session-id", id];
		const args = {
			...parseArgs(rawArgs),
			mode: "acp" as const,
			offline: true,
			noExtensions: true,
			noSkills: true,
			noRules: true,
			noLsp: true,
			sessionDir: launchDir.join("sessions"),
		};
		const constructed: Constructed[] = [];
		let acpStarted = false;
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new Error(`process.exit(${code})`);
		}) as typeof process.exit);
		let thrown: unknown;
		try {
			await runRootCommand(args, rawArgs, {
				discoverAuthStorage: async () => authStorage,
				settings,
				createAgentSession: async options => {
					const manager = options!.sessionManager!;
					constructed.push({ sessionId: manager.getSessionId(), entries: manager.getEntries().length });
					await manager.close();
					throw new Error(STOP);
				},
				runAcpMode: async createSession => {
					acpStarted = true;
					await createSession(workspace.path());
					throw new Error("expected ACP session creation to stop");
				},
			});
		} catch (error) {
			thrown = error;
		} finally {
			vi.restoreAllMocks();
			authStorage.close();
			settings.cancelPendingSaves();
		}
		expect(thrown).toBeInstanceOf(CliUsageError);
		expect((thrown as Error).message).toBe("--session-id is not supported in ACP mode.");
		expect(acpStarted).toBe(false);
		expect(constructed).toEqual([]);
	});

	it("exits 2 cleanly for `omp acp --session-id <uuid>`", async () => {
		using home = TempDir.createSync("@omp-session-id-acp-cli-home-");
		using dir = TempDir.createSync("@omp-session-id-acp-cli-");
		const proc = Bun.spawn(
			[
				process.execPath,
				cliEntry,
				"acp",
				"--no-extensions",
				"--session-dir",
				dir.path(),
				"--session-id",
				crypto.randomUUID(),
			],
			{
				cwd: dir.path(),
				env: cliEnv(home.path()),
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
			},
		);
		const [exitCode, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
		expect(exitCode, stderr).toBe(2);
		expect(stderr).toContain("--session-id is not supported in ACP mode.");
	}, 60_000);
});

describe("--session-id beside --goal", () => {
	it("starts a fresh goal session under an unused --session-id", async () => {
		using dir = TempDir.createSync("@omp-session-id-goal-new-");
		const id = crypto.randomUUID();
		const { thrown, constructed } = await launchInteractive([
			"--session-dir",
			dir.path(),
			"--session-id",
			id,
			"--goal",
			"x",
		]);
		expect(thrown instanceof Error ? thrown.message : thrown).toBe(STOP);
		expect(constructed).toEqual([{ sessionId: id, entries: 0 }]);
	}, 30_000);

	it("refuses --goal when --session-id resolves to a stored session", async () => {
		using dir = TempDir.createSync("@omp-session-id-goal-stored-");
		const id = crypto.randomUUID();
		await storeSession(dir.path(), dir.path(), id);
		const { thrown, constructed } = await launchInteractive([
			"--session-dir",
			dir.path(),
			"--session-id",
			id,
			"--goal",
			"x",
		]);
		expect({ thrown: thrown instanceof Error ? thrown.message : thrown, constructed }).toEqual({
			thrown: "--goal requires a fresh session (no resume, continue, fork, or import).",
			constructed: [],
		});
		expect(thrown).toBeInstanceOf(CliUsageError);
	}, 30_000);
});

describe("--session-id raced by another launch", () => {
	it("refuses the launch that another launch beat to a new id, as the id check refuses it", async () => {
		using dir = TempDir.createSync("@omp-session-id-race-");
		const id = crypto.randomUUID();
		const { loser, winner, storedSessionIds: stored } = await raceForSessionId(dir.path(), id, []);
		expect(winner.exitCode, winner.stderr).toBe(0);
		expect(winner.modelRequests).toBeGreaterThan(0);
		expect({ exitCode: loser.exitCode, modelRequests: loser.modelRequests, storedSessionIds: stored }).toEqual({
			exitCode: 1,
			modelRequests: 0,
			storedSessionIds: [id],
		});
		expect(loser.stderr).toContain(`Session id ${id} is already in use.`);
	}, 120_000);

	it("refuses a --fork launch that another launch beat to a new id before the fork is written", async () => {
		using dir = TempDir.createSync("@omp-session-id-race-fork-");
		const id = crypto.randomUUID();
		const sourceId = crypto.randomUUID();
		const source = await storeSession(dir.path(), dir.path(), sourceId);
		const { loser, winner, storedSessionIds: stored } = await raceForSessionId(dir.path(), id, ["--fork", source]);
		expect(winner.exitCode, winner.stderr).toBe(0);
		expect(winner.modelRequests).toBeGreaterThan(0);
		expect({ exitCode: loser.exitCode, modelRequests: loser.modelRequests, storedSessionIds: stored }).toEqual({
			exitCode: 1,
			modelRequests: 0,
			storedSessionIds: [id, sourceId].sort(),
		});
		expect(loser.stderr).toContain(`Session id ${id} is already in use.`);
	}, 120_000);

	it("still resumes a session that is held and has a file into a copy under a new id", async () => {
		using home = TempDir.createSync("@omp-session-id-held-home-");
		using dir = TempDir.createSync("@omp-session-id-held-");
		using model = await startModel(home.join("agent"));
		const id = crypto.randomUUID();
		const holder = SessionManager.create(dir.path(), dir.path(), undefined, { sessionId: id });
		holder.appendMessage({ role: "user", content: "an earlier conversation", timestamp: Date.now() });
		await holder.rewriteEntries();
		const heldFile = path.resolve(holder.getSessionFile()!);
		let result: { exitCode: number; stderr: string };
		try {
			result = await launchCli(
				["--model", "fake/fake-model", "-p", "hello", "--session-id", id],
				dir.path(),
				home.path(),
			);
		} finally {
			await holder.close();
		}
		expect(result.exitCode, result.stderr).toBe(0);
		expect(model.requests).toBeGreaterThan(0);
		expect(await userTexts(heldFile)).toEqual(["an earlier conversation"]);
		const copies = (await fs.promises.readdir(dir.path()))
			.filter(name => name.endsWith(".jsonl"))
			.map(name => path.resolve(dir.path(), name))
			.filter(file => file !== heldFile);
		expect(copies).toHaveLength(1);
		const [header] = (await loadSessionFile(copies[0]!)).entries;
		expect(header).toMatchObject({ type: "session", continuationOf: id });
		expect(header?.type === "session" ? header.id : undefined).not.toBe(id);
		expect(await userTexts(copies[0]!)).toEqual(["an earlier conversation", "hello"]);
	}, 60_000);
});
