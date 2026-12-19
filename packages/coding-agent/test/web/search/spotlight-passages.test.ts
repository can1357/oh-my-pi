/**
 * Spotlight passages in `web_search`: an experiment session's own search call shows a long snippet's most relevant
 * passages instead of its head, ranked once per call; everywhere else the head stays.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SpotlightClient } from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { type CalledToolResult, shapeCalledTool } from "@oh-my-pi/pi-coding-agent/spotlight/index";
import { SpotlightExperiment, type SpotlightExperimentOptions } from "@oh-my-pi/pi-coding-agent/spotlight/session";
import { readArtifactText } from "@oh-my-pi/pi-coding-agent/spotlight/sink";
import { SPOTLIGHT_ENTRY } from "@oh-my-pi/pi-coding-agent/spotlight/types";
import { StencilCredential } from "@oh-my-pi/pi-coding-agent/stencil/credential";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ToolSecretBoundary } from "@oh-my-pi/pi-coding-agent/tools/context";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { WebSearchTool } from "@oh-my-pi/pi-coding-agent/web/search";
import * as provider from "@oh-my-pi/pi-coding-agent/web/search/provider";
import type { SearchResponse } from "@oh-my-pi/pi-coding-agent/web/search/types";
import { createInMemoryAuthStorage } from "../../helpers/agent-session-setup";
import { asGlobalFetch } from "../../helpers/fetch-mock";
import { rejectionOf } from "../../helpers/rejection";

const FILLER = [
	"The overview page describes plans, seats and workspace administration for teams that adopt the product at scale.",
	"Admins assign seats per workspace, review monthly invoices, and export usage reports from the billing settings page.",
	"Enterprise agreements may add volume discounts, procurement terms, and dedicated support with a named account team.",
].map(line => `${line} ${line.slice(0, 80)}`.trimEnd());
const SECRET = "sk-live-0123456789";
/** A token line whose secret straddles the hard break of an unspaced passage. */
const TOKEN = `${"x".repeat(230)}${SECRET}${"y".repeat(50)}`;
const ROW = "| GPT-6.3 Astra cached input | 10 credits per 1M | 1,000 credits per 1M |";
const SNIPPET = [...FILLER, TOKEN, ROW].join("\n");
/** The ranked passages: the first filler line, then the redacted token's tail joined with the row. */
const PASSAGES = `${FILLER[0]} … T#${"y".repeat(50)} ${ROW}`;
const HEAD = `${SNIPPET.slice(0, 239)}…`;
const QUERY = "codex cached input credits";
const RATE_CARD = { title: "Codex rate card", url: "https://example.com/rate-card", snippet: SNIPPET };
/** An unspaced line whose hard break falls inside an emoji's surrogate pair. */
const EMOJI = {
	title: "Emoji notes",
	url: "https://example.com/emoji",
	snippet: `${"x".repeat(235)}😀${"y".repeat(100)}`,
};
const RESPONSE: SearchResponse = {
	provider: "brave",
	sources: [
		RATE_CARD,
		{ title: "Credits FAQ", url: "https://example.com/faq", snippet: "Credits renew monthly." },
		EMOJI,
	],
};
/** A UTF-16 surrogate without its pair. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Hides {@link SECRET} as the session's secret boundary does. */
const secrets = {
	sanitizeText: (text: string) => text.replaceAll(SECRET, "#SECRET#"),
	sanitizeArguments: (args: Record<string, unknown>) => args,
	transformResult: (result: AgentToolResult<unknown>) => result,
} as unknown as ToolSecretBoundary;

