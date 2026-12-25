import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import * as ai from "@oh-my-pi/pi-ai";
import type { Context, Model } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { retryTransientCompletion } from "@oh-my-pi/pi-ai/oneshot-retry";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { type GeneratedProvider, getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { cfgRetryBaseDelayMs, cfgRetryEnabled, cfgRetryMaxRetries } from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { completeSimpleSideStream } from "./helpers/complete-simple-side-stream";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { getTestModel } from "./helpers/model-fixtures";
import { assistantMsg, userMsg } from "./utilities";

let tempDir: TempDir;
let authStorage: AuthStorage | undefined;
let session: AgentSession | undefined;
let modelRegistry: ModelRegistry;

const key = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

function bundled(provider: GeneratedProvider, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled model ${provider}/${id}`);
	return model;
}

function withCompactionModel(base: Model, compactionModel: Model): Model {
	return buildModel({ ...base, compactionModel: key(compactionModel), compat: base.compatConfig });
}

function makeSettings(overrides: Record<string, unknown>, roles: Record<string, Model> = {}): Settings {
	const settings = Settings.isolated({ "compaction.keepRecentTokens": 1, ...overrides });
	for (const role in roles) settings.setModelRole(role, key(roles[role]));
	return settings;
}

const SOFT = { "compaction.methodOrder": ["soft"] };

/** Session with runtime keys per provider and a two-turn conversation. */
async function createSession(
	model: Model,
	settings: Settings,
	keys: Record<string, string>,
	promptCacheKey?: string,
): Promise<AgentSession> {
	authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
	for (const provider in keys) authStorage.keys.setRuntime(provider, keys[provider]);
	modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), "models.yml"));
	const created = new AgentSession({
		agent: new Agent({ promptCacheKey, initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry,
		// Compaction requests go through the session's side transport; recovery tests stub `completeSimple`.
		sideStreamFn: completeSimpleSideStream,
	});
	session = created;
	created.subscribe(() => {});
	for (const turn of ["first", "second"]) {
		for (const message of [userMsg(`${turn} question`), assistantMsg(`${turn} answer`)]) {
			created.agent.appendMessage(message);
			created.sessionManager.appendMessage(message);
		}
	}
	return created;
}

const unexpected = (model: Model) => new Error(`Unexpected compaction model ${key(model)}`);
const nativeError = (message: string, status?: number) =>
	new compactionModule.NativeCompactionError(Object.assign(new Error(message), status ? { status } : {}));

/** Stubs the summarizer: `outcome` returns the summary or the error to throw; records attempted models. */
function stubCompact(
	outcome: (model: Model, preparation: compactionModule.CompactionPreparation, attempt: number) => string | Error,
) {
	const attempts: string[] = [];
	const spy = vi.spyOn(compactionModule, "compact").mockImplementation(async (preparation, model) => {
		attempts.push(key(model));
		const result = outcome(model, preparation, attempts.length);
		if (result instanceof Error) throw result;
		return {
			summary: result,
			shortSummary: result,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: 42,
			details: { provider: model.provider },
		};
	});
	return { attempts, spy };
}

beforeEach(() => {
	tempDir = TempDir.createSync("pi-compact-current-");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await session?.dispose();
	session = undefined;
	authStorage?.close();
	authStorage = undefined;
	tempDir.removeSync();
});

/**
 * Regression: a `modelRoles.default` on another provider must not route compaction away from the
 * active chat's model (e.g. an Anthropic chat through the OpenAI remote-compaction endpoint).
 */
describe("compaction prefers the current session model over modelRoles.default", () => {
	it("uses the active Anthropic chat model and its prompt cache key when modelRoles.default is OpenAI", async () => {
		const current = bundled("anthropic", "claude-sonnet-4-5");
		const defaultRole = bundled("openai", "gpt-5");
		// Both providers are authenticated, so order alone drives the choice.
		await createSession(
			current,
			makeSettings(SOFT, { default: defaultRole }),
			{ anthropic: "anthropic-token", openai: "openai-token" },
			"inherited-parent-cache",
		);
		const { attempts, spy } = stubCompact(() => "ok");

		await session!.compact();

		expect(attempts[0]).toBe(key(current));
		expect(spy.mock.calls[0]?.[5]?.promptCacheKey).toBe("inherited-parent-cache");
	});

	it("falls back when the authenticated Bedrock candidate cannot resolve AWS credentials", async () => {
		const current = bundled("amazon-bedrock", "global.anthropic.claude-opus-4-6-v1");
		const fallback = bundled("anthropic", "claude-sonnet-4-5");
		await createSession(current, makeSettings(SOFT, { smol: fallback }), {
			[current.provider]: "bedrock-credentials",
			anthropic: "anthropic-token",
		});
		const { attempts } = stubCompact(model => {
			if (key(model) === key(current)) {
				return new AIError.AwsCredentialsError("opaque provider setup failure", "resolution");
			}
			return key(model) === key(fallback) ? "fallback summary" : unexpected(model);
		});

		expect((await session!.compact()).summary).toBe("fallback summary");
		expect(attempts).toEqual([key(current), key(fallback)]);
	});

	it("keeps offline compaction fallbacks on the active provider", async () => {
		const sameProvider = bundled("anthropic", "claude-opus-4-6");
		const otherProvider = bundled("openai", "gpt-5");
		const current = withCompactionModel(bundled("anthropic", "claude-sonnet-4-5"), otherProvider);
		await createSession(
			current,
			makeSettings({ ...SOFT, "models.offline": true }, { smol: sameProvider, default: otherProvider }),
			{ anthropic: "anthropic-token", openai: "openai-token" },
		);
		const { attempts } = stubCompact(model =>
			model.id === current.id ? new AIError.AwsCredentialsError("credential failure", "resolution") : "fallback",
		);

		expect((await session!.compact()).summary).toBe("fallback");
		expect(attempts).toEqual([key(current), key(sameProvider)]);
	});

	it("uses compactionModel only for the summary call and leaves the active model unchanged", async () => {
		const compactionModel = bundled("openai", "gpt-5");
		const current = withCompactionModel(bundled("anthropic", "claude-sonnet-4-5"), compactionModel);
		await createSession(current, makeSettings(SOFT), { anthropic: "anthropic-token", openai: "openai-token" });
		const { attempts } = stubCompact(() => "ok");

		await session!.compact();

		expect(attempts[0]).toBe(key(compactionModel));
		expect(key(session!.model!)).toBe(key(current));
	});

	it("/compact remote skips a non-remote-capable compactionModel and uses the active remote-capable model", async () => {
		// Without filtering, the Anthropic compactionModel would run a silent local summary.
		const current = withCompactionModel(bundled("openai", "gpt-5"), bundled("anthropic", "claude-sonnet-4-5"));
		await createSession(current, makeSettings({}), { openai: "openai-token", anthropic: "anthropic-token" });
		const { attempts } = stubCompact(() => "ok");

		await session!.compact(undefined, { mode: "remote" });

		expect(attempts[0]).toBe(key(current));
	});
});

describe("compaction candidate fallback after native and auth failures", () => {
	/** Codex session with remote compaction enabled and an Anthropic fallback (authenticated only when `withFallback`). */
	async function createCodexSession(withFallback: boolean) {
		const bundledCurrent = getTestModel(
			"openai-codex",
			model => model.api === "openai-codex-responses" && model.input.includes("text"),
		);
		const current: Model = {
			...bundledCurrent,
			remoteCompaction: {
				...bundledCurrent.remoteCompaction,
				enabled: true,
				endpoint: "https://compact.example/v1/responses/compact",
			},
		};
		const fallback = getTestModel(
			"anthropic",
			model => model.api === "anthropic-messages" && model.input.includes("text"),
		);
		await createSession(
			current,
			makeSettings({ "compaction.methodOrder": ["remote", "soft"] }, withFallback ? { smol: fallback } : {}),
			withFallback
				? { [current.provider]: "codex-token", [fallback.provider]: "anthropic-token" }
				: { [current.provider]: "codex-token" },
		);
		return { current, fallback };
	}

	const isNative = (model: Model) =>
		compactionModule.shouldUseProviderNativeCompaction(model, {
			remoteEnabled: true,
			remoteStreamingV2Enabled: true,
		});

	/** OpenAI session whose smol role is a second native-capable OpenAI model and slow role an Anthropic one. */
	async function createNativeSession(options: { sameProviderNativeEnabled?: boolean; softFallback?: boolean } = {}) {
		const current = getTestModel(
			"openai",
			model =>
				model.api === "openai-responses" &&
				model.input.includes("text") &&
				(model.contextWindow ?? 0) > 0 &&
				isNative(model),
		);
		const sameBase = getTestModel(
			"openai",
			model =>
				model.id !== current.id &&
				model.api === "openai-responses" &&
				(model.requestModelId ?? model.id) !== (current.requestModelId ?? current.id) &&
				model.input.includes("text") &&
				isNative(model),
		);
		const same =
			options.sameProviderNativeEnabled === false
				? { ...sameBase, remoteCompaction: { ...sameBase.remoteCompaction, enabled: false } }
				: sameBase;
		const cross = getTestModel(
			"anthropic",
			model => model.api === "anthropic-messages" && model.input.includes("text"),
		);
		const settings = makeSettings(
			{
				"compaction.autoContinue": false,
				"compaction.methodOrder": options.softFallback ? ["remote", "soft"] : ["remote"],
				"contextPromotion.enabled": false,
			},
			{ smol: same, slow: cross },
		);
		const created = await createSession(current, settings, { openai: "openai-token", anthropic: "anthropic-token" });
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([current, same, cross]);
		const apiKeySpy = vi.spyOn(modelRegistry, "getApiKey").mockResolvedValue("test-key");

		const triggerAutoCompaction = async (): Promise<string | undefined> => {
			const { promise, resolve } = Promise.withResolvers<string | undefined>();
			created.subscribe(event => {
				if (event.type === "auto_compaction_end") resolve(event.errorMessage);
			});
			const contextWindow = current.contextWindow!;
			const assistant = {
				...assistantMsg("threshold reached"),
				api: current.api,
				provider: current.provider,
				model: current.id,
				usage: {
					input: contextWindow,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: contextWindow + 1,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			created.agent.emitExternalEvent({ type: "message_end", message: assistant });
			created.agent.emitExternalEvent({ type: "agent_end", messages: [assistant] });
			const errorMessage = await promise;
			await created.waitForIdle();
			return errorMessage;
		};

		return { apiKeySpy, cross, current, same, triggerAutoCompaction };
	}

	it.each(["native compaction transport failed", "provider stream stall timeout"])(
		"continues same-provider native candidates but stops before crossing providers after %s",
		async message => {
			const { cross, current, same, triggerAutoCompaction } = await createNativeSession();
			const { attempts } = stubCompact(model => {
				if (model.provider === current.provider) return nativeError(message);
				return key(model) === key(cross) ? "cross-provider summary" : unexpected(model);
			});

			await triggerAutoCompaction();

			expect(attempts).toEqual([key(current), key(same)]);
		},
	);

	it("preserves a native transport failure when a later same-provider candidate fails authentication", async () => {
		const { apiKeySpy, cross, current, same, triggerAutoCompaction } = await createNativeSession();
		apiKeySpy.mockImplementation(async model => (model.provider === cross.provider ? undefined : "test-key"));
		const { attempts } = stubCompact(model => {
			if (key(model) === key(current)) return nativeError("native compaction transport failed");
			if (key(model) === key(same)) return nativeError("native compaction authentication failed", 401);
			return unexpected(model);
		});

		const errorMessage = await triggerAutoCompaction();

		expect(attempts).toEqual([key(current), key(same)]);
		expect(errorMessage).toContain("native compaction transport failed");
	});

	it("skips unauthenticated cross-provider candidates before enforcing the native boundary", async () => {
		const { apiKeySpy, cross, current, same, triggerAutoCompaction } = await createNativeSession();
		session!.settings.setModelRole("smol", key(cross));
		session!.settings.setModelRole("slow", key(same));
		apiKeySpy.mockImplementation(async model => (model.provider === cross.provider ? undefined : "test-key"));
		const { attempts } = stubCompact(model => {
			if (key(model) === key(current)) return nativeError("native compaction transport failed");
			return key(model) === key(same) ? "authenticated same-provider summary" : unexpected(model);
		});

		await triggerAutoCompaction();

		expect(attempts).toEqual([key(current), key(same)]);
	});

	it("retries a transient native compaction failure on the same candidate", async () => {
		const { current, triggerAutoCompaction } = await createNativeSession();
		cfgRetryEnabled.set(session!.settings, true);
		cfgRetryBaseDelayMs.set(session!.settings, 1);
		cfgRetryMaxRetries.set(session!.settings, 1);
		const waitSpy = mockSchedulerWaitWithClock();
		const { attempts } = stubCompact((model, _preparation, attempt) => {
			if (key(model) !== key(current)) return unexpected(model);
			if (attempt === 1) {
				return new compactionModule.NativeCompactionError(
					new AIError.ProviderHttpError("native compaction temporarily unavailable", 503),
				);
			}
			return "native retry summary";
		});

		await triggerAutoCompaction();

		expect(attempts).toEqual([key(current), key(current)]);
		expect(waitSpy).toHaveBeenCalledTimes(1);
	});

	it("stops auto-compaction before a same-provider candidate with native compaction disabled", async () => {
		const { current, triggerAutoCompaction } = await createNativeSession({ sameProviderNativeEnabled: false });
		const { attempts } = stubCompact(model =>
			key(model) === key(current) ? nativeError("native compaction transport failed") : "generic summary",
		);

		await triggerAutoCompaction();

		expect(attempts).toEqual([key(current)]);
	});

	it("falls through to cross-provider soft compaction after native authentication failures", async () => {
		const { cross, current, same, triggerAutoCompaction } = await createNativeSession({ softFallback: true });
		const { attempts } = stubCompact((model, preparation) => {
			if (model.provider === current.provider) {
				return preparation.settings.remoteEnabled === true
					? nativeError("native compaction authentication failed", 401)
					: new AIError.ProviderHttpError("local compaction authentication failed", 401);
			}
			return preparation.settings.remoteEnabled !== true && key(model) === key(cross)
				? "authenticated fallback summary"
				: unexpected(model);
		});

		await triggerAutoCompaction();

		expect(attempts).toEqual([key(current), key(same), key(current), key(same), key(cross)]);
	});

	it("tries same-provider native candidates during manual compaction before crossing providers", async () => {
		const { current, same } = await createNativeSession();
		const { attempts } = stubCompact(model => {
			if (key(model) === key(current)) return nativeError("native manual compaction failed");
			return key(model) === key(same) ? "same-provider manual summary" : unexpected(model);
		});

		expect((await session!.compact()).summary).toBe("same-provider manual summary");
		expect(attempts).toEqual([key(current), key(same)]);
	});

	// auth_unavailable is the gateway's "no credential configured"; a real 401 is a rejected credential.
	const REJECTIONS = [
		{
			name: "server auth_unavailable",
			status: 503,
			statusText: "Service Unavailable",
			body: { error: { type: "auth_unavailable", message: "no auth available for codex" } },
			leak: /auth_unavailable/i,
		},
		{
			name: "real HTTP 401",
			status: 401,
			statusText: "Unauthorized",
			body: {
				type: "error",
				error: { type: "authentication_error", message: "Invalid authentication credentials" },
			},
			leak: /authentication_error|\b401\b/,
		},
	];

	/** The current model's remote call hits a fetch returning `rejection`; its local call fails with 401. */
	function stubRejectedRemote(rejection: (typeof REJECTIONS)[number], current: Model, fallback?: Model) {
		const originalCompact = compactionModule.compact;
		const fetchMock = vi.fn(async () =>
			Response.json(rejection.body, { status: rejection.status, statusText: rejection.statusText }),
		);
		const compactSpy = vi
			.spyOn(compactionModule, "compact")
			.mockImplementation(async (preparation, model, apiKey, customInstructions, signal, options) => {
				if (key(model) === key(current)) {
					if (preparation.settings.remoteEnabled !== true) {
						throw new AIError.ProviderHttpError("local compaction authentication failed", 401);
					}
					return originalCompact(
						{ ...preparation, settings: { ...preparation.settings, remoteStreamingV2Enabled: false } },
						model,
						apiKey,
						customInstructions,
						signal,
						{ ...options, fetch: fetchMock },
					);
				}
				if (!fallback || key(model) !== key(fallback)) throw unexpected(model);
				return {
					summary: "fallback summary",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: 42,
				};
			});
		vi.spyOn(modelRegistry, "getApiKey").mockImplementation(async model => {
			if (key(model) === key(current)) return "codex-token";
			return fallback && key(model) === key(fallback) ? "anthropic-token" : undefined;
		});
		return { compactSpy, fetchMock };
	}

	it.each(REJECTIONS)("falls back across providers after a $name from server compaction", async rejection => {
		const { current, fallback } = await createCodexSession(true);
		const { compactSpy, fetchMock } = stubRejectedRemote(rejection, current, fallback);

		expect((await session!.compact()).summary).toBe("fallback summary");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		expect(compactSpy.mock.calls.map(([, model]) => key(model))).toEqual([key(current), key(current), key(fallback)]);
	});

	it.each(REJECTIONS)(
		"fails fast with a credentials hint after a $name without an authenticated fallback",
		async rejection => {
			const { current } = await createCodexSession(false);
			const { fetchMock } = stubRejectedRemote(rejection, current);

			const error: unknown = await session!.compact().catch((err: unknown) => err);

			if (!(error instanceof Error)) throw new Error("Expected compaction to reject with an Error");
			expect(error.message).toContain(`Compaction requires usable credentials for ${key(current)}`);
			// The raw provider envelope must not leak into the actionable error.
			expect(error.message).not.toMatch(rejection.leak);
			expect(fetchMock).toHaveBeenCalledTimes(1);
		},
	);
});

describe("automatic soft-compaction summary recovery", () => {
	async function triggerAutoCompaction(): Promise<string | undefined> {
		const active = session!;
		const current = active.model!;
		const settled = Promise.withResolvers<string | undefined>();
		active.subscribe(event => {
			if (event.type === "auto_compaction_end") settled.resolve(event.errorMessage);
		});
		const contextWindow = current.contextWindow!;
		const assistant = {
			...assistantMsg("threshold reached"),
			api: current.api,
			provider: current.provider,
			model: current.id,
			usage: {
				input: contextWindow,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: contextWindow + 1,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		active.agent.emitExternalEvent({ type: "message_end", message: assistant });
		active.agent.emitExternalEvent({ type: "agent_end", messages: [assistant] });
		const errorMessage = await settled.promise;
		await active.waitForIdle();
		return errorMessage;
	}

	async function runRecovery(recoverOnFourthRequest: boolean, autoContinue = false) {
		const current = getTestModel("anthropic");
		await createSession(
			current,
			makeSettings({ ...SOFT, "compaction.autoContinue": autoContinue, "compaction.midTurnEnabled": false }),
			{ [current.provider]: "test-key" },
		);
		cfgRetryEnabled.set(session!.settings, true);
		cfgRetryBaseDelayMs.set(session!.settings, 1);
		cfgRetryMaxRetries.set(session!.settings, 3);
		// Candidate fallback has its own coverage; isolate same-candidate retry ownership here.
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([current]);
		mockSchedulerWaitWithClock();
		let requests = 0;
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			requests++;
			if (recoverOnFourthRequest && requests === 4) return assistantMsg("recovered summary");
			return {
				...assistantMsg(""),
				stopReason: "error" as const,
				errorMessage: "overloaded_error: temporary transport failure",
			};
		});
		let compactCalls = 0;
		const attemptedModels: string[] = [];
		vi.spyOn(compactionModule, "compact").mockImplementation(
			async (preparation, model, _apiKey, _instructions, _signal, options) => {
				compactCalls++;
				attemptedModels.push(key(model));
				const complete = options?.completeImpl;
				if (!complete) throw new Error("Expected the session transport");
				const context: Context = { messages: [] };
				const run = () => complete(model, context, {});
				const retry = options?.oneshotRetry;
				const message =
					retry === false ? await run() : await retryTransientCompletion(run, { ...retry, baseDelayMs: 1 });
				if (message.stopReason === "error") throw new Error(message.errorMessage);
				return {
					summary: "recovered summary",
					shortSummary: "recovered summary",
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: 42,
					details: {},
				};
			},
		);
		const continuation = vi.spyOn(session!.agent, "prompt").mockImplementation(async () => {});
		const branchBefore = session!.sessionManager.getBranch();
		const errorMessage = await triggerAutoCompaction();
		return {
			attemptedModels,
			branchBefore,
			compactCalls,
			continuationCalls: continuation.mock.calls.length,
			errorMessage,
			requests,
		};
	}

	it("uses one outer compaction while its summaries retry through recovery", async () => {
		const { compactCalls, errorMessage, requests } = await runRecovery(true);

		expect(errorMessage).toBeUndefined();
		expect(compactCalls).toBe(1);
		expect(requests).toBe(4);
		expect(session!.sessionManager.getBranch().filter(entry => entry.type === "compaction")).toHaveLength(1);
	});

	it("does not multiply retry budgets, rewrite history, or continue after exhausted recovery", async () => {
		const { attemptedModels, branchBefore, compactCalls, continuationCalls, errorMessage, requests } =
			await runRecovery(false, true);

		expect(errorMessage).toContain("overloaded_error");
		expect(attemptedModels).toEqual([key(session!.model!)]);
		expect(requests).toBe(4);
		expect(compactCalls).toBe(1);
		expect(continuationCalls).toBe(0);
		const branchAfter = session!.sessionManager.getBranch();
		expect(branchAfter.slice(0, branchBefore.length)).toEqual(branchBefore);
		expect(branchAfter.slice(branchBefore.length).some(entry => entry.type === "compaction")).toBe(false);
	});

	it("falls back to the next candidate when the first returns a blank summary", async () => {
		const current = bundled("anthropic", "claude-sonnet-4-5");
		const fallback = bundled("openai", "gpt-5");
		await createSession(
			current,
			makeSettings(
				{
					...SOFT,
					"compaction.keepRecentTokens": 50,
					"compaction.autoContinue": false,
					"compaction.midTurnEnabled": false,
					"contextPromotion.enabled": false,
				},
				{ smol: fallback },
			),
			{ [current.provider]: "anthropic-token", [fallback.provider]: "openai-token" },
		);
		// Add enough prior history so the valid summary genuinely reduces context tokens.
		const priorUser = userMsg(`Summarize this work: ${"details ".repeat(200)}`);
		const priorAssistant = assistantMsg(`Progress notes: ${"status ".repeat(200)}`);
		for (const msg of [priorUser, priorAssistant, userMsg("latest question"), assistantMsg("latest answer")]) {
			session!.agent.appendMessage(msg);
			session!.sessionManager.appendMessage(msg);
		}
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([current, fallback]);
		const attemptedModels: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, context) => {
			attemptedModels.push(key(model));
			if (key(model) === key(current)) {
				const promptText = JSON.stringify(context.messages);
				if (promptText.includes("Summarize this work:")) {
					return assistantMsg("Turn prefix from first candidate.");
				}
				return {
					...assistantMsg(""),
					content: [{ type: "thinking", thinking: "Internal reasoning only" }],
				};
			}
			return assistantMsg("Fallback candidate preserved the task.");
		});

		const errorMessage = await triggerAutoCompaction();

		expect(errorMessage).toBeUndefined();
		expect([...new Set(attemptedModels)]).toEqual([key(current), key(fallback)]);
		const compactions = session!.sessionManager.getBranch().filter(entry => entry.type === "compaction");
		expect(compactions).toHaveLength(1);
		expect(compactions[0]?.summary).toContain("Fallback candidate preserved the task.");
		expect(compactions[0]?.summary).not.toContain("Turn prefix from first candidate.");
	});

	it("fails without saving a compaction record when the sole candidate returns a blank summary", async () => {
		const current = bundled("anthropic", "claude-sonnet-4-5");
		await createSession(
			current,
			makeSettings({
				...SOFT,
				"compaction.autoContinue": false,
				"compaction.midTurnEnabled": false,
				"contextPromotion.enabled": false,
			}),
			{ [current.provider]: "anthropic-token" },
		);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([current]);
		vi.spyOn(ai, "completeSimple").mockResolvedValue({
			...assistantMsg(""),
			content: [{ type: "thinking", thinking: "Internal reasoning only" }],
		});
		const branchBefore = session!.sessionManager.getBranch();

		const errorMessage = await triggerAutoCompaction();

		expect(errorMessage).toMatch(/empty summary/i);
		const branchAfter = session!.sessionManager.getBranch();
		expect(branchAfter.slice(0, branchBefore.length)).toEqual(branchBefore);
		expect(branchAfter.slice(branchBefore.length).some(entry => entry.type === "compaction")).toBe(false);
	});
});
