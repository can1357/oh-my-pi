/**
 * `omp auth-gateway stdio`: the gateway's routes as JSON lines on stdin and
 * stdout (`serveAuthGatewayStdio`), for a parent process that wants omp's
 * inference without an HTTP listener or a bearer token.
 *
 * Unlike `serve` it runs on this omp's own credentials (the broker when one is
 * configured, else the local store), models (`models.yml` and extension
 * providers included) and settings. A request's `model` is an omp model
 * selector, as `--model` takes it ({@link selectorCandidates}); an attempt
 * that fails before its reply starts moves on to the next candidate. Serving
 * ends when stdin does.
 */
import type { Api, AuthStorage, Model } from "@oh-my-pi/pi-ai";
import type { ModelKind } from "@oh-my-pi/pi-catalog/types";
import {
	createAuthGatewayRouter,
	type GatewayChatAdmission,
	gatewayCanServe,
	gatewayChatAdmission,
	serveAuthGatewayStdio,
} from "@oh-my-pi/pi-ai/auth-gateway";
import { supportsRateLimitRetryControl } from "@oh-my-pi/pi-ai/utils/rate-limit-retry";
import { getProjectDir, isRecord, logger, postmortem, VERSION } from "@oh-my-pi/pi-utils";
import { ModelRegistry } from "../config/model-registry";
import { formatModelStringWithRouting, normalizeModelPatternList, resolveCliModel } from "../config/model-resolver";
import { Settings } from "../config/settings";
import { claimRpcInput } from "../modes/rpc/rpc-input";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import { expandOnlineTinyModelFallbacks } from "../tiny/online-candidates";

/** Names the caller in the gateway's logs. */
const STDIO_PEER = "stdio";

/** Model kind each non-chat route serves; other paths are chat routes. */
const ROUTE_KINDS: Record<string, ModelKind> = {
	"/v1/systemone": "judge",
	"/alpha/decisions": "judge",
	"/v1/images/generations": "image",
	"/v1/images": "image",
	"/v1/images/edits": "image",
	"/v1/audio/speech": "tts",
	"/v1/audio/transcriptions": "stt",
	"/v1/embeddings": "embedding",
	"/v1/rerank": "rerank",
	"/v1/videos": "video",
};

/**
 * Catalog kinds the gateway has a route for. Other kinds (tiny, search) have no
 * wire, so `/v1/models` never advertises them.
 */
export const GATEWAY_MODEL_KINDS: readonly ModelKind[] = ["chat", ...new Set(Object.values(ROUTE_KINDS))];

/**
 * The models a request naming `selector` may run on, in order: the model
 * `--model` would pick among models of `kind` (the first entry of a comma
 * list that resolves), then that model's configured `retry.fallbackChains`
 * (its role's chain when the entry named a role; never the role's built-in
 * priority list). Empty when no entry resolves.
 */
export function selectorCandidates(
	selector: string,
	settings: Settings,
	registry: Pick<ModelRegistry, "getAll" | "getAvailable"> & Partial<Pick<ModelRegistry, "hasProvider">>,
	kind: ModelKind = "chat",
): Model<Api>[] {
	const available = registry.getAvailable(kind);
	const scoped = {
		getAll: () => registry.getAll(kind),
		getAvailable: () => available,
		hasProvider: registry.hasProvider?.bind(registry),
	};
	for (const pattern of normalizeModelPatternList(selector)) {
		const { model, configuredRole } = resolveCliModel({ cliModel: pattern, modelRegistry: scoped, settings });
		if (!model) continue;
		const chain = expandOnlineTinyModelFallbacks(model, settings, available, configuredRole);
		const seen = new Set<string>();
		return [model, ...chain].filter(candidate => {
			const key = formatModelStringWithRouting(candidate);
			if (seen.has(key)) return false;
			seen.add(key);
			return true;
		});
	}
	return [];
}

/**
 * The gateway router's model lookup: the model this process picked for the
 * request, or for a video poll or download (a bodiless GET whose stateless job
 * id names the model) the available video model it names.
 */
export function stdioModelResolver(
	routed: ReadonlyMap<string, Model<Api>>,
	registry: Pick<ModelRegistry, "getAvailable">,
): (id: string) => Model<Api> | undefined {
	return id => routed.get(id) ?? registry.getAvailable("video").find(model => `${model.provider}/${model.id}` === id);
}

/**
 * The stdio gateway's routes: a request whose body names a `model` selector
 * tries each of its {@link selectorCandidates} in turn, moving on when an
 * attempt answers with an error status; any other request goes to the routes
 * as it is. While a later candidate can serve the request, an attempt takes a
 * rate limit after one request; the last such candidate keeps the provider's
 * retries.
 */
