import { type } from "@oh-my-pi/omptype";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import { type ImageContent, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgImagesEvictionStep } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomTool } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools/types";
import type { CreateAgentSessionOptions } from "@oh-my-pi/pi-coding-agent/sdk";
import { cfgCompactionKeepRecentTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { cfgProvidersCacheWarming, cfgRetryBaseDelayMs } from "@oh-my-pi/pi-coding-agent/session/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as settingsStream from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { asGlobalFetch, mockFetch } from "./helpers/fetch-mock";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

/** A tool call or "ok". */
type ReplyPart = { name: string; input: Record<string, string> } | "ok";

/** One part or several, a reply that breaks off with an error, or no reply until the request is stopped. */
type Reply = ReplyPart | ReplyPart[] | "overloaded" | "hang";

/** A distinct PNG whose size is that of its raw pixels. */
function png(seed: number, side: number): ImageContent {
	const pixels = new Uint8Array(side * side * 3);
	pixels[0] = seed;
	return {
		type: "image",
		data: Buffer.from(encodeRawPng(pixels, side, side, 3, 0)).toString("base64"),
		mimeType: "image/png",
	};
}

const pngs = (count: number) => Array.from({ length: count }, (_, i) => png(i, 16));

function seed(sessionManager: SessionManager, images: ImageContent[]): void {
	for (const [index, image] of images.entries()) {
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: `screenshot ${index}` }, image],
			timestamp: 1_000 + index,
		});
	}
}

interface SentRequest {
	images: number;
	/** A digest of each user content block, in order, without the cache breakpoints that move along the conversation. */
	blocks: string[];
	body: string;
}

function sentRequest(body: string): SentRequest {
	const { messages } = JSON.parse(body) as {
		messages: Array<{ role: string; content: string | Array<Record<string, unknown>> }>;
	};
	const blocks = messages.flatMap(({ role, content }) =>
		role !== "user" ? [] : typeof content === "string" ? [{ type: "text", text: content }] : content,
	);
	return {
		images: blocks
			.flatMap(block => (block.type === "tool_result" && Array.isArray(block.content) ? block.content : [block]))
			.filter(block => block.type === "image").length,
		blocks: blocks.map(block =>
			String(Bun.hash(JSON.stringify(block, (key, value) => (key === "cache_control" ? undefined : value)))),
		),
		body,
	};
}

const extendsPrevious = (next: SentRequest, previous: SentRequest) =>
	previous.blocks.every((block, index) => next.blocks[index] === block);

/**
 * Answers every model request with "ok", the first ones as `calls` says instead, and returns what each carried. The fake goes in as the request's own
 * `fetch`: requests to Anthropic do not use the global one.
 */
function captureAnthropicRequests(calls: Reply[] = [], onRequest?: () => void): SentRequest[] {
	const requests: SentRequest[] = [];
	const reply = (next: Reply = "ok") => {
		const parts = Array.isArray(next) ? next : [next];
		const events: Array<Record<string, unknown>> = [
			{
				type: "message_start",
				message: {
					id: "msg_1",
					type: "message",
					role: "assistant",
					model: "claude",
					content: [],
					stop_reason: null,
					stop_sequence: null,
					// Written to the prompt cache, so the cache warmer keeps the request armed.
					usage: { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 1 },
				},
			},
			...parts.flatMap((part, index) => [
				...(typeof part === "string"
					? [
							{ type: "content_block_start", index, content_block: { type: "text", text: "" } },
							{ type: "content_block_delta", index, delta: { type: "text_delta", text: part } },
						]
					: [
							{
								type: "content_block_start",
								index,
								content_block: {
									type: "tool_use",
									id: `toolu_${part.name}_${index}`,
									name: part.name,
									input: {},
								},
							},
							{
								type: "content_block_delta",
								index,
								delta: { type: "input_json_delta", partial_json: JSON.stringify(part.input) },
							},
						]),
				{ type: "content_block_stop", index },
			]),
			{
				type: "message_delta",
				delta: {
					stop_reason: parts.some(part => typeof part !== "string") ? "tool_use" : "end_turn",
					stop_sequence: null,
				},
				usage: { output_tokens: 1 },
			},
			{ type: "message_stop" },
		];
		if (next === "overloaded") {
			// Only thinking so far: a reply that broke off in its text is continued instead of retried.
			events.splice(
				1,
				events.length,
				{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
				{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "hm" } },
				{ type: "error", error: { type: "overloaded_error", message: "Overloaded" } },
			);
		}
		return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
	};
	const fetch = mockFetch((input, init) => {
		if (String(input).endsWith("/cache_touch")) {
			onRequest?.();
			return new Response("{}");
		}
		const body = init?.body;
		const text =
			typeof body === "string" ? body : Buffer.from(Bun.gunzipSync(body as Uint8Array<ArrayBuffer>)).toString();
		requests.push(sentRequest(text));
		onRequest?.();
		if (calls[requests.length - 1] === "hang") {
			return new Promise<Response>((_, reject) => {
				init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), { once: true });
			});
		}
		return new Response(reply(calls[requests.length - 1]), {
			headers: {
				"content-type": "text/event-stream",
				"request-id": "req_1",
				// Renewed every 30 seconds, for a subscription login only.
				"anthropic-cache-keepalive": "active",
			},
		});
	});
	const createStreamFn = settingsStream.createSettingsAwareStreamFn;
	vi.spyOn(settingsStream, "createSettingsAwareStreamFn").mockImplementation((streamSettings, _base, slowMode) =>
		createStreamFn(
			streamSettings,
			// Every request in full: a message thread would send only the turns after an unchanged prefix.
			(model, context, options) => streamSimple(model, context, { ...options, statefulResponses: false, fetch }),
			slowMode,
		),
	);
	vi.spyOn(globalThis, "fetch").mockImplementation(
		asGlobalFetch(() => {
			throw new Error("Network is disabled in this test");
		}),
	);
	return requests;
}

