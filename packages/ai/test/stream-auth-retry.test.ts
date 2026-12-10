import { afterEach, describe, expect, it, mock } from "bun:test";
import type { ApiKeyResolution, ApiKeyResolveContext } from "@oh-my-pi/pi-ai";
import { registerCustomApi, resolveApiKeyOnce, seedApiKeyResolver, unregisterCustomApis } from "@oh-my-pi/pi-ai";
import { isModelScopedLimit, OAuthError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { classify } from "@oh-my-pi/pi-ai/error/flags";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type {
	Api,
	AssistantMessage,
	AssistantMessageEvent,
	Context,
	Model,
	SimpleStreamOptions,
} from "@oh-my-pi/pi-ai/types";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { classifyModel } from "@oh-my-pi/pi-catalog/compat/taxonomy";
import { refusingAdmission } from "./helpers/refusing-admission";
import { chatSse } from "./helpers/tai12";
import { assistantMessage } from "./helpers/uai2";
import { modelFixture } from "./helpers/uai9";

const SOURCE_ID = "stream-auth-retry-test";
const API = "stream-auth-retry-test" as Api;
const model = {
	id: "test-model",
	name: "Test Model",
	api: API,
	provider: "test-provider",
	contextWindow: 1000,
	maxTokens: 100,
	identity: classifyModel("test-provider", "test-model"),
} as Model<Api>;
const context: Context = { systemPrompt: [], messages: [{ role: "user", content: "hello", timestamp: 1 }] };
const OK_EVENTS: AssistantMessageEvent["type"][] = ["start", "text_start", "text_delta", "text_end", "done"];

const assistant = (texts: string[] = []) =>
	assistantMessage(
		texts.map(text => ({ type: "text" as const, text })),
		{ api: API, provider: "test-provider", model: "test-model", stopReason: "stop", timestamp: 1 },
	);
const errorMessage = (message: string, errorStatus?: number, errorId?: number): AssistantMessage => ({
	...assistant(),
	stopReason: "error",
	errorMessage: message,
	errorStatus,
	errorId,
});
const httpError = (message: string, status: number) => Object.assign(new Error(message), { status });
const authError = () => httpError("401 authentication_error", 401);
const usageLimitError = () =>
	httpError("You have hit your ChatGPT usage limit (pro plan). Try again in ~158 min.", 429);
const tokenRefresh = (message: string) => new OAuthError(message, { kind: "token-refresh", provider: "openai-codex" });

/**
 * One provider attempt: `"ok"` streams a success, an Error fails the stream,
 * an AssistantMessage is emitted as `start` + `error`, a function drives it.
 */
type Outcome = "ok" | Error | AssistantMessage | ((stream: AssistantMessageEventStream) => void);

/** Registers the test provider; returns the options each attempt received. */
function provider(outcome: (key: unknown, attempt: number) => Outcome): SimpleStreamOptions[] {
	const attempts: SimpleStreamOptions[] = [];
	registerCustomApi(
		API,
		(_model: Model<Api>, _context: Context, options?: SimpleStreamOptions) => {
			attempts.push(options ?? {});
			const result = outcome(options?.apiKey, attempts.length);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				if (result === "ok") {
					const message = assistant(["ok"]);
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason: "stop", message });
				} else if (result instanceof Error) {
					stream.fail(result);
				} else if (typeof result === "function") {
					result(stream);
				} else {
					stream.push({ type: "start", partial: assistant() });
					stream.push({ type: "error", reason: "error", error: result });
				}
			});
			return stream;
		},
		SOURCE_ID,
	);
	return attempts;
}

const keysOf = (attempts: SimpleStreamOptions[]) => attempts.map(options => options.apiKey);

/** Streams with `apiKey`, recording resolver contexts; a thrown stream error lands in `thrown`. */
async function run(apiKey: SimpleStreamOptions["apiKey"], target: Model<Api> = model, extra: SimpleStreamOptions = {}) {
	const contexts: ApiKeyResolveContext[] = [];
	const stream = streamSimple(target, context, {
		...extra,
		apiKey:
			typeof apiKey === "function"
				? ctx => {
						contexts.push(ctx);
						return apiKey(ctx);
					}
				: apiKey,
	});
	const events: AssistantMessageEvent[] = [];
	let thrown: unknown;
	try {
		for await (const event of stream) events.push(event);
	} catch (error) {
		thrown = error;
	}
	return {
		contexts,
		events,
		eventTypes: events.map(event => event.type),
		thrown,
		result: thrown === undefined ? await stream.result() : undefined,
	};
}