export function createSelectorRouter(
	storage: AuthStorage,
	settings: Settings,
	registry: Pick<ModelRegistry, "getAll" | "getAvailable"> & Partial<Pick<ModelRegistry, "hasProvider">>,
): { route(req: Request): Promise<Response>; close(): void } {
	// Candidates are routed by their exact `provider/id[@upstream]`, so the
	// router only ever resolves a model this process picked for the request.
	const routed = new Map<string, Model<Api>>();
	const resolveModel = stdioModelResolver(routed, registry);
	const router = createAuthGatewayRouter({
		storage,
		resolveModel,
		listModels: () => GATEWAY_MODEL_KINDS.flatMap(kind => registry.getAvailable(kind)),
	});
	const route = async (req: Request): Promise<Response> => {
		const pathname = new URL(req.url).pathname;
		// Spotlight's `model` names a Stencil Cloud model, not an omp model selector.
		if (pathname === "/v1/spotlight") return router.route(req, STDIO_PEER);
		// Unparseable bodies pass through for the route to reject in its own wire format.
		const body: unknown = req.body
			? await req
					.clone()
					.json()
					.catch(() => undefined)
			: undefined;
		if (!isRecord(body) || typeof body.model !== "string") return router.route(req, STDIO_PEER);
		const selector = body.model;
		const kind = ROUTE_KINDS[pathname] ?? "chat";
		const candidates = selectorCandidates(selector, settings, registry, kind);
		let response = Response.json(
			{ error: { message: `No available model matches "${selector}"`, type: "invalid_request_error" } },
			{ status: 404 },
		);
		/** The request body that names `model`, which the router then resolves. */
		const bodyFor = (model: Model<Api>): Record<string, unknown> => {
			const key = formatModelStringWithRouting(model);
			routed.set(key, model);
			return { ...body, model: key };
		};
		// A streamed reply's status is 200 before the provider answers, so the walk
		// can move on only from a request that is not streamed. `/v1/pi/stream`
		// streams unless the body says `stream: false`; the wire formats stream
		// only when it says `stream: true`.
		const walkable = pathname === "/v1/pi/stream" ? body.stream === false : body.stream !== true;
		// What the gateway decides about the request on a candidate before it
		// resolves a credential or sends anything. It reads only the request and
		// the model, so each candidate's is decided once, when first needed.
		const admissions = new Map<number, GatewayChatAdmission | undefined>();
		const admissionOf = (index: number): GatewayChatAdmission | undefined => {
			if (!admissions.has(index)) {
				admissions.set(index, gatewayChatAdmission({ resolveModel }, req, bodyFor(candidates[index])));
			}
			return admissions.get(index);
		};
		// A later candidate can serve the request only if the gateway admits it and
		// a credential resolves under the session dispatch uses. Each step asks
		// again: a credential can come or go while an earlier candidate runs.
		const laterCandidateUsable = async (from: number): Promise<boolean> => {
			for (let next = from; next < candidates.length; next++) {
				const admission = admissionOf(next);
				if (admission === undefined || "status" in admission) continue;
				try {
					const { model, sessionId, serviceTier } = admission;
					if (await gatewayCanServe({ storage }, model, sessionId, req.signal, STDIO_PEER, serviceTier)) {
						return true;
					}
				} catch {
					if (req.signal.aborted) return false;
				}
			}
			return false;
		};
		for (const [index, model] of candidates.entries()) {
			// A fallback the gateway refuses for this request is no route: pass over
			// it rather than answer with its refusal. The model the client named is
			// always sent, so the gateway's refusal of it reaches the client.
			const admission = index > 0 ? admissionOf(index) : undefined;
			if (admission !== undefined && "status" in admission) continue;
			const takeRateLimit =
				walkable && supportsRateLimitRetryControl(model) && (await laterCandidateUsable(index + 1));
			const key = formatModelStringWithRouting(model);
			const attempt = new Request(req.url, {
				method: req.method,
				headers: req.headers,
				body: JSON.stringify(bodyFor(model)),
			});
			response = await router.route(
				attempt,
				STDIO_PEER,
				undefined,
				takeRateLimit ? { retryRateLimits: false } : undefined,
			);
			// 400 is the request's own fault and 499 its caller's: another model would fare no better.
			if (response.status <= 400 || response.status === 499) return response;
			logger.warn("auth-gateway stdio attempt failed", { selector, model: key, status: response.status });
		}
		return response;
	};
	return { route, close: () => router.close() };
}

/** Serves the gateway on stdin/stdout until stdin ends, then exits. */
export async function runAuthGatewayStdio(): Promise<void> {
	// Claimed before extension discovery so no in-process module can read the protocol's input.
	const input = claimRpcInput();
	const cwd = getProjectDir();
	const settings = await Settings.init({ cwd });
	const storage = await discoverAuthStorage(undefined, { settings });
	const registry = new ModelRegistry(storage);
	await registry.refresh();
	await loadCliExtensionProviders(registry, settings, cwd);

	const router = createSelectorRouter(storage, settings, registry);
	// Flushable, unlike `process.stdout`: quitting before a pipe drains truncates responses.
	const stdout = Bun.stdout.writer();
	try {
		await serveAuthGatewayStdio({
			input,
			write: line => {
				stdout.write(line);
				void stdout.flush();
			},
			route: router.route,
			version: VERSION,
		});
	} finally {
		router.close();
		storage.close();
		await stdout.flush();
	}
	// Idle provider sockets and settings timers would otherwise keep the process alive past stdin's end.
	await postmortem.quit(0);
}