const look: CustomTool = {
	name: "look",
	label: "Look",
	description: "Take a screenshot",
	parameters: type({}),
	execute: async () => ({ content: [png(200, 16)] }),
};

const settings = () => Settings.isolated({ "compaction.enabled": false, "images.noAutoResize": true });

describe("images of a conversation on Anthropic's API", () => {
	/** Takes 100 images per request. */
	const haiku = getBundledModel("anthropic", "claude-haiku-4-5") as Model;

	afterEach(() => vi.restoreAllMocks());

	it("sends the main conversation unchanged after a /btw question with an image of its own", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-btw-", { keys: ["anthropic"] });
		const requests = captureAnthropicRequests();
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		seed(sessionManager, pngs(100));
		const session = await kit.start({ sessionManager, settings: settings(), model: haiku });

		await session.sendUserMessage("continue");
		await session.runEphemeralTurn({ promptText: "What is this?", promptImages: [png(200, 16)] });
		await session.sendUserMessage("go on");

		const [before, side, after] = requests;
		// The side request is one image over, and drops a quarter of the limit.
		expect([before!.images, side!.images, after!.images]).toEqual([100, 76, 100]);
		expect(extendsPrevious(after!, before!)).toBe(true);
	});

	/** Sends one request of the session's advisor over `images`, one message each. */
	async function advise(session: AgentSession, requests: SentRequest[], images: ImageContent[]): Promise<SentRequest> {
		const advisor = session.getAdvisorAgent()!;
		advisor.replaceMessages(
			images.map((image, index) => ({ role: "user", content: [image], timestamp: 5_000 + index })),
		);
		const before = requests.length;
		await advisor.prompt("Review.");
		return requests[before]!;
	}

	it("sends a /btw question after the main conversation's own prompt", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-btw-cache-", { keys: ["anthropic"] });
		const requests = captureAnthropicRequests();
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		seed(sessionManager, pngs(101));
		const session = await kit.start({ sessionManager, settings: settings(), model: haiku });

		await session.sendUserMessage("continue");
		await session.runEphemeralTurn({ promptText: "What is this?" });

		const [main, side] = requests;
		expect(main!.images).toBe(76);
		expect(extendsPrevious(side!, main!)).toBe(true);
		const head = ({ body }: SentRequest) => {
			const { system, tools } = JSON.parse(body) as { system: unknown; tools: unknown };
			return { system, tools };
		};
		expect(head(side!)).toEqual(head(main!));
	});

	it("keeps the images an advisor drops apart from the main conversation's", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-advisor-", { keys: ["anthropic"] });
		const requests = captureAnthropicRequests();
		const sessionManager = SessionManager.inMemory(kit.dir.path());
		seed(sessionManager, pngs(101));
		const advised = settings();
		advised.setModelRole("advisor", "anthropic/claude-haiku-4-5");
		const session = await kit.start({ sessionManager, settings: advised, model: haiku });
		await session.sendUserMessage("continue");
		const main = requests.at(-1)!;

		expect(session.setAdvisorEnabled(true)).toBe(true);
		const images = Array.from({ length: 101 }, (_, i) => png(i + 110, 16));
		expect((await advise(session, requests, images)).images).toBe(76);
		// One image fewer would fit: the advisor's own drops hold.
		expect((await advise(session, requests, images.slice(0, 100))).images).toBe(75);
		session.setAdvisorEnabled(false);

		// The oldest screenshot leaves the history, so the rest would fit the limit again.
		session.agent.replaceMessages(session.messages.slice(1));
		await session.sendUserMessage("go on");
		expect([main.images, requests.at(-1)!.images]).toEqual([76, 76]);
	});

	interface Started {
		requests: SentRequest[];
		sessionManager: SessionManager;
		session: AgentSession;
		send: (text: string, images?: ImageContent[]) => Promise<SentRequest>;
		first: SentRequest;
		firstReply: string;
		sent: SentRequest;
		file: string;
	}

	/**
	 * A saved session whose first request drops 25 of 101 images, and whose second sends 3 more. From then on only the
	 * excess over the limit is dropped, so a session that forgot its drops would send 100.
	 */
	async function startDropped(kit: LeanSessionKit): Promise<Started> {
		const requests = captureAnthropicRequests();
		const sessionManager = SessionManager.create(kit.dir.path(), kit.dir.path());
		const images = pngs(104);
		seed(sessionManager, images.slice(0, 101));
		const session = await kit.start({ sessionManager, settings: settings(), model: haiku });
		const send = sender(session, requests);
		const first = await send("continue");
		const firstReply = sessionManager.getLeafId()!;
		const sent = await send("three more", images.slice(101));
		expect([first.images, sent.images]).toEqual([76, 79]);
		cfgImagesEvictionStep.set(session.settings, 0);
		return {
			requests,
			sessionManager,
			session,
			send,
			first,
			firstReply,
			sent,
			file: sessionManager.getSessionFile()!,
		};
	}

	/** Sends `text` and returns what the request carried. */
	const sender =
		(session: AgentSession, requests: SentRequest[]) =>
		async (text: string, images: ImageContent[] = []) => {
			await session.sendUserMessage([{ type: "text", text }, ...images]);
			return requests.at(-1)!;
		};

	const moveTo = async (session: AgentSession, entryId: string) =>
		expect((await session.navigateTree(entryId)).cancelled).toBe(false);

	/** A saved session whose first request sent all of its 100 images, with its eviction step at the default. */
	async function startFull(
		kit: LeanSessionKit,
		calls?: Reply[],
		options?: Partial<CreateAgentSessionOptions>,
		onRequest?: () => void,
	) {
		const requests = captureAnthropicRequests(calls, onRequest);
		const sessionManager = SessionManager.create(kit.dir.path(), kit.dir.path());
		seed(sessionManager, pngs(100));
		const session = await kit.start({ sessionManager, settings: settings(), model: haiku, ...options });
		const send = sender(session, requests);
		const sent = await send("continue");
		expect(sent.images).toBe(100);
		return { requests, session, sessionManager, send, sent, file: sessionManager.getSessionFile()! };
	}

	// Each ends in a request on a branch that sent `before` earlier: the images must be the same ones.
	it.each<[string, (started: Started, kit: LeanSessionKit) => Promise<[SentRequest, before?: SentRequest]>]>([
		[
			"a resume",
			async ({ file, requests }, kit) => {
				await kit.disposeSessions();
				const resumedSettings = settings();
				cfgImagesEvictionStep.set(resumedSettings, 0);
				const sessionManager = await SessionManager.open(file, kit.dir.path());
				const resumed = await kit.start({ sessionManager, settings: resumedSettings, model: haiku });
				return [await sender(resumed, requests)("go on")];
			},
		],
		[
			"a reload",
			async ({ session, send }) => {
				await session.reload();
				return [await send("go on")];
			},
		],
		[
			"a switch to another session and back",
			async ({ session, send, file }, kit) => {
				const other = SessionManager.create(kit.dir.path(), kit.dir.path());
				await other.ensureOnDisk();
				expect(await session.switchSession(other.getSessionFile()!)).toBe(true);
				expect(await session.switchSession(file)).toBe(true);
				return [await send("go on")];
			},
		],
		[
			"a rejected switch",
			async ({ session, send }, kit) => {
				const other = SessionManager.create(kit.dir.join("other"), kit.dir.path());
				await other.ensureOnDisk();
				expect(await session.switchSession(other.getSessionFile()!)).toBe(false);
				return [await send("go on")];
			},
		],
		[
			"a /fork",
			async ({ session, send }) => {
				expect(await session.fork()).toBe(true);
				return [await send("go on")];
			},
		],
		[
			"a fork at an entry",
			async ({ session, sessionManager, send }) => {
				expect(await session.fork(sessionManager.getLeafId()!)).toBe(true);
				return [await send("go on")];
			},
		],
		[
			"a plan mode change",
			async ({ session, send }) => {
				session.setPlanModeState({ enabled: true, planFilePath: "local://PLAN.md" });
				await send("plan it");
				session.setPlanModeState(undefined);
				return [await send("go on")];
			},
		],
		[
			"a move to a sibling branch and back",
			async ({ session, sessionManager, send, firstReply }) => {
				const tip = sessionManager.getLeafId()!;
				await moveTo(session, firstReply);
				await send("aside", pngs(110).slice(104));
				await moveTo(session, tip);
				return [await send("go on")];
			},
		],
		[
			"a move to an earlier reply",
			async ({ session, send, firstReply, first }) => {
				await moveTo(session, firstReply);
				return [await send("aside"), first];
			},
		],
		[
			"a move back to before a compaction",
			async ({ session, sessionManager, send }) => {
				cfgCompactionKeepRecentTokens.set(session.settings, 1);
				const tip = sessionManager.getLeafId()!;
				await session.compact();
				expect(sessionManager.getBranch().some(entry => entry.type === "compaction")).toBe(true);
				await moveTo(session, tip);
				return [await send("go on")];
			},
		],
		[
			"a model switch and back",
			async ({ session, send }) => {
				await session.setModel(getBundledModel("anthropic", "claude-sonnet-4-5") as Model);
				await send("other model");
				await session.setModel(haiku);
				return [await send("go on")];
			},
		],
		[
			"a side request",
			async ({ session, send }) => {
				await session.runEphemeralTurn({ promptText: "What is this?", promptImages: pngs(130).slice(104) });
				return [await send("go on")];
			},
		],
	])("sends the images a branch sent before after %s", async (_how, act) => {
		await using kit = new LeanSessionKit("pi-image-prefix-ops-", { keys: ["anthropic"] });
		const started = await startDropped(kit);
		const [after, before = started.sent] = await act(started, kit);

		expect(after.images).toBe(before.images);
		expect(extendsPrevious(after, before)).toBe(true);
	});

	/** The saved user message that holds `text`. */
	const userEntry = (sessionManager: SessionManager, text: string) =>
		sessionManager
			.getBranch()
			.find(
				entry => entry.type === "message" && entry.message.role === "user" && JSON.stringify(entry).includes(text),
			)!.id;

	it.each<[string, (session: AgentSession, entryId: string) => Promise<{ cancelled: boolean }>]>([
		["/tree", (session, entryId) => session.navigateTree(entryId)],
		["branch()", (session, entryId) => session.branch(entryId)],
	])("sends every image again once %s goes back before the message that dropped some", async (_how, goBack) => {
		await using kit = new LeanSessionKit("pi-image-prefix-edit-", { keys: ["anthropic"] });
		const { requests, session, sessionManager, send, sent } = await startFull(kit);
		expect((await send("one more", [png(200, 16)])).images).toBe(76);
		expect((await goBack(session, userEntry(sessionManager, "one more"))).cancelled).toBe(false);
		const edited = await send("edited");
		const file = session.sessionManager.getSessionFile()!;
		await kit.disposeSessions();
		const reopened = await SessionManager.open(file, kit.dir.path());
		const resumed = await kit.start({ sessionManager: reopened, settings: settings(), model: haiku });
		const after = await sender(resumed, requests)("go on");

		expect([edited.images, after.images]).toEqual([100, 100]);
		expect(extendsPrevious(edited, sent)).toBe(true);
		expect(extendsPrevious(after, edited)).toBe(true);
	});

	it.each(["first queued", "second queued"])(
		"sends every image again once the %s message of one request is edited",
		async text => {
			await using kit = new LeanSessionKit("pi-image-prefix-queued-", { keys: ["anthropic"] });
			const { requests, session, sessionManager, send, sent } = await startFull(kit);
			session.setSteeringMode("all", false);
			const unsubscribe = session.subscribe(event => {
				if (event.type !== "message_start" || event.message.role !== "assistant") return;
				unsubscribe();
				void session.steer("first queued");
				void session.steer("second queued", [png(200, 16)]);
			});
			await send("working");
			await session.waitForIdle();
			expect(requests.map(request => request.images)).toEqual([100, 100, 76]);
			await moveTo(session, userEntry(sessionManager, text));
			const edited = await send("edited");

			expect(edited.images).toBe(100);
			expect(extendsPrevious(edited, sent)).toBe(true);
		},
	);

	// Each lands on the last message of the request that dropped images, which went out without them.
	it.each<
		[
			string,
			droppedBy: "prompt" | "tool result",
			(session: AgentSession, entries: { shared: string; prompt: string; reply: string }) => Promise<void>,
		]
	>([
		[
			"a fork at the prompt that dropped them",
			"prompt",
			async (session, { prompt }) => {
				expect(await session.fork(prompt)).toBe(true);
			},
		],
		[
			"a move to the tool call whose result dropped them",
			"tool result",
			(session, { reply }) => moveTo(session, reply),
		],
		[
			"a move to that tool call from another branch",
			"tool result",
			async (session, { shared, reply }) => {
				await moveTo(session, shared);
				await session.sendUserMessage("aside");
				await moveTo(session, reply);
			},
		],
	])("keeps images dropped after %s", async (_how, droppedBy, land) => {
		await using kit = new LeanSessionKit("pi-image-prefix-land-", { keys: ["anthropic"] });
		const byPrompt = droppedBy === "prompt";
		const { session, sessionManager, send } = await startFull(
			kit,
			byPrompt ? [] : ["ok", { name: "look", input: {} }],
			{ customTools: [look], toolNames: ["look"] },
		);
		const shared = sessionManager.getLeafId()!;
		// As a changed request head does, this writes an entry of its own when the request goes out.
		const stopNoting = session.agent.addBeforeModelCall(() => {
			sessionManager.appendCustomEntry("note");
			return undefined;
		});
		const dropping = await send("one more", byPrompt ? [png(200, 16)] : []);
		stopNoting();
		expect(dropping.images).toBe(76);
		const prompt = userEntry(sessionManager, "one more");
		const branch = sessionManager.getBranch();
		const reply = branch
			.slice(branch.findIndex(entry => entry.id === prompt))
			.find(entry => entry.type === "message" && entry.message.role === "assistant")!.id;
		await land(session, { shared, prompt, reply });
		const after = await send("go on");

		expect(after.images).toBe(76);
		expect(extendsPrevious(after, dropping)).toBe(true);
	});

	// The request that dropped images ended with the results of all the reply's calls.
	it.each<[does: string, cut: string, reply: ReplyPart[], images: number, keepsPrompt: boolean]>([
		["keeps images dropped", "text", [{ name: "look", input: {} }, "ok"], 76, true],
		[
			"sends images again",
			"tool call",
			[
				{ name: "look", input: {} },
				{ name: "look", input: {} },
			],
			100,
			false,
		],
	])(
		"%s after a rewind that cuts a later %s off the reply before the request that dropped them",
		async (_does, _cut, reply, images, keepsPrompt) => {
			await using kit = new LeanSessionKit("pi-image-prefix-part-", { keys: ["anthropic"] });
			const { session, sessionManager, send } = await startFull(kit, ["ok", reply], {
				customTools: [look],
				toolNames: ["look"],
			});
			const dropping = await send("one more");
			const branch = sessionManager.getBranch();
			const prompt = userEntry(sessionManager, "one more");
			const cut = branch
				.slice(branch.findIndex(entry => entry.id === prompt))
				.find(entry => entry.type === "message" && entry.message.role === "assistant")!;
			// Only the excess would be dropped now.
			if (!keepsPrompt) cfgImagesEvictionStep.set(session.settings, 0);
			expect((await session.navigateTree(cut.id, { keepPart: 0 })).cancelled).toBe(false);
			const after = await send("go on");

			expect(dropping.images).toBeLessThan(100);
			expect(after.images).toBe(images);
			expect(extendsPrevious(after, dropping)).toBe(keepsPrompt);
		},
	);

	it("keeps the images of a request that was stopped before it went out", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-stopped-", { keys: ["anthropic"] });
		const { requests, session, send, sent } = await startFull(kit);
		const removeGate = session.agent.addBeforeModelCall(() => ({ stop: true }));
		await session.sendUserMessage([{ type: "text", text: "one more" }, png(200, 16)]);
		removeGate();
		expect(requests).toHaveLength(1);
		// Without the stopped message, the rest fits the limit.
		session.agent.replaceMessages(session.messages.filter(message => !JSON.stringify(message).includes("one more")));
		const after = await send("go on");

		expect(after.images).toBe(100);
		expect(extendsPrevious(after, sent)).toBe(true);
	});

	it("does not take a prompt-cache refresh for a request that was stopped before it went out", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-refresh-", { keys: ["anthropic"] });
		const setTimer = vi.spyOn(globalThis, "setTimeout");
		const warmingSettings = settings();
		cfgProvidersCacheWarming.set(warmingSettings, "idle");
		let onRequest: (() => void) | undefined;
		const { requests, session, sessionManager, send, sent } = await startFull(
			kit,
			[],
			{
				settings: warmingSettings,
				// With a thinking budget, a refresh would change the cached request.
				thinkingLevel: ThinkingLevel.Off,
				extensions: [pi => pi.on("cache_warming_decision", () => ({ action: "warm" }))],
			},
			() => onRequest?.(),
		);
		// Only the refresh of the first request waits past four minutes and short of five: its cache entry's lifetime.
		const refresh = setTimer.mock.calls.findLast(
			([, delay]) => delay! > 240_000 && delay! < 300_000,
		)![0] as () => void;
		const removeGate = session.agent.addBeforeModelCall(() => ({ stop: true }));
		await session.sendUserMessage([{ type: "text", text: "one more" }, png(200, 16)]);
		removeGate();
		expect(requests).toHaveLength(1);
		const { promise: refreshed, resolve } = Promise.withResolvers<void>();
		onRequest = resolve;
		refresh();
		await refreshed;
		onRequest = undefined;
		expect(requests[1]!.blocks).toEqual(sent.blocks);
		await moveTo(session, userEntry(sessionManager, "one more"));
		const edited = await send("edited");

		expect(edited.images).toBe(100);
		expect(extendsPrevious(edited, sent)).toBe(true);
		expect(
			sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "image-evictions"),
		).toEqual([]);
	});

	it("does not take a cache keepalive for a request that was stopped before it went out", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-keepalive-", { keys: ["anthropic"] });
		kit.authStorage.keys.setRuntime("anthropic", "sk-ant-oat01-test");
		const setTimer = vi.spyOn(globalThis, "setInterval");
		let onRequest: (() => void) | undefined;
		const { requests, session, sessionManager, send, sent } = await startFull(kit, [], {}, () => onRequest?.());
		const renew = setTimer.mock.calls.findLast(([, delay]) => delay === 30_000)![0] as () => void;
		const removeGate = session.agent.addBeforeModelCall(() => ({ stop: true }));
		await session.sendUserMessage([{ type: "text", text: "one more" }, png(200, 16)]);
		removeGate();
		expect(requests).toHaveLength(1);
		const { promise: renewed, resolve } = Promise.withResolvers<void>();
		onRequest = resolve;
		renew();
		await renewed;
		onRequest = undefined;
		expect(requests).toHaveLength(1);
		await moveTo(session, userEntry(sessionManager, "one more"));
		const edited = await send("edited");

		expect(edited.images).toBe(100);
		expect(extendsPrevious(edited, sent)).toBe(true);
		expect(
			sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "image-evictions"),
		).toEqual([]);
	});

	it("records nothing for a request refused before it reaches the provider", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-refused-", { keys: ["anthropic"] });
		let refuse = false;
		const { requests, session, sessionManager, send, sent } = await startFull(kit, [], {
			extensions: [
				pi => {
					pi.on("before_provider_request", event =>
						refuse ? { ...(event.payload as Record<string, unknown>), messages: [] } : undefined,
					);
				},
			],
		});
		refuse = true;
		await session.sendUserMessage([{ type: "text", text: "one more" }, png(200, 16)]);
		refuse = false;
		expect(requests).toHaveLength(1);
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
		expect(
			sessionManager.getEntries().filter(entry => entry.type === "custom" && entry.customType === "image-evictions"),
		).toEqual([]);
		// Without the refused message, the rest fits the limit.
		session.agent.replaceMessages(session.messages.filter(message => !JSON.stringify(message).includes("one more")));
		const after = await send("go on");

		expect(after.images).toBe(100);
		expect(extendsPrevious(after, sent)).toBe(true);
	});

	it.each<[string, string, (sessionManager: SessionManager) => string]>(
		(["fork", "/tree"] as const).flatMap(cut => [
			[
				cut,
				"a display-only row",
				(sessionManager: SessionManager) =>
					sessionManager.appendCustomMessageEntry("notice", "shown", true, undefined, "agent", 9_000, true),
			],
			[
				cut,
				"a !! bash run",
				(sessionManager: SessionManager) =>
					sessionManager.appendMessage({
						role: "bashExecution",
						command: "ls",
						output: "",
						exitCode: 0,
						cancelled: false,
						truncated: false,
						timestamp: 9_000,
						excludeFromContext: true,
					}),
			],
		]),
	)("keeps images dropped after a %s cut before %s", async (cut, _row, addRow) => {
		await using kit = new LeanSessionKit("pi-image-prefix-row-", { keys: ["anthropic"] });
		let onRequest: (() => void) | undefined;
		const byFork = cut === "fork";
		const { session, sessionManager, send } = await startFull(
			kit,
			byFork ? [] : ["ok", { name: "look", input: {} }],
			{ customTools: [look], toolNames: ["look"] },
			() => onRequest?.(),
		);
		let row: string | undefined;
		// Saved while the request that dropped images waits for its reply.
		onRequest = () => {
			const saved = JSON.stringify(sessionManager.getBranch().at(-1));
			if (saved.includes(byFork ? "one more" : '"toolResult"')) row ??= addRow(sessionManager);
		};
		const dropping = await send("one more", byFork ? [png(200, 16)] : []);
		onRequest = undefined;
		expect(dropping.images).toBe(76);
		const branch = sessionManager.getBranch();
		const rowIndex = branch.findIndex(entry => entry.id === row);
		expect(rowIndex).toBeGreaterThan(0);
		expect(branch[rowIndex + 1]).toMatchObject({ type: "custom", customType: "image-evictions" });
		const prompt = userEntry(sessionManager, "one more");
		if (byFork) expect(await session.fork(prompt)).toBe(true);
		else {
			const reply = branch
				.slice(branch.findIndex(entry => entry.id === prompt))
				.find(entry => entry.type === "message" && entry.message.role === "assistant")!;
			await moveTo(session, reply.id);
		}
		const after = await send("go on");

		expect(after.images).toBe(76);
		expect(extendsPrevious(after, dropping)).toBe(true);
	});

	it("sends the same images when a failed reply is retried, and records what they left out once", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-retry-", { keys: ["anthropic"] });
		const retrySettings = settings();
		cfgRetryBaseDelayMs.set(retrySettings, 1);
		const { requests, session, sessionManager, send } = await startFull(kit, ["ok", "overloaded"], {
			settings: retrySettings,
		});
		let retries = 0;
		session.subscribe(event => {
			if (event.type !== "auto_retry_start") return;
			retries++;
			// A retry that forgot the drops would now drop only the excess.
			cfgImagesEvictionStep.set(session.settings, 0);
		});
		await send("one more", [png(200, 16)]);
		await session.waitForIdle();

		expect(retries).toBe(1);
		expect(requests.map(request => request.images)).toEqual([100, 76, 76]);
		expect(requests[2]!.blocks).toEqual(requests[1]!.blocks);
		const records = sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === "image-evictions");
		expect(records).toHaveLength(1);
		expect(sessionManager.getBranch()).toContain(records[0]!);
	});

	it("keeps images dropped by a request that a session switch stopped before its reply", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-hang-", { keys: ["anthropic"] });
		const { requests, session, send, file } = await startFull(kit, ["ok", "hang"]);
		const other = SessionManager.create(kit.dir.path(), kit.dir.path());
		await other.ensureOnDisk();
		const stopped = send("one more", [png(200, 16)]).catch(() => {});
		while (requests.length < 2) await Bun.sleep(1);
		expect(await session.switchSession(other.getSessionFile()!)).toBe(true);
		await stopped;
		await kit.disposeSessions();
		const reopened = await SessionManager.open(file, kit.dir.path());
		const resumedSettings = settings();
		const resumed = await kit.start({ sessionManager: reopened, settings: resumedSettings, model: haiku });
		const after = await sender(resumed, requests)("go on");

		expect([requests[1]!.images, after.images]).toEqual([76, 76]);
		expect(extendsPrevious(after, requests[1]!)).toBe(true);
	});

	it("keeps a fork's dropped images out of the original session", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-fork-", { keys: ["anthropic"] });
		const { session, send, sent, file } = await startFull(kit);
		expect(await session.fork()).toBe(true);
		const fork = session.sessionManager.getSessionFile()!;
		const forked = await send("one more", [png(200, 16)]);
		expect(await session.switchSession(file)).toBe(true);
		const original = await send("go on");
		expect(await session.switchSession(fork)).toBe(true);
		const again = await send("go on");

		expect([forked.images, original.images, again.images]).toEqual([76, 100, 76]);
		expect(extendsPrevious(original, sent)).toBe(true);
		expect(extendsPrevious(again, forked)).toBe(true);
	});

	it("keeps each branch's images apart when the last request went out from their shared ancestor", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-shared-", { keys: ["anthropic"] });
		const { session, sessionManager, send, sent } = await startFull(kit);
		const shared = sessionManager.getLeafId()!;
		const branch = await send("four more", pngs(104).slice(100));
		const tip = sessionManager.getLeafId()!;
		cfgImagesEvictionStep.set(session.settings, 0);
		await moveTo(session, shared);
		const aside = await send("aside");
		await moveTo(session, tip);
		const back = await send("go on");

		expect([branch.images, aside.images, back.images]).toEqual([79, 100, 79]);
		expect(extendsPrevious(aside, sent)).toBe(true);
		expect(extendsPrevious(back, branch)).toBe(true);
	});

	it("drops the images another process dropped once the session is reloaded", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-foreign-", { keys: ["anthropic"] });
		const { session, sessionManager, send, file } = await startFull(kit);
		cfgImagesEvictionStep.set(session.settings, 0);
		await sessionManager.flush();
		const foreign = await SessionManager.open(file, kit.dir.path());
		const elsewhere = await kit.start({ sessionManager: foreign, settings: settings(), model: haiku });
		await elsewhere.sendUserMessage([{ type: "text", text: "one more" }, png(200, 16)]);
		await elsewhere.dispose();
		await session.reload();

		expect((await send("go on")).images).toBe(76);
	});

	it("forgets dropped images at a /clear", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-reset-", { keys: ["anthropic"] });
		const { session, sessionManager, send } = await startDropped(kit);
		await session.resetSessionContext();
		// The same messages again, as an import or a replay adds them.
		seed(sessionManager, pngs(100));
		await session.reload();

		expect((await send("go on")).images).toBe(100);
	});

	it("forgets the images an advisor dropped at a /clear", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-clear-", { keys: ["anthropic"] });
		const requests = captureAnthropicRequests();
		const advised = settings();
		// Another model than the session's: no head of its own folds at the /clear.
		advised.setModelRole("advisor", "anthropic/claude-opus-4-5");
		const session = await kit.start({ settings: advised, model: haiku });
		await session.sendUserMessage("continue");
		expect(session.setAdvisorEnabled(true)).toBe(true);

		const images = pngs(101);
		expect((await advise(session, requests, images)).images).toBe(76);
		expect((await advise(session, requests, images.slice(0, 100))).images).toBe(75);
		await session.resetSessionContext();
		expect((await advise(session, requests, images.slice(0, 100))).images).toBe(100);
	});

	it("keeps images dropped during an exploration dropped after its rewind and a resume, and sends its report once", async () => {
		const report = "findings from the exploration";
		await using kit = new LeanSessionKit("pi-image-prefix-rewind-", { keys: ["anthropic"] });
		const requests = captureAnthropicRequests([
			{ name: "checkpoint", input: { goal: "look" } },
			{ name: "look", input: {} },
			{ name: "rewind", input: { report } },
		]);
		const sessionManager = SessionManager.create(kit.dir.path(), kit.dir.path());
		seed(sessionManager, pngs(100));
		const session = await kit.start({
			sessionManager,
			settings: Settings.isolated({
				"compaction.enabled": false,
				"images.noAutoResize": true,
				"checkpoint.enabled": true,
			}),
			model: haiku,
			customTools: [look],
			toolNames: ["checkpoint", "rewind", "look"],
		});
		await session.sendUserMessage("continue");
		const file = sessionManager.getSessionFile()!;
		const tip = sessionManager.getLeafId()!;
		await moveTo(session, sessionManager.getBranch().filter(entry => entry.type === "message")[99]!.id);
		await session.sendUserMessage("aside");
		await moveTo(session, tip);
		await session.sendUserMessage("back");
		await kit.disposeSessions();
		const reopened = await SessionManager.open(file, kit.dir.path());
		const resumed = await kit.start({ sessionManager: reopened, settings: settings(), model: haiku });
		await resumed.sendUserMessage("go on");

		// The screenshot is one image over: 25 older ones go, and the rewind takes the screenshot itself.
		expect(requests.map(request => request.images)).toEqual([100, 100, 76, 75, 99, 75, 75]);
		const beforeCheckpoint = requests[0]!.blocks.length;
		const [, , exploring, rewound, , back, after] = requests.map(request =>
			request.blocks.slice(0, beforeCheckpoint),
		);
		expect(rewound).toEqual(exploring!);
		expect(back).toEqual(exploring!);
		expect(after).toEqual(exploring!);
		// Right after the rewind, back on its branch, and after the resume.
		expect([3, 5, 6].map(index => requests[index]!.body.split(report).length - 1)).toEqual([1, 1, 1]);
	});

	it("forgets dropped images at a compaction", async () => {
		await using kit = new LeanSessionKit("pi-image-prefix-compaction-", { keys: ["anthropic"] });
		const { requests, sessionManager, session } = await startDropped(kit);
		const firstKept = sessionManager.getBranch().find(entry => entry.type === "message")!;
		sessionManager.appendCompaction("summary", undefined, firstKept.id, 1);
		await session.reload();
		await session.sendUserMessage("go on");

		expect(requests.map(request => request.images)).toEqual([76, 79, 100]);
	});
});
