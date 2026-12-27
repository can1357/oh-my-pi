/** The process watch's judge may be another provider than the session's: no configured secret reaches it, whole or in part. */
import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage, type AgentTool, type AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { type JudgmentRequest, tokenUsage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager, type AsyncJobRegisterOptions } from "@oh-my-pi/pi-coding-agent/async";
import { LineJournal, runJobOutputs } from "@oh-my-pi/pi-coding-agent/async/job-output";
import { ProcessWatch } from "@oh-my-pi/pi-coding-agent/async/process-watch";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { startExtensionJob } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/async-jobs";
import { startExtensionAgent } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/agent-run";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { resolveToolCallIntent } from "@oh-my-pi/pi-coding-agent/job-widgets/intent";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { type SecretEntry, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { PROCESS_WATCH_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import { AgentOutputManager } from "@oh-my-pi/pi-coding-agent/task/output-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { cfgAsyncProcessWatchEnabled } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { type } from "@oh-my-pi/omptype";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockDiscovery, taskResult, taskSession, testAgent } from "./helpers/Ucodingagen10";
import { finishedVibeRun, vibeParent } from "./helpers/Ucodingagen20";
import { bareSessionOptions } from "./helpers/sdk-bare-session";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const TOKEN = "hunterfront-hunterback-pw";
const KEY = "BEGINKEY-front\nmiddlekeypart\nENDKEY-back";
const TABBED_KEY = '{\n\t"private_key": "hunter-tabbed-value"\n}';
const CRLF_KEY = "BEGINKEY-crlf\r\nmiddlekeypart\r\nENDKEY-crlf";
/** One line, longer than the columns `tools.outputMaxColumns` keeps of it. */
const LONG_KEY = `hunter${"k".repeat(1700)}`;
const SECRETS = [TOKEN, KEY, TABBED_KEY, CRLF_KEY, LONG_KEY].map(content => ({ type: "plain" as const, content }));
/** Any part of a secret a cut could leave behind. */
const LEAK = /hunter|BEGINKEY|middlekeypart|ENDKEY/;

let session: AgentSession | undefined;
let manager: AsyncJobManager | undefined;
let auth: AuthStorage | undefined;

afterEach(async () => {
	vi.restoreAllMocks();
	await session?.dispose();
	await manager?.dispose();
	auth?.close();
	session = manager = auth = undefined;
	AsyncJobManager.resetForTests();
	VibeSessionRegistry.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
	IrcBus.resetGlobalForTests();
});

interface Watched {
	/** The session's configured secrets, in place of `SECRETS`. */
	secrets?: SecretEntry[];
	/** A message stored as written, as one sent before the secret was configured is. A typed prompt is masked when sent. */
	stored?: AgentMessage;
	label?: string;
	output?: string;
	options?: AsyncJobRegisterOptions;
	/** The session's obfuscator, for a job whose output it masks itself, as in production. */
	obfuscator?: SecretObfuscator;
	/** Jobs that run beside the one above, registered after it. */
	others?: AsyncJobRegisterOptions[];
	/** The agent that starts the job and hands it to this one. */
	startedBy?: string;
	/** Turns the watch on only once the turn has ended. */
	turnedOn?: boolean;
	/** Starts the job once the turn has ended, as a woken subagent does, rather than in a tool call. */
	late?: boolean;
	/** Starts the job itself, in place of one that reports `output`. */
	start?: (jobs: AsyncJobManager) => Promise<unknown>;
}