/** Initial key `first`, then `retry` on every retry (or per `lastChance`). */
const resolver =
	(first: string, retry: string | undefined, lastChanceKey = retry) =>
	(ctx: ApiKeyResolveContext) =>
		ctx.error === undefined ? first : ctx.lastChance ? lastChanceKey : retry;

describe("streamSimple resolver auth retry", () => {
	afterEach(() => {
		unregisterCustomApis(SOURCE_ID);
	});

	it("surfaces an exact Anthropic model 404 after text without replaying partial output", async () => {
		const target = { ...model, provider: "anthropic", id: "claude-mythos-5-2" };
		const body = { type: "error", error: { type: "not_found_error", message: `model: ${target.id}` } };
		const failure = {
			...errorMessage(`404 ${JSON.stringify(body)}`, 404),
			provider: target.provider,
			model: target.id,
			content: [{ type: "text" as const, text: "partial" }],
		};
		const attempts = provider(() => stream => {
			stream.push({ type: "start", partial: assistant() });
			stream.push({
				type: "text_delta",
				contentIndex: 0,
				delta: "partial",
				partial: { ...failure, stopReason: "stop" },
			});
			stream.push({ type: "error", reason: "error", error: failure });
		});
		const { result, events, contexts } = await run(resolver("denied-key", "sibling-key"), target);
		expect(result).toEqual(failure);
		expect(events.flatMap(event => (event.type === "text_delta" ? [event.delta] : []))).toEqual(["partial"]);
		expect(keysOf(attempts)).toEqual(["denied-key"]);
		expect(contexts.map(ctx => ctx.lastChance)).toEqual([false]);
	});

	it("retries with a refreshed key when a 401 is thrown before the first event", async () => {
		const attempts = provider((_, attempt) => (attempt === 1 ? authError() : "ok"));
		const { result, contexts } = await run(resolver("old-key", "refresh-key", "switch-key"));
		expect(result?.content).toEqual([{ type: "text", text: "ok" }]);
		// Initial resolve, then refresh-same — the switch step is never reached.
		expect(keysOf(attempts)).toEqual(["old-key", "refresh-key"]);
		expect(contexts.map(ctx => ctx.lastChance)).toEqual([false, false]);
		expect(contexts[1]?.error).toMatchObject({ status: 401 });
	});

	it("stamps the serving sibling after a 401 rotates away from the signed-in credential", async () => {
		const attempts = provider(key => (key === "first" ? authError() : "ok"));
		const resolve = (ctx: ApiKeyResolveContext) =>
			ctx.lastChance ? { apiKey: "sibling", credentialId: 2 } : { apiKey: "first", credentialId: 1 };
		let preflight: ApiKeyResolution;
		await resolveApiKeyOnce(resolve, undefined, resolved => {
			preflight = resolved;
		});
		const { events, result } = await run(seedApiKeyResolver(preflight, resolve));
		expect(attempts.map(({ apiKey, credentialId }) => ({ apiKey, credentialId }))).toEqual([
			{ apiKey: "first", credentialId: 1 },
			{ apiKey: "sibling", credentialId: 2 },
		]);
		const done = events.find(event => event.type === "done");
		expect(done?.type === "done" && done.message.credentialId).toBe(2);
		expect(result?.credentialId).toBe(2);
	});

	it("replays exactly once after a provider requests token refresh, then succeeds", async () => {
		const attempts = provider((_, attempt) =>
			attempt === 1 ? tokenRefresh("OAuth token expired before request") : "ok",
		);
		const { result, contexts } = await run(resolver("expired-key", "fresh-key"));
		expect(result?.content).toEqual([{ type: "text", text: "ok" }]);
		expect(keysOf(attempts)).toEqual(["expired-key", "fresh-key"]);
		expect(contexts).toHaveLength(2);
		expect(contexts[1]?.error).toBeInstanceOf(OAuthError);
	});

	it("propagates a second token-refresh request without rotating to a third key", async () => {
		const secondError = tokenRefresh("Refreshed token also expired before request");
		const attempts = provider((_, attempt) => (attempt === 1 ? tokenRefresh("First token expired") : secondError));
		const offered = ["expired-key", "fresh-key", "third-key"];
		let resolves = 0;
		const { thrown, contexts } = await run(() => offered[resolves++]);
		expect(thrown).toBe(secondError);
		expect(keysOf(attempts)).toEqual(["expired-key", "fresh-key"]);
		expect(contexts).toHaveLength(2);
	});

	it.each([
		[
			"a typed OAuth configuration error",
			new OAuthError("OAuth provider is misconfigured", { kind: "configuration", provider: "openai-codex" }),
		],
		// A 403 concurrency cap is left to transient backoff.
		["a 403 concurrency cap", httpError("concurrent requests limit reached", 403)],
	])("propagates %s without resolving a retry key", async (_, failure) => {
		const attempts = provider(() => failure);
		const { thrown, contexts } = await run(resolver("initial-key", "refresh-key", "sibling-key"));
		expect(thrown).toBe(failure);
		expect(keysOf(attempts)).toEqual(["initial-key"]);
		expect(contexts).toHaveLength(1);
	});

	it.each([
		{
			label: "a 401 error event",
			failure: errorMessage(
				'Error: 401\n{"type":"error","error":{"type":"authentication_error","message":"Invalid authentication credentials"}}',
			),
		},
		{
			label: "a 401 carried only via errorStatus",
			failure: errorMessage('{"type":"error","error":{"type":"authentication_error","message":"Invalid"}}', 401),
		},
		{
			label: "a Codex invalidated OAuth token without an HTTP status",
			failure: errorMessage("Encountered invalidated oauth token for user, failing request"),
		},
		{
			label: "a usage-limit error event",
			failure: errorMessage("You have hit your ChatGPT usage limit (pro plan). Try again in ~158 min."),
		},
		{
			label: "a machine-code-only usage error event",
			failure: errorMessage(
				"Generic provider failure",
				429,
				classify(new ProviderHttpError("Generic provider failure", 429, { code: "insufficient_quota" })),
			),
			lastChance: [false, true],
		},
		// The cause carries the original 429 so the resolver can branch usage-limit vs 401.
		{
			label: "a thrown usage-limit error",
			failure: usageLimitError(),
			cause: { status: 429, message: expect.stringMatching(/usage limit/i) },
		},
	])("retries with a new key on $label before content", async ({ failure, lastChance, cause }) => {
		const attempts = provider((_, attempt) => (attempt === 1 ? failure : "ok"));
		const { result, eventTypes, contexts } = await run(resolver("old-key", "new-key"));
		expect(result?.content).toEqual([{ type: "text", text: "ok" }]);
		expect(keysOf(attempts)).toEqual(["old-key", "new-key"]);
		// The failed attempt's buffered start must not leak.
		expect(eventTypes).toEqual(OK_EVENTS);
		if (lastChance) expect(contexts.map(ctx => ctx.lastChance)).toEqual([...lastChance]);
		if (cause) expect(contexts[1]?.error).toMatchObject(cause);
	});

	it("does not retry after replay-unsafe content has been emitted", async () => {
		const failure = authError();
		provider(() => stream => {
			stream.push({ type: "start", partial: assistant() });
			stream.push({ type: "text_start", contentIndex: 0, partial: assistant([""]) });
			stream.push({ type: "text_delta", contentIndex: 0, delta: "partial", partial: assistant(["partial"]) });
			stream.fail(failure);
		});
		const { thrown, contexts } = await run(resolver("old-key", "new-key"));
		expect(thrown).toBe(failure);
		// The resolver is never asked for a retry key once a replay-unsafe event shipped.
		expect(contexts).toHaveLength(1);
	});

	it.each([
		["escalates refresh-same then switch in order", "refresh-key", ["old-key", "refresh-key", "switch-key"]],
		// A refresh yielding the same failing key skips that attempt.
		["skips the refresh-same step when the resolver returns an unchanged key", "old-key", ["old-key", "switch-key"]],
	])("%s", async (_, refreshKey, keys) => {
		const attempts = provider(key => (key === "switch-key" ? "ok" : authError()));
		const { result } = await run(resolver("old-key", refreshKey, "switch-key"));
		expect(result?.content).toEqual([{ type: "text", text: "ok" }]);
		expect(keysOf(attempts)).toEqual(keys);
	});

	describe("Z.AI quota reset after a stale sibling's 401", () => {
		const QUOTA = "429 [1308][Usage limit reached for 5 hour. Your limit will reset at 13:23 UTC]";
		/** `valid` hits the quota; the one sibling (`stale`) is rejected; then rotation runs out. */
		const zaiResolver = (attempts: SimpleStreamOptions[]) => (ctx: ApiKeyResolveContext) =>
			ctx.error === undefined ? "valid" : ctx.lastChance ? (attempts.length === 1 ? "stale" : undefined) : "stale";

		it("throws the quota error rather than the stale 401", async () => {
			const quota = httpError(QUOTA, 429);
			const attempts = provider(key =>
				key === "valid" ? quota : httpError('401 {"error":{"message":"Authentication Failed","type":"1000"}}', 401),
			);
			const { thrown } = await run(zaiResolver(attempts));
			expect(keysOf(attempts)).toEqual(["valid", "stale"]);
			expect(thrown).toBe(quota);
		});

		it("emits the quota error event rather than the stale 401 event", async () => {
			const attempts = provider(key =>
				key === "valid" ? errorMessage(QUOTA, 429) : errorMessage("401 Authentication Failed (type=1000)", 401),
			);
			const { events } = await run(zaiResolver(attempts));
			expect(keysOf(attempts)).toEqual(["valid", "stale"]);
			expect(
				events.flatMap(event =>
					event.type === "error" ? [[event.error.errorStatus, event.error.errorMessage]] : [],
				),
			).toEqual([[429, QUOTA]]);
		});
	});

	const CYBER =
		"Codex error event: This content was flagged for possible cybersecurity risk. Join Trusted Access for Cyber. (code=cyber_policy)";
	it.each([
		["usage failures", errorMessage("You have hit your ChatGPT usage limit (pro plan). Try again later.", 429)],
		[
			"Codex cyber-policy denials",
			errorMessage(CYBER, undefined, classify(new Error(CYBER), "openai-codex-responses")),
		],
	])("rotates through every distinct sibling on replay-safe %s", async (_, failure) => {
		const pool = ["credential-A", "credential-B", "credential-C", "credential-D"];
		const attempts = provider(key => (key === "credential-D" ? "ok" : failure));
		let sibling = 0;
		const { result, contexts, eventTypes } = await run(ctx => (ctx.error === undefined ? pool[0] : pool[++sibling]));
		expect(result?.content).toEqual([{ type: "text", text: "ok" }]);
		expect(keysOf(attempts)).toEqual(pool);
		expect(contexts.map(ctx => ctx.lastChance)).toEqual([false, true, true, true]);
		expect(eventTypes).toEqual(OK_EVENTS);
	});

	it.each([true, false])("hands rotation the failed turn's model scope (scoped: %p)", async scoped => {
		const failure: AssistantMessage = {
			...errorMessage("You've reached today's per-user quota limit for test-model; it resets in 16h5m.", 429),
			...(scoped ? { errorModelScoped: true } : {}),
		};
		provider((_, attempt) => (attempt === 1 ? failure : "ok"));
		const { contexts } = await run(resolver("credential-A", "credential-B"));
		expect(contexts.map(ctx => ctx.lastChance)).toEqual([false, true]);
		expect(isModelScopedLimit(contexts[1]?.error)).toBe(scoped);
	});

	it("stops replay-safe usage rotation when the resolver cycles to an attempted credential", async () => {
		const attempts = provider(() =>
			errorMessage("You have hit your ChatGPT usage limit (pro plan). Try again later.", 429),
		);
		const resolved = ["credential-A", "credential-B", "credential-A"];
		let index = 0;
		const { result } = await run(() => resolved[index++]);
		expect(result?.stopReason).toBe("error");
		expect(keysOf(attempts)).toEqual(["credential-A", "credential-B"]);
	});

	it.each([
		{ message: "429", status: 429 },
		{ message: '{"error":{"code":"insufficient_quota","message":"quota exhausted"}}' },
		{ message: '{"error":{"code":"usage_limit_exceeded","message":"usage limit exceeded"}}' },
		{ message: '{"error":{"code":"usage_limit_reached","message":"usage limit reached"}}' },
		{ message: "Upstream request failed: Insufficient account funds", status: 402 },
		{ message: "422 Budget has been exceeded! Key=analytics-team Current cost: 0.06, Max budget: 0.05", status: 422 },
	])("rotates before emitting content for the quota/billing payload $message", async ({ message, status }) => {
		const attempts = provider(key => (key === "credential-B" ? "ok" : errorMessage(message, status)));
		const { result, eventTypes, contexts } = await run(resolver("credential-A", "credential-A", "credential-B"));
		expect(result?.content).toEqual([{ type: "text", text: "ok" }]);
		expect(keysOf(attempts)).toEqual(["credential-A", "credential-B"]);
		expect(eventTypes).toEqual(OK_EVENTS);
		expect(contexts.slice(1).map(ctx => ctx.lastChance)).toEqual([true]);
	});

	// The provider's own retry/backoff layer owns these; the auth loop must not refresh or burn a sibling.
	it.each(["Google API error (429): Too many requests", "Please retry in 5s", "Service overloaded 529"])(
		"does not rotate or refresh on the informative transient 429 body %p",
		async body => {
			const attempts = provider(() => errorMessage(body, 429));
			const { result, eventTypes, contexts } = await run(resolver("credential-A", "credential-B"));
			expect(contexts).toHaveLength(1);
			expect(keysOf(attempts)).toEqual(["credential-A"]);
			expect(eventTypes).toEqual(["start", "error"]);
			expect(result?.stopReason).toBe("error");
			expect(result?.errorMessage).toContain(body);
		},
	);

	it("surfaces the original error when the resolver declines every retry", async () => {
		const original = usageLimitError();
		const attempts = provider(() => original);
		const { thrown } = await run(resolver("old-key", undefined));
		expect(thrown).toBe(original);
		expect(keysOf(attempts)).toEqual(["old-key"]);
	});

	it("fails the stream when the initial resolve yields no key", async () => {
		const attempts = provider(() => "ok");
		const { thrown } = await run(async () => undefined);
		expect(thrown).toMatchObject({ message: expect.stringMatching(/No API key for provider/) });
		expect(attempts).toHaveLength(0);
	});
});

