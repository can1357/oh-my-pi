/**
 * RPC `new_session` and `open_session` with a caller-chosen id, raced by a CLI launch that claims the same new id
 * first: the RPC host's request is refused as the id check refuses it, rather than opening a session under a random
 * id, and the refusal changes nothing: the host keeps its current session, its running side question and its
 * dictation capture.
 */
import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { loadSessionFile, readSessionHeaderId } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { TempDir } from "@oh-my-pi/pi-utils";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const rpcAgent = path.join(import.meta.dir, "fixtures", "session-id-rpc-race-agent.ts");
const racePreload = path.join(import.meta.dir, "fixtures", "session-id-rpc-race-preload.ts");

/** The environment overrides of an omp process with an isolated home. */
function homeEnv(home: string): Record<string, string> {
	return {
		HOME: home,
		PI_CODING_AGENT_DIR: path.join(home, "agent"),
		XDG_CONFIG_HOME: path.join(home, "config"),
		XDG_DATA_HOME: path.join(home, "data"),
		XDG_STATE_HOME: path.join(home, "state"),
		XDG_CACHE_HOME: path.join(home, "cache"),
		PI_NO_TITLE: "1",
	};
}

/**
 * Resolves once the preload wrote `<signals>/<role>-paused`; rejects when `settled` settles first, as the process went
 * on without pausing.
 */
async function pausedAt(signals: string, role: string, settled: Promise<unknown>): Promise<void> {
	const file = path.join(signals, `${role}-paused`);
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	// Watch before the first look, so a file written in between is still seen.
	const watcher = fs.watch(signals, () => {
		if (fs.existsSync(file)) resolve();
	});
	if (fs.existsSync(file)) resolve();
	const unpaused = (): void => reject(new Error(`the ${role} went on without pausing at its claim`));
	settled.then(unpaused, unpaused);
	try {
		await promise;
	} finally {
		watcher.close();
	}
}

/** The header ids of the session files in `sessionDir`, sorted. */
async function storedSessionIds(sessionDir: string): Promise<(string | undefined)[]> {
	const files = (await fs.promises.readdir(sessionDir)).filter(name => name.endsWith(".jsonl"));
	const ids = await Promise.all(files.map(file => readSessionHeaderId(path.join(sessionDir, file))));
	return ids.sort();
}

/** The text of each user message stored in `file`, or none when the file was never written. */
async function userTexts(file: string): Promise<string[]> {
	if (!fs.existsSync(file)) return [];
	const { entries } = await loadSessionFile(file);
	return entries.flatMap(entry => {
		if (entry.type !== "message" || entry.message.role !== "user") return [];
		const { content } = entry.message;
		if (typeof content === "string") return [content];
		return [content.map(part => (part.type === "text" ? part.text : "")).join("")];
	});
}

/** Local OpenAI-compatible model `fake/fake-model` for processes using `agentDir`. */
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

interface RaceResult {
	/** The RPC host's session before the session change. */
	before: { sessionId: string; sessionFile: string | undefined };
	/**
	 * Once the change settled: the message it was refused with (undefined when it opened a session), the host's
	 * current session, whether the session it had still holds its lease and its file is unchanged, the session files in
	 * the host's session directory, the side question's status, and what stopping the dictation capture returned.
	 */
	settled: {
		refusal: string | undefined;
		sessionId: string;
		sessionFile: string | undefined;
		formerLeaseHeld: boolean;
		formerFileUnchanged: boolean;
		storedSessionIds: (string | undefined)[];
		sideQuestion: string | undefined;
		dictation: { text: string };
	};
	/** After the host's next prompt: its current session, and the user messages in the file of the session it had. */
	prompted: { sessionId: string; sessionFile: string | undefined; formerFileUserTexts: string[] };
	winner: { exitCode: number; stderr: string; modelRequests: number };
}

/**
 * An RPC session change to the new id `sessionId` (`change`, `new_session` or `open_session`), raced by a CLI launch
 * `-p hello --session-id <sessionId>`. The RPC host has a stored session, a running side question and a recording
 * dictation capture. It passes the RPC handler's id check first and pauses; the launch then starts in `sessionDir`,
 * finds the id unused, claims it, and pauses before writing; then the host goes on, and prompts once the change
 * settled. Each process has its own home.
 */