describe("web_search Spotlight passages", () => {
	let settings: Settings;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let searches: number;
	/** Every ranking request's items, in order. */
	let ranked: string[][];
	/** Every ranking request's intent. */
	let intents: string[];
	/** What the search engine answers. */
	let response: SearchResponse;

	beforeEach(async () => {
		settings = await Settings.init({ inMemory: true });
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("brave", "test-brave-key");
		modelRegistry = new ModelRegistry(authStorage, undefined, { settings });
		settings.setModelRole("web", "web/brave");
		searches = 0;
		ranked = [];
		intents = [];
		response = RESPONSE;
		vi.spyOn(provider, "getSearchProvider").mockResolvedValue({
			id: "brave",
			label: "Engine",
			isAvailable: () => true,
			isExplicitlyAvailable: () => true,
			isKeyless: () => false,
			search: async () => {
				searches++;
				return response;
			},
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		resetSettingsForTest();
		authStorage.close();
	});

	/**
	 * A Spotlight endpoint rating items holding "10 credits" 1 and others 0, failing with HTTP 500, or cancelling the
	 * call (`caller`) while its request is in flight.
	 */
	function client(mode: "score" | "fail" | "abort", caller: AbortController): SpotlightClient {
		const credential = new StencilCredential();
		vi.spyOn(credential, "resolve").mockResolvedValue("test-token");
		return new SpotlightClient({
			url: "http://spotlight.test/v1/spotlight",
			timeoutMs: 2_000,
			credential,
			fetch: asGlobalFetch(async (_url, init) => {
				const body = JSON.parse(requestBodyText(init)!) as {
					items: string[];
					questions: Record<string, unknown>;
					state: { intent: string };
				};
				ranked.push(body.items);
				intents.push(body.state.intent);
				if (mode === "fail") return new Response("boom", { status: 500 });
				if (mode === "abort") {
					caller.abort();
					throw init?.signal?.reason;
				}
				const answers: Record<string, { scores: number[] }> = {};
				for (const id in body.questions) {
					answers[id] = { scores: body.items.map(item => (item.includes("10 credits") ? 1 : 0)) };
				}
				return Response.json({ answers, usage: { input_tokens: 42 } });
			}),
		});
	}

	/** The wrapped tool in a session, its experiment on when `shares` is given. */
	function setup(
		shares?: SpotlightExperimentOptions,
		mode: "score" | "fail" | "abort" = "score",
		overrides: Partial<ToolSession> = {},
	) {
		const manager = SessionManager.inMemory(os.tmpdir());
		const caller = new AbortController();
		const session = {
			cwd: os.tmpdir(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
			authStorage,
			modelRegistry,
			spotlight: shares && new SpotlightExperiment(client(mode, caller), "low", manager, shares),
			...overrides,
		} as unknown as ToolSession;
		const tool = wrapToolWithMetaNotice(new WebSearchTool(session));
		/** Runs the search as the agent's call `id`, or, with `agent` false, as a call the loop did not list. */
		const call = async (id: string, agent = true) => {
			const context = {
				sessionManager: manager,
				settings,
				toolSecrets: secrets,
				spotlightShape: (called: CalledToolResult) => shapeCalledTool(session, called),
				...(agent ? { toolCall: { batchId: "b", index: 0, total: 1, toolCalls: [{ id, name: tool.name }] } } : {}),
			} as unknown as AgentToolContext;
			const result = await tool.execute(id, { query: QUERY }, caller.signal, undefined, context);
			return { text: result.content.map(block => (block.type === "text" ? block.text : "")).join("\n"), result };
		};
		const journal = () =>
			manager
				.getEntries()
				.filter(
					(entry): entry is CustomEntry<Record<string, unknown>> =>
						entry.type === "custom" && entry.customType === SPOTLIGHT_ENTRY.shape,
				)
				.map(entry => entry.data!);
		return { call, journal, manager };
	}

	it("shows a long snippet's ranked passages in place, ranking once for the query and sending no secret", async () => {
		const { call, journal, manager } = setup({});

		const { text, result } = await call("s1");

		expect(text).toContain(`[1] Codex rate card\n    https://example.com/rate-card\n    ${PASSAGES}\n`);
		expect(text).toContain("[2] Credits FAQ\n    https://example.com/faq\n    Credits renew monthly.");
		expect(result.details?.response).toEqual(RESPONSE);
		expect(ranked).toHaveLength(1);
		expect(intents).toEqual([QUERY]);
		expect(ranked[0].join("\n")).not.toMatch(/sk-live|0123456789/);
		expect(text).not.toMatch(/sk-live|0123456789/);
		expect(ranked[0].some(item => LONE_SURROGATE.test(item))).toBe(false);
		expect(text).not.toMatch(LONE_SURROGATE);
		const trace = result.details?.spotlight;
		expect(trace).toMatchObject({ tool: "web_search", steps: ["passages"], outChars: text.length });
		expect(trace?.holdout).toBeUndefined();
		expect(await readArtifactText(manager, trace!.original!.url)).toContain(ROW);
		const [entry] = journal();
		expect(journal()).toHaveLength(1);
		expect(entry).toMatchObject({ toolCallId: "s1", tool: "web_search", steps: ["passages"] });
		expect(entry.spotlight).toMatchObject({ calls: 1, failures: 0, tokens: 42 });
		expect(entry.outChars as number).toBeGreaterThan(entry.plainChars as number);
		expect(searches).toBe(1);
	});

	it("ranks by the query's words when Spotlight fails, without searching again", async () => {
		const { call, journal } = setup({}, "fail");

		const { text } = await call("s2");

		expect(text).toContain(`    ${PASSAGES}\n`);
		expect(ranked).toHaveLength(1);
		expect(searches).toBe(1);
		expect(journal()[0]).toMatchObject({ spotlight: { calls: 1, failures: 1 }, stats: { fallbacks: 1 } });
	});

	it("rejects a search cancelled while Spotlight ranks, journaling nothing", async () => {
		const { call, journal } = setup({}, "abort");

		expect(await rejectionOf(call("s5"))).toBeInstanceOf(Error);
		expect(ranked).toHaveLength(1);
		expect(searches).toBe(1);
		expect(journal()).toEqual([]);
	});

	it("shows the head for a held-out call and traces the would-be passages, all redacted", async () => {
		const { call, journal, manager } = setup({ holdout: 1 });
		/** A secret in a title and URL, and a snippet redaction shortens to the head's size. */
		const keyed = { title: `Key ${SECRET}`, url: `https://example.com/${SECRET}`, snippet: SECRET.repeat(15) };
		response = { ...RESPONSE, sources: [...RESPONSE.sources, keyed] };

		const { text, result } = await call("s3");

		expect(text).toContain(`https://example.com/rate-card\n    ${HEAD}\n`);
		expect(text).not.toContain("10 credits");
		expect(journal()).toEqual([expect.objectContaining({ holdout: true, steps: ["passages"] })]);
		expect(result.details?.spotlight?.holdout).toBe(true);
		expect(text).toContain(`${SECRET}\n    ${"#SECRET#".repeat(15)}`);
		const original = result.details!.spotlight!.original!;
		const wouldBe = await readArtifactText(manager, original.shapedUrl!);
		expect(wouldBe).toContain(PASSAGES);
		for (const saved of [wouldBe, await readArtifactText(manager, original.url)]) {
			expect(saved).toContain("Key #SECRET#");
			expect(saved).not.toMatch(/sk-live|0123456789/);
		}
		expect(ranked).toHaveLength(1);
	});

	it("keeps the heads and journals the error when ranking throws after claiming the call", async () => {
		const { call, journal } = setup({}, "score", {
			getCallContext: () => {
				throw new Error("no context");
			},
		});

		const { text, result } = await call("s6");

		expect(text).toContain(`https://example.com/rate-card\n    ${HEAD}\n`);
		expect(journal()).toEqual([expect.objectContaining({ steps: ["none"], error: "no context" })]);
		expect(result.details?.spotlight?.steps).toEqual(["none"]);
	});

	it("ranks only within the generic shaper's short size and a bounded request, leaving the rest to it", async () => {
		const sources = (count: number) =>
			Array.from({ length: count }, (_, i) => ({ ...RATE_CARD, url: `https://example.com/rate-card-${i}` }));
		response = { provider: "brave", sources: sources(11) };
		const tight = await setup({}).call("s7");
		expect(tight.text.length).toBeLessThanOrEqual(3_900);
		expect(tight.text).toContain(`rate-card-10\n    … T#${"y".repeat(50)} ${ROW}`);
		expect(tight.text).not.toContain(FILLER[0]);

		response = { provider: "brave", sources: sources(14) };
		const large = await setup({}).call("s8");
		expect(large.result.details?.spotlight?.steps).not.toContain("passages");
		expect(large.text).not.toContain(PASSAGES);

		response = { provider: "brave", sources: [{ ...RATE_CARD, snippet: `${SNIPPET}\n`.repeat(120) }] };
		const long = await setup({}).call("s9");
		expect(long.result.details?.spotlight?.steps).not.toContain("passages");
		expect(long.text).toContain(`https://example.com/rate-card\n    ${HEAD}`);
	});

	it("keeps the head without the experiment, and for a call the agent did not make", async () => {
		for (const [run, agent] of [
			[setup(), true],
			[setup({}), false],
		] as const) {
			const { text } = await run.call("s4", agent);
			expect(text).toContain(`https://example.com/rate-card\n    ${HEAD}\n`);
		}
		expect(ranked).toEqual([]);
	});
});
