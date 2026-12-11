import { Database } from "bun:sqlite";
import { describe, expect, it, vi } from "bun:test";
import * as ai from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { TodoTool } from "@oh-my-pi/pi-coding-agent/tools";
import { COLLAB_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-wire";
import {
	assistantMessage,
	nextTitle,
	messageTexts,
	stubTitleModel,
	type TestSessionOptions,
	useSessionHarness,
	useTitlingEnabled,
} from "./helpers/agent-session-8";

const harness = useSessionHarness();
useTitlingEnabled();

const FIRST_MESSAGE = "fix the flaky park tests";
const CARD_REPLY = '<title nf="nf-md-flask" emoji="🧪" code="FLAKY">Fix flaky park tests</title>';
const CARD_TITLE = "🧪 FLAKY: Fix flaky park tests";

/** `side` answers side turns: the title fork. */
interface SessionOptions extends Pick<TestSessionOptions, "settings" | "config" | "modelRegistry"> {
	main?: MockModelOptions;
	side?: MockModelOptions;
}

function createSession({
	main = { responses: [{ content: ["Reading the park tests first."] }] },
	side = { handler: { content: [CARD_REPLY] } },
	settings,
	config,
	modelRegistry,
}: SessionOptions = {}) {
	const sideModel = createMockModel(side);
	const { session, mock } = harness.create({
		mock: main,
		modelRegistry,
		// The default `nf+emoji` follows the global theme's symbol preset, which an
		// earlier file in the suite can leave on nerd glyphs; the card under test is emoji.
		settings: { modelRoles: { tiny: "anthropic/claude-sonnet-4-5" }, "title.icons": "emoji", ...settings },
		config: { sideStreamFn: sideModel.stream, autoTitle: true, ...config },
	});
	return { target: session, main: mock, side: sideModel };
}

// Title-model sessions: the fork declines, so the title model takes over. Plain titles: under the `fork` generator
// a title-model title otherwise goes on to a card request, which these tests' counts do not cover.
const TITLE_MODEL: SessionOptions = {
	main: { handler: { content: ["Done"] } },
	side: { handler: { content: ["<title/>"] } },
	settings: { "title.icons": "boring" },
};

/** Assistant reply long enough (>= 40 words) to trigger a deferred retitle. */
const TOKENIZER_REPLY =
	"The screenshot shows a TypeError thrown by the tokenizer. It happens because the input stream is read after it was already closed, so the next token lookup dereferences an undefined buffer. Guarding the read and resetting the cursor when the stream closes should fix it without changing the public API.";

/** Prompts `text` and waits for the title it produces. */
async function promptTitled(target: AgentSession, text = FIRST_MESSAGE): Promise<void> {
	const titled = nextTitle(target);
	await target.prompt(text);
	await titled;
}

describe("AgentSession auto-titling", () => {
	it.each<[string, (target: AgentSession) => Promise<unknown>]>([
		["a typed first message", target => target.prompt(FIRST_MESSAGE)],
		[
			"a collab peer's first instruction, as the web Inbox sends it",
			// As `CollabHost` submits a writable peer's prompt.
			target =>
				target.promptCustomMessage(
					{
						customType: COLLAB_PROMPT_MESSAGE_TYPE,
						content: FIRST_MESSAGE,
						display: true,
						details: { from: "web" },
						attribution: "user",
					},
					{ streamingBehavior: "steer", queueChipText: FIRST_MESSAGE },
				),
		],
	])("titles the session from a fork of the reply to %s, sharing the main request", async (_case, send) => {
		const { target, main, side } = createSession();
		const titleModel = vi.spyOn(ai, "completeSimple");

		const titled = nextTitle(target);
		await send(target);
		await titled;

		expect(target.sessionManager.getEntries().filter(entry => entry.type === "title_change")).toEqual([
			expect.objectContaining({ title: CARD_TITLE, source: "auto" }),
		]);
		expect(titleModel).not.toHaveBeenCalled();
		const mainCall = main.calls[0]!;
		const sideCall = side.calls[0]!;
		expect(sideCall.context.systemPrompt).toEqual(mainCall.context.systemPrompt);
		expect(sideCall.context.tools).toEqual(mainCall.context.tools);
		expect(sideCall.context.messages.slice(0, mainCall.context.messages.length)).toEqual(mainCall.context.messages);
		// Providers key the prompt cache on `promptCacheKey`, else the session id.
		expect(sideCall.options?.promptCacheKey).toBe(mainCall.options?.promptCacheKey ?? mainCall.options?.sessionId);
		// The fork runs beside the main turn, which finishes on its own.
		expect(target.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});

	it("adds localized short-code guidance only to configured card prompts", async () => {
		const defaultSession = createSession();
		await promptTitled(defaultSession.target);
		const defaultPrompt = messageTexts(defaultSession.side.calls[0]!.context.messages).at(-1)!;

		const localizedSession = createSession({ settings: { "title.language": " Japanese " } });
		await promptTitled(localizedSession.target);
		const localizedPrompt = messageTexts(localizedSession.side.calls[0]!.context.messages).at(-1)!;
		const codeInstruction =
			"- code: 1-6 capital letters or digits, never more, that name the subject at a glance, made from one word or name in the title: the whole word when it has 6 letters or fewer (SEED, SCOPE, FREEZE, Z3, 404), else cut to its first syllable or leading consonants (PROV for provider, FLBK for fallback). Never initials of several words unless the user writes them so (CTA, SDK), nor a code that passes for an unrelated name.";
		const localizedCodeInstruction =
			"- If the title has no usable ASCII keyword, override the title-only source rule above: use a relevant ASCII word from the user's request when available; otherwise romanize a relevant keyword from the title. The code must still be 1-6 uppercase ASCII letters or digits.";
		const titleInstruction =
			"- Title: imperative phrase built from the user's own key words: the feature, component, or error they name.";
		const localizedTitleInstruction = "- Write the title in Japanese.";

		expect(defaultPrompt).toContain(titleInstruction);
		expect(defaultPrompt).toContain(codeInstruction);
		expect(defaultPrompt).not.toContain("- Write the title in");
		expect(defaultPrompt).not.toContain(localizedCodeInstruction);
		expect(localizedPrompt).toBe(
			defaultPrompt
				.replace(codeInstruction, `${codeInstruction}\n${localizedCodeInstruction}`)
				.replace(titleInstruction, `${titleInstruction}\n${localizedTitleInstruction}`),
		);

		const blankLanguageSession = createSession({ settings: { "title.language": "   " } });
		await promptTitled(blankLanguageSession.target);
		expect(messageTexts(blankLanguageSession.side.calls[0]!.context.messages).at(-1)).toBe(defaultPrompt);

		const noCardSession = createSession({
			side: { handler: { content: ["<title>Fix flaky park tests</title>"] } },
			settings: { "title.language": "Japanese", "title.icons": "boring" },
		});
		await promptTitled(noCardSession.target);
		const noCardPrompt = messageTexts(noCardSession.side.calls[0]!.context.messages).at(-1)!;
		expect(noCardPrompt).toContain(localizedTitleInstruction);
		expect(noCardPrompt).not.toContain(codeInstruction);
		expect(noCardPrompt).not.toContain(localizedCodeInstruction);
	});

	// Each title-model request named by its input: titling the first message, then carding a plain title.
	// Code validation itself is unit-tested in title-card.test.ts.
	it.each<[string, MockResponse, string[]]>([
		["the fork declines", { content: ["<title/>"] }, [FIRST_MESSAGE, "Fix flaky park tests"]],
		["the fork request fails", { throw: "overloaded" }, [FIRST_MESSAGE, "Fix flaky park tests"]],
		[
			"the fork's title has no valid code",
			{ content: ['<title nf="nf-md-flask" emoji="🧪">Fix flaky park tests</title>'] },
			["Fix flaky park tests"],
		],
	])("cards a plain title from the title model when %s", async (_case, sideResponse, requests) => {
		const { target } = createSession({ side: { handler: sideResponse } });
		const replies = ["<title>Fix flaky park tests</title>", "<title>🧪 FLAKY</title>"];
		const titleInputs = stubTitleModel(...replies.slice(-requests.length));

		await promptTitled(target);

		expect(target.sessionName).toBe(CARD_TITLE);
		expect(titleInputs).toEqual(requests.map(input => expect.stringContaining(input)));
	});

	it("keeps the fork's card when a todo replan lands while the fork is still naming the session", async () => {
		// The first reply opens with a todo init; its replan refresh ran on the fast title
		// model, named the session first, and made the fork drop its card reply.
		const turnEnded = Promise.withResolvers<void>();
		const list = [{ phase: "Park", items: ["Stabilize park test timing"] }];
		const { target } = createSession({
			main: {
				responses: [
					{ content: [{ type: "toolCall", name: "todo", arguments: { op: "init", list } }] },
					{ content: ["Planned the park fixes."] },
				],
			},
			side: {
				handler: async () => {
					await turnEnded.promise;
					return { content: [CARD_REPLY] };
				},
			},
		});
		target.agent.setTools([
			new TodoTool({
				cwd: harness.cwd,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings: target.settings,
				setTodoPhases: phases => target.setTodoPhases(phases),
			}),
		]);
		const titleInputs = stubTitleModel("<title>Stabilize park test timing</title>");
		const titled = nextTitle(target);

		await target.prompt(FIRST_MESSAGE);
		turnEnded.resolve();
		await titled;

		expect(target.getTodoPhases()).toHaveLength(1);
		expect(target.sessionName).toBe(CARD_TITLE);
		expect(titleInputs).toEqual([]);
	});

	it("forks a title for a message that arrived while a declining title request still ran", async () => {
		const { target, side } = createSession({
			main: { handler: { content: ["Reading the park tests first."] } },
			side: { responses: [{ content: ["<title/>"] }], handler: { content: [CARD_REPLY] } },
		});
		const titleModelStarted = Promise.withResolvers<void>();
		const titleModelReply = Promise.withResolvers<ai.AssistantMessage>();
		const titleModel = vi.spyOn(ai, "completeSimple").mockImplementation(() => {
			titleModelStarted.resolve();
			return titleModelReply.promise;
		});

		// The first message's fork declines, so the title model takes over and is still running...
		await target.prompt("look at the park tests");
		await titleModelStarted.promise;
		// ...when the second message's reply begins; the title model then declines too.
		await target.prompt(FIRST_MESSAGE);
		const titled = nextTitle(target);
		titleModelReply.resolve(assistantMessage("<title/>"));
		await titled;

		expect(target.sessionName).toBe(CARD_TITLE);
		expect(side.calls).toHaveLength(2);
		expect(titleModel).toHaveBeenCalledTimes(1);
	});

	it("titles with the title model alone under title.generator tiny", async () => {
		const { target, side } = createSession({ settings: { "title.generator": "tiny" } });
		stubTitleModel("<title>Fix flaky park tests</title>");

		await promptTitled(target);

		expect(target.sessionName).toBe("Fix flaky park tests");
		expect(side.calls).toHaveLength(0);
	});

	it("retitles from the steer an interrupt flushes after it cancelled the first message's fork", async () => {
		const steer = "move the park fixture into a helper";
		const firstForkStarted = Promise.withResolvers<void>();
		const { target, side } = createSession({
			main: {
				// The reply starts (forking the title), then a tool call keeps the run going...
				responses: [
					{ content: ["Reading the park tests first.", { type: "toolCall", name: "read", arguments: {} }] },
				],
				// ...streaming until the interrupt delivers the steer, which gets a prompt reply.
				handler: context =>
					JSON.stringify(context.messages.at(-1)).includes(steer)
						? { content: ["Moving the park fixture into a helper."] }
						: { content: ["Still reading."], delayMs: 60_000 },
			},
			side: {
				responses: [
					() => {
						firstForkStarted.resolve();
						return { content: [CARD_REPLY], delayMs: 60_000 };
					},
				],
				handler: { content: [CARD_REPLY] },
			},
		});
		const titleModel = vi.spyOn(ai, "completeSimple");
		const titled = nextTitle(target);

		const run = target.prompt(FIRST_MESSAGE);
		await firstForkStarted.promise;
		await target.prompt(steer, { streamingBehavior: "steer" });
		// Empty Enter with a queued steer: interrupt the turn and deliver the steer.
		await target.abort({ reason: USER_INTERRUPT_LABEL });
		await titled;
		await run;

		expect(target.sessionName).toBe(CARD_TITLE);
		expect(side.calls).toHaveLength(2);
		expect(titleModel).not.toHaveBeenCalled();
	});

	it("leaves sessions without autoTitle unnamed", async () => {
		const { target, side } = createSession({ config: { autoTitle: false } });
		const titleModel = vi.spyOn(ai, "completeSimple");

		await target.prompt(FIRST_MESSAGE);

		expect(target.sessionName).toBeUndefined();
		expect(side.calls).toHaveLength(0);
		expect(titleModel).not.toHaveBeenCalled();
	});

	it("isolates the title provider session without changing credentials and aborts it during disposal", async () => {
		const store = new SqliteAuthCredentialStore(new Database(":memory:"));
		for (const account of ["account-a", "account-b"]) {
			await store.saveOAuth("anthropic", {
				access: `${account}-token`,
				refresh: `${account}-refresh`,
				expires: Date.now() + 60_000,
				accountId: account,
			});
		}
		const storage = new AuthStorage(store);
		const modelRegistry = new ModelRegistry(storage);
		await storage.credentials.reload();
		storage.keys.clearConfig();
		const providerSessionId = "provider-session";
		const pinned = storage.oauth.accounts("anthropic").find(account => account.accountId === "account-b")!;
		storage.sessions.pin("anthropic", providerSessionId, pinned.credentialId);
		let titleCredentialId: number | undefined;
		const getApiKey = vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async (requestModel, sessionId) => {
			titleCredentialId = storage.oauth
				.accounts(requestModel.provider, sessionId)
				.find(account => account.active)?.credentialId;
			return "test-key";
		});
		const resolver = vi.spyOn(modelRegistry, "resolver");
		const { target } = createSession({ ...TITLE_MODEL, config: { providerSessionId }, modelRegistry });
		const started = Promise.withResolvers<void>();
		// The request settles only when its signal aborts.
		vi.spyOn(ai, "completeSimple").mockImplementation((_model, _context, options) => {
			started.resolve();
			const response = Promise.withResolvers<ai.AssistantMessage>();
			options?.signal?.addEventListener("abort", () => response.resolve(assistantMessage("")), { once: true });
			return response.promise;
		});

		const generation = target.generateTitle("Investigate shutdown");
		await started.promise;
		const [titleModel, titleSessionId] = getApiKey.mock.calls[0]!;
		expect(titleModel.provider).toBe("anthropic");
		expect(titleSessionId).toBeTruthy();
		expect(titleSessionId).not.toBe(providerSessionId);
		expect(resolver.mock.calls[0]?.[1]).toBe(titleSessionId);
		expect(titleCredentialId).toBe(pinned.credentialId);
		target.beginDispose();
		expect(await generation).toBeNull();
		storage.close();
	});

	it("keeps one auto-title request in flight per session, and lets a replacement session title itself", async () => {
		const { target } = createSession(TITLE_MODEL);
		// Title-model requests stay pending until resolved; `started[i]` resolves when request `i` is sent.
		const started = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const replies = [Promise.withResolvers<ai.AssistantMessage>(), Promise.withResolvers<ai.AssistantMessage>()];
		let calls = 0;
		const spy = vi.spyOn(ai, "completeSimple").mockImplementation(() => {
			started[calls]!.resolve();
			return replies[calls++]!.promise;
		});
		const generateTitle = vi.spyOn(target, "generateTitle");
		const setSessionName = vi.spyOn(target.sessionManager, "setSessionName");

		await target.prompt("implement issues/07-manual-llm.md");
		await started[0].promise;
		await target.prompt("implement issues/08-app-settings.md");
		expect(spy).toHaveBeenCalledTimes(1);
		expect(await target.newSession()).toBe(true);

		await target.prompt("name the replacement session");
		await started[1].promise;
		expect(spy).toHaveBeenCalledTimes(2);

		replies[0]!.resolve(assistantMessage("<title>old skill</title>"));
		expect(await generateTitle.mock.results[0]?.value).toBeNull();
		await Promise.resolve();
		expect(setSessionName).not.toHaveBeenCalled();
		expect(target.sessionName).toBeUndefined();

		replies[1]!.resolve(assistantMessage("<title>replacement session</title>"));
		expect(await generateTitle.mock.results[1]?.value).toBe("replacement session");
		await setSessionName.mock.results[0]?.value;
		expect(target.sessionName).toBe("replacement session");
	});

	it.each([
		[
			"the title model declines an ambiguous first message",
			"help",
			["<title/>", "<title>Tokenizer TypeError</title>"],
		],
		[
			"skipping the title model for an attachment-only request",
			"fix [Image #1, 640x200]",
			["<title>Tokenizer TypeError</title>"],
		],
	])("titles from the assistant reply after %s", async (_case, prompt, replies) => {
		const { target } = createSession({ ...TITLE_MODEL, main: { responses: [{ content: [TOKENIZER_REPLY] }] } });
		const titleInputs = stubTitleModel(...replies);

		await promptTitled(target, prompt);

		expect(target.sessionName).toBe("Tokenizer TypeError");
		expect(titleInputs).toHaveLength(replies.length);
		expect(titleInputs.at(-1)).toContain("TypeError thrown by the tokenizer");
	});
});
