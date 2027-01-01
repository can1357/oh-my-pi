/**
 * Both halves of keeping a worker's `ModelRegistry` mirror equal to the main
 * thread's registry (wired by `./auth`).
 *
 * Main side: {@link toWireMirrorBatch} turns the registry's change batches
 * (`ModelRegistry.subscribeMirror`) into wire form. Runtime provider configs
 * keep their functions as remote callables; the ones a worker calls
 * synchronously (OAuth `getApiKey`, `modifyModels`) are `rpcSync`; a custom
 * `streamSimple` and a provider `stream` hook stay on main behind a
 * {@link MainStreamSimple}; `generateImage` and `webSearch` hooks run on main
 * (search against main's `AuthStorage` and registry); `usage` and `credentials`
 * stay on main, whose `AuthStorage` already serves them.
 *
 * Worker side: {@link fromWireMirrorBatch} rebuilds the configs (a custom API
 * streams through main via {@link proxyStreamSimple}; a `fetch` override in its
 * options keeps running on the worker, bridged request by request), and
 * {@link RemoteModelRegistryOwner} runs the mirror's discovery and refresh calls
 * on main. Main pushes the resulting changes before it answers the call, so the
 * mirror has applied them when the call resolves.
 */
import type { Api, AssistantMessageEvent, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import type { ModelRefreshStrategy } from "@oh-my-pi/pi-catalog/model-manager";
import { type FetchImpl, logger } from "@oh-my-pi/pi-utils";
import type {
	ModelRegistry,
	ModelRegistryMirrorBatch,
	ModelRegistryMirrorChange,
	ModelRegistryOwner,
	ModelRegistryRefreshOptions,
	ProviderConfigInput,
} from "../../config/model-registry";
import type { MediaHookOptions, MediaJobsDefinition, SpeechDefinition } from "../../tools/media/extension-definition";
import { declaredTools } from "../../utils/tool-declarations";
import { type RemoteObject, registerRpcError, rpcSync } from "../rpc";
import type {
	MainGenerateImage,
	MainMediaJobs,
	MainSpeech,
	MainStreamSimple,
	MainWebSearch,
	ModelRegistryProtocol,
	WireFetchResponse,
	WireImageOptions,
	WireMediaOptions,
	WireMirrorBatch,
	WireMirrorChange,
	WireProviderConfig,
	WireSearchParams,
	WireStreamOptions,
	WorkerFetch,
} from "./auth-protocol";
import { ignoreSettle } from "./support";

// `fetch` reports network failures as `TypeError`; keep the class across the bridge.
registerRpcError("TypeError", message => new TypeError(message));

type StreamSimple = NonNullable<ProviderConfigInput["streamSimple"]>;
type ProviderOAuth = NonNullable<ProviderConfigInput["oauth"]>;
type ProviderStream = NonNullable<ProviderConfigInput["stream"]>;
type ProviderImage = NonNullable<ProviderConfigInput["generateImage"]>;
type ProviderSearch = NonNullable<ProviderConfigInput["webSearch"]>;

// ─────────────────────────────────────────────────────────────────────────────
// Main side
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Main side: a `fetch` that runs the worker's. The request is buffered and
 * described (method, URL, headers, body bytes, redirect mode, abort signal);
 * the returned `Response` carries the worker response's status, headers and
 * URL, and its body pulls the worker body chunk by chunk, in order. Aborts,
 * rejections and body errors surface as the worker's fetch raised them.
 */
function fetchThroughWorker(fetchOnWorker: WorkerFetch): FetchImpl {
	return async (input, init) => {
		const request =
			input instanceof Request
				? new Request(input, init)
				: new Request(typeof input === "string" ? input : input.href, init);
		const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
		const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
		const head = await fetchOnWorker({
			url: request.url,
			method: request.method,
			headers: [...request.headers],
			body,
			redirect: request.redirect,
			signal: signal ?? undefined,
		});
		const source = head.body;
		const stream = source
			? new ReadableStream<Uint8Array>(
					{
						async pull(controller) {
							const chunk = await source.read();
							if (chunk === undefined) controller.close();
							else controller.enqueue(chunk);
						},
						cancel: reason => source.cancel(reason),
					},
					// Pull one chunk per read: the worker reads only what main consumes.
					{ highWaterMark: 0 },
				)
			: null;
		const response = new Response(stream, {
			status: head.status,
			statusText: head.statusText,
			headers: head.headers,
		});
		if (head.url) Object.defineProperty(response, "url", { value: head.url });
		if (head.redirected) Object.defineProperty(response, "redirected", { value: true });
		return response;
	};
}

/** Main side: a worker's stream options with its `fetch` rebuilt over the bridge. */
function streamOptionsOnMain(options: WireStreamOptions | undefined): SimpleStreamOptions | undefined {
	if (!options) return undefined;
	const { fetchOnWorker, ...rest } = options;
	return fetchOnWorker ? { ...rest, fetch: fetchThroughWorker(fetchOnWorker) } : rest;
}

/** Run `streamSimple` here for a worker: every event goes to its sink in order, then the final message. */
function streamOnMain(streamSimple: StreamSimple): MainStreamSimple {
	return async (model, context, options, sink) => {
		const stream = streamSimple(model, context, streamOptionsOnMain(options));
		// Not awaited: sink calls reach the worker in send order, ahead of this call's own reply.
		for await (const event of stream) ignoreSettle(sink(event));
		try {
			return await stream.result();
		} catch {
			// Ended without a final result; the worker's `end()` reports that the same way.
			return undefined;
		}
	};
}

/** OAuth hooks for a worker: the synchronous ones answer its blocking calls. */
function oauthOnMain(oauth: ProviderOAuth): ProviderOAuth {
	const view: ProviderOAuth = { name: oauth.name, login: callbacks => oauth.login(callbacks) };
	const { refreshToken, getApiKey, modifyModels } = oauth;
	if (refreshToken) view.refreshToken = credentials => refreshToken.call(oauth, credentials);
	if (getApiKey) view.getApiKey = rpcSync(credentials => getApiKey.call(oauth, credentials));
	if (modifyModels)
		view.modifyModels = rpcSync((models, credentials) => modifyModels.call(oauth, models, credentials));
	return view;
}

/** Run a provider `generateImage` hook here for a worker, over the worker's `fetch`. */
function generateImageOnMain(generateImage: ProviderImage): MainGenerateImage {
	return (model, request, { fetchOnWorker, ...options }) =>
		generateImage(model, request, fetchOnWorker ? { ...options, fetch: fetchThroughWorker(fetchOnWorker) } : options);
}

/** Main side: a media hook's options with the worker's `fetch` rebuilt over the bridge. */
function mediaOptionsOnMain({ fetchOnWorker, ...options }: WireMediaOptions): MediaHookOptions {
	return { ...options, fetch: fetchThroughWorker(fetchOnWorker) };
}

/** Run a provider's `speech` synthesis here for a worker. */
function speechOnMain(speech: SpeechDefinition): MainSpeech {
	return {
		capabilities: speech.capabilities,
		synthesize: (model, request, options) => speech.synthesize(model, request, mediaOptionsOnMain(options)),
	};
}

/** Run a provider's `mediaJobs` hooks here for a worker; the hooks keep their receiver. */
function mediaJobsOnMain(jobs: MediaJobsDefinition): MainMediaJobs {
	const wire: MainMediaJobs = {
		models: jobs.models,
		keyless: jobs.keyless,
		submit: (request, options) => jobs.submit(request, mediaOptionsOnMain(options)),
		get: (id, options) => jobs.get(id, mediaOptionsOnMain(options)),
	};
	if (jobs.schema) wire.schema = (model, options) => jobs.schema!(model, mediaOptionsOnMain(options));
	if (jobs.cancel) wire.cancel = (id, options) => jobs.cancel!(id, mediaOptionsOnMain(options));
	if (jobs.upload) wire.upload = (file, options) => jobs.upload!(file, mediaOptionsOnMain(options));
	return wire;
}

/** Run a provider `webSearch` hook here for a worker, against this thread's `AuthStorage` and `registry`. */
function webSearchOnMain(webSearch: ProviderSearch, registry: ModelRegistry): MainWebSearch {
	return ({ fetchOnWorker, ...params }) =>
		webSearch({
			...params,
			authStorage: registry.authStorage,
			modelRegistry: registry,
			fetch: fetchOnWorker ? fetchThroughWorker(fetchOnWorker) : undefined,
		});
}

function toWireProviderConfig(config: ProviderConfigInput, registry: ModelRegistry): WireProviderConfig {
	// Discovery runs on main, so `discoverModels` stays there with `usage` and `credentials`.
	const {
		streamSimple,
		stream,
		generateImage,
		speech,
		mediaJobs,
		webSearch,
		discoverModels: _discover,
		usage: _usage,
		credentials: _credentials,
		oauth,
		...rest
	} = config;
	const wire: WireProviderConfig = rest;
	if (oauth) wire.oauth = oauthOnMain(oauth);
	if (streamSimple) wire.streamOnMain = streamOnMain(streamSimple);
	if (stream) {
		// A hook receives the request's resolved key (see `ProviderHooks.stream`), never a resolver.
		wire.streamHookOnMain = streamOnMain((model, context, options) => {
			const { apiKey, ...rest } = options ?? {};
			return stream(model, context, { ...rest, apiKey: typeof apiKey === "string" ? apiKey : undefined });
		});
	}
	if (generateImage) wire.generateImageOnMain = generateImageOnMain(generateImage);
	if (speech) wire.speechOnMain = speechOnMain(speech);
	if (mediaJobs) wire.mediaJobsOnMain = mediaJobsOnMain(mediaJobs);
	if (webSearch) wire.webSearchOnMain = webSearchOnMain(webSearch, registry);
	return wire;
}

/** Main side: a change batch of `registry` in the form a worker mirror receives. */
export function toWireMirrorBatch(batch: ModelRegistryMirrorBatch, registry: ModelRegistry): WireMirrorBatch {
	return {
		...batch,
		changes: batch.changes.map(change =>
			change.kind === "register" ? { ...change, config: toWireProviderConfig(change.config, registry) } : change,
		),
	};
}

// ─────────────────────────────────────────────────────────────────────────────
// Worker side
// ─────────────────────────────────────────────────────────────────────────────

/** Whether `value` survives the link: data, functions, abort signals, and plain containers of them. */
function crossesLink(value: unknown): boolean {
	if (typeof value === "symbol") return false;
	if (typeof value !== "object" || value === null) return true;
	if (value instanceof AbortSignal || value instanceof Date || ArrayBuffer.isView(value)) return true;
	if (Array.isArray(value)) return value.every(crossesLink);
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return false;
	for (const key in value) {
		if (!crossesLink(Reflect.get(value, key))) return false;
	}
	return true;
}

/** Worker side: run this thread's `fetch` for main (see {@link fetchThroughWorker}). */
function workerFetch(fetchImpl: FetchImpl): WorkerFetch {
	return async ({ url, method, headers, body, redirect, signal }) => {
		const response = await fetchImpl(url, { method, headers, body, redirect, signal });
		const head: WireFetchResponse = {
			status: response.status,
			statusText: response.statusText,
			headers: [...response.headers],
			url: response.url,
			redirected: response.redirected,
		};
		if (!response.body) return head;
		const reader = response.body.getReader();
		head.body = {
			read: async () => {
				const { done, value } = await reader.read();
				return done ? undefined : value;
			},
			cancel: reason => reader.cancel(reason),
		};
		return head;
	};
}

/**
 * Stream options a main-side `streamSimple` can receive. Callbacks with data
 * results cross as async remote functions and the abort signal is mirrored on
 * main; `fetch` (whose `Response` cannot cross) is bridged by
 * {@link workerFetch}. Thread-local state (per-session `Map`s, live class
 * instances) and the Anthropic slow-mode hooks (a synchronous `isActive` main
 * cannot ask a worker) stay behind.
 */
function streamOptionsForMain(options: SimpleStreamOptions | undefined): WireStreamOptions | undefined {
	if (!options) return undefined;
	const sent: WireStreamOptions = {};
	const dropped: string[] = [];
	for (const key in options) {
		const value: unknown = Reflect.get(options, key);
		if (key === "fetch" || key === "anthropicSlowMode" || value === undefined) continue;
		if (crossesLink(value)) Reflect.set(sent, key, value);
		else dropped.push(key);
	}
	if (options.fetch) sent.fetchOnWorker = workerFetch(options.fetch);
	if (options.anthropicSlowMode) dropped.push("anthropicSlowMode");
	if (dropped.length > 0) logger.debug("Custom API stream options kept on the worker", { dropped });
	return sent;
}

/**
 * The request context a main-side `streamSimple` receives: tools as providers declare them, since a live tool
 * object's own fields hold class instances the link cannot send.
 */
function contextForMain(context: Context): Context {
	if (!context.tools && !context.inactiveTools) return context;
	return {
		...context,
		tools: declaredTools(context.tools),
		inactiveTools: declaredTools(context.inactiveTools),
		supersededTools: declaredTools(context.supersededTools),
	};
}

/**
 * Worker side: a custom API `streamSimple` whose stream runs on main. The
 * context's tools cross as their `Tool` fields; events arrive in order;
 * abort crosses with the signal; a stream that throws on main fails this one
 * with the same error, and one that ends without a terminal event ends this
 * one with main's final result.
 */
export function proxyStreamSimple(streamOnMain: MainStreamSimple): StreamSimple {
	return (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
		const stream = new AssistantMessageEventStream();
		streamOnMain(model, contextForMain(context), streamOptionsForMain(options), (event: AssistantMessageEvent) =>
			stream.push(event),
		).then(
			result => {
				if (!stream.done) stream.end(result);
			},
			(error: unknown) => stream.fail(error),
		);
		return stream;
	};
}

/** Worker side: a provider `generateImage` hook that runs on main; this thread's `fetch` is bridged. */
function proxyGenerateImage(onMain: MainGenerateImage): ProviderImage {
	return (model, request, { fetch, ...options }) => {
		const wire: WireImageOptions = fetch ? { ...options, fetchOnWorker: workerFetch(fetch) } : options;
		return onMain(model, request, wire);
	};
}

/** Worker side: a media hook's options with this thread's `fetch` bridged. */
function mediaOptionsForMain({ fetch, ...options }: MediaHookOptions): WireMediaOptions {
	return { ...options, fetchOnWorker: workerFetch(fetch) };
}

/** Worker side: a provider's `speech` that synthesizes on main. */
function proxySpeech({ capabilities, synthesize }: MainSpeech): SpeechDefinition {
	return {
		capabilities,
		synthesize: (model, request, options) => synthesize(model, request, mediaOptionsForMain(options)),
	};
}

/** Worker side: a provider's `mediaJobs` whose hooks run on main. */
function proxyMediaJobs(onMain: MainMediaJobs): MediaJobsDefinition {
	const { models, keyless, schema, submit, get, cancel, upload } = onMain;
	return {
		models,
		keyless,
		submit: (request, options) => submit(request, mediaOptionsForMain(options)),
		get: (id, options) => get(id, mediaOptionsForMain(options)),
		...(schema && { schema: (model, options) => schema(model, mediaOptionsForMain(options)) }),
		...(cancel && { cancel: (id, options) => cancel(id, mediaOptionsForMain(options)) }),
		...(upload && { upload: (file, options) => upload(file, mediaOptionsForMain(options)) }),
	};
}

/** Worker side: a provider `webSearch` hook that runs on main; thread-bound services stay here. */
function proxyWebSearch(onMain: MainWebSearch): ProviderSearch {
	return ({ authStorage: _authStorage, modelRegistry: _modelRegistry, fetch, ...params }) => {
		const wire: WireSearchParams = fetch ? { ...params, fetchOnWorker: workerFetch(fetch) } : params;
		return onMain(wire);
	};
}

function fromWireProviderConfig(wire: WireProviderConfig): ProviderConfigInput {
	const {
		streamOnMain,
		streamHookOnMain,
		generateImageOnMain,
		speechOnMain,
		mediaJobsOnMain,
		webSearchOnMain,
		...rest
	} = wire;
	const config: ProviderConfigInput = rest;
	if (streamOnMain) config.streamSimple = proxyStreamSimple(streamOnMain);
	if (streamHookOnMain) {
		const stream: ProviderStream = proxyStreamSimple(streamHookOnMain);
		config.stream = stream;
	}
	if (generateImageOnMain) config.generateImage = proxyGenerateImage(generateImageOnMain);
	if (speechOnMain) config.speech = proxySpeech(speechOnMain);
	if (mediaJobsOnMain) config.mediaJobs = proxyMediaJobs(mediaJobsOnMain);
	if (webSearchOnMain) config.webSearch = proxyWebSearch(webSearchOnMain);
	return config;
}

function fromWireChange(change: WireMirrorChange): ModelRegistryMirrorChange {
	return change.kind === "register" ? { ...change, config: fromWireProviderConfig(change.config) } : change;
}

/** Worker side: a received batch as the mirror registry applies it. */
export function fromWireMirrorBatch(batch: WireMirrorBatch): ModelRegistryMirrorBatch {
	return { ...batch, changes: batch.changes.map(fromWireChange) };
}

/** Worker side: the main-thread registry a mirror forwards discovery and refresh calls to. */
export class RemoteModelRegistryOwner implements ModelRegistryOwner {
	readonly #remote: RemoteObject<ModelRegistryProtocol>;

	constructor(remote: RemoteObject<ModelRegistryProtocol>) {
		this.#remote = remote;
	}

	invalidateCommandConfigs(provider?: string): void {
		this.#remote.notify("invalidateCommandConfigs", provider);
	}

	refresh(strategy: ModelRefreshStrategy, options?: ModelRegistryRefreshOptions): Promise<void> {
		return this.#remote.call("refresh", strategy, options);
	}

	refreshProvider(
		providerId: string,
		strategy: ModelRefreshStrategy,
		options?: ModelRegistryRefreshOptions,
	): Promise<void> {
		return this.#remote.call("refreshProvider", providerId, strategy, options);
	}

	refreshDiscoverableProviders(providerIds: string[], strategy: ModelRefreshStrategy): Promise<void> {
		return this.#remote.call("refreshDiscoverableProviders", providerIds, strategy);
	}

	refreshRuntimeProviders(strategy: ModelRefreshStrategy): Promise<void> {
		return this.#remote.call("refreshRuntimeProviders", strategy);
	}

	hydrateCredentialScopedModelCaches(providers?: ReadonlySet<string>): Promise<void> {
		return this.#remote.call("hydrateCredentialScopedModelCaches", providers && [...providers]);
	}

	reapplyModelPolicies(): Promise<void> {
		return this.#remote.call("reapplyModelPolicies");
	}

	refreshInBackground(strategy: ModelRefreshStrategy): void {
		this.#remote.notify("refreshInBackground", strategy);
	}

	isBackgroundRefreshPending(): boolean {
		return this.#remote.callSync("isBackgroundRefreshPending");
	}

	awaitBackgroundRefresh(): Promise<void> {
		return this.#remote.call("awaitBackgroundRefresh");
	}

	refreshIfStale(): Promise<boolean> {
		return this.#remote.call("refreshIfStale");
	}

	awaitInitialBackgroundRefresh(signal?: AbortSignal): Promise<void> {
		return this.#remote.call("awaitInitialBackgroundRefresh", signal);
	}
}