describe("streamSimple credential retry after the request's admission refuses", () => {
	afterEach(() => {
		unregisterCustomApis(SOURCE_ID);
	});

	/** Refusals worded as credential failures, which the credential driver would answer with another key. */
	const AUTH_REFUSALS = [
		["an auth-looking Error", httpError("401 Unauthorized: invalid x-api-key", 401)],
		["a usage-limit-looking string", "You have hit your ChatGPT usage limit (pro plan). Try again in ~158 min."],
	] as const;

	// Failure mode: a refusal at the provider-entry admission reads as a 401, so the credential driver resolves
	// another key and sends the refused request with it once the admission passes.
	it.each(AUTH_REFUSALS)(
		"ends an entry-admitted request refused with %s, resolving no other key",
		async (_, refusal) => {
			const attempts = provider(() => "ok");
			const hold = refusingAdmission(refusal);
			const told: unknown[] = [];
			const refused = await run(resolver("old-key", "new-key"), model, {
				beforeDispatch: hold.beforeDispatch,
				onDispatchRefusal: error => told.push(error),
			});
			expect(keysOf(attempts)).toEqual([]);
			expect(refused.contexts).toHaveLength(1);
			expect(refused.thrown).toBe(refusal);
			expect(told).toEqual([refusal]);
			// A later explicit request is a new request.
			const later = await run(resolver("old-key", "new-key"), model, { beforeDispatch: hold.beforeDispatch });
			expect(later.result?.content).toEqual([{ type: "text", text: "ok" }]);
			expect(keysOf(attempts)).toEqual(["old-key"]);
		},
	);

	// Failure mode: a provider reports its refused send as an auth-looking error event, which the credential driver
	// answers with another key, so the request is sent again with it.
	it.each(AUTH_REFUSALS)(
		"ends a request whose provider reports its send refused with %s as an error event, resolving no other key",
		async (_, refusal) => {
			const attempts: SimpleStreamOptions[] = provider(() => stream => {
				const message = assistant(["ok"]);
				stream.push({ type: "start", partial: assistant() });
				try {
					// The provider admits its own send and, like a provider's catch block, reports a failure as an event.
					attempts.at(-1)?.beforeDispatch?.();
				} catch (error) {
					const text = error instanceof Error ? error.message : String(error);
					stream.push({ type: "error", reason: "error", error: errorMessage(text, 401) });
					return;
				}
				stream.push({ type: "done", reason: "stop", message });
			});
			// The entry admission passes; the provider's own send is refused.
			const hold = refusingAdmission(refusal, 2);
			const refused = await run(resolver("old-key", "new-key"), model, { beforeDispatch: hold.beforeDispatch });
			expect(keysOf(attempts)).toEqual(["old-key"]);
			expect(refused.contexts).toHaveLength(1);
			expect(refused.thrown).toBe(refusal);
			const later = await run(resolver("old-key", "new-key"), model, { beforeDispatch: hold.beforeDispatch });
			expect(later.result?.content).toEqual([{ type: "text", text: "ok" }]);
		},
	);

	// Failure mode: a refusal at a send-admitted POST aborts that attempt's fence, but the credential driver above it
	// reads the restored refusal as a 401 and sends the request again under a fresh fence and another key.
	it.each(AUTH_REFUSALS)(
		"ends a send-admitted request refused with %s, resolving no other key",
		async (_, refusal) => {
			const target = modelFixture({
				id: "held-send",
				api: "openai-completions",
				provider: "test-held-send",
				baseUrl: "https://held-send.invalid/v1",
			});
			const send = mock(async () => chatSse());
			const hold = refusingAdmission(refusal);
			const refused = await run(resolver("old-key", "new-key"), target, {
				fetch: send,
				beforeDispatch: hold.beforeDispatch,
			});
			expect(send).not.toHaveBeenCalled();
			expect(refused.contexts).toHaveLength(1);
			expect(refused.thrown).toBe(refusal);
			const later = await run(resolver("old-key", "new-key"), target, {
				fetch: send,
				beforeDispatch: hold.beforeDispatch,
			});
			expect(later.result?.stopReason).toBe("stop");
			expect(send).toHaveBeenCalledTimes(1);
		},
	);

	// Failure mode: an admission that throws once the caller cancelled is read as a refusal, or as a 401 whose error
	// replaces the cancellation the caller asked for.
	it("ends a request cancelled before its admission throws as cancelled, telling no refusal", async () => {
		const attempts = provider(() => "ok");
		const controller = new AbortController();
		const reason = new Error("caller cancelled");
		const told: unknown[] = [];
		const { thrown, contexts } = await run(resolver("old-key", "new-key"), model, {
			signal: controller.signal,
			beforeDispatch: () => {
				controller.abort(reason);
				throw authError();
			},
			onDispatchRefusal: error => told.push(error),
		});
		expect(thrown).toBe(reason);
		expect(told).toEqual([]);
		expect(contexts).toHaveLength(1);
		expect(keysOf(attempts)).toEqual([]);
	});

	it("still rotates to the next key on a real provider 401 while the admission admits", async () => {
		const attempts = provider((_, attempt) => (attempt === 1 ? authError() : "ok"));
		let admissions = 0;
		const { result } = await run(resolver("old-key", "new-key"), model, {
			beforeDispatch: () => {
				admissions++;
			},
		});
		expect(result?.content).toEqual([{ type: "text", text: "ok" }]);
		expect(keysOf(attempts)).toEqual(["old-key", "new-key"]);
		expect(admissions).toBe(2);
	});
});
