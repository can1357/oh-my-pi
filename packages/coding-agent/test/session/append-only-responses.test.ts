/**
 * A GPT-6.2 session on OpenAI Responses binds reasoning to its prompt prefix: every request must repeat every
 * earlier input item byte for byte, so a change goes at the end of the input instead of into the leading
 * developer items, the top-level tools or the request-level reasoning. Each row drives a session through one
 * cause of a rewrite, at a gateway and at api.openai.com, and checks the GPT-6.2 requests. The same rows run on
 * Claude Opus 5.5 and GPT-6.1, which are not append-only: their models get no prefix record, and each of their
 * requests carries none of the append-only items and declares the tools its build produced.
 */
import { expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type AgentTool, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { isAppendOnlyResponsesModel, modelSupportsVideoRead } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type CreateAgentSessionOptions, createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { parseSessionContent } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgDefaultThinkingLevel, cfgPersonality } from "@oh-my-pi/pi-coding-agent/session/settings";
import { cfgTodoEnabled, cfgToolsMaxTimeout } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { tagImageAttachmentSource } from "@oh-my-pi/pi-coding-agent/utils/image-source";
import { type } from "@oh-my-pi/omptype";
import { isRecord, TempDir, withTimeout } from "@oh-my-pi/pi-utils";
import type { RestartInput, RestartResult } from "../fixtures/append-only-restart-process";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { asGlobalFetch } from "../helpers/fetch-mock";
import {
	apiOpenAIModelsYml,
	appendOnlyGatewayModelsYml,
	continuesResponsesPrefix,
	firstResponsesDifference,
	GATEWAY,
	type GatewayRequest,
	gatewaySessionOptions,
	heldOpen,
	messagesTextAnswer,
	messagesToolCallAnswer,
	OPENAI_BASE_URL,
	RESPONSES_GATEWAY_BASE_URL,
	type ResponsesInputItem,
	responsesTextAnswer,
	responsesToolCallAnswer,
	textOf,
} from "../helpers/openai-gateway";

const MINUTE = 60_000;
const GPT62 = "gpt-6.2-sol";
const GPT61 = "gpt-6.1-sol";
const OPUS = "claude-opus-5-5";
const TARGETS = [
	{ name: "gpt-6.2-sol gateway", model: GPT62, direct: false },
	{ name: "gpt-6.2-sol api.openai.com", model: GPT62, direct: true },
	{ name: OPUS, model: OPUS, direct: false },
	{ name: GPT61, model: GPT61, direct: false },
] as const;
type Target = (typeof TARGETS)[number];
const APPEND_ONLY_TARGETS = TARGETS.filter(target => target.model === GPT62);
const PRAGMATIC = "Pragmatic, direct senior engineer";

interface WireRequest extends GatewayRequest {
	model: string;
	previous_response_id?: string;
}

interface RecordedRequest {
	body: WireRequest;
	/** The body with a chained request's anchored input put back in front of its delta. */
	logical: WireRequest;
	compact: boolean;
	/** What the request's build produced, as the payload hook saw it just before the request went out. */
	built?: BuiltParts;
}

type Reply = (request: WireRequest, turn: number, messages: boolean) => Response | Promise<Response> | undefined;

/**
 * Answers the gateway's Messages and Responses paths, the platform Responses endpoint and both compaction
 * endpoints, since one session can change providers. A chained platform request is rebuilt into its logical
 * input from the earlier input and the output items its anchor's reply streamed. `extension` records what the
 * provider built for each request, from the payload hook that runs just before the request is sent.
 */
function captureRequests(reply?: Reply) {
	const requests: RecordedRequest[] = [];
	const anchors = new Map<string, ResponsesInputItem[]>();
	const errors: string[] = [];
	let waiters: Array<{ count: number; resolve(): void }> = [];
	let built: BuiltParts | undefined;
	const extension: ExtensionFactory = pi => {
		pi.on("before_provider_request", event => {
			built = builtParts(event.payload);
		});
	};
	const spy = vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(async (url, init) => {
			const address = String(url);
			if (address === new URL(OPENAI_BASE_URL).origin && init?.method === "HEAD") return new Response(null);
			const messages = address === `${GATEWAY}/v1/messages`;
			const responses = [OPENAI_BASE_URL, RESPONSES_GATEWAY_BASE_URL].some(base => address === `${base}/responses`);
			const compact = [OPENAI_BASE_URL, RESPONSES_GATEWAY_BASE_URL].some(
				base => address === `${base}/responses/compact`,
			);
			if (!messages && !responses && !compact) {
				errors.push(address);
				throw new Error(`Unexpected request to ${address}`);
			}
			const body = JSON.parse(requestBodyText(init) ?? "{}") as WireRequest;
			const anchor = body.previous_response_id && anchors.get(body.previous_response_id);
			if (body.previous_response_id && !anchor) {
				errors.push(`Unknown response anchor ${body.previous_response_id}`);
				throw new Error(errors.at(-1));
			}
			const logical = anchor ? { ...body, input: [...anchor, ...(body.input ?? [])] } : body;
			requests.push({ body, logical, compact, built });
			// A request no payload hook saw (a compaction summary) has no build to compare.
			built = undefined;
			for (const waiter of waiters) if (requests.length >= waiter.count) waiter.resolve();
			waiters = waiters.filter(waiter => requests.length < waiter.count);
			if (compact)
				return Response.json({ output: [{ type: "compaction", encrypted_content: "fixture-compaction" }] });
			const turn = requests.length;
			const response =
				(await reply?.(body, turn, messages)) ??
				(messages ? messagesTextAnswer(turn, `seen ${turn}`) : responsesTextAnswer(turn, `seen ${turn}`));
			if (responses && address === `${OPENAI_BASE_URL}/responses` && response.ok) {
				const stream = await response.clone().text();
				const output: ResponsesInputItem[] = [];
				for (const frame of stream.split("\n\n")) {
					if (!frame.startsWith("data: {")) continue;
					const event = JSON.parse(frame.slice(6));
					if (event.type === "response.output_item.done") {
						// Response IDs and lifecycle status are not replayed as input.
						const { id: _id, status: _status, ...item } = event.item;
						output.push(item);
					}
					if (event.type === "response.completed") {
						anchors.set(event.response.id, [...(logical.input ?? []), ...output]);
					}
				}
			}
			return response;
		}),
	);
	/** Resolves once `count` requests were sent; fails the row after `ms`. */
	const untilRequests = (count: number, ms = 8_000): Promise<void> => {
		if (requests.length >= count) return Promise.resolve();
		const reached = Promise.withResolvers<void>();
		waiters.push({ count, resolve: reached.resolve });
		return withTimeout(reached.promise, ms, `Expected ${count} requests`);
	};
	return { requests, errors, untilRequests, extension, restore: () => spy.mockRestore() };
}

async function writeModels(dir: TempDir, target: Target, customize?: Row["modelsYml"]): Promise<void> {
	// The platform endpoint keeps its own chaining default instead of the gateway's opt-out.
	const models = target.direct
		? apiOpenAIModelsYml().replace("    compat:\n      statefulResponses: false\n", "")
		: appendOnlyGatewayModelsYml();
	await Bun.write(dir.join("models.yml"), customize ? customize(models) : models);
}

function findModel(registry: ModelRegistry, id: string): Model {
	const model = registry.find(id === OPUS ? "anthropic" : "openai", id);
	if (!model) throw new Error(`Missing model ${id}`);
	return model;
}

/** What a row's steps drive besides the session: the clock and the requests sent so far. */
interface Harness {
	setClock(minutes: number): void;
	untilRequests(count: number): Promise<void>;
}

interface SessionFixture extends Harness {
	session: AgentSession;
	settings: Settings;
	registry: ModelRegistry;
	dir: TempDir;
}

async function withSession(
	dir: TempDir,
	target: Target,
	options: CreateAgentSessionOptions,
	steps: (fixture: SessionFixture) => Promise<void>,
	harness: Harness,
): Promise<void> {
	const authStorage = createInMemoryAuthStorage();
	const registry = new ModelRegistry(authStorage, dir.join("models.yml"));
	const settings = options.settings ?? Settings.isolated(defaultSettings);
	try {
		const { session } = await createAgentSession({
			...gatewaySessionOptions(dir),
			sessionManager: SessionManager.create(dir.path(), dir.join("sessions")),
			toolNames: ["read", "bash"],
			contextFiles: [{ path: dir.join("AGENTS.md"), content: "Check the build output." }],
			skills: [],
			...options,
			authStorage,
			modelRegistry: registry,
			settings,
			model: findModel(registry, target.model),
		});
		try {
			await steps({ session, settings, registry, dir, ...harness });
		} finally {
			await session.dispose();
		}
	} finally {
		authStorage.close();
	}
}

const defaultSettings = {
	"providers.cacheRetention": "long",
	"compaction.enabled": false,
	"compaction.supersedeReads": false,
	"compaction.dropUseless": false,
	"retry.enabled": false,
	"features.unexpectedStopDetection": "none",
} as const;

type RestartStep = {
	before?(sessionFile: string, setClock: SessionFixture["setClock"]): Promise<void>;
} & (
	| {
			options: CreateAgentSessionOptions | (() => Promise<CreateAgentSessionOptions>);
			drive(fixture: SessionFixture): Promise<void>;
	  }
	| { child: Pick<RestartInput, "appendSystemPrompt" | "prompt"> }
);

interface Row {
	modelsYml?(models: string): string;
	options?: CreateAgentSessionOptions;
	drive(fixture: SessionFixture): Promise<void>;
	reply?: Reply;
	restarts?: RestartStep[];
	assert?(requests: RecordedRequest[], fixture: SessionFixture): void;
	/** Rows with an explicit boundary or retry compare their own request pairs. */
	customPrefix?: boolean;
	/** Omit when the row needs to check bytes before rejecting an extra request. */
	count?: number;
}

