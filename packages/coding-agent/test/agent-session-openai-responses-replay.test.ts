import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AssistantMessage, Message, ProviderSessionState, Usage } from "@oh-my-pi/pi-ai/types";
import { createOpenAIResponsesHistoryPayload } from "@oh-my-pi/pi-ai/utils";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { VIBE_MODE_CONTEXT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { getTestModel } from "./helpers/model-fixtures";

const openaiModel = getTestModel("openai", model => model.api === "openai-responses" && model.reasoning);
const alternateOpenaiModel = getTestModel(
	"openai",
	model => model.api === "openai-responses" && model.reasoning && model.id !== openaiModel.id,
);
const codexModel = getTestModel("openai-codex", model => model.api === "openai-codex-responses" && model.reasoning);
const copilotModel = getTestModel("github-copilot", model => model.api === "openai-responses" && model.reasoning);
const CODEX_KEY = "openai-codex-responses";
const OPENAI_KEY = `openai-responses:${openaiModel.provider}`;

const selector = (model: Model) => `${model.provider}/${model.id}`;

const usage: Usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function reply(model: Model, text = `Reply from ${model.id}`): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage,
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

const userPayload = () =>
	createOpenAIResponsesHistoryPayload(openaiModel.provider, [
		{ type: "message", role: "user", content: [{ type: "input_text", text: "Preserved user history" }] },
		{ type: "compaction", encrypted_content: "enc_preserved" },
	]);

function appendUser(sm: SessionManager, content: string, providerPayload = userPayload()): void {
	sm.appendMessage({ role: "user", content, providerPayload, timestamp: Date.now() });
}

/** Persist a stale assistant turn carrying native replay metadata plus its paired tool result; returns the leaf id. */
function appendStaleTurn(sm: SessionManager, text: string, model: Model = copilotModel): string {
	sm.appendMessage({
		...reply(model),
		content: [
			{
				type: "thinking",
				thinking: "Reasoning summary",
				thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_stale", encrypted_content: "enc_stale" }),
			},
			{ type: "text", text, textSignature: "text_sig_preserved" },
			{
				type: "toolCall",
				id: "tool_call_1",
				name: "read",
				arguments: { path: "README.md" },
				thoughtSignature: "tool_sig_preserved",
			},
		],
		providerPayload: createOpenAIResponsesHistoryPayload(model.provider, [
			{ type: "reasoning", encrypted_content: "enc_stale" },
			{
				type: "message",
				role: "assistant",
				status: "completed",
				id: "msg_stale_snapshot",
				content: [{ type: "output_text", text: "Stale native snapshot" }],
			},
		]),
	});
	return sm.appendMessage({
		role: "toolResult",
		toolCallId: "tool_call_1",
		toolName: "read",
		content: [{ type: "text", text: "README contents" }],
		isError: false,
		timestamp: Date.now(),
	});
}

function textOf(message: Message): string | undefined {
	if (typeof message.content === "string") return message.content;
	for (const block of message.content) if (block.type === "text") return block.text;
	return undefined;
}

type MessageOf<R extends "user" | "assistant"> = Extract<Message, { role: R }>;

function findMessage<R extends "user" | "assistant">(
	messages: readonly { role: string }[],
	role: R,
	text: string,
): MessageOf<R> {
	const found = messages.find(message => message.role === role && textOf(message as Message) === text);
	if (!found) throw new Error(`Expected ${role} message with text: ${text}`);
	return found as MessageOf<R>;
}

const persisted = <R extends "user" | "assistant">(sm: SessionManager, role: R, text: string) =>
	findMessage(
		sm.getEntries().flatMap(entry => (entry.type === "message" ? [entry.message] : [])),
		role,
		text,
	);
const runtime = (session: AgentSession, text: string) => findMessage(session.messages, "assistant", text);

function thinkingSignature(message: AssistantMessage): string | undefined {
	const block = message.content.find(candidate => candidate.type === "thinking");
	if (block?.type !== "thinking") throw new Error("Expected assistant thinking block");
	return block.thinkingSignature;
}

/** Copilot turns lose native replay metadata on load so warmed sessions never replay stale history. */
function expectSanitized(message: AssistantMessage): void {
	expect(message.providerPayload).toBeUndefined();
	expect(thinkingSignature(message)).toBeUndefined();
	expect(message.content.filter(block => block.type !== "thinking")).toMatchObject([
		{ type: "text", textSignature: "text_sig_preserved" },
		{
			type: "toolCall",
			id: "tool_call_1",
			name: "read",
			arguments: { path: "README.md" },
			thoughtSignature: "tool_sig_preserved",
		},
	]);
}

/** Other Responses-family turns keep the payload (the durable reasoning copy); the duplicate block signature is dropped. */
function expectPreserved(message: AssistantMessage): void {
	const payload = message.providerPayload;
	expect(payload?.type).toBe("openaiResponsesHistory");
	const reasoning =
		payload?.type === "openaiResponsesHistory"
			? payload.items.find(item => "type" in item && item.type === "reasoning")
			: undefined;
	expect(reasoning?.encrypted_content).toBe("enc_stale");
	expect(thinkingSignature(message)).toBeUndefined();
}

async function persist(dir: string, populate: (sm: SessionManager) => void): Promise<string> {
	const sm = SessionManager.create(dir, dir);
	populate(sm);
	await sm.flush();
	const file = sm.getSessionFile();
	if (!file) throw new Error("Expected persisted session file");
	await sm.close();
	return file;
}

async function editExternally(file: string, dir: string, edit: (sm: SessionManager) => void): Promise<void> {
	const sm = await SessionManager.open(file, dir);
	edit(sm);
	await sm.flush();
	await sm.close();
}

function seedState(session: AgentSession, key: string) {
	const close = vi.fn();
	session.providerSessionState.set(key, { close } satisfies ProviderSessionState);
	return close;
}

/** First model call parks on a stream the test finishes later. */
function gateFirstStream(session: AgentSession) {
	const stream = new AssistantMessageEventStream();
	const started = Promise.withResolvers<void>();
	session.agent.streamFn = () => {
		started.resolve();
		return stream;
	};
	return {
		started: started.promise,
		finish: () => stream.push({ type: "done", reason: "stop", message: reply(openaiModel) }),
	};
}

describe("AgentSession OpenAI Responses replay boundaries", () => {
	// The registry (catalog load ~100ms) and its pinned AuthStorage are immutable here, so one instance is shared.
	let registry: ModelRegistry;
	let registryDir: string;
	const sessions: AgentSession[] = [];
	const tempDirs: string[] = [];

	function tmp(): string {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-responses-replay-${Snowflake.next()}-`));
		tempDirs.push(dir);
		return dir;
	}

	async function start(dir: string, sessionManager: SessionManager, model: Model = openaiModel) {
		const { session } = await createAgentSession({
			cwd: dir,
			agentDir: dir,
			authStorage: registry.authStorage,
			modelRegistry: registry,
			sessionManager,
			model,
			// The Codex websocket prewarm would replace seeded `{ close }` stubs; these tests exercise reload, not transport.
			settings: Settings.isolated({ "providers.openaiWebsockets": "off" }),
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
			rules: [],
			workspaceTree: { rootPath: dir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			toolNames: ["read"],
		});
		sessions.push(session);
		return session;
	}

	async function resume(populate: (sm: SessionManager) => void, model: Model = openaiModel) {
		const dir = tmp();
		const file = await persist(dir, populate);
		return { file, dir, session: await start(dir, await SessionManager.open(file, dir), model) };
	}

	beforeAll(async () => {
		registryDir = fs.mkdtempSync(path.join(os.tmpdir(), `pi-responses-replay-registry-${Snowflake.next()}-`));
		const authStorage = await AuthStorage.create(path.join(registryDir, "auth.db"));
		authStorage.keys.setRuntime("openai", "test-key");
		authStorage.keys.setRuntime("openai-codex", "test-key");
		registry = new ModelRegistry(authStorage, undefined, { settings: Settings.isolated() });
	});

	afterAll(() => {
		registry?.authStorage.close();
		if (registryDir) removeSyncWithRetries(registryDir);
	});

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
		for (const dir of tempDirs.splice(0)) if (fs.existsSync(dir)) removeSyncWithRetries(dir);
	});

	describe("model switch mid-run", () => {
		it("retires provider sessions at a model switch but closes them only after the streaming run ends", async () => {
			const session = await start(tmp(), SessionManager.inMemory());
			const retired = seedState(session, OPENAI_KEY);
			const opened = { close: vi.fn() } satisfies ProviderSessionState;
			const firstStream = new AssistantMessageEventStream();
			const started = Promise.withResolvers<void>();
			const dispatches: Array<{ model: string; state: ProviderSessionState | undefined }> = [];
			session.agent.streamFn = (model, _context, options) => {
				dispatches.push({ model: model.id, state: options?.providerSessionState?.get(OPENAI_KEY) });
				if (dispatches.length === 1) {
					started.resolve();
					return firstStream;
				}
				const stream = new AssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message: reply(model) });
				return stream;
			};

			const run = session.agent.prompt("First request");
			try {
				await started.promise;
				await session.setModel(alternateOpenaiModel);
				// A side request (`/btw`) on the new model opens its own session before the first response ends.
				session.providerSessionState.set(OPENAI_KEY, opened);
				session.agent.followUp({ role: "user", content: "Follow-up request", timestamp: Date.now() });
				expect(retired).not.toHaveBeenCalled();
			} finally {
				firstStream.push({ type: "done", reason: "stop", message: reply(openaiModel) });
				await run;
			}

			expect(dispatches.map(dispatch => dispatch.model)).toEqual([openaiModel.id, alternateOpenaiModel.id]);
			expect(dispatches[1]?.state).toBe(opened);
			expect(retired).toHaveBeenCalledTimes(1);
			expect(opened.close).not.toHaveBeenCalled();
		});

		it("keeps a switch's retired sessions open when a later reset closes provider sessions mid-run", async () => {
			const session = await start(tmp(), SessionManager.inMemory());
			const retired = seedState(session, OPENAI_KEY);
			// Exiting vibe mode rewrites history, which closes the current Codex session at once.
			session.agent.replaceMessages([
				{
					role: "custom",
					customType: VIBE_MODE_CONTEXT_MESSAGE_TYPE,
					content: "Vibe mode directive",
					display: false,
					timestamp: Date.now(),
				},
			]);
			const gate = gateFirstStream(session);

			const run = session.agent.prompt("First request");
			try {
				await gate.started;
				await session.setModel(codexModel);
				const codexClose = seedState(session, CODEX_KEY);
				session.setVibeModeState(undefined);
				expect(codexClose).toHaveBeenCalledTimes(1);
				// The first response still streams over the session the switch retired.
				expect(retired).not.toHaveBeenCalled();
			} finally {
				gate.finish();
				await run;
			}

			// The rewrite commits the switch: the session served the old history and closes with the run.
			expect(retired).toHaveBeenCalledTimes(1);
		});

		it("puts a switch's sessions back when the model is switched back before the next model call", async () => {
			const session = await start(tmp(), SessionManager.inMemory());
			const chained = seedState(session, OPENAI_KEY);
			const dispatched: Array<ProviderSessionState | undefined> = [];
			session.agent.streamFn = (model, _context, options) => {
				dispatched.push(options?.providerSessionState?.get(OPENAI_KEY));
				const stream = new AssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message: reply(model) });
				return stream;
			};

			await session.setModel(alternateOpenaiModel);
			expect(session.providerSessionState.has(OPENAI_KEY)).toBe(false);
			await session.setModel(openaiModel);
			await session.agent.prompt("Request");

			expect(dispatched.map(state => state?.close)).toEqual([chained]);
			expect(chained).not.toHaveBeenCalled();
		});

		it("closes a switch's sessions once the model call that commits the switch ends its run", async () => {
			const session = await start(tmp(), SessionManager.inMemory());
			const retired = seedState(session, OPENAI_KEY);
			const dispatched: Array<ProviderSessionState | undefined> = [];
			session.agent.streamFn = (model, _context, options) => {
				dispatched.push(options?.providerSessionState?.get(OPENAI_KEY));
				const stream = new AssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message: reply(model) });
				return stream;
			};

			await session.setModel(alternateOpenaiModel);
			expect(retired).not.toHaveBeenCalled();
			await session.agent.prompt("Request");
			await session.agent.waitForIdle();

			expect(dispatched).toEqual([undefined]);
			expect(retired).toHaveBeenCalledTimes(1);
		});

		it("keeps provider sessions when the same model is reselected", async () => {
			const session = await start(tmp(), SessionManager.inMemory());
			const chained = seedState(session, OPENAI_KEY);

			await session.setModel(openaiModel);
			await session.agent.waitForIdle();

			expect(chained).not.toHaveBeenCalled();
			expect(session.providerSessionState.get(OPENAI_KEY)?.close).toBe(chained);
		});

		it("closes provider sessions a model switch retired when the session is disposed before its run settles", async () => {
			const session = await start(tmp(), SessionManager.inMemory());
			const retired = seedState(session, OPENAI_KEY);
			const gate = gateFirstStream(session);
			// A step that ignores abort (an extension hook, a stuck tool) keeps the run from ever settling.
			const stalled = Promise.withResolvers<void>();
			let stall = false;
			session.agent.addBeforeModelCallHook(() => {
				if (!stall) return;
				stalled.resolve();
				return new Promise<void>(() => {});
			});

			void session.agent.prompt("First request");
			await gate.started;
			await session.setModel(alternateOpenaiModel);
			stall = true;
			session.agent.followUp({ role: "user", content: "Follow-up request", timestamp: Date.now() });
			gate.finish();
			await stalled.promise;
			await session.dispose({ drainTimeoutMs: 10 });

			expect(retired).toHaveBeenCalledTimes(1);
		});
	});

	it("sanitizes stale assistant replay metadata during startup resume while preserving user payloads", async () => {
		const { session } = await resume(sm => {
			appendUser(sm, "Preserved summary");
			appendStaleTurn(sm, "Loaded assistant response");
			appendUser(sm, "Follow-up", undefined);
		});

		expect(persisted(session.sessionManager, "user", "Preserved summary").providerPayload).toEqual(userPayload());
		expectSanitized(persisted(session.sessionManager, "assistant", "Loaded assistant response"));
		expectSanitized(runtime(session, "Loaded assistant response"));
		expect(findMessage(session.messages, "user", "Preserved summary").providerPayload).toEqual(userPayload());
	});

	it("preserves codex assistant replay metadata for direct SessionManager.open consumers", async () => {
		const dir = tmp();
		const file = await persist(dir, sm => appendStaleTurn(sm, "Codex assistant snapshot", codexModel));

		const opened = await SessionManager.open(file, dir);
		expectPreserved(persisted(opened, "assistant", "Codex assistant snapshot"));
		await opened.close();
	});

	it("sanitizes stale assistant replay metadata when forking a persisted session", async () => {
		const file = await persist(tmp(), sm => {
			appendUser(sm, "Fork summary");
			appendStaleTurn(sm, "Forked assistant snapshot");
		});
		const forkDir = tmp();

		const forked = await SessionManager.forkFrom(file, forkDir, forkDir);
		expectSanitized(persisted(forked, "assistant", "Forked assistant snapshot"));
		expect(persisted(forked, "user", "Fork summary").providerPayload).toEqual(userPayload());
		await forked.close();
	});

	describe("same-file reload", () => {
		const TEXT = "Reloaded assistant response";
		const rows: Array<{
			label: string;
			model?: Model;
			key?: string;
			change?: (file: string, dir: string) => Promise<void>;
			closes: boolean;
			after?: Model;
			sanitized?: boolean;
			appended?: string;
		}> = [
			{ label: "keeps provider state when the file is unchanged", closes: false },
			{
				label: "keeps provider state when only message metadata changed",
				closes: false,
				change: async file => {
					const lines = (await Bun.file(file).text())
						.trimEnd()
						.split("\n")
						.map(line => {
							const entry = JSON.parse(line) as {
								type?: string;
								message?: { role?: string; timestamp?: number };
							};
							if (entry.type === "message" && entry.message?.role === "assistant") {
								entry.message.timestamp = (entry.message.timestamp ?? 0) + 10_000;
							}
							return JSON.stringify(entry);
						});
					await Bun.write(file, `${lines.join("\n")}\n`);
				},
			},
			{
				label: "resets provider state when the file restores different messages under the same model",
				closes: true,
				appended: "Externally appended follow-up",
				change: (file, dir) => editExternally(file, dir, sm => appendUser(sm, "Externally appended follow-up")),
			},
			{
				label: "resets provider state when the file restores a different saved model",
				closes: true,
				after: openaiModel,
				change: (file, dir) => editExternally(file, dir, sm => sm.appendModelChange(selector(openaiModel))),
			},
			{
				label: "resets plain openai-responses state when the file restores a different saved model",
				model: openaiModel,
				key: OPENAI_KEY,
				closes: true,
				after: alternateOpenaiModel,
				sanitized: true,
				change: (file, dir) =>
					editExternally(file, dir, sm => sm.appendModelChange(selector(alternateOpenaiModel))),
			},
		];

		it.each(rows)(
			"$label",
			async ({ model = codexModel, key = CODEX_KEY, change, closes, after, sanitized, appended }) => {
				const { file, dir, session } = await resume(sm => {
					sm.appendModelChange(selector(model));
					appendStaleTurn(sm, TEXT, model === codexModel ? codexModel : copilotModel);
				}, model);
				const close = seedState(session, key);
				await change?.(file, dir);

				await session.reload();

				expect(close).toHaveBeenCalledTimes(closes ? 1 : 0);
				expect(session.providerSessionState.size).toBe(closes ? 0 : 1);
				expect(session.model?.id).toBe((after ?? model).id);
				(sanitized ? expectSanitized : expectPreserved)(runtime(session, TEXT));
				if (appended) findMessage(session.messages, "user", appended);
			},
		);
	});

	describe("proxy-backed custom message details", () => {
		const proxyDetails = () => new Proxy({ ok: true, nested: { value: "preserved" } }, {});

		it("captures session-manager state", async () => {
			const dir = tmp();
			const sm = SessionManager.create(dir, dir);
			sm.appendCustomMessageEntry("proxy-details", "Proxy metadata", true, proxyDetails());

			const entry = sm.captureState().entries.find(candidate => candidate.type === "custom_message");
			expect(entry).toMatchObject({
				customType: "proxy-details",
				details: { ok: true, nested: { value: "preserved" } },
			});
			await sm.close();
		});

		it("reloads the current session", async () => {
			const dir = tmp();
			const session = await start(dir, SessionManager.create(dir, dir));
			await session.sendCustomMessage(
				{ customType: "proxy-details", content: "Proxy metadata", display: true, details: proxyDetails() },
				{ triggerTurn: false },
			);
			const file = session.sessionFile;
			expect(file).toBeString();

			await session.reload();

			expect(session.sessionFile).toBe(file);
		});
	});

	describe("switchSession", () => {
		it("clears provider state, sanitizes loaded assistant metadata, and preserves user payloads", async () => {
			const dir = tmp();
			const session = await start(dir, SessionManager.create(dir, dir));
			const file = await persist(dir, sm => {
				// Copilot has no credentials here; record the model the switch restores.
				sm.appendModelChange(selector(openaiModel));
				appendUser(sm, "Older summary");
				appendStaleTurn(sm, "Switched assistant response");
			});
			const close = seedState(session, "stale-provider-session");

			expect(await session.switchSession(file)).toBe(true);

			expect(close).toHaveBeenCalledTimes(1);
			expect(session.providerSessionState.size).toBe(0);
			expectSanitized(persisted(session.sessionManager, "assistant", "Switched assistant response"));
			expect(persisted(session.sessionManager, "user", "Older summary").providerPayload).toEqual(userPayload());
			expectSanitized(runtime(session, "Switched assistant response"));
		});

		it("does not require write access during load-time sanitization", async () => {
			const dir = tmp();
			const currentManager = SessionManager.create(dir, dir);
			const session = await start(dir, currentManager);
			const file = await persist(dir, sm => {
				sm.appendModelChange(selector(openaiModel));
				appendStaleTurn(sm, "Unreadable assistant snapshot");
			});
			const sessionDir = path.dirname(file);
			const originalMode = fs.statSync(sessionDir).mode & 0o777;
			fs.chmodSync(sessionDir, 0o555);
			const close = seedState(session, OPENAI_KEY);

			try {
				expect(await session.switchSession(file)).toBe(true);
			} finally {
				fs.chmodSync(sessionDir, originalMode);
			}

			expect(close).toHaveBeenCalledTimes(1);
			expect(session.sessionManager).toBe(currentManager);
			expect(session.sessionFile).toBe(file);
			expectSanitized(runtime(session, "Unreadable assistant snapshot"));
		});
	});

	it("does not reintroduce stale assistant replay metadata when navigating to another branch after load sanitization", async () => {
		let archivedLeaf = "";
		const { session } = await resume(sm => {
			const rootId = sm.appendMessage({ role: "user", content: "Root", timestamp: Date.now() });
			const mainId = sm.appendMessage(reply(openaiModel, "Main branch"));
			sm.branch(rootId);
			sm.appendMessage({ role: "user", content: "Archived branch", timestamp: Date.now() });
			archivedLeaf = appendStaleTurn(sm, "Archived branch assistant");
			sm.branch(mainId);
			sm.appendMessage({ role: "user", content: "Active branch leaf", timestamp: Date.now() });
		});

		expect((await session.navigateTree(archivedLeaf, { summarize: false })).cancelled).toBe(false);

		expectSanitized(runtime(session, "Archived branch assistant"));
		expectSanitized(persisted(session.sessionManager, "assistant", "Archived branch assistant"));
	});

	it("resets provider session state when starting a brand-new session", async () => {
		const dir = tmp();
		const session = await start(dir, SessionManager.create(dir, dir));
		const close = seedState(session, "live-provider-session");

		expect(await session.newSession()).toBe(true);

		expect(close).toHaveBeenCalledTimes(1);
		expect(session.providerSessionState.size).toBe(0);
	});
});