/** Runs one job in a real session until the watch has looked at it; returns what the judge, the log and the agent got. */
async function look({
	secrets = SECRETS,
	stored,
	label = "job",
	output = "working",
	options,
	turnedOn,
	late,
	start,
	others = [],
	startedBy,
	obfuscator = new SecretObfuscator(secrets),
}: Watched) {
	const asked = Promise.withResolvers<JudgmentRequest>();
	const logged = Promise.withResolvers<unknown>();
	const info = logger.info;
	vi.spyOn(logger, "info").mockImplementation((message, context) => {
		if (message === "process-watch: look") logged.resolve(context);
		else info(message, context);
	});
	vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(async request => {
		asked.resolve(request);
		const answer = { type: "choice", choice: "stalled", probabilities: { stalled: 1 }, confidence: 1 };
		const answers = Object.fromEntries(Object.keys(request.questions).map(id => [id, answer])) as never;
		return { api: "fake", provider: "fake", model: "judge", answers, usage: tokenUsage(0, 0) };
	});

	manager = new AsyncJobManager({ onJobComplete: async () => {} });
	const jobs = manager;
	const register = (options: AsyncJobRegisterOptions) =>
		jobs.register(
			"bash",
			label,
			async ({ signal, reportProgress }) => {
				await reportProgress(output);
				const ended = Promise.withResolvers<string>();
				signal.addEventListener("abort", () => ended.resolve("stopped"), { once: true });
				return await ended.promise;
			},
			options,
		);
	const startJob = () => {
		register({ id: "bg1", ownerId: startedBy ?? "Lead", ...options });
		if (startedBy) jobs.transferJobs(startedBy, "Lead");
		for (const [i, other] of others.entries()) register({ id: `bg${i + 2}`, ownerId: "Lead", ...other });
	};
	const wait: AgentTool = {
		name: "hold",
		label: "Hold",
		description: "Starts the job",
		parameters: type({}),
		execute: async () => {
			if (start) await start(jobs);
			else if (!late) startJob();
			return { content: [{ type: "text", text: "started" }] };
		},
	};
	auth = createInMemoryAuthStorage();
	auth.keys.setRuntime("anthropic", "test-key");
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"async.processWatch.enabled": !turnedOn,
		"async.processWatch.schedule": [0.01],
		"async.processWatch.everySeconds": 3600,
	});
	const mock = createMockModel({
		responses: [
			{ content: [{ type: "toolCall", id: "t1", name: "hold", arguments: {} }] },
			{ content: ["Waiting."] },
		],
	});
	session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: MODEL, systemPrompt: ["Test"], tools: [wait], messages: stored ? [stored] : [] },
			convertToLlm,
			streamFn: mock.stream,
		}),
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: new ModelRegistry(auth, undefined, { settings }),
		agentId: "Lead",
		asyncJobManager: manager,
		obfuscator,
	});
	const enqueue = vi.spyOn(session.yieldQueue, "enqueue");
	await session.prompt("start it and wait");
	if (turnedOn) {
		// Without the watch, the session remembers no value a pattern matches.
		obfuscator.obfuscate(`password=${TOKEN}`);
		expect(obfuscator.obfuscateShown(`login ${TOKEN}`)).toBe(`login ${TOKEN}`);
		cfgAsyncProcessWatchEnabled.override(settings, true);
	}
	if (late) startJob();
	const request = await asked.promise;
	const log = await logged.promise;
	const notices = enqueue.mock.calls.filter(([kind]) => kind === PROCESS_WATCH_MESSAGE_TYPE);
	return { request: JSON.stringify(request), log: JSON.stringify(log), notice: JSON.stringify(notices) };
}

const typed = (content: string): AgentMessage => ({ role: "user", content, attribution: "user", timestamp: 1 });
/** Output streams holding `text`, masked as production does, as a job started with `cmd &` has instead of progress text. */
function streams(text: string, secrets: SecretEntry[] = SECRETS) {
	const journal = new LineJournal();
	journal.push(text);
	const obfuscator = new SecretObfuscator(secrets);
	return runJobOutputs(journal, undefined, output => obfuscator.obfuscate(output));
}
/** Output streams holding `text`, masked by `obfuscator` as a session masks its own jobs' output. */
function maskedStreams(text: string, obfuscator: SecretObfuscator) {
	const journal = new LineJournal();
	journal.push(text);
	return runJobOutputs(journal, undefined, (output, use) =>
		use === "shown" ? obfuscator.obfuscateShown(output) : obfuscator.obfuscate(output),
	);
}
const process = (command: string) => ({ command, cwd: "/repo", pids: () => [] });