function inventory(
	name: string,
	scenario: (target: Target, dir: TempDir) => Row,
	targets: readonly Target[] = TARGETS,
): void {
	for (const target of targets) {
		it(`${name} / ${target.name}`, async () => {
			using dir = TempDir.createSync("@pi-append-only-");
			const row = scenario(target, dir);
			await writeModels(dir, target, row.modelsYml);
			const capture = captureRequests(row.reply);
			const withCapture = (options: CreateAgentSessionOptions): CreateAgentSessionOptions => ({
				...options,
				extensions: [...(options.extensions ?? []), capture.extension],
			});
			const realNow = Date.now.bind(Date);
			const clock = vi.spyOn(Date, "now");
			const setClock = (minutes: number) => clock.mockImplementation(() => realNow() + minutes * MINUTE);
			const harness: Harness = { setClock, untilRequests: count => capture.untilRequests(count) };
			try {
				const verify = async (fixture: SessionFixture) => {
					expect(capture.errors, "requests outside the scripted routes or missing chain anchors").toEqual([]);
					const { requests } = capture;
					if (row.count !== undefined) {
						expect(
							requests.map(request => request.body.model),
							"request count or routing differs",
						).toHaveLength(row.count);
					}
					const primary = requests.filter(request => !request.compact && request.body.model === GPT62);
					const controls = requests.filter(request => request.body.model !== GPT62);
					if (controls.length) expectControlRequests(controls, fixture);
					if (target.model === GPT62) {
						expect(primary.length, "no main request used GPT-6.2").toBeGreaterThan(0);
						if (target.direct && name === "effort-change") {
							expect(
								primary.some(request => request.body.previous_response_id),
								"platform requests did not chain",
							).toBe(true);
						}
						if (!row.customPrefix) expectSequence(primary.map(request => request.logical));
						row.assert?.(requests, fixture);
					}
				};
				let sessionFile: string | undefined;
				let firstSession: SessionFixture | undefined;
				await withSession(
					dir,
					target,
					withCapture(row.options ?? {}),
					async fixture => {
						firstSession = fixture;
						await row.drive(fixture);
						if (!row.restarts) {
							await verify(fixture);
							return;
						}
						await fixture.session.sessionManager.flush();
						sessionFile = fixture.session.sessionManager.getSessionFile();
					},
					harness,
				);
				if (row.restarts) {
					if (!sessionFile || !firstSession) throw new Error("Expected a persisted session to restart");
					for (const [index, step] of row.restarts.entries()) {
						const last = index === row.restarts.length - 1;
						await step.before?.(sessionFile, setClock);
						if ("child" in step) {
							const run = await restartInChild(dir, target, sessionFile, capture.requests.length, step.child);
							capture.requests.push(...run.requests.map(body => ({ body, logical: body, compact: false })));
							// A child reads the transcript from disk; the first fixture supplies the snapshot identity.
							if (last) await verify(firstSession);
							continue;
						}
						const options = typeof step.options === "function" ? await step.options() : step.options;
						const manager = await SessionManager.open(sessionFile, dir.join("sessions"));
						await withSession(
							dir,
							target,
							withCapture({ ...options, sessionManager: manager }),
							async fixture => {
								await step.drive(fixture);
								await manager.flush();
								if (last) await verify(fixture);
							},
							harness,
						);
					}
				}
			} finally {
				clock.mockRestore();
				capture.restore();
			}
		}, 60_000);
	}
}

async function restartInChild(
	dir: TempDir,
	target: Target,
	sessionFile: string,
	turnOffset: number,
	step: Pick<RestartInput, "appendSystemPrompt" | "prompt">,
): Promise<RestartResult> {
	const out = dir.join("restart-request.json");
	const input: RestartInput = {
		cwd: dir.path(),
		model: target.model,
		direct: target.direct,
		sessionFile,
		turnOffset,
		out,
		settings: defaultSettings,
		...step,
	};
	const child = Bun.spawn(
		[
			process.execPath,
			path.join(import.meta.dir, "../fixtures/append-only-restart-process.ts"),
			JSON.stringify(input),
		],
		{
			cwd: dir.path(),
			// The child reads the same home directory as this process, so both build the same system prompt.
			env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, TZ: "UTC" },
			stdin: "ignore",
			stdout: "ignore",
			stderr: "pipe",
		},
	);
	const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited]);
	if (exitCode !== 0) throw new Error(`The restart process exited with ${exitCode}: ${stderr}`);
	return (await Bun.file(out).json()) as RestartResult;
}

/** The parts of a request its model's build decides: the tools, and the `configuration_update` items it carries. */
interface BuiltParts {
	tools: unknown;
	configurationUpdates: unknown[];
}

function builtParts(body: unknown): BuiltParts {
	const request = isRecord(body) ? body : {};
	const input = Array.isArray(request.input) ? request.input : [];
	return structuredClone({
		tools: request.tools,
		configurationUpdates: input.filter(item => isRecord(item) && item.type === "configuration_update"),
	});
}

/**
 * A model that is not append-only gets no prefix record, and none of its requests carries a hidden prompt change, a
 * hidden tool addition or an `additional_tools` item. Each request a payload hook saw sends the tools and
 * `configuration_update` items its own build produced: GPT-6.1 plans effort updates of its own.
 */
function expectControlRequests(controls: RecordedRequest[], { session }: SessionFixture): void {
	expect(
		responsePrefixRecords(session).filter(
			entry =>
				!(
					entry.type === "custom" &&
					isRecord(entry.data) &&
					String(entry.data.modelKey).startsWith(`openai/${GPT62} `)
				),
		),
		"a prefix record of a model that is not append-only",
	).toEqual([]);
	const hidden = session.messages.flatMap(message =>
		message.role === "custom" &&
		(message.customType === "system-prompt-change" || message.customType === "additional-tools")
			? [textOf(message.content)]
			: [],
	);
	for (const [index, request] of controls.entries()) {
		const label = `control request ${index + 1} (${request.body.model})`;
		const items: unknown[] = [...(request.body.input ?? []), ...(request.body.messages ?? [])];
		expect(
			items.filter(
				item =>
					(isRecord(item) && item.type === "additional_tools") || hidden.some(text => textOf(item).includes(text)),
			),
			`${label} carries an append-only item`,
		).toEqual([]);
		if (request.built) expect(builtParts(request.body), `${label} differs from its build`).toEqual(request.built);
	}
}

function expectUnchangedTools(earlier: WireRequest, later: WireRequest, label: string): void {
	expect(firstResponsesDifference({ tools: earlier.tools }, { tools: later.tools }), label).toBeUndefined();
}

function expectPrefix(earlier: GatewayRequest, later: GatewayRequest): void {
	expect({
		continues: continuesResponsesPrefix(earlier, later),
		difference: firstResponsesDifference(earlier, later),
	}).toEqual({ continues: true, difference: undefined });
}

function expectSequence(requests: GatewayRequest[]): void {
	for (const [i, request] of requests.entries()) {
		if (i > 0) expectPrefix(requests[i - 1]!, request);
	}
}

function tail(before: GatewayRequest, after: GatewayRequest): ResponsesInputItem[] {
	return (after.input ?? []).slice(before.input?.length ?? 0);
}

function wireNotices(before: GatewayRequest, after: GatewayRequest): ResponsesInputItem[] {
	return tail(before, after).filter(item => item.role === "developer");
}

/** One developer item is appended before the new user turn, naming every part, and the session keeps it hidden. */
function expectPromptChange(
	before: GatewayRequest,
	after: GatewayRequest,
	session: AgentSession,
	...parts: string[]
): void {
	const appended = tail(before, after);
	const notices = appended.filter(item => item.role === "developer");
	expect(notices.length, `number of appended developer items for ${parts.join(", ")}`).toBe(1);
	for (const part of parts) expect(textOf(notices), "appended developer text").toContain(part);
	expect(appended.indexOf(notices[0]!), "the prompt-change item must precede the new user turn").toBeLessThan(
		appended.findLastIndex(item => item.role === "user"),
	);
	expect(
		session.messages.filter(message => message.role === "custom" && message.customType === "system-prompt-change"),
		"hidden prompt-change records",
	).toMatchObject([{ display: false }]);
}

function logical(requests: RecordedRequest[]): WireRequest[] {
	return requests.filter(request => !request.compact && request.body.model === GPT62).map(request => request.logical);
}

/**
 * A setting override also makes the session's settings listener queue a rebuild of its own, after the explicit
 * one. Tool-registry mutations run in order, so a no-op mutation queued once the explicit rebuild is done settles
 * after the listener's. Without it the listener's rebuild can land after a later model switch and render the new
 * model into the `<workstation>` block of a prompt the switch kept, or not, by timing.
 */
async function settlePromptRebuilds(session: AgentSession): Promise<void> {
	await session.runToolRegistryMutation(async () => undefined);
}

async function changePersonality({ session, settings }: SessionFixture): Promise<void> {
	cfgPersonality.override(settings, "pragmatic");
	await session.refreshBaseSystemPrompt();
	await settlePromptRebuilds(session);
}

inventory("settings-change", () => ({
	count: 4,
	async drive(fixture) {
		const { session, setClock } = fixture;
		await session.prompt("First turn.");
		await changePersonality(fixture);
		setClock(1);
		await session.prompt("After the setting changes.");
		setClock(7);
		await session.prompt("Seven minutes later.");
		setClock(70);
		await session.prompt("After the cache expires.");
	},
	assert(requests, { session }) {
		const [first, changed, later, lapsed] = logical(requests);
		expectPromptChange(first!, changed!, session, PRAGMATIC);
		expect(wireNotices(changed!, later!), "extra developer item seven minutes later").toEqual([]);
		expect(wireNotices(later!, lapsed!), "extra developer item after lapse").toEqual([]);
	},
}));

