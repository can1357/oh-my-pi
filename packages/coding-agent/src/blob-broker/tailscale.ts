import { type ActiveExposure, BLOB_HEALTH_PATH, type ExposureConfig, startHealthyExposure } from "./exposure";

interface FunnelRouteOptions {
	idleTimeout: number;
	fetch: typeof globalThis.fetch;
	indexPath: string | undefined;
	serve(request: Request, pathname: string): Promise<Response>;
}

interface FunnelRoute extends ActiveExposure {
	readonly port: number;
}

let funnel: BlobFunnel | undefined;

/** One process-wide Funnel, with a separate URL namespace and registry for each blob unit. */
class BlobFunnel {
	readonly closed: Promise<void>;
	stopping = false;
	readonly #ready: Promise<ActiveExposure>;
	readonly #port: number;
	readonly #routes = new Map<string, Pick<FunnelRouteOptions, "serve"> & { end(): void }>();

	constructor(config: ExposureConfig, options: FunnelRouteOptions) {
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			idleTimeout: options.idleTimeout,
			fetch: request => this.#serve(request),
		});
		server.unref();
		if (server.port === undefined) {
			server.stop(true);
			throw new Error("blob Funnel router bound without a TCP port");
		}
		this.#port = server.port;
		this.#ready = startHealthyExposure(config, this.#port, options.fetch);
		this.closed = this.#ready
			.then(
				exposure => exposure.exited,
				() => undefined,
			)
			.then(() => {
				server.stop(true);
				funnel = undefined;
				for (const route of this.#routes.values()) route.end();
				this.#routes.clear();
			});
	}

	#serve(request: Request): Response | Promise<Response> {
		const { pathname } = new URL(request.url);
		if (pathname === BLOB_HEALTH_PATH) return new Response(null, { status: 204 });
		const slash = pathname.indexOf("/", 1);
		const route = slash > 0 ? this.#routes.get(pathname.slice(1, slash)) : undefined;
		return route ? route.serve(request, pathname.slice(slash)) : new Response(null, { status: 404 });
	}

	async open(options: FunnelRouteOptions): Promise<FunnelRoute> {
		// Use the persisted registry's identity so reopening a unit restores its old URLs.
		const stable = options.indexPath ? Bun.hash.wyhash(options.indexPath).toString(16) : undefined;
		const key = stable && !this.#routes.has(stable) ? stable : crypto.randomUUID();
		const exited = Promise.withResolvers<void>();
		const route = { serve: options.serve, end: exited.resolve };
		this.#routes.set(key, route);
		const exposure = await this.#ready;
		return {
			kind: "tailscale",
			baseUrl: `${exposure.baseUrl}/${key}`,
			port: this.#port,
			exited: exited.promise,
			pid: exposure.pid,
			stop: () => {
				if (this.#routes.get(key) !== route) return;
				this.#routes.delete(key);
				exited.resolve();
				if (this.#routes.size !== 0) return;
				this.stopping = true;
				exposure.stop();
			},
		};
	}
}

/** Expose a blob unit through the shared foreground Funnel until its route is closed. */
export async function openTailscaleRoute(config: ExposureConfig, options: FunnelRouteOptions): Promise<FunnelRoute> {
	// The child owns :443 until it exits, even after the last route asks it to stop.
	while (funnel?.stopping) await funnel.closed;
	return (funnel ??= new BlobFunnel(config, options)).open(options);
}
