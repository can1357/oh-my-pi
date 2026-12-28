/** A value a secret pattern found in one text stays masked in every text a look sends, once that text is gone too. */
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { tokenUsage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import type { AsyncJobRun } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { LineJournal, runJobOutputs } from "@oh-my-pi/pi-coding-agent/async/job-output";
import { ProcessWatch } from "@oh-my-pi/pi-coding-agent/async/process-watch";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { SessionSecrets } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { cfgSecretsEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { buildTitleDriftTurns } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { PROCESS_WATCH_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { TaskTool } from "@oh-my-pi/pi-coding-agent/task";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import type { AgentProgress } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { cfgAsyncProcessWatchSchedule } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { DEFAULT_MAX_BYTES } from "@oh-my-pi/pi-coding-agent/tools/streaming-output";
import { VibeSessionRegistry } from "@oh-my-pi/pi-coding-agent/vibe/runtime";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { finishedVibeRun, vibeParent } from "./helpers/Ucodingagen20";
import { bareSessionOptions } from "./helpers/sdk-bare-session";
import { assistantMsg, userMsg } from "./utilities";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const VALUE = "hunterfront-hunterback-pw";
const REVEALED = `PASSWORD=${VALUE}`;
/** Any part of the value a cut could leave behind. */
const LEAK = /hunter/;
const PATTERN = { type: "regex" as const, content: "(?<=PASSWORD=)\\S+" };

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
});

/** A real session whose `secrets.yml` holds {@link PATTERN}, with the watch on. */
async function open(
	dir: TempDir,
	overrides: Record<string, unknown> = {},
	options: Partial<CreateAgentSessionOptions> = {},
) {
	await Bun.write(
		dir.join("agent", "secrets.yml"),
		`- type: ${PATTERN.type}\n  content: ${JSON.stringify(PATTERN.content)}\n`,
	);
	const settings = Settings.isolated({
		"secrets.enabled": "on",
		"compaction.enabled": false,
		"bashInterceptor.enabled": false,
		"async.processWatch.enabled": true,
		"async.processWatch.schedule": [0.01],
		"async.processWatch.everySeconds": 3600,
		...overrides,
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
		toolNames: ["read"],
		...options,
	});
	session = opened.session;
	return { session: opened.session, settings };
}

/**
 * The first look whose state holds `marker`: what the judge was sent, and the notice the session queued.
 * `requests` holds every request up to then.
 */
function nextLook(watched: AgentSession, marker: string) {
	const asked = Promise.withResolvers<string>();
	const noticed = Promise.withResolvers<string>();
	const requests: string[] = [];
	vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(async request => {
		const state = JSON.stringify(request);
		requests.push(state);
		if (state.includes(marker)) asked.resolve(state);
		const answer = { type: "choice", choice: "stalled", probabilities: { stalled: 1 }, confidence: 1 };
		const answers = Object.fromEntries(Object.keys(request.questions).map(id => [id, answer])) as never;
		return { api: "fake", provider: "fake", model: "judge", answers, usage: tokenUsage(0, 0) };
	});
	const { yieldQueue } = watched;
	const enqueue = yieldQueue.enqueue.bind(yieldQueue);
	vi.spyOn(yieldQueue, "enqueue").mockImplementation((kind, ...rest) => {
		if (kind === PROCESS_WATCH_MESSAGE_TYPE && JSON.stringify(rest[0]).includes(marker)) {
			noticed.resolve(JSON.stringify(rest[0]));
		}
		return enqueue(kind, ...rest);
	});
	return async () => ({ request: await asked.promise, notice: await noticed.promise, requests });
}

/** The file of a saved session to switch to. */
async function otherSession(dir: TempDir): Promise<string> {
	const other = SessionManager.create(dir.path(), dir.join("sessions"));
	other.appendMessage(userMsg("another session"));
	await other.ensureOnDisk();
	await other.close();
	return other.getSessionFile()!;
}

/** A job body that runs until it is stopped, after `start`. */
const running =
	(start?: (report: (text: string) => Promise<void>) => Promise<void>): AsyncJobRun =>
	async ({ signal, reportProgress }) => {
		const stopped = Promise.withResolvers<string>();
		signal.addEventListener("abort", () => stopped.resolve("stopped"), { once: true });
		await start?.(text => reportProgress(text));
		return await stopped.promise;
	};

const progress = (options: executorModule.ExecutorOptions, fields: Partial<AgentProgress>): AgentProgress => ({
	index: options.index,
	id: options.id,
	agent: options.agent.name,
	agentSource: options.agent.source,
	status: "running",
	task: options.task,
	recentTools: [],
	recentOutput: [],
	toolCount: 1,
	requests: 1,
	tokens: 0,
	cost: 0,
	durationMs: 0,
	...fields,
});

describe("a found value in job texts that are cut when stored", () => {
	it.each<[string, string, Record<string, unknown>, string]>([
		[
			"an eval label",
			"eval",
			{
				language: "js",
				// The label is the first line, cut at 117 characters: inside the value.
				code: `void ["${"a".repeat(91)}", "${VALUE}"];\nconsole.log("tail " + (1 + 1)); await Promise.withResolvers().promise;`,
				timeout: 60,
			},
			"aaaa",
		],
		[
			"the id of a command moved to the background",
			"bash",
			{ command: `echo ${VALUE}; echo tail $((1 + 1)); sleep 30`, timeout: 60 },
			"echo tail",
		],
		["the id of a command left running with &", "bash", { command: `./hold.sh ${VALUE} &` }, "hold.sh"],
	])("is masked in %s", async (_where, toolName, args, marker) => {
		await using dir = await TempDir.create("process-watch-found-cut-");
		await Bun.write(dir.join("hold.sh"), "#!/bin/sh\nexec sleep 30\n");
		await fs.chmod(dir.join("hold.sh"), 0o755);
		const { session: opened } = await open(dir, {}, { toolNames: [toolName] });
		const mock = createMockModel({
			responses: [
				{ content: [{ type: "toolCall", id: "t1", name: toolName, arguments: args }] },
				...Array.from({ length: 6 }, () => ({ content: ["Waiting."] })),
			],
		});
		opened.agent.streamFn = mock.stream;
		const look = nextLook(opened, marker);
		let steered = false;
		opened.subscribe(event => {
			// A message sent meanwhile moves the call to the background.
			if (steered || event.type !== "tool_execution_update") return;
			if (!JSON.stringify(event.partialResult.content).includes("tail 2")) return;
			steered = true;
			void opened.steer("carry on");
		});
		// The prompt shows the value before the job starts. The run may wait for the job, which nothing ends.
		opened.prompt(`the login is ${REVEALED}`).catch(() => {});
		const seen = await look();

		expect(seen.request).not.toMatch(LEAK);
		expect(seen.notice).not.toMatch(LEAK);
	});

	it("is masked in an extension job's label, intent and progress", async () => {
		await using dir = await TempDir.create("process-watch-found-extension-");
		let context: ExtensionContext | undefined;
		const { session: opened } = await open(
			dir,
			{},
			{
				extensions: [
					pi => {
						pi.on("before_agent_start", (_event, ctx) => {
							context = ctx;
						});
					},
				],
			},
		);
		await opened.extensionRunner!.emitBeforeAgentStart("hi", undefined, []);
		opened.obfuscator!.obfuscate(REVEALED);
		const look = nextLook(opened, "llll");
		const stop = Promise.withResolvers<string>();

		context!.startAsyncJob!(
			`${"l".repeat(105)} ${VALUE} e`,
			async job => {
				// The cut falls inside the value and leaves its second half first in the text.
				await job.reportProgress(`${VALUE}${"d".repeat(DEFAULT_MAX_BYTES - "hunterback-pw".length)}`);
				return await stop.promise;
			},
			{ intent: `${"i".repeat(105)} ${VALUE} e` },
		);
		const seen = await look();
		stop.resolve("done");

		expect(seen.request).toContain("iiii");
		expect(seen.request).toContain("dddd");
		expect(seen.request).not.toMatch(LEAK);
		expect(seen.notice).not.toMatch(LEAK);
	});

	it("is masked in a vibe turn's label, worker name and activity", async () => {
		await using dir = await TempDir.create("process-watch-found-vibe-");
		const create = vi.spyOn(TaskTool, "create");
		const { session: opened } = await open(dir, {}, { toolNames: ["task"] });
		const { obfuscate } = create.mock.calls[0]![0];
		opened.obfuscator!.obfuscate(REVEALED);
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			options.onProgress?.(progress(options, { lastIntent: `${"d".repeat(85)} ${VALUE}` }));
			return finishedVibeRun(options);
		});
		manager = new AsyncJobManager({ onJobComplete: async () => {} });

		const spawned = await VibeSessionRegistry.global().spawn(
			vibeParent(manager, { getAgentId: () => "Lead", obfuscate }),
			{
				cli: "fast",
				name: `${"W".repeat(36)}${VALUE}`,
				prompt: `Log in to the staging admin panel with password ${VALUE} and check it`,
			},
		);
		const job = manager.getJob(spawned.jobId)!;
		await job.promise;

		expect(job.label).toContain("Log in to the staging");
		expect(job.label).not.toMatch(LEAK);
		expect(job.id).toContain("WWWW");
		expect(job.id).not.toMatch(LEAK);
		expect(job.progressText).toContain("dddd");
		expect(job.progressText).not.toMatch(LEAK);
	});

	it("is kept out of a look at a vibe worker's argument preview, which job views still show", async () => {
		const obfuscator = new SecretObfuscator([PATTERN]);
		obfuscator.setRecordingFoundValues(true);
		obfuscator.obfuscate(REVEALED);
		const mask = (text: string) => obfuscator.obfuscateShown(text);
		const reported = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(executorModule, "runSubprocess").mockImplementation(async options => {
			// The executor cut the preview inside the value.
			options.onProgress?.(progress(options, { currentTool: "bash", currentToolArgs: "login hunterfront-hunt…" }));
			reported.resolve();
			await release.promise;
			return finishedVibeRun(options);
		});
		const jobs = new AsyncJobManager({ onJobComplete: async () => {} });
		manager = jobs;

		const spawned = await VibeSessionRegistry.global().spawn(
			vibeParent(jobs, { getAgentId: () => "Lead", obfuscate: mask }),
			{ cli: "fast", prompt: "Check the login" },
		);
		await reported.promise;
		const asked = Promise.withResolvers<string>();
		const watch = new ProcessWatch({
			settings: Settings.isolated({
				"async.processWatch.enabled": true,
				"async.processWatch.schedule": [0.01],
				"async.processWatch.everySeconds": 3600,
			}),
			runningJobs: () => jobs.getRunningJobs({ ownerId: "Lead" }),
			onJobStarted: () => () => {},
			judge: () => ({
				label: "fake",
				judge: async request => {
					asked.resolve(JSON.stringify(request.state));
					throw new Error("no answer");
				},
			}),
			recent: () => [],
			mask,
			notify: () => {},
		});
		watch.poke();
		const state = await asked.promise;
		watch.dispose();
		const job = jobs.getJob(spawned.jobId)!;
		const shown = job.progressText;
		release.resolve();
		await job.promise;

		expect(state).toContain('"last_output":"bash"');
		expect(state).not.toMatch(LEAK);
		expect(shown).toBe("bash login hunterfront-hunt…");
	});
});