inventory("forced-rebuild replaceSkills", (_target, dir) => ({
	count: 3,
	async drive({ session }) {
		await session.prompt("First turn.");
		const replace = session.skillRediscoveryHost().replaceSkills;
		if (!replace) throw new Error("Expected fixed, replaceable skills");
		await replace([
			{
				name: "release-guide",
				description: "Check the release checklist.",
				filePath: dir.join("SKILL.md"),
				baseDir: dir.path(),
				source: "project",
			},
		]);
		await session.prompt("After replacing skills.");
		await session.prompt("One more turn.");
	},
	assert(requests, { session }) {
		const [first, changed] = logical(requests);
		expectPromptChange(first!, changed!, session, "Check the release checklist.");
	},
}));

inventory("forced-rebuild /add-dir", (_target, dir) => ({
	count: 3,
	async drive({ session }) {
		await session.prompt("First turn.");
		const added = dir.join("added-workspace");
		await fs.mkdir(added);
		await session.sessionManager.addWorkspaceDirectory(added);
		await session.refreshBaseSystemPrompt();
		await session.prompt("After adding a directory.");
		await session.prompt("One more turn.");
	},
	assert(requests, { session }) {
		const [first, changed] = logical(requests);
		expectPromptChange(first!, changed!, session, "added-workspace");
	},
}));

const GUIDE = "<guide>Check the parser before editing.</guide>";
const CHANGED_GUIDE = "<guide>Check the renderer before editing.</guide>";
// (a) the hook's block changes, (b) a follow-up joins the hook's run, (b2) a wake and a job result start runs
// after base rebuilds, without the hook: the wake reads that the block is gone, (c) the block goes, (d) the block
// stays.
for (const kind of ["a", "b", "b2", "c", "d"] as const) {
	inventory(`extension-prompt (${kind})`, () => {
		let guide: string | undefined = GUIDE;
		const firstSent = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const extension: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => {
				if (guide !== undefined) return { systemPrompt: [...event.systemPrompt, guide] };
			});
		};
		return {
			count: kind === "b2" ? 3 : 2,
			options: { extensions: [extension] },
			reply(_request, turn, messages) {
				if (kind !== "b" || turn !== 1) return undefined;
				firstSent.resolve();
				return heldOpen(
					messages ? messagesTextAnswer(turn, "seen 1") : responsesTextAnswer(turn, "seen 1"),
					releaseFirst.promise,
				);
			},
			async drive({ session, untilRequests }) {
				if (kind === "b") {
					const run = session.prompt("First turn.");
					try {
						await firstSent.promise;
						await session.followUp("Continue this run.", undefined, { synthetic: true });
					} finally {
						releaseFirst.resolve();
						await run;
					}
					await session.waitForIdle();
					return;
				}
				await session.prompt("First turn.");
				if (kind === "a") guide = CHANGED_GUIDE;
				if (kind === "c") guide = undefined;
				if (kind === "b2") {
					await session.refreshBaseSystemPrompt();
					await session.deliverIrcMessage({
						id: "wake-1",
						from: "Peer",
						to: MAIN_AGENT_ID,
						body: "Check the run.",
						ts: Date.now(),
					});
					await session.waitForIdle();
					const jobs = session.asyncJobManager;
					if (!jobs) throw new Error("Expected the session job manager");
					await session.refreshBaseSystemPrompt();
					jobs.register("bash", "build", async () => "build passed", { id: "job-1", ownerId: MAIN_AGENT_ID });
					await untilRequests(3);
					await session.waitForIdle();
					return;
				}
				await session.prompt("Second turn.");
			},
			assert(requests, { session }) {
				const [first, second, third] = logical(requests);
				expect(textOf(first!.input), "the first request lacks the hook's guide").toContain(GUIDE);
				if (kind === "a") expectPromptChange(first!, second!, session, "Check the renderer before editing.");
				else if (kind === "c" || kind === "b2") expectPromptChange(first!, second!, session, "guide");
				else expect(wireNotices(first!, second!), "unexpected developer item for the same hook output").toEqual([]);
				if (third) expect(wireNotices(second!, third), "background delivery added a developer item").toEqual([]);
			},
		};
	});
}