async function raceRpcSessionChange(
	sessionDir: string,
	sessionId: string,
	change: (rpc: RpcClient, sessionId: string) => Promise<unknown>,
): Promise<RaceResult> {
	using loserHome = TempDir.createSync("@omp-rpc-session-id-race-loser-");
	using winnerHome = TempDir.createSync("@omp-rpc-session-id-race-winner-");
	using signals = TempDir.createSync("@omp-rpc-session-id-race-signals-");
	using winnerModel = await startModel(winnerHome.join("agent"));
	const raceEnv = (role: "loser" | "winner"): Record<string, string> => ({
		OMP_RACE_ROLE: role,
		OMP_RACE_SESSION_ID: sessionId,
		OMP_RACE_SIGNALS: signals.path(),
	});
	const loser = new RpcClient({
		command: [process.execPath, "--preload", racePreload, rpcAgent],
		cwd: loserHome.path(),
		env: { ...homeEnv(loserHome.path()), ...raceEnv("loser") },
	});
	let winnerProc: Pick<Bun.Subprocess, "exitCode" | "kill"> | undefined;
	try {
		await loser.start();
		await loser.promptAndWait("first");
		const thinking = Promise.withResolvers<void>();
		loser.onBtwDelta(() => thinking.resolve());
		const side = await loser.btw("a side question");
		await thinking.promise;
		await loser.dictationStart("race");
		const before = await loser.getState();
		const formerFile = before.sessionFile!;
		const formerText = await Bun.file(formerFile).text();
		const opened = change(loser, sessionId).then(
			() => undefined,
			(err: unknown) => (err instanceof Error ? err.message : String(err)),
		);
		await pausedAt(signals.path(), "loser", opened);
		const winner = Bun.spawn(
			[
				process.execPath,
				"--preload",
				racePreload,
				cliEntry,
				"--no-extensions",
				"--session-dir",
				sessionDir,
				"--model",
				"fake/fake-model",
				"-p",
				"hello",
				"--session-id",
				sessionId,
			],
			{
				cwd: sessionDir,
				env: { ...process.env, ...homeEnv(winnerHome.path()), ...raceEnv("winner") },
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
			},
		);
		winnerProc = winner;
		const winnerStderr = new Response(winner.stderr).text();
		await pausedAt(signals.path(), "winner", winner.exited);
		await Bun.write(signals.join("loser-go"), "");
		const refusal = await opened;
		const state = await loser.getState();
		const { held } = await loser.getSessionLease([before.sessionId]);
		const sideQuestion = (await loser.getBtwHistory()).find(record => record.id === side.id)?.status;
		const settled = {
			refusal,
			sessionId: state.sessionId,
			sessionFile: state.sessionFile,
			formerLeaseHeld: held.includes(before.sessionId),
			formerFileUnchanged: (await Bun.file(formerFile).text()) === formerText,
			storedSessionIds: await storedSessionIds(path.dirname(formerFile)),
			sideQuestion,
			dictation: await loser.dictationStop(),
		};
		await loser.promptAndWait("hello");
		const after = await loser.getState();
		await Bun.write(signals.join("winner-go"), "");
		const exitCode = await winner.exited;
		await loser.stop();
		return {
			before: { sessionId: before.sessionId, sessionFile: before.sessionFile },
			settled,
			prompted: {
				sessionId: after.sessionId,
				sessionFile: after.sessionFile,
				formerFileUserTexts: await userTexts(formerFile),
			},
			winner: { exitCode, stderr: await winnerStderr, modelRequests: winnerModel.requests },
		};
	} finally {
		await loser.stop();
		if (winnerProc && winnerProc.exitCode === null) winnerProc.kill();
	}
}

describe("RPC session change raced by another launch", () => {
	it.each([
		{ command: "new_session", change: (rpc: RpcClient, id: string) => rpc.newSession({ sessionId: id }) },
		{ command: "open_session", change: (rpc: RpcClient, id: string) => rpc.openSession({ sessionId: id }) },
	])(
		"refuses an RPC $command whose new id a CLI launch claimed first and changes nothing",
		async ({ change }) => {
			using dir = TempDir.createSync("@omp-rpc-session-id-race-");
			const id = crypto.randomUUID();
			const { before, settled, prompted, winner } = await raceRpcSessionChange(dir.path(), id, change);
			expect(winner.exitCode, winner.stderr).toBe(0);
			expect(winner.modelRequests).toBeGreaterThan(0);
			// Refused before anything changed: the same session with its lease and its file, nothing new written, and the
			// side question and the dictation capture still running.
			expect(settled).toEqual({
				refusal: expect.stringContaining(`Session id ${id} is already in use.`),
				sessionId: before.sessionId,
				sessionFile: before.sessionFile,
				formerLeaseHeld: true,
				formerFileUnchanged: true,
				storedSessionIds: [before.sessionId],
				sideQuestion: "running",
				dictation: { text: "hello world" },
			});
			// The next prompt goes to that session.
			expect(prompted).toEqual({
				sessionId: before.sessionId,
				sessionFile: before.sessionFile,
				formerFileUserTexts: ["first", "hello"],
			});
		},
		120_000,
	);
});