describe("found values and the session's secrets", () => {
	it.each<[string, (session: AgentSession, settings: Settings, target: string) => Promise<unknown>]>([
		["/tree", (opened, _settings, target) => opened.navigateTree(target)],
		[
			"a Hide Secrets change",
			async (_opened, settings) => {
				const { reconfigure } = SessionSecrets.prototype;
				const replaced = Promise.withResolvers<void>();
				vi.spyOn(SessionSecrets.prototype, "reconfigure").mockImplementation(function (this: SessionSecrets) {
					const done = reconfigure.call(this);
					replaced.resolve(done);
					return done;
				});
				cfgSecretsEnabled.override(settings, "auto");
				await replaced.promise;
			},
		],
	])("stay known to a running job's looks after %s", async (_what, change) => {
		await using dir = await TempDir.create("process-watch-found-replaced-");
		const { session: opened, settings } = await open(dir, { "async.processWatch.schedule": [3600] });
		opened.sessionManager.appendMessage(userMsg("hello"));
		const target = opened.sessionManager.appendMessage(assistantMsg("hi"));
		opened.sessionManager.appendMessage(userMsg("print the login"));
		const before = opened.obfuscator!;
		before.obfuscate(REVEALED);
		const look = nextLook(opened, "login");
		opened.asyncJobManager!.register("bash", "job", running(), {
			id: "bg1",
			ownerId: opened.getAgentId()!,
			process: { command: `login ${VALUE}`, cwd: "/repo", pids: () => [] },
		});

		await change(opened, settings, target);
		expect(opened.obfuscator).toBeDefined();
		expect(opened.obfuscator).not.toBe(before);
		// The job's first look comes only now.
		cfgAsyncProcessWatchSchedule.override(settings, [0.01]);
		const seen = await look();

		expect(seen.request).not.toMatch(LEAK);
		expect(seen.notice).not.toMatch(LEAK);
	});

	it.each<[string, (session: AgentSession, dir: TempDir) => Promise<unknown>]>([
		["a new session", opened => opened.newSession()],
		["a switch to another session", async (opened, dir) => opened.switchSession(await otherSession(dir))],
		["a branch", opened => opened.branch(opened.getUserMessagesForBranching()[0]!.entryId)],
	])("never leave in clear from a look that was reading a job's output at %s", async (_what, change) => {
		await using dir = await TempDir.create("process-watch-found-in-flight-");
		const { session: opened } = await open(
			dir,
			{},
			{ sessionManager: SessionManager.create(dir.path(), dir.join("sessions")) },
		);
		opened.sessionManager.appendMessage(userMsg("hello"));
		opened.obfuscator!.obfuscate(REVEALED);
		const look = nextLook(opened, "bun run fresh");
		const reading = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const ownerId = opened.getAgentId()!;
		opened.asyncJobManager!.register("bash", "job", running(), {
			id: "old",
			ownerId,
			process: { command: `login ${VALUE}`, cwd: "/repo", pids: () => [] },
			outputs: {
				list: async () => {
					reading.resolve();
					await gate.promise;
					return [];
				},
				readLines: async () => undefined,
				readTail: async () => undefined,
			},
		});
		await reading.promise;

		await change(opened, dir);
		gate.resolve();
		// Looks never overlap, so the one that was reading has ended when this job's look is made.
		opened.asyncJobManager!.register("bash", "job", running(), {
			id: "fresh",
			ownerId,
			process: { command: "bun run fresh", cwd: "/repo", pids: () => [] },
		});
		const { requests } = await look();

		expect(requests.join("\n")).not.toMatch(LEAK);
		expect(requests).toHaveLength(1);
	});

	it("never leave in clear from the outgoing conversation while a switch is under way", async () => {
		await using dir = await TempDir.create("process-watch-found-mid-switch-");
		const asked = Promise.withResolvers<void>();
		const { session: opened } = await open(
			dir,
			{},
			{
				sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
				extensions: [
					pi => {
						// The secrets are the resumed session's by now, the conversation still the outgoing one's.
						pi.on("session_switch", async () => {
							opened.asyncJobManager!.register("bash", "job", running(), {
								id: "fresh",
								ownerId: opened.getAgentId()!,
								process: { command: "bun run fresh", cwd: "/repo", pids: () => [] },
							});
							// The session's own watch runs on real timers, and a look that is not made signals nothing.
							await Promise.race([asked.promise, Bun.sleep(100)]);
						});
					},
				],
			},
		);
		opened.agent.replaceMessages([userMsg(`log in with ${VALUE}`)]);
		opened.obfuscator!.obfuscate(REVEALED);
		const look = nextLook(opened, "bun run fresh");
		void look().then(() => asked.resolve());

		expect(await opened.switchSession(await otherSession(dir))).toBe(true);
		const { requests } = await look();

		expect(requests.join("\n")).not.toMatch(LEAK);
	});

	it("are dropped by a new session", async () => {
		await using dir = await TempDir.create("process-watch-found-new-session-");
		const { session: opened } = await open(dir);
		opened.obfuscator!.obfuscate(REVEALED);
		expect(opened.obfuscator!.obfuscateShown(`login ${VALUE}`)).not.toMatch(LEAK);

		await opened.newSession();
		expect(opened.obfuscator!.obfuscateShown(`login ${VALUE}`)).toBe(`login ${VALUE}`);
	});

	it("are dropped for another transcript and return when the switch to it rolls back", async () => {
		await using dir = await TempDir.create("process-watch-found-rollback-");
		await Bun.write(
			dir.join("secrets.yml"),
			`- type: ${PATTERN.type}\n  content: ${JSON.stringify(PATTERN.content)}\n`,
		);
		const settings = Settings.isolated({ "secrets.enabled": "on" });
		const secrets = new SessionSecrets(settings, dir.path(), () => dir.path(), dir.path());
		await secrets.load([]);
		secrets.setRecordingFoundValues(true);
		const { obfuscator, foundValues } = secrets;
		obfuscator!.obfuscate(REVEALED);

		await secrets.load([]);
		expect(secrets.obfuscator!.obfuscateShown(`login ${VALUE}`)).toBe(`login ${VALUE}`);
		secrets.restore(obfuscator, foundValues);
		expect(secrets.obfuscator!.obfuscateShown(`login ${VALUE}`)).not.toMatch(LEAK);

		// Switched off while another transcript was active: the rollback must not bring the values back.
		await secrets.load([]);
		secrets.setRecordingFoundValues(false);
		secrets.restore(obfuscator, foundValues);
		expect(secrets.obfuscator!.obfuscateShown(`login ${VALUE}`)).toBe(`login ${VALUE}`);
		secrets.dispose();
	});
});