// A turn-only override (`before_agent_start`) ends with its turn. A run the agent starts itself afterwards, here a
// custom message that triggers a turn, runs on the base prompt: it reads that the override's block is gone.
inventory(
	"wake after a turn-only override",
	() => {
		const extension: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, GUIDE] }));
		};
		return {
			count: 2,
			options: { extensions: [extension] },
			async drive({ session }) {
				await session.prompt("First turn.");
				await session.refreshBaseSystemPrompt();
				await session.sendCustomMessage(
					{ customType: "build-check", content: "Check the build again.", display: false, attribution: "agent" },
					{ triggerTurn: true },
				);
				await session.waitForIdle();
			},
			assert(requests, { session }) {
				const [first, wake] = logical(requests);
				expect(textOf(first!.input), "the first request lacks the override's guide").toContain(GUIDE);
				expectPromptChange(first!, wake!, session, "guide");
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// A continuation that drains queued input (`continue` with `queuedOnly`, as the session's queued-message drain
// runs it) starts a run too: after a turn-only override, it reads that the override's block is gone.
inventory(
	"queued continuation after a turn-only override",
	() => {
		const extension: ExtensionFactory = pi => {
			pi.on("before_agent_start", event => ({ systemPrompt: [...event.systemPrompt, GUIDE] }));
		};
		return {
			count: 2,
			options: { extensions: [extension] },
			async drive({ session }) {
				await session.prompt("First turn.");
				await session.refreshBaseSystemPrompt();
				session.agent.followUp({
					role: "custom",
					customType: "build-check",
					content: "Check the build again.",
					display: false,
					attribution: "agent",
					timestamp: Date.now(),
				});
				await session.agent.continue(undefined, { queuedOnly: true });
				await session.waitForIdle();
			},
			assert(requests, { session }) {
				const [first, queued] = logical(requests);
				expect(textOf(first!.input), "the first request lacks the override's guide").toContain(GUIDE);
				expectPromptChange(first!, queued!, session, "guide");
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// A queued message delivered at the run's stop boundary starts its turn through `before_agent_start` too: after a
// turn-only override, it reads that the override's block is gone before its model call.
inventory(
	"stop-boundary follow-up after a turn-only override",
	() => {
		const firstSent = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		// Only the first prompt's turn gets the override; the follow-up's preparation ends it.
		const extension: ExtensionFactory = pi => {
			pi.on("before_agent_start", event =>
				event.prompt.includes("First turn") ? { systemPrompt: [...event.systemPrompt, GUIDE] } : undefined,
			);
		};
		return {
			count: 2,
			options: { extensions: [extension] },
			reply(_request, turn) {
				if (turn !== 1) return undefined;
				firstSent.resolve();
				return heldOpen(responsesTextAnswer(turn, "seen 1"), releaseFirst.promise);
			},
			async drive({ session }) {
				const run = session.prompt("First turn.");
				try {
					await firstSent.promise;
					await session.followUp("Continue this run.");
				} finally {
					releaseFirst.resolve();
					await run;
				}
				await session.waitForIdle();
			},
			assert(requests, { session }) {
				const [first, followUp] = logical(requests);
				expect(textOf(first!.input), "the first request lacks the override's guide").toContain(GUIDE);
				expectPromptChange(first!, followUp!, session, "guide");
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

const BUILD_NOTE = "Check the build output.";
const EDITED_NOTE = "Check the build output and its logs.";

// A payload hook that edits the leading developer items the same way on every request: the next turn sends no
// prompt change that reverts the edit, and its leading developer items are the edited ones the first turn sent.
inventory(
	"payload-hook edit on every request",
	() => {
		const extension: ExtensionFactory = pi => {
			pi.on("before_provider_request", event => {
				const payload = event.payload;
				if (!isRecord(payload) || !Array.isArray(payload.input)) return undefined;
				let edited = false;
				const input = payload.input.map(item => {
					if (!isRecord(item) || item.role !== "developer" || typeof item.content !== "string") return item;
					if (!item.content.includes(BUILD_NOTE)) return item;
					edited = true;
					return { ...item, content: item.content.replaceAll(BUILD_NOTE, EDITED_NOTE) };
				});
				return edited ? { ...payload, input } : undefined;
			});
		};
		return {
			count: 2,
			options: { extensions: [extension] },
			async drive({ session }) {
				await session.prompt("First turn.");
				await session.prompt("Second turn.");
			},
			assert(requests) {
				const [first, second] = logical(requests);
				expect(textOf(first!.input), "the hook's edit of the first request").toContain(EDITED_NOTE);
				expect(wireNotices(first!, second!), "a prompt change reverted the hook's edit").toEqual([]);
				expect(textOf(second!.input), "the second request's leading developer items").not.toContain(BUILD_NOTE);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

function lookupTool(pattern = false): AgentTool {
	return {
		name: "lookup_record",
		label: "Look up record",
		description: "Find a record by its key.",
		parameters: type({ i: "string", key: pattern ? /^[A-Z]+$/ : "string" }),
		async execute() {
			return { content: [{ type: "text", text: "lookup completed" }], details: undefined };
		},
	};
}

function expectAddedTool(before: GatewayRequest, after: GatewayRequest, name: string): void {
	const added = tail(before, after).filter(item => item.type === "additional_tools");
	expect(added, `appended declaration for ${name}`).toMatchObject([{ role: "developer", tools: [{ name }] }]);
	expect(JSON.stringify(added), "an added tool must not request strict decoding or carry a pattern").not.toMatch(
		/"(?:strict|pattern)":/,
	);
}

for (const pattern of [false, true]) {
	inventory(pattern ? "tool-added-with-pattern" : "tool-added", () => ({
		count: 3,
		async drive({ session }) {
			await session.prompt("First turn.");
			await session.refreshRpcHostTools([lookupTool(pattern)]);
			await session.prompt("After adding the tool.");
			await session.prompt("One more turn.");
		},
		assert(requests) {
			const [first, added, later] = logical(requests);
			expectAddedTool(first!, added!, "lookup_record");
			expect(
				later!.input?.filter(item => item.type === "additional_tools"),
				"added declaration repeated",
			).toHaveLength(1);
		},
	}));
}

function call(turn: number, messages: boolean, name: string, args: Record<string, unknown>): Response {
	return messages ? messagesToolCallAnswer(turn, name, args) : responsesToolCallAnswer(turn, name, args);
}

/** The same tool, mounted as a bash tool command instead of declared at the top level. */
function mountedLookupTool(): AgentTool {
	return { ...lookupTool(), loadMode: "discoverable" };
}

/**
 * The removed tool left the advertised roster but stays a mounted tool command, which the fallback resolver runs
 * for a call by its exact name: only the refusal of a kept declaration stops that call.
 */
function expectMountedOnly(session: AgentSession, name: string): void {
	expect(session.getMountedToolCommandNames(), `${name} is not a mounted tool command`).toContain(name);
	expect(session.getActiveToolNames(), `${name} is still in the advertised roster`).not.toContain(name);
}

/** The function outputs of `request` as sent, for checking what a call returned. */
function sentOutputs(request: WireRequest): string {
	return (request.input ?? [])
		.filter(item => item.type === "function_call_output")
		.map(item => JSON.stringify(item))
		.join("");
}

const REMOVED_TOOL_REFUSAL = "Tool lookup_record not found";

inventory("tool-removed", target => {
	// On GPT-6.2 the removed tool stays executable through the fallback resolver; the controls keep their requests.
	const mounted = target.model === GPT62;
	return {
		count: 3,
		reply(_request, turn, messages) {
			return turn === 2 ? call(turn, messages, "lookup_record", { i: "Look up a record", key: "A" }) : undefined;
		},
		async drive({ session }) {
			await session.refreshRpcHostTools([lookupTool()]);
			await session.prompt("First turn.");
			await session.refreshRpcHostTools(mounted ? [mountedLookupTool()] : []);
			if (mounted) expectMountedOnly(session, "lookup_record");
			await session.prompt("Try the removed tool.");
		},
		assert(requests, { session }) {
			const [first, removed, result] = logical(requests);
			expect(first!.tools, "the removed tool was not first declared").toContainEqual(
				expect.objectContaining({ name: "lookup_record" }),
			);
			expect(removed!.tools, "the removed tool was no longer declared").toContainEqual(
				expect.objectContaining({ name: "lookup_record" }),
			);
			expect(
				session.messages.find(message => message.role === "toolResult" && message.toolName === "lookup_record"),
				"the removed tool's call was not refused",
			).toMatchObject({ isError: true });
			const sent = sentOutputs(result!);
			expect(sent, "the refusal sent to the provider").not.toContain("lookup completed");
			expect(sent, "the refusal text sent to the provider").toContain(REMOVED_TOOL_REFUSAL);
		},
	};
});

inventory("tool-added-by-settings", () => ({
	count: 3,
	options: {
		toolNames: ["read", "bash", "todo"],
		settings: Settings.isolated({ ...defaultSettings, "todo.enabled": false }),
	},
	async drive({ session, settings, setClock }) {
		await session.prompt("First turn.");
		cfgTodoEnabled.override(settings, true);
		await session.reconcileBuiltinTools();
		await settlePromptRebuilds(session);
		await session.prompt("After enabling the todo tool.");
		setClock(7);
		await session.prompt("Seven minutes later.");
	},
	assert(requests) {
		const [first, early, later] = logical(requests);
		expect(first!.tools, "todo was declared before it was enabled").not.toContainEqual(
			expect.objectContaining({ name: "todo" }),
		);
		const changed = [early!, later!].find(request => request.input?.some(item => item.type === "additional_tools"));
		if (!changed) throw new Error("Enabling todo did not append an additional_tools declaration");
		expectAddedTool(first!, changed, "todo");
	},
}));

inventory("declaration-changed", () => ({
	count: 3,
	async drive({ session, settings, setClock }) {
		await session.prompt("First turn.");
		cfgToolsMaxTimeout.override(settings, 120);
		await session.reconcileBuiltinTools();
		await settlePromptRebuilds(session);
		await session.prompt("After changing the bash timeout.");
		setClock(7);
		await session.prompt("Seven minutes later.");
	},
	assert(requests) {
		const [first, ...later] = logical(requests);
		for (const [index, request] of later.entries()) {
			expectUnchangedTools(first!, request, `request ${index + 2} redeclared a changed tool`);
		}
		expect(
			logical(requests)
				.flatMap(request => request.input ?? [])
				.filter(item => item.type === "additional_tools"),
			"a changed declaration was added again as a new tool",
		).toEqual([]);
	},
}));

/** Tool results branch entries marked pruned, which a later request would send blanked. */
function prunedResults(session: AgentSession): SessionEntry[] {
	return session.sessionManager
		.getBranch()
		.filter(
			entry =>
				entry.type === "message" && entry.message.role === "toolResult" && entry.message.prunedAt !== undefined,
		);
}

function outputs(request: WireRequest): ResponsesInputItem[] | undefined {
	return request.input?.filter(item => item.type === "function_call_output");
}

for (const idle of [false, true]) {
	inventory(idle ? "idle-flush" : "per-turn-prune", () => {
		let advanceDuringReply: (() => void) | undefined;
		return {
			count: idle ? 6 : 4,
			options: { settings: Settings.isolated({ ...defaultSettings, "compaction.supersedeReads": true }) },
			reply(_request, turn, messages) {
				if (turn === 1 || turn === (idle ? 3 : 2))
					return call(turn, messages, "read", { i: "Read the fixture", path: "note.txt" });
				if (idle && turn === 5) advanceDuringReply?.();
				return undefined;
			},
			async drive({ session, dir, setClock }) {
				await Bun.write(dir.join("note.txt"), "The original read result.\n".repeat(8));
				if (!idle) {
					await session.prompt("Read the same file twice in this run.");
					await session.prompt("Continue using both read results.");
					return;
				}
				await session.prompt("Read the fixture.");
				// Keep the stale result outside the warm prune window.
				await session.prompt(
					`Read the fixture again.\n${"Retain this separation from the first tool result. ".repeat(1100)}`,
				);
				// Maintenance measures idle time from the newest message, so the clock moves once turn five streams.
				advanceDuringReply = () => setClock(91);
				await session.prompt("Check the retained results before maintenance.");
				await session.prompt("Resume after the idle flush interval.");
			},
			assert(requests, { session }) {
				const requests62 = logical(requests);
				const firstResult = requests62[1];
				const secondResult = requests62[idle ? 3 : 2];
				const later = requests62.at(-1);
				expect(JSON.stringify(outputs(firstResult!)), "first read result was not delivered").toContain(
					"The original read result.",
				);
				expect(outputs(secondResult!), "both read calls did not return outputs").toHaveLength(2);
				expect(outputs(later!), "a read result was blanked").toEqual(outputs(secondResult!));
				expect(prunedResults(session), "a prunedAt marker was persisted").toEqual([]);
			},
		};
	});
}

// A result its tool flags useless (grep with no match) is a prune candidate. The pruning guard for prefix-bound
// models prunes only a candidate with a zero-token suffix; an empty error turn after the sent result leaves it one.
inventory("per-turn-prune zero-token suffix", () => ({
	count: 3,
	options: {
		toolNames: ["read", "bash", "grep"],
		settings: Settings.isolated({ ...defaultSettings, "compaction.dropUseless": true }),
	},
	reply(_request, turn, messages) {
		if (turn === 1)
			return call(turn, messages, "grep", { i: "Search the empty folder", pattern: "zq9", path: "empty" });
		if (turn === 2)
			return Response.json(
				{ error: { code: "overloaded_error", message: "Service unavailable: overloaded" } },
				{ status: 503, headers: { "x-should-retry": "false" } },
			);
		return undefined;
	},
	async drive({ session, dir }) {
		await fs.mkdir(dir.join("empty"));
		await session.prompt("Search the empty folder.");
		await session.prompt("Continue after the failed request.");
	},
	assert(requests, { session }) {
		const [, sent, later] = logical(requests);
		expect(outputs(sent!), "the grep result was not sent").toHaveLength(1);
		expect(outputs(later!), "a sent grep result was blanked").toEqual(outputs(sent!));
		expect(prunedResults(session), "a prunedAt marker was persisted").toEqual([]);
	},
}));

// GPT-6.1 prunes a superseded read after its own turn. GPT-6.2's record still holds that result: switch away,
// prune, switch back must send it unchanged.
inventory(
	"per-turn-prune after a model switch",
	() => ({
		count: 5,
		options: { settings: Settings.isolated({ ...defaultSettings, "compaction.supersedeReads": true }) },
		reply(_request, turn, messages) {
			return turn <= 2 ? call(turn, messages, "read", { i: "Read the fixture", path: "note.txt" }) : undefined;
		},
		async drive({ session, registry, dir }) {
			await Bun.write(dir.join("note.txt"), "The original read result.\n".repeat(8));
			await session.prompt("Read the same file twice in this run.");
			await session.setModel(findModel(registry, GPT61));
			await session.prompt("Continue on GPT-6.1.");
			await session.setModel(findModel(registry, GPT62));
			await session.prompt("Return to GPT-6.2.");
		},
		assert(requests, { session }) {
			expect(
				requests.map(request => request.body.model),
				"model stints",
			).toEqual([GPT62, GPT62, GPT62, GPT61, GPT62]);
			const [, , both, back] = logical(requests);
			expect(outputs(both!), "both read calls did not return outputs").toHaveLength(2);
			expect(outputs(back!), "a read result was blanked").toEqual(outputs(both!));
			expect(prunedResults(session), "a prunedAt marker was persisted").toEqual([]);
		},
	}),
	APPEND_ONLY_TARGETS,
);

const MCP_CREDENTIALS = {
	type: "mcp",
	server_label: "records",
	server_url: "https://mcp.example.test/mcp",
	authorization: "Bearer mcp-token",
};

/** A payload hook that gives a request an MCP server with credentials while `active()` holds: it keeps no prefix. */
function credentialHook(active: () => boolean): ExtensionFactory {
	return pi => {
		pi.on("before_provider_request", event => {
			const payload = event.payload;
			if (!active() || !isRecord(payload)) return undefined;
			return { ...payload, tools: [...(Array.isArray(payload.tools) ? payload.tools : []), MCP_CREDENTIALS] };
		});
	};
}

// A first request that keeps no prefix (its tools carry MCP credentials) still keeps its system prompt: a prompt
// change before the next request goes as one appended item, and the leading developer items stay.
inventory(
	"prompt change after a first request that keeps no prefix",
	() => {
		let credentials = true;
		return {
			count: 2,
			customPrefix: true,
			options: { extensions: [credentialHook(() => credentials)] },
			async drive(fixture) {
				await fixture.session.prompt("First turn.");
				credentials = false;
				await changePersonality(fixture);
				await fixture.session.prompt("After the setting changes.");
			},
			assert(requests, { session }) {
				const [first, changed] = logical(requests);
				expect(first!.tools, "the first request's tools").toContainEqual(MCP_CREDENTIALS);
				expectPromptChange(first!, changed!, session, PRAGMATIC);
				expect(
					firstResponsesDifference({ input: first!.input }, { input: changed!.input }),
					"the next request's input repeats the first's",
				).toBeUndefined();
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

// A payload hook that puts an item first on every request, the first one included, only shifts the system prompt
// blocks: the first request keeps the prefix, and a prompt change before the next goes as one appended item. A
// chained platform request sends only the input after its anchor, which already starts with the hook's item.
for (const role of ["user", "developer"] as const) {
	inventory(
		`${role} item a payload hook puts first from the first request`,
		() => {
			const front = { role, content: `A ${role} item the hook puts first.` };
			const extension: ExtensionFactory = pi => {
				pi.on("before_provider_request", event => {
					const payload = event.payload;
					if (!isRecord(payload) || !Array.isArray(payload.input)) return undefined;
					if (payload.previous_response_id) return undefined;
					return { ...payload, input: [front, ...payload.input] };
				});
			};
			return {
				count: 2,
				customPrefix: true,
				options: { extensions: [extension] },
				async drive(fixture) {
					await fixture.session.prompt("First turn.");
					await changePersonality(fixture);
					await fixture.session.prompt("After the setting changes.");
				},
				assert(requests, { session }) {
					const [first, changed] = logical(requests);
					expect(first!.input?.[0], "the first request's first item").toEqual(front);
					expect(responsePrefixRecords(session), "the prefix records").toHaveLength(1);
					expectPromptChange(first!, changed!, session, PRAGMATIC);
					expectSequence([first!, changed!]);
				},
			};
		},
		APPEND_ONLY_TARGETS,
	);
}

// A session whose every request keeps no prefix still binds its system prompt and every item it sent: even the idle
// flush, which prunes a superseded read once the provider cache is cold, leaves it.
inventory(
	"idle-flush when no request keeps a prefix",
	() => {
		let advanceDuringReply: (() => void) | undefined;
		return {
			count: 6,
			customPrefix: true,
			options: {
				settings: Settings.isolated({ ...defaultSettings, "compaction.supersedeReads": true }),
				extensions: [credentialHook(() => true)],
			},
			reply(_request, turn, messages) {
				if (turn === 1 || turn === 3)
					return call(turn, messages, "read", { i: "Read the fixture", path: "note.txt" });
				if (turn === 5) advanceDuringReply?.();
				return undefined;
			},
			async drive({ session, dir, setClock }) {
				await Bun.write(dir.join("note.txt"), "The original read result.\n".repeat(8));
				await session.prompt("Read the fixture.");
				// Keep the stale result outside the warm prune window.
				await session.prompt(
					`Read the fixture again.\n${"Retain this separation from the first tool result. ".repeat(1100)}`,
				);
				// Maintenance measures idle time from the newest message, so the clock moves once turn five streams.
				advanceDuringReply = () => setClock(91);
				await session.prompt("Check the retained results before maintenance.");
				await session.prompt("Resume after the idle flush interval.");
			},
			assert(requests, { session }) {
				const requests62 = logical(requests);
				const [first, , , secondResult] = requests62;
				expect(first!.tools, "the requests' tools").toContainEqual(MCP_CREDENTIALS);
				expect(outputs(secondResult!), "both read calls did not return outputs").toHaveLength(2);
				expect(outputs(requests62.at(-1)!), "a read result was blanked").toEqual(outputs(secondResult!));
				expect(prunedResults(session), "a prunedAt marker was persisted").toEqual([]);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

for (const off of [false, true]) {
	inventory(off ? "thinking-off" : "effort-change", () => ({
		count: 3,
		async drive({ session }) {
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("First turn at high effort.");
			session.setThinkingLevel(off ? ThinkingLevel.Off : ThinkingLevel.Low);
			await session.prompt("After adjusting effort.");
			await session.prompt("One more turn.");
		},
		assert(requests) {
			const [first, changed, later] = logical(requests);
			expect(first!.reasoning, "baseline effort").toMatchObject({ effort: "high" });
			expect(
				tail(first!, changed!).filter(item => item.type === "configuration_update"),
				"effort update at the tail",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
			expect(
				later!.input?.filter(item => item.type === "configuration_update"),
				"effort update was dropped or repeated",
			).toHaveLength(1);
			if (off)
				expect(JSON.stringify(requests), "Off sent a none effort or a Juice item").not.toMatch(
					/"effort":"none"|Juice:/,
				);
		},
	}));
}

function withoutStrict(request: WireRequest): WireRequest {
	return {
		...request,
		tools: request.tools?.map(tool =>
			isRecord(tool) ? Object.fromEntries(Object.entries(tool).filter(([key]) => key !== "strict")) : tool,
		),
	};
}

function strictRefusal(name: unknown): Response {
	return Response.json(
		{ error: { message: `Invalid schema for function '${String(name)}': strict mode unsupported` } },
		{ status: 400 },
	);
}

function strictFallbackRow(target: Target, restart: boolean): Row {
	return {
		count: (target.model === OPUS ? 4 : 5) + Number(restart),
		customPrefix: true,
		reply(request, turn, messages) {
			if (turn !== 3 || messages) return undefined;
			const tool = request.tools?.find(tool => isRecord(tool) && tool.strict === true);
			if (!isRecord(tool)) throw new Error("The refused request had no strict tool");
			return strictRefusal(tool.name);
		},
		async drive({ session }) {
			await session.prompt("First request with strict tools.");
			await session.refreshRpcHostTools([lookupTool(true)]);
			await session.prompt("Request with the new tool.");
			await session.prompt("Request refused for its strict tools.");
			await session.prompt("Request after the fallback.");
		},
		restarts: restart
			? [
					{
						options: {},
						async drive({ session }) {
							await session.refreshRpcHostTools([lookupTool(true)]);
							await session.prompt("Request after restarting.");
						},
					},
				]
			: undefined,
		assert(requests) {
			const [first, added, rejected, retry, later, resumed] = logical(requests);
			const loose = withoutStrict(first!);
			if (resumed) expectPrefix({ ...later!, tools: loose.tools }, resumed);
			expect(
				first!.tools?.some(tool => isRecord(tool) && tool.strict === true),
				"first request has no strict declaration",
			).toBe(true);
			expectSequence([first!, added!, rejected!]);
			expectAddedTool(first!, added!, "lookup_record");
			expectPrefix({ ...rejected!, tools: loose.tools }, retry!);
			expectPrefix(retry!, { ...rejected!, tools: loose.tools });
			expectPrefix(retry!, later!);
			const { input: _input, previous_response_id: _anchor, ...rejectedBody } = rejected!;
			const { input: _retryInput, previous_response_id: _retryAnchor, ...retryBody } = retry!;
			expect(retryBody, "the retry changed request fields other than strict declarations").toEqual({
				...rejectedBody,
				tools: loose.tools,
			});
		},
	};
}

inventory("strict-fallback", target => strictFallbackRow(target, false));
inventory("strict-fallback restart", target => strictFallbackRow(target, true));

/** The custom entries that record a GPT-6.2 session's accepted Responses prefix. */
function responsePrefixRecords(session: AgentSession) {
	return session.sessionManager
		.getBranch()
		.filter(entry => entry.type === "custom" && entry.customType === "openai-responses-prefix");
}

for (const { name, message, grammar } of [
	{ name: "unnamed strict-schema error", message: "mixed values for 'strict'", grammar: false },
	{ name: "compiled grammar overflow", message: "The compiled grammar is too large.", grammar: true },
]) {
	inventory(
		`first request retries without strict after ${name}`,
		() => ({
			customPrefix: true,
			modelsYml: grammar
				? models =>
						models.replace(
							"compat: {supportsDeveloperRole: true}",
							"compat: {supportsDeveloperRole: true, retryWithoutStrictOnGrammarError: true}",
						)
				: undefined,
			reply(_request, turn) {
				if (turn === 1) {
					return Response.json({ error: { type: "invalid_request_error", message } }, { status: 400 });
				}
			},
			async drive({ session }) {
				expect(responsePrefixRecords(session)).toHaveLength(0);
				await session.prompt("First request with strict tools.");
			},
			assert(requests, { session }) {
				const [rejected, retry] = logical(requests);
				expect(rejected!.tools).toContainEqual(expect.objectContaining({ strict: true }));
				const expected = withoutStrict(rejected!);
				expectPrefix(expected, retry ?? {});
				expectPrefix(retry!, expected);
				expect(requests, "one refused request and one retry").toHaveLength(2);
				const records = responsePrefixRecords(session);
				expect(records).toHaveLength(1);
				expect(records[0]).toMatchObject({ data: { tools: expected.tools } });
			},
		}),
		APPEND_ONLY_TARGETS,
	);
}

for (const added of [true, false]) {
	inventory(
		added ? "strict-fallback ignores an additional tool" : "strict-fallback ignores an unknown tool",
		() => {
			const tool = lookupTool(true);
			const rejectedName = added ? tool.name : "unknown_record";
			let recordsBefore: SessionEntry[] = [];
			// Read before the first session closes: a child restart verifies against that closed fixture.
			let recordsAfter: SessionEntry[] = [];
			return {
				customPrefix: true,
				reply(_request, turn) {
					return turn === 3 ? strictRefusal(rejectedName) : undefined;
				},
				async drive({ session }) {
					await session.prompt("First request with strict tools.");
					if (added) await session.refreshRpcHostTools([tool]);
					await session.prompt("Before the refused request.");
					recordsBefore = responsePrefixRecords(session);
					await session.prompt("Request refused for a tool outside the kept declarations.");
					await session.prompt("First request after the refusal.");
					await session.prompt("Second request after the refusal.");
					recordsAfter = responsePrefixRecords(session);
				},
				restarts: added
					? [
							{
								options: {},
								async drive({ session }) {
									await session.refreshRpcHostTools([tool]);
									await session.prompt("After reopening with the additional tool.");
								},
							},
						]
					: [{ child: { prompt: "After restarting." } }],
				assert(requests) {
					const [first, before, rejected, ...later] = logical(requests);
					for (const [index, request] of later.entries()) {
						expectUnchangedTools(rejected!, request, `request ${index + 1} after the 400`);
					}
					expectUnchangedTools(first!, rejected!, "first request and refused request");
					expect(later, "two more turns and a restart, with no strict fallback retry").toHaveLength(3);
					expect(rejected!.tools, "kept declarations must be strict").toContainEqual(
						expect.objectContaining({ strict: true }),
					);
					expect(rejected!.tools, "the named tool is not among the kept strict declarations").not.toContainEqual(
						expect.objectContaining({ name: rejectedName, strict: true }),
					);
					if (added) expectAddedTool(first!, before!, rejectedName);
					expect(recordsBefore, "the original prefix was recorded").toHaveLength(1);
					expect(recordsAfter, "the 400 must not add a prefix record").toEqual(recordsBefore);
				},
			};
		},
		APPEND_ONLY_TARGETS,
	);
}

inventory("model-switch Opus and GPT-6.2", target => {
	const alternate = target.model === OPUS ? GPT62 : OPUS;
	return {
		count: 4,
		async drive(fixture) {
			const { session, registry } = fixture;
			await session.setModel(findModel(registry, alternate));
			await session.prompt("First model stint.");
			await session.setModel(findModel(registry, target.model));
			await session.prompt("Second model stint.");
			await session.setModel(findModel(registry, alternate));
			await changePersonality(fixture);
			fixture.setClock(7);
			await session.prompt("Third model stint, with new instructions.");
			await session.setModel(findModel(registry, target.model));
			await session.prompt("Return to the other model.");
		},
		assert(requests) {
			expect(
				requests.map(request => request.body.model),
				"model stints",
			).toEqual([alternate, target.model, alternate, target.model]);
		},
	};
});

inventory("model-switch retry.fallbackChains", target => {
	const alternate = target.model === GPT61 ? GPT62 : GPT61;
	return {
		count: 4,
		customPrefix: true,
		options: {
			settings: Settings.isolated({
				...defaultSettings,
				"retry.enabled": true,
				"retry.modelFallback": true,
				"retry.maxRetries": 1,
				"retry.baseDelayMs": 1,
				"retry.fallbackChains": { default: [`openai/${alternate}`] },
				"retry.fallbackRevertPolicy": "cooldown-expiry",
			}),
		},
		reply(_request, turn) {
			return turn === 2
				? Response.json(
						{ error: { code: "overloaded_error", message: "Service unavailable: overloaded" } },
						{ status: 503, headers: { "x-should-retry": "false" } },
					)
				: undefined;
		},
		async drive(fixture) {
			const { session } = fixture;
			await session.prompt("First model stint.");
			await changePersonality(fixture);
			fixture.setClock(7);
			await session.prompt("Trigger the configured fallback.");
			fixture.setClock(70);
			await session.prompt("Return to the primary model.");
		},
		assert(requests) {
			expect(
				requests.map(request => request.body.model),
				"retry did not hop and return to the primary model",
			).toEqual([target.model, target.model, alternate, target.model]);
			expectSequence(logical(requests));
		},
	};
});

inventory("compaction", target => ({
	count: target.model === OPUS ? 6 : 4,
	customPrefix: true,
	options: {
		settings: Settings.isolated({
			...defaultSettings,
			"compaction.keepRecentTokens": 1,
			"compaction.methodOrder": [target.model === OPUS ? "soft" : "remote"],
		}),
	},
	async drive(fixture) {
		const { session } = fixture;
		session.setThinkingLevel(ThinkingLevel.High);
		await session.prompt("First turn before compaction.");
		session.setThinkingLevel(ThinkingLevel.Low);
		await session.prompt("Change effort before compaction.");
		await changePersonality(fixture);
		await session.refreshRpcHostTools([lookupTool()]);
		await session.compact();
		await session.prompt("First turn after compaction.");
	},
	assert(requests) {
		const [first, effort, after] = logical(requests);
		const compact = requests.find(request => request.compact)?.body;
		if (!compact) throw new Error("No /responses/compact request was sent");
		expectPrefix(first!, effort!);
		expect(
			compact.input?.filter(item => item.type === "configuration_update"),
			"an unsupported item sent to the compact endpoint",
		).toEqual([]);
		expect(continuesResponsesPrefix(effort!, after!), "compaction did not start a new prefix").toBe(false);
		expect(after!.reasoning, "current effort after compaction").toMatchObject({ effort: "low" });
		expect(after!.tools, "current roster after compaction").toContainEqual(
			expect.objectContaining({ name: "lookup_record" }),
		);
		expect(
			textOf(after!.input?.filter(item => item.role === "developer")),
			"current personality after compaction",
		).toContain(PRAGMATIC);
		expect(
			after!.input?.filter(item => item.type === "configuration_update" || item.type === "additional_tools"),
			"old append records after compaction",
		).toEqual([]);
	},
}));

inventory(
	"effort waits for compaction without configuration_update",
	() => ({
		count: 5,
		customPrefix: true,
		modelsYml: models =>
			models.replace(
				"compat: {supportsDeveloperRole: true}",
				"compat: {supportsDeveloperRole: true, supportsConfigurationUpdate: false}",
			),
		options: {
			settings: Settings.isolated({
				...defaultSettings,
				"compaction.keepRecentTokens": 1,
				"compaction.methodOrder": ["remote"],
			}),
		},
		async drive({ session }) {
			expect(session.model?.compat).toMatchObject({ supportsConfigurationUpdate: false });
			session.setThinkingLevel(ThinkingLevel.High);
			await session.prompt("Before changing effort.");
			session.setThinkingLevel(ThinkingLevel.Low);
			await session.prompt("After changing effort.");
			await session.prompt("One more turn before compaction.");
			await session.compact();
			await session.prompt("After compaction.");
		},
		assert(requests) {
			const [first, changed, later, after] = logical(requests);
			expect(first!.reasoning, "first effort").toMatchObject({ effort: "high" });
			expectPrefix({ reasoning: first!.reasoning }, { reasoning: changed!.reasoning });
			expectPrefix(first!, changed!);
			expectPrefix(changed!, later!);
			expect(requests.at(-2)?.compact, "compaction must come before the new effort").toBe(true);
			expect(after!.reasoning, "effort after compaction").toMatchObject({ effort: "low" });
			for (const request of requests) {
				expect(request.body.input?.some(item => item.type === "configuration_update") ?? false).toBe(false);
			}
		},
	}),
	APPEND_ONLY_TARGETS,
);

function restartPrompt(prompt: string, options: Extract<RestartStep, { drive: unknown }>["options"] = {}): RestartStep {
	return {
		options,
		async drive({ session }) {
			await session.prompt(prompt);
		},
	};
}

const FIRST_APPEND = "# Rules\nRun the parser tests.\n\n# Review\nCheck output text.";
const NEXT_APPEND = "# Rules\nRun the renderer tests.\n\n# Review\nCheck output text.";

async function readOverlay(dir: TempDir): Promise<Settings> {
	return Settings.loadReadOnly({
		cwd: dir.path(),
		agentDir: dir.path(),
		configFiles: [dir.join("overlay.yml")],
		overrides: defaultSettings,
	});
}

/** The first appended developer item, or where it should have been, has the developer role and names `parts`. */
function expectRestartNotice(
	before: WireRequest,
	after: WireRequest,
	fixture: SessionFixture,
	...parts: string[]
): void {
	const appended = tail(before, after);
	const at = appended.findIndex(item => item.role === "developer" || parts.every(part => textOf(item).includes(part)));
	const index =
		before.input!.length +
		(at < 0
			? Math.max(
					0,
					appended.findLastIndex(item => item.role === "user"),
				)
			: at);
	const item = after.input?.[index];
	const expected = { ...after, input: [...(after.input ?? []).slice(0, index), { ...item, role: "developer" }] };
	expect(firstResponsesDifference(expected, after), "role of the appended prompt-change item").toBeUndefined();
	expectPromptChange(before, after, fixture.session, ...parts);
}

for (const kind of ["lapse", "appended-text", "setting", "held-due"] as const) {
	inventory(`restart-${kind}`, (_target, dir) => {
		const setting = kind === "setting" || kind === "held-due";
		const contextFiles = [{ path: dir.join("AGENTS.md"), content: "Check the test report before editing." }];
		return {
			count: 2,
			options: kind === "appended-text" ? { appendSystemPrompt: FIRST_APPEND } : {},
			async drive(fixture) {
				await fixture.session.prompt("Before restarting.");
				// A change made with no request after it: the first request after the restart must carry it.
				if (kind === "held-due") await changePersonality(fixture);
			},
			restarts: [
				{
					async before(_file, setClock) {
						setClock(kind === "lapse" ? 1500 : kind === "held-due" ? 7 : 1);
						if (setting) await Bun.write(dir.join("overlay.yml"), "personality: pragmatic\n");
					},
					async options() {
						if (setting) return { settings: await readOverlay(dir) };
						if (kind === "lapse") return { contextFiles };
						return { appendSystemPrompt: NEXT_APPEND };
					},
					async drive({ session }) {
						await session.prompt("After restarting.");
					},
				},
			],
			assert(requests, fixture) {
				const [before, after] = logical(requests);
				expectRestartNotice(
					before!,
					after!,
					fixture,
					...(kind === "lapse"
						? ["AGENTS.md", contextFiles[0]!.content]
						: setting
							? [PRAGMATIC]
							: ["Rules", "Run the renderer tests."]),
				);
			},
		};
	});
}

for (const kind of ["tool-added", "tool-removed", "declaration-changed"] as const) {
	inventory(`restart-${kind}`, () => {
		const original = lookupTool();
		const added = { ...lookupTool(), name: "inspect_record", description: "Inspect a record's status." };
		const active =
			kind === "tool-added"
				? [original]
				: kind === "tool-removed"
					? [added]
					: [{ ...original, description: "Find a record by its new identifier." }, added];
		return {
			count: 3,
			customPrefix: true,
			async drive({ session }) {
				if (kind !== "tool-added") await session.refreshRpcHostTools([original]);
				await session.prompt("Before the tool change.");
				await session.refreshRpcHostTools(active);
				await session.prompt("After the tool change.");
			},
			restarts: [
				{
					options: {},
					async drive({ session }) {
						await session.refreshRpcHostTools(active);
						await session.prompt("After restarting with the changed tools.");
					},
				},
			],
			assert(requests) {
				const [first, before, after] = logical(requests);
				expectPrefix({ ...before!, tools: first!.tools }, after!);
				expectAddedTool(first!, before!, kind === "tool-added" ? original.name : added.name);
				const additions = (body: WireRequest) => body.input?.filter(item => item.type === "additional_tools");
				expect(additions(after!), "additional tool declarations at restart").toEqual(additions(before!));
			},
		};
	});
}

// After a restart, the kept declarations still name a tool the new process only mounts as a tool command: a call
// to it by that name is refused, although the fallback resolver would run the mounted command.
inventory(
	"restart-tool-removed call is refused",
	() => {
		const original = lookupTool();
		const remaining = { ...lookupTool(), name: "inspect_record", description: "Inspect a record's status." };
		return {
			count: 4,
			customPrefix: true,
			reply(_request, turn, messages) {
				return turn === 3 ? call(turn, messages, original.name, { i: "Look up a record", key: "A" }) : undefined;
			},
			async drive({ session }) {
				await session.refreshRpcHostTools([original]);
				await session.prompt("Before removing the tool.");
				await session.refreshRpcHostTools([remaining, mountedLookupTool()]);
				expectMountedOnly(session, original.name);
				await session.prompt("After removing the tool.");
			},
			restarts: [
				{
					options: {},
					async drive({ session }) {
						await session.refreshRpcHostTools([remaining, mountedLookupTool()]);
						expectMountedOnly(session, original.name);
						await session.prompt("Call the removed tool after restarting.");
					},
				},
			],
			assert(requests, { session }) {
				const [first, before, after, result] = logical(requests);
				for (const [label, request] of [
					["first request", first],
					["request before the restart", before],
					["request after the restart", after],
					["request carrying the refusal", result],
				] as const) {
					expect(request!.tools, `${label} no longer declared the removed tool`).toContainEqual(
						expect.objectContaining({ name: original.name }),
					);
				}
				expectPrefix(first!, before!);
				expectPrefix(before!, after!);
				expectPrefix(after!, result!);
				expect(
					session.messages.find(message => message.role === "toolResult" && message.toolName === original.name),
					"the removed tool's call after the restart was not refused",
				).toMatchObject({ isError: true });
				const sent = outputs(result!);
				expect(sent, "the refusal was not sent to the provider").toHaveLength(1);
				expect(JSON.stringify(sent), "the removed tool ran after the restart").not.toContain("lookup completed");
				expect(JSON.stringify(sent), "the refusal text sent to the provider").toContain(REMOVED_TOOL_REFUSAL);
			},
		};
	},
	APPEND_ONLY_TARGETS,
);

/** Rewrites the session file to its header and messages, as a session an earlier release wrote, with no records. */
async function keepLegacyMessages(sessionFile: string): Promise<void> {
	const [header, ...entries] = parseSessionContent(await Bun.file(sessionFile).text()).entries;
	if (header?.type !== "session") throw new Error("Expected the session writer's header");
	let parentId: string | null = null;
	const messages = entries
		.filter(entry => entry.type === "message")
		.map(entry => {
			const linked = { ...entry, parentId };
			parentId = entry.id;
			return linked;
		});
	await Bun.write(sessionFile, `${[header, ...messages].map(entry => JSON.stringify(entry)).join("\n")}\n`);
}

inventory("restart-no-record", (_target, dir) => {
	const startup = async (appendSystemPrompt: string): Promise<CreateAgentSessionOptions> => {
		const settings = await readOverlay(dir);
		const thinkingLevel = cfgDefaultThinkingLevel.get(settings) as ThinkingLevel;
		return { settings, thinkingLevel, appendSystemPrompt, toolNames: ["read", "edit"] };
	};
	return {
		count: 4,
		customPrefix: true,
		options: {
			appendSystemPrompt: "# Rules\nUse the old layout.",
			thinkingLevel: ThinkingLevel.Medium,
			toolNames: ["read"],
		},
		async drive({ session }) {
			await session.prompt("Legacy turn.");
		},
		restarts: [
			{
				...restartPrompt("First start on the new release.", () => startup(FIRST_APPEND)),
				async before(sessionFile) {
					await keepLegacyMessages(sessionFile);
					await Bun.write(dir.join("overlay.yml"), "defaultThinkingLevel: high\n");
				},
			},
			restartPrompt("Second start with no changes.", () => startup(FIRST_APPEND)),
			{
				...restartPrompt("Third start with changes.", () => startup(NEXT_APPEND)),
				async before() {
					await Bun.write(dir.join("overlay.yml"), "defaultThinkingLevel: low\n");
				},
			},
		],
		assert(requests, fixture) {
			const [legacy, first, second, third] = logical(requests);
			expect(
				textOf(first!.input?.filter(item => item.role === "developer")),
				"first start builds the current system prompt",
			).toContain("Run the parser tests.");
			expect(first!.reasoning, "first start uses the current effort").toMatchObject({ effort: "high" });
			// The roster also carries Auto-QA's report_issue beside the named tools.
			expect(
				first!.tools?.map(tool => isRecord(tool) && tool.name),
				"first start declares the current tools",
			).toEqual(["read", "edit", "report_issue"]);
			expect(
				legacy!.tools?.map(tool => isRecord(tool) && tool.name),
				"legacy tool declaration",
			).toEqual(["read", "report_issue"]);
			expectPrefix(first!, second!);
			expectPrefix(second!, third!);
			expectRestartNotice(second!, third!, fixture, "Rules", "Run the renderer tests.");
			expect(
				tail(second!, third!).filter(item => item.type === "configuration_update"),
				"effort update at third start",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
		},
	};
});

for (const off of [false, true]) {
	inventory(off ? "thinking-off restart" : "effort-restart", () => ({
		count: 3,
		customPrefix: true,
		options: { thinkingLevel: ThinkingLevel.High },
		async drive({ session }) {
			await session.prompt("Before adjusting effort.");
			session.setThinkingLevel(off ? ThinkingLevel.Off : ThinkingLevel.Low);
			await session.prompt("After adjusting effort.");
		},
		restarts: [restartPrompt("After restarting.")],
		assert(requests) {
			const [first, before, after] = logical(requests);
			expect(first!.reasoning, "first reasoning").toMatchObject({ effort: "high" });
			expect(
				tail(first!, before!).filter(item => item.type === "configuration_update"),
				"effort update before the restart",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
			expectPrefix({ ...before!, reasoning: first!.reasoning }, after!);
			expect(
				after!.input?.filter(item => item.type === "configuration_update"),
				"effort update must not repeat",
			).toEqual([{ type: "configuration_update", reasoning: { effort: "low" } }]);
			if (off)
				expect(JSON.stringify(after), "Off sent a none effort or a Juice item").not.toMatch(
					/"effort":"none"|Juice:/,
				);
		},
	}));
}

const ASTRA = "gpt-6.3-astra";
/** A 1x1 PNG: the contact-sheet preview a video attachment carries. */
const VIDEO_PREVIEW = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

/** The `video_read` declaration of a request: the native tool's type and the `execution` the tool carries. */
interface VideoReadDeclaration {
	type: "video_read";
	execution: string;
}

/** The target's OpenAI models plus GPT-6.3 Astra, which reads attached videos with the native `video_read` tool. */
function withAstra(models: string): string {
	const astra = [
		`      - id: ${ASTRA}`,
		"        name: GPT-6.3 Astra",
		"        reasoning: true",
		"        input: [text, image]",
		"        contextWindow: 922000",
		"        maxTokens: 128000",
		"        cost: {input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10}",
		"        compat: {supportsDeveloperRole: true}",
		"",
	].join("\n");
	return models.replace("      - id: gpt-6.1-sol\n", `${astra}      - id: gpt-6.1-sol\n`);
}

/** Prompts with a video attached as the composer attaches one: its contact-sheet preview, tagged with the file. */
async function promptWithVideo(session: AgentSession, dir: TempDir, text: string): Promise<void> {
	const clip = dir.join("clip.mp4");
	await Bun.write(clip, "The attached video's bytes.");
	const preview = tagImageAttachmentSource(
		{ type: "image", data: VIDEO_PREVIEW, mimeType: "image/png" },
		clip,
		"video",
		{ videoId: "vid_1" },
	);
	await session.prompt(text, { images: [preview] });
}

function isVideoRead(tool: unknown): boolean {
	return isRecord(tool) && (tool.type === "video_read" || tool.name === "video_read");
}

/** A request's `video_read` declarations: in its top-level tools and in its `additional_tools` items. */
function videoReadDeclarations(request: WireRequest): unknown[] {
	const added = (request.input ?? []).flatMap(item => (item.type === "additional_tools" ? (item.tools ?? []) : []));
	return [...(request.tools ?? []), ...added].filter(isVideoRead);
}

/** The `input_video_reference` parts of a request's input. */
function videoReferences(request: WireRequest): Record<string, unknown>[] {
	return (request.input ?? []).flatMap(item =>
		Array.isArray(item.content)
			? item.content.filter(
					(part): part is Record<string, unknown> => isRecord(part) && part.type === "input_video_reference",
				)
			: [],
	);
}

/** The names of the tools the session's hidden `additional-tools` messages declare. */
function hiddenToolAdditions(session: AgentSession): unknown[] {
	return session.messages.flatMap(message =>
		message.role === "custom" &&
		message.customType === "additional-tools" &&
		isRecord(message.details) &&
		Array.isArray(message.details.tools)
			? message.details.tools.map(tool => (isRecord(tool) ? tool.name : undefined))
			: [],
	);
}

/** Each request's top-level tools equal the first request's, and none carries an `additional_tools` item. */
function expectKeptTools(requests: WireRequest[]): void {
	const [first] = requests;
	for (const [index, request] of requests.entries()) {
		expect(request.tools, `request ${index + 1}'s top-level tools`).toEqual(first!.tools);
		expect(
			request.input?.filter(item => item.type === "additional_tools"),
			`request ${index + 1}'s additional_tools items`,
		).toEqual([]);
	}
}

/**
 * An append-only GPT-6.3 Astra session at each GPT-6.2 target's host: the session switches to the model before its
 * first request, `drive` runs, and `assert` reads every request, rebuilt into its logical input, with the
 * `video_read` declaration the session's tool makes. `extensions` gives each session its own extensions. The
 * inventory's checks are GPT-6.2's, so these rows make their own.
 */
function astraRows(
	name: string,
	drive: (fixture: SessionFixture) => Promise<void>,
	assert: (requests: WireRequest[], session: AgentSession, declaration: VideoReadDeclaration) => void,
	extensions: () => ExtensionFactory[] = () => [],
): void {
	for (const target of APPEND_ONLY_TARGETS) {
		it(`${name} / ${ASTRA} ${target.direct ? "api.openai.com" : "gateway"}`, async () => {
			using dir = TempDir.createSync("@pi-append-only-");
			await writeModels(dir, target, withAstra);
			const capture = captureRequests();
			const harness: Harness = { setClock: () => undefined, untilRequests: count => capture.untilRequests(count) };
			try {
				await withSession(
					dir,
					target,
					{ extensions: [...extensions(), capture.extension] },
					async fixture => {
						const { session, registry } = fixture;
						const astra = findModel(registry, ASTRA);
						expect(
							isAppendOnlyResponsesModel(astra) && modelSupportsVideoRead(astra),
							"GPT-6.3 Astra binds its prefix and reads videos",
						).toBe(true);
						await session.setModel(astra);
						await settlePromptRebuilds(session);
						const native = session.agent.state.tools.find(tool => tool.native?.type === "video_read")?.native;
						if (native?.type !== "video_read")
							throw new Error("Expected the session's tools to carry video_read");
						await drive(fixture);
						expect(capture.errors, "requests outside the scripted routes or missing chain anchors").toEqual([]);
						const requests = capture.requests.filter(request => !request.compact);
						expect(
							requests.map(request => request.body.model),
							"request models",
						).toEqual(requests.map(() => ASTRA));
						assert(
							requests.map(request => request.logical),
							session,
							{ type: "video_read", execution: native.execution },
						);
					},
					harness,
				);
			} finally {
				capture.restore();
			}
		}, 60_000);
	}
}

// GPT-6.3 Astra declares `video_read` once a video item exists, but an append-only session keeps its first request's
// tools, and an `additional_tools` item cannot carry `video_read`: the session declares it from its first request, at
// the top level, and never adds it.
astraRows(
	"video_read on the first request of an append-only session with no video",
	async ({ session }) => {
		await session.prompt("First turn.");
		await session.prompt("Second turn.");
		await session.prompt("Third turn.");
	},
	(requests, session, declaration) => {
		expect(requests, "requests").toHaveLength(3);
		expect(requests[0]!.tools?.filter(isVideoRead), "the first request's video_read declarations").toEqual([
			declaration,
		]);
		expectKeptTools(requests);
		expect(hiddenToolAdditions(session), "tools the hidden additions name").not.toContain("video_read");
		expectSequence(requests);
	},
);

// A video at a later request uses the first request's declaration: no new item, the same `execution`, and the
// request keeps its prefix.
astraRows(
	"a video at a later request of an append-only session uses the first request's video_read",
	async ({ session, dir }) => {
		await session.prompt("First turn.");
		await session.prompt("Second turn.");
		await promptWithVideo(session, dir, "Check the attached clip.");
	},
	(requests, session, declaration) => {
		expect(requests, "requests").toHaveLength(3);
		const [first, , video] = requests;
		const references = videoReferences(video!);
		expect(references, "the video request's video references").toHaveLength(1);
		expect(first!.tools?.filter(isVideoRead), "the first request's video_read declarations").toEqual([declaration]);
		expect(videoReadDeclarations(video!), "the video request's video_read declarations").toEqual([declaration]);
		expect(references[0]?.execution, "the video reference's execution").toBe(declaration.execution);
		expectKeptTools(requests);
		expect(hiddenToolAdditions(session), "tools the hidden additions name").not.toContain("video_read");
		expectSequence(requests);
	},
);

// A model without video support never declares `video_read`, also when a video is attached.
inventory(
	"video_read on an append-only model without video support",
	() => ({
		count: 2,
		async drive({ session, dir }) {
			expect(session.getActiveToolNames(), "the session's tools").not.toContain("video_read");
			await session.prompt("First turn.");
			await promptWithVideo(session, dir, "Check the attached clip.");
		},
		assert(requests, { session }) {
			for (const [index, request] of logical(requests).entries()) {
				expect(videoReadDeclarations(request), `request ${index + 1}'s video_read declarations`).toEqual([]);
			}
			expect(hiddenToolAdditions(session), "tools the hidden additions name").not.toContain("video_read");
		},
	}),
	APPEND_ONLY_TARGETS,
);

/** A payload hook that drops `video_read` from the first request's tools: the kept prefix then lacks it. */
function withoutVideoReadOnFirstRequest(): ExtensionFactory {
	let first = true;
	return pi => {
		pi.on("before_provider_request", event => {
			const payload = event.payload;
			if (!first || !isRecord(payload) || !Array.isArray(payload.tools)) return undefined;
			first = false;
			return { ...payload, tools: payload.tools.filter(tool => !isVideoRead(tool)) };
		});
	};
}

/** Whether `items` carry an image part, as a video sent as its contact-sheet preview does. */
function carriesImage(items: readonly ResponsesInputItem[]): boolean {
	return items.some(
		item => Array.isArray(item.content) && item.content.some(part => isRecord(part) && part.type === "input_image"),
	);
}

/**
 * The requests of a session whose kept prefix lacks `video_read`, with a video at the second: no request sends a video
 * reference without declaring `video_read`, the video request carries the contact-sheet preview, and the prefix holds.
 */
function expectVideoAsPreview(requests: WireRequest[]): void {
	expect(requests, "requests").toHaveLength(3);
	const [first, video] = requests;
	expect(first!.tools?.filter(isVideoRead), "the first request's video_read declarations").toEqual([]);
	for (const [index, request] of requests.entries()) {
		if (videoReadDeclarations(request).length > 0) continue;
		expect(videoReferences(request), `request ${index + 1}'s video references without video_read`).toEqual([]);
	}
	expect(carriesImage(tail(first!, video!)), "the video request carries the preview").toBe(true);
	expectKeptTools(requests);
	expectSequence(requests);
}

// A kept prefix whose tools lack `video_read` (as a record an earlier build wrote does; here a payload hook drops the
// tool from the first request) cannot gain it, since an `additional_tools` item cannot carry it. Until a new epoch
// declares it, a video goes as its contact-sheet preview, as for a model without `video_read`, and the prefix holds.
astraRows(
	"a kept prefix without video_read sends a later video as its preview",
	async ({ session, dir }) => {
		await session.prompt("First turn.");
		await promptWithVideo(session, dir, "Check the attached clip.");
		await session.prompt("After the clip.");
	},
	expectVideoAsPreview,
	() => [withoutVideoReadOnFirstRequest()],
);

// The same holds when `video_read` is switched on only after the epoch's first request went out without it.
astraRows(
	"video_read switched on after the first request sends a later video as its preview",
	async ({ session, dir }) => {
		await session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "video_read"));
		await session.prompt("First turn.");
		await session.setActiveToolsByName([...session.getActiveToolNames(), "video_read"]);
		expect(session.getActiveToolNames(), "the session's tools after the first request").toContain("video_read");
		await promptWithVideo(session, dir, "Check the attached clip.");
		await session.prompt("After the clip.");
	},
	expectVideoAsPreview,
);

// An epoch's first request whose tools hold no `video_read` (switched off here, or a failed reconcile on a model
// switch) cannot declare it, and the kept prefix then lacks it: a video on that request goes as its preview too.
astraRows(
	"a video on the first request while video_read is off goes as its preview",
	async ({ session, dir }) => {
		await session.setActiveToolsByName(session.getActiveToolNames().filter(name => name !== "video_read"));
		await promptWithVideo(session, dir, "Check the attached clip.");
		await session.prompt("After the clip.");
	},
	requests => {
		expect(requests, "requests").toHaveLength(2);
		for (const [index, request] of requests.entries()) {
			expect(videoReadDeclarations(request), `request ${index + 1}'s video_read declarations`).toEqual([]);
			expect(videoReferences(request), `request ${index + 1}'s video references`).toEqual([]);
			expect(carriesImage(request.input ?? []), `request ${index + 1} carries the preview`).toBe(true);
		}
		expectKeptTools(requests);
		expectSequence(requests);
	},
);