describe("process watch secrets", () => {
	it.each<[string, Watched, string]>([
		["in a user message", { stored: typed(`use password ${TOKEN} please`) }, "use password"],
		["in a reply", { stored: createAssistantMessage(`I use password ${TOKEN}`) }, "I use password"],
		[
			"split by a terminal escape at the cut of a conversation turn",
			{ stored: typed(`${"word ".repeat(197)}${TOKEN.replace("-", "\x1b[0m-")} and on`) },
			"word word",
		],
		["on two lines of the conversation", { stored: typed(`the key is ${KEY} ok`) }, "the key is"],
		["at the cut of a conversation turn", { stored: typed(`${"word ".repeat(197)}${TOKEN} and on`) }, "word word"],
		["in a command", { options: { process: process(`login --password ${TOKEN}`) } }, "login --password"],
		["on two lines of a command", { options: { process: process(`cat <<X\n${KEY}\nX`) } }, "cat <<X"],
		["at the cut of a command", { options: { process: process(`${"a".repeat(388)} ${TOKEN} b`) } }, "aaaa"],
		[
			"split by a terminal escape in a command",
			{ options: { process: process(`login --password ${TOKEN.replace("-", "\x1b[0m-")}`) } },
			"login --password",
		],
		["in the intent", { options: { intent: `Logging in with ${TOKEN}` } }, "Logging in"],
		["in the label", { label: `eval ${TOKEN}` }, "eval"],
		["in the output", { output: `token ${TOKEN}` }, "token"],
		["on two output lines, one above the last three", { output: `key\n${KEY}\ntail one` }, "tail one"],
		["at the cut of an output line", { output: `${"b".repeat(188)} ${TOKEN} c` }, "bbbb"],
		[
			"at the cut of an output line read from a stream",
			{ output: "", options: { outputs: streams(`${"b".repeat(188)} ${TOKEN} c\n`) } },
			"bbbb",
		],
		[
			"on two output lines read from a stream",
			{ output: "", options: { outputs: streams(`key\n${KEY}\ntail one\n`) } },
			"tail one",
		],
		[
			"with a tab, read from a stream",
			{ output: "", options: { outputs: streams(`${TABBED_KEY}\ntail one\n`) } },
			"tail one",
		],
		[
			"with CRLF line ends, read from a stream",
			{ output: "", options: { outputs: streams(`${CRLF_KEY}\r\ntail one\r\n`) } },
			"tail one",
		],
		[
			"split across the last newline of a stream",
			{ output: "", options: { outputs: streams(`key\n${KEY}`) } },
			"key",
		],
		[
			"in an unfinished line of a stream",
			{ output: "", options: { outputs: streams(`ok\nUse ${TOKEN}? [y/N] `) } },
			"[y/N]",
		],
	])("never sends a secret %s", async (_where, watched, kept) => {
		const seen = await look(watched);

		expect(seen.request).toContain(kept);
		expect(seen.request).not.toMatch(LEAK);
		expect(seen.log).toContain("bg1");
		expect(seen.log).not.toMatch(LEAK);
		expect(seen.notice).toContain("bg1");
		expect(seen.notice).not.toMatch(LEAK);
	});

	it.each<[string, "obfuscate" | "replace", (secrets: SecretEntry[]) => Watched, string]>([
		[
			"the command, found in a stream",
			"obfuscate",
			secrets => ({
				output: "",
				options: { process: process(`login ${TOKEN}`), outputs: streams(`password=${TOKEN}\n`, secrets) },
			}),
			"login",
		],
		[
			"the command, found in a stream by a pattern in replace mode",
			"replace",
			secrets => ({
				output: "",
				options: { process: process(`login ${TOKEN}`), outputs: streams(`password=${TOKEN}\n`, secrets) },
			}),
			"login",
		],
		[
			"the command, at its cut",
			"obfuscate",
			() => ({
				output: `password=${TOKEN}`,
				options: { process: process(`${"a".repeat(388)} ${TOKEN} b`) },
			}),
			"aaaa",
		],
		[
			"the intent and the conversation",
			"obfuscate",
			() => ({
				stored: typed(`sign in with ${TOKEN} please`),
				output: `password=${TOKEN}`,
				options: { intent: `Logging in with ${TOKEN}` },
			}),
			"sign in with",
		],
		[
			"the output, found in the command",
			"obfuscate",
			() => ({ output: `signed in with ${TOKEN}`, options: { process: process(`login password=${TOKEN}`) } }),
			"signed in with",
		],
		[
			"the output, found in the conversation",
			"replace",
			() => ({ stored: typed(`it is password=${TOKEN}`), output: `signed in with ${TOKEN}` }),
			"signed in with",
		],
		...(["obfuscate", "replace"] as const).map(
			(mode): [string, "obfuscate" | "replace", (secrets: SecretEntry[]) => Watched, string] => [
				"the command, found in the conversation, once the watch is turned on",
				mode,
				() => ({
					stored: typed(`it is password=${TOKEN}`),
					options: { process: process(`login ${TOKEN}`) },
					turnedOn: true,
				}),
				"login",
			],
		),
	])(
		"never sends a value a secret pattern matches only in another text: in %s",
		async (_where, mode, watched, kept) => {
			const secrets: SecretEntry[] = [{ type: "regex", content: "(?<=password=)[A-Za-z0-9-]+", mode }];
			const seen = await look({ secrets, ...watched(secrets) });

			expect(seen.request).toContain(kept);
			expect(seen.request).not.toMatch(LEAK);
			expect(seen.log).toContain("bg1");
			expect(seen.log).not.toMatch(LEAK);
			expect(seen.notice).toContain("bg1");
			expect(seen.notice).not.toMatch(LEAK);
		},
	);

	it("keeps remembering found values when the session's secrets are replaced", () => {
		const secrets = new SessionSecrets(Settings.isolated(), "/unused", () => "/unused");
		secrets.setRecordingFoundValues(true);
		const next = new SecretObfuscator([{ type: "regex", content: "(?<=password=)[A-Za-z0-9-]+" }]);
		secrets.restore(next);

		next.obfuscate(`password=${TOKEN}`);
		expect(next.obfuscateShown(`login ${TOKEN}`)).not.toMatch(LEAK);
	});

	const MODES = ["obfuscate", "replace"] as const;
	const COMBINATIONS = MODES.flatMap(plain => MODES.map(regex => [plain, regex] as const));
	const URL = "postgres://hunterbilling:hunterpass-9f3k@hunterdb.example/hunterprod";
	const URL_LEAK = /hunter|postgres|9f3k|example/;
	const URL_TEXTS: [string, string, (secrets: SecretEntry[]) => Watched, string[]][] = [
		[
			"the command, intent and conversation",
			"a stream",
			secrets => ({
				stored: typed(`connect to ${URL} please`),
				output: "",
				options: {
					process: process(`psql ${URL}`),
					intent: `Connecting to ${URL}`,
					outputs: streams(`DATABASE_URL=${URL}\n`, secrets),
				},
			}),
			["connect to", "psql", "Connecting to", "DATABASE_URL="],
		],
		[
			"the label and output",
			"the intent",
			() => ({ label: `eval ${URL}`, output: `opened ${URL}`, options: { intent: `Set DATABASE_URL=${URL}` } }),
			["eval", "opened", "Set DATABASE_URL="],
		],
		[
			"the command and a stream",
			"the conversation",
			secrets => ({
				stored: typed(`use DATABASE_URL=${URL}`),
				output: "",
				options: { process: process(`psql ${URL}`), outputs: streams(`opened ${URL}\n`, secrets) },
			}),
			["use DATABASE_URL=", "psql", "opened"],
		],
	];
	it.each(COMBINATIONS.flatMap(([plain, regex]) => URL_TEXTS.map(texts => [plain, regex, ...texts] as const)))(
		"never sends a part of a value that holds a plain secret (plain %s, pattern %s): in %s, found in %s",
		async (plain, regex, _where, _found, watched, kept) => {
			const secrets: SecretEntry[] = [
				{ type: "plain", content: "hunterpass-9f3k", mode: plain },
				{ type: "regex", content: "(?<=DATABASE_URL=)\\S+", mode: regex },
			];
			const seen = await look({ secrets, ...watched(secrets) });

			for (const text of kept) expect(seen.request).toContain(text);
			expect(seen.request).not.toMatch(URL_LEAK);
			expect(seen.log).toContain("bg1");
			expect(seen.log).not.toMatch(URL_LEAK);
			expect(seen.notice).toContain("bg1");
			expect(seen.notice).not.toMatch(URL_LEAK);
		},
	);

	// The host pattern replaces a part of the URL wherever the URL itself is not recognized yet.
	const DB_URL = "postgres://hunterbilling:hunterpass-9f3k@db.internal/hunterorders";
	const PARTLY: SecretEntry[] = [
		{ type: "plain", content: "db.internal", mode: "replace" },
		{ type: "regex", content: "(?<=DATABASE_URL=)\\S+", mode: "replace", replacement: "[url]" },
		{ type: "regex", content: "[a-z0-9.-]+\\.internal", mode: "replace", replacement: "***" },
	];
	const migrate = (obfuscator: SecretObfuscator) => ({
		process: process("./migrate"),
		outputs: maskedStreams(`connecting to ${DB_URL}\n`, obfuscator),
	});
	const serve = (obfuscator: SecretObfuscator) => ({
		process: process("./serve"),
		outputs: maskedStreams(`DATABASE_URL=${DB_URL}\n`, obfuscator),
	});
	it.each<[string, (obfuscator: SecretObfuscator) => Watched]>([
		["a later job's output", own => ({ options: migrate(own), others: [serve(own)] })],
		["an earlier job's output", own => ({ options: serve(own), others: [migrate(own)] })],
		["the conversation", own => ({ stored: typed(`use DATABASE_URL=${DB_URL}`), options: migrate(own) })],
	])("never sends a part of a value from output read before %s showed it", async (_where, watched) => {
		const obfuscator = new SecretObfuscator(PARTLY);
		const seen = await look({ output: "", obfuscator, ...watched(obfuscator) });

		expect(seen.request).toContain("connecting to ");
		expect(seen.request).toContain("DATABASE_URL=[url]");
		expect(seen.request).not.toMatch(URL_LEAK);
		expect(seen.log).not.toMatch(URL_LEAK);
		expect(seen.notice).toContain("connecting to ");
		expect(seen.notice).not.toMatch(URL_LEAK);
	});

	it.each<[string, SecretEntry[], SecretEntry[]]>([
		["only this agent knows", PARTLY, [PARTLY[2]!]],
		["only the agent that started it knows", [PARTLY[2]!], [{ type: "plain", content: DB_URL }]],
	])("never sends a value in the output of a job handed over that %s", async (_who, own, starter) => {
		const seen = await look({
			secrets: own,
			stored: typed(own === PARTLY ? `use DATABASE_URL=${DB_URL}` : "go on"),
			output: "",
			startedBy: "Helper",
			options: migrate(new SecretObfuscator(starter)),
		});

		expect(seen.request).toContain("connecting to ");
		expect(seen.request).not.toMatch(URL_LEAK);
		expect(seen.log).not.toMatch(URL_LEAK);
		expect(seen.notice).toContain("connecting to ");
		expect(seen.notice).not.toMatch(URL_LEAK);
	});

	it("never sends 8 characters of a found value, whatever else matches a part of it", async () => {
		const pattern = (content: string, mode: (typeof MODES)[number], replacement?: string): SecretEntry => ({
			type: "regex",
			content,
			mode,
			...(replacement && mode === "replace" ? { replacement } : {}),
		});
		const configs: SecretEntry[][] = [];
		for (const inner of ["db.internal", "hunterpass-9f3k", "hunterbilling", "/hunterorders"])
			for (const part of ["[a-z0-9.-]+\\.internal", "hunterbilling:[^@ ]+", "@[^/ ]+/", "[a-z]+://[a-z]+"])
				for (const plainMode of MODES)
					for (const partMode of MODES)
						for (const urlMode of MODES)
							for (const replacement of [undefined, "***"]) {
								const plain: SecretEntry = { type: "plain", content: inner, mode: plainMode };
								const url = pattern("(?<=DATABASE_URL=)\\S+", urlMode, replacement && "[url]");
								const other = pattern(part, partMode, replacement);
								configs.push([plain, url, other], [other, plain, url]);
							}
		const pieces = Array.from({ length: DB_URL.length - 7 }, (_, i) => DB_URL.slice(i, i + 8));
		const settings = Settings.isolated({
			"async.processWatch.enabled": true,
			"async.processWatch.schedule": [0.01],
			"async.processWatch.everySeconds": 3600,
		});
		const jobs = new AsyncJobManager({ onJobComplete: async () => {}, maxRunningJobs: configs.length * 2 });
		manager = jobs;
		const leaks = await Promise.all(
			configs.map(async (secrets, i) => {
				const obfuscator = new SecretObfuscator(secrets, "k".repeat(32));
				obfuscator.setRecordingFoundValues(true);
				const ownerId = `Lead${i}`;
				for (const { process, outputs } of [migrate(obfuscator), serve(obfuscator)]) {
					const stopped = Promise.withResolvers<string>();
					const run = async ({ signal }: { signal: AbortSignal }) => {
						signal.addEventListener("abort", () => stopped.resolve("stopped"), { once: true });
						return await stopped.promise;
					};
					jobs.register("bash", "job", run, { ownerId, process, outputs });
				}
				const asked = Promise.withResolvers<string>();
				const watch = new ProcessWatch({
					settings,
					runningJobs: () => jobs.getRunningJobs({ ownerId }),
					onJobStarted: () => () => {},
					judge: () => ({
						label: "fake",
						judge: async request => {
							asked.resolve(JSON.stringify(request.state));
							throw new Error("no answer");
						},
					}),
					recent: () => [],
					mask: text => obfuscator.obfuscateShown(text),
					notify: () => {},
				});
				watch.poke();
				const state = await asked.promise;
				watch.dispose();
				// A replacement for `\S+` can be all spaces: trimmed in one masking, it takes the word before it along.
				expect(state).toContain("connecting ");
				return pieces.some(piece => state.includes(piece)) ? [{ secrets, state }] : [];
			}),
		);

		expect(leaks.flat()).toEqual([]);
	});

	it("never sends the start of a secret the output view cut to its column limit", async () => {
		await using dir = await TempDir.create("process-watch-long-secret-");
		await Bun.write(dir.join("key.txt"), `KEY=${LONG_KEY}\n`);
		const obfuscator = new SecretObfuscator(SECRETS);
		const seen = await look({
			start: jobs => {
				const interrupt = new AbortController();
				const tool = new BashTool({
					cwd: dir.path(),
					hasUI: false,
					getSessionFile: () => null,
					getSessionSpawns: () => "*",
					getAgentId: () => "Lead",
					settings: Settings.isolated({ "bashInterceptor.enabled": false }),
					asyncJobManager: jobs,
					getClientBridge: () => undefined,
				} as unknown as ToolSession);
				const context = {
					abort: () => {},
					hasQueuedMessages: () => false,
					toolCall: {
						batchId: "b",
						index: 0,
						total: 1,
						toolCalls: [{ id: "c1", name: "bash" }],
						detachSignal: interrupt.signal,
					},
					toolSecrets: {
						prepareArguments: args => args,
						sanitizeArguments: args => args,
						transformResult: result => result,
						deliverUpdate: (update, _toolName, deliver) => deliver(update),
						sanitizeText: text => obfuscator.obfuscate(text),
					},
				} as Partial<AgentToolContext> as AgentToolContext;
				// Moved to the background once its output is in, so the look finds it.
				return tool.execute(
					"c1",
					{ command: "cat key.txt; sleep 30", timeout: 60 },
					interrupt.signal,
					update => {
						if (JSON.stringify(update.content).includes("KEY=")) interrupt.abort();
					},
					context,
				);
			},
		});

		expect(seen.request).toContain("KEY=");
		expect(seen.request).not.toMatch(LEAK);
		expect(seen.log).not.toMatch(LEAK);
		expect(seen.notice).toContain("KEY=");
		expect(seen.notice).not.toMatch(LEAK);
	});

	const printing = {
		// `sleep` only keeps the job running until the session stops it; nothing waits for it.
		bash: { command: "cat key.txt; echo tail $((1 + 1)); sleep 30", timeout: 60 },
		eval: {
			language: "js",
			code: 'console.log(await Bun.file("key.txt").text() + "tail " + (1 + 1)); await Promise.withResolvers().promise;',
			timeout: 60,
		},
	};
	it.each([
		["bash", "with CRLF line ends", CRLF_KEY],
		["bash", "without CR", KEY],
		["eval", "with CRLF line ends", CRLF_KEY],
		["eval", "without CR", KEY],
	] as const)("never sends what a backgrounded %s call prints of a secret %s", async (toolName, _which, key) => {
		await using dir = await TempDir.create("process-watch-line-ends-");
		await Bun.write(dir.join("key.txt"), `${key}\n`);
		await Bun.write(
			dir.join("agent", "secrets.yml"),
			// One line of each key is a secret of its own: masked first, it would hide the key around it.
			[CRLF_KEY, KEY, "middlekeypart"]
				.map(content => `- type: plain\n  content: ${JSON.stringify(content)}\n`)
				.join(""),
		);
		const asked = Promise.withResolvers<JudgmentRequest>();
		const noticed = Promise.withResolvers<unknown>();
		vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(async request => {
			asked.resolve(request);
			const answer = { type: "choice", choice: "stalled", probabilities: { stalled: 1 }, confidence: 1 };
			const answers = { p0: answer } as never;
			return { api: "fake", provider: "fake", model: "judge", answers, usage: tokenUsage(0, 0) };
		});
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "t1", name: toolName, arguments: printing[toolName] }] },
				...Array.from({ length: 4 }, () => ({ content: ["Waiting."] })),
			],
		});
		const settings = Settings.isolated({
			"secrets.enabled": "on",
			"compaction.enabled": false,
			"bashInterceptor.enabled": false,
			"async.processWatch.enabled": true,
			"async.processWatch.schedule": [0.01],
			"async.processWatch.everySeconds": 3600,
		});
		auth = createInMemoryAuthStorage();
		auth.keys.setRuntime("anthropic", "test-key");
		const opened = await createAgentSession({
			...bareSessionOptions(),
			cwd: dir.path(),
			agentDir: dir.join("agent"),
			sessionManager: SessionManager.inMemory(dir.path()),
			authStorage: auth,
			modelRegistry: new ModelRegistry(auth, dir.join("models.yml"), { settings }),
			settings,
			model: MODEL,
			toolNames: [toolName],
		});
		session = opened.session;
		session.agent.streamFn = mock.stream;
		const { yieldQueue } = session;
		const enqueue = yieldQueue.enqueue.bind(yieldQueue);
		vi.spyOn(yieldQueue, "enqueue").mockImplementation((kind, ...rest) => {
			if (kind === PROCESS_WATCH_MESSAGE_TYPE) noticed.resolve(rest[0]);
			return enqueue(kind, ...rest);
		});
		let steered = false;
		session.subscribe(event => {
			// A message sent meanwhile moves the call to the background, once its output is in.
			if (steered || event.type !== "tool_execution_update") return;
			if (!JSON.stringify(event.partialResult.content).includes("tail 2")) return;
			steered = true;
			void session?.steer("carry on");
		});
		await session.prompt("start it");
		const { processes } = (await asked.promise).state as { processes: { last_output?: string }[] };
		const notice = JSON.stringify(await noticed.promise);

		expect(processes[0]?.last_output).toContain("tail 2");
		expect(processes[0]?.last_output).not.toMatch(LEAK);
		expect(notice).toContain("tail 2");
		expect(notice).not.toMatch(LEAK);
	});

	it("looks at a job that starts after the session's last tool call ended", async () => {
		const seen = await look({ late: true, options: { process: process("bun run dev") } });

		expect(seen.request).toContain("bun run dev");
		expect(seen.notice).toContain("bg1");
	});

	it("masks a vibe turn's message and worker name before the job label and id are cut", async () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: TOKEN }]);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => finishedVibeRun(options));
		manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const parent = vibeParent(manager, { getAgentId: () => "Lead", obfuscate: text => obfuscator.obfuscate(text) });

		const spawned = await VibeSessionRegistry.global().spawn(parent, {
			cli: "fast",
			name: `${"W".repeat(36)}${TOKEN}`,
			prompt: `Log in to the staging admin panel with password ${TOKEN} and check it`,
		});
		const job = manager.getJob(spawned.jobId)!;
		await job.promise;

		expect(job.label).toContain("Log in to the staging");
		expect(job.label).not.toMatch(LEAK);
		expect(job.id).toContain("WWWW");
		expect(job.id).not.toMatch(LEAK);
	});

	it("masks a vibe worker's activity before it is cut to the progress text the watch reads", async () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: TOKEN }]);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			options.onProgress?.({
				index: options.index,
				id: options.id,
				agent: options.agent.name,
				agentSource: options.agent.source,
				status: "running",
				task: options.task,
				lastIntent: `${"d".repeat(85)} ${TOKEN}`,
				recentTools: [],
				recentOutput: [],
				toolCount: 1,
				requests: 1,
				tokens: 0,
				cost: 0,
				durationMs: 0,
			});
			return finishedVibeRun(options);
		});
		manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const parent = vibeParent(manager, { getAgentId: () => "Lead", obfuscate: text => obfuscator.obfuscate(text) });

		const spawned = await VibeSessionRegistry.global().spawn(parent, { cli: "fast", prompt: "Check the login" });
		const job = manager.getJob(spawned.jobId)!;
		await job.promise;

		expect(job.progressText).toContain("dddd");
		expect(job.progressText).not.toMatch(LEAK);
	});

	it.each(["dispatched", "started while its call streams"])(
		"masks a task's name before the job id is derived from it: %s",
		async how => {
			// Cleaning a name for use as an id drops the punctuation, and with it any match.
			const secret = "hunter.front+hunter.back/pw";
			const obfuscator = new SecretObfuscator([{ type: "plain", content: secret }]);
			mockDiscovery([testAgent()]);
			const started = Promise.withResolvers<string>();
			vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
				started.resolve(options.id!);
				return taskResult(options.id!);
			});
			manager = new AsyncJobManager({ onJobComplete: async () => {} });
			const tool = await TaskTool.create(
				taskSession(
					{ "task.batch": true },
					{
						asyncJobManager: manager,
						getAgentId: () => "Lead",
						obfuscate: (text: string) => obfuscator.obfuscate(text),
					},
				),
			);
			const args = { context: "ctx", tasks: [{ name: `login ${secret}`, agent: "task", task: "Log in." }] };
			if (how !== "dispatched") {
				const stream = await tool.speculation.stream.open({
					coordinator: { authorizeLaunch: async () => ({ allowed: true }) },
					parentToolCallId: "t1",
				});
				stream!.update({ type: "toolCall", id: "t1", name: "task", arguments: {} }, JSON.stringify(args));
				await started.promise;
				stream!.finalize({ toolCall: { type: "toolCall", id: "t1", name: "task", arguments: {} }, args });
			}
			await tool.execute("t1", args);

			const id = await started.promise;
			const job = manager.getJob(id)!;
			await job.promise;
			expect(job.id).toStartWith("login");
			expect(job.id).not.toMatch(LEAK);
			expect(job.label).not.toMatch(LEAK);
		},
	);

	it("masks an extension job's label and intent before they are cut to one line", () => {
		const registered: { label: string; intent?: string }[] = [];
		const obfuscator = new SecretObfuscator([
			{ type: "plain", content: TOKEN },
			{ type: "plain", content: KEY },
		]);
		startExtensionJob(
			{
				manager: {
					register: (_type, label, _run, options) => {
						registered.push({ label, intent: options?.intent });
						return "ext";
					},
				},
				mask: text => obfuscator.obfuscate(text),
				ownerId: "Lead",
				settings: undefined,
				sessionManager: SessionManager.inMemory(),
			},
			`${"d".repeat(105)} ${TOKEN} e`,
			async () => "done",
			{ intent: `Using ${KEY}` },
		);

		const { label, intent } = registered[0]!;
		expect(label).toContain("dddd");
		expect(label).not.toMatch(LEAK);
		expect(intent).toContain("Using");
		expect(intent).not.toMatch(LEAK);
	});

	it("masks an extension job's progress before it is cut to its newest part", async () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: TOKEN }]);
		manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const id = startExtensionJob(
			{
				manager,
				mask: text => obfuscator.obfuscate(text),
				ownerId: "Lead",
				settings: undefined,
				sessionManager: SessionManager.inMemory(),
			},
			"sync",
			async job => {
				// The cut falls inside the secret and leaves its second half first in the text.
				await job.reportProgress(`${TOKEN}${"d".repeat(DEFAULT_MAX_BYTES - "hunterback-pw".length)}`);
				return "done";
			},
		);
		const job = manager.getJob(id)!;
		await job.promise;

		expect(job.progressText).toContain("dddd");
		expect(job.progressText).not.toMatch(LEAK);
	});

	it("masks an extension agent's activity before it is cut to the progress text the watch reads", async () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: TOKEN }]);
		manager = new AsyncJobManager({ onJobComplete: async () => {} });
		const { jobId } = await startExtensionAgent(
			{
				manager,
				mask: text => obfuscator.obfuscate(text),
				ownerId: "Lead",
				settings: undefined,
				sessionManager: SessionManager.inMemory(),
				registry: AgentRegistry.global(),
				bus: () => IrcBus.global(),
				lifecycle: undefined,
				outputManager: new AgentOutputManager(() => null),
				emitFrame: () => {},
				cwd: "/repo",
				onTeardown: () => () => {},
			},
			{ name: "Helper" },
			async agent => {
				agent.setActivity(`${"d".repeat(105)} ${TOKEN}`);
				return "done";
			},
		);
		const job = manager.getJob(jobId)!;
		await job.promise;

		expect(job.progressText).toContain("dddd");
		expect(job.progressText).not.toMatch(LEAK);
	});

	it("masks a call's intent before its lines are joined", () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: KEY }]);
		const message = createAssistantMessage("");
		message.content = [{ type: "toolCall", id: "t1", name: "bash", arguments: {}, intent: `Using ${KEY}` }];

		const intent = resolveToolCallIntent([message], "t1", text => obfuscator.obfuscate(text));
		expect(intent).toContain("Using");
		expect(intent).not.toMatch(LEAK);
	});
});