it.each(["before the job starts", "while the job runs"])(
	"masks a value in every text of a look that no longer shows where it was found: %s",
	async when => {
		const obfuscator = new SecretObfuscator([PATTERN]);
		obfuscator.setRecordingFoundValues(true);
		if (when === "before the job starts") obfuscator.obfuscate(REVEALED);
		const mask = (text: string) => obfuscator.obfuscateShown(text);
		const journal = new LineJournal();
		journal.push(`printed ${VALUE}\n`);
		const jobs = new AsyncJobManager({ onJobComplete: async () => {} });
		manager = jobs;
		const ownerId = "Lead";
		jobs.register("bash", "job", running(), {
			id: `bg1-${VALUE}`,
			ownerId,
			intent: `Using ${VALUE}`,
			process: { command: `login ${VALUE}`, cwd: "/repo", pids: () => [] },
			outputs: runJobOutputs(journal, undefined, mask),
		});
		const reported = Promise.withResolvers<void>();
		jobs.register(
			"extension",
			`Label ${VALUE}`,
			running(async report => {
				await report(`reported ${VALUE}`);
				reported.resolve();
			}),
			{ id: "bg2", ownerId },
		);
		await reported.promise;
		if (when === "while the job runs") obfuscator.obfuscate(REVEALED);

		const said: AgentMessage = { role: "user", content: `said ${VALUE}`, attribution: "user", timestamp: 1 };
		const asked = Promise.withResolvers<string>();
		const watch = new ProcessWatch({
			settings: Settings.isolated({
				"async.processWatch.enabled": true,
				"async.processWatch.schedule": [0.01],
				"async.processWatch.everySeconds": 3600,
			}),
			runningJobs: () => jobs.getRunningJobs({ ownerId }),
			onJobStarted: () => () => {},
			judge: () => ({
				label: "fake",
				judge: async request => {
					asked.resolve(JSON.stringify(request));
					throw new Error("no answer");
				},
			}),
			recent: () => buildTitleDriftTurns([said], mask),
			mask,
			notify: () => {},
		});
		watch.poke();
		const request = await asked.promise;
		watch.dispose();

		for (const text of ["bg1-", "Using ", "login ", "printed ", "Label ", "reported ", "said "]) {
			expect(request).toContain(text);
		}
		expect(request).not.toMatch(LEAK);
	},
);
