import type { LspSourcePolicy } from "../config";
import type { LspSession } from "../session";
import type { LinterClient, ServerConfig } from "../types";
import { BiomeClient } from "./biome-client";
import { resolveBiomeProject } from "./biome-project";
import { LspLinterClient } from "./lsp-linter-client";

export * from "./biome-client";
export * from "./lsp-linter-client";
export * from "./swiftlint-client";

interface CachedClient {
	client: LinterClient;
	config: ServerConfig;
	sessionCwd: string;
}

const clientCache = new Map<string, CachedClient>();
const MAX_CACHED_CLIENTS = 128;

export function isBiomeServer(config: ServerConfig): boolean {
	return config.createClient === BiomeClient.create;
}

/** Acquire the target's adapter and bind native work to its requesting session. */
export function runLinterRequest<T>(
	serverName: string,
	config: ServerConfig,
	cwd: string,
	target: string,
	request: (client: LinterClient, signal?: AbortSignal) => Promise<T>,
	signal?: AbortSignal,
	lspSession?: LspSession,
	sourcePolicy?: LspSourcePolicy,
): Promise<T> {
	const run = async (requestSignal?: AbortSignal): Promise<T> => {
		requestSignal?.throwIfAborted();
		const client = await getLinterClient(serverName, config, cwd, target, sourcePolicy);
		requestSignal?.throwIfAborted();
		return request(client, requestSignal);
	};
	return lspSession && isBiomeServer(config) ? lspSession.run(signal, run) : run(signal);
}

/** Resolve the applicable project/executable before choosing a cached adapter. */
export async function getLinterClient(
	serverName: string,
	config: ServerConfig,
	cwd: string,
	target: string,
	sourcePolicy?: LspSourcePolicy,
): Promise<LinterClient> {
	const sessionCwd = cwd;
	if (isBiomeServer(config)) {
		const project = await resolveBiomeProject(config, target, cwd, sourcePolicy);
		config = project.config;
		cwd = project.cwd;
	}
	const key = JSON.stringify([serverName, sessionCwd, cwd, config]);
	const existing = clientCache.get(key);
	if (existing && existing.config.createClient === config.createClient) {
		clientCache.delete(key);
		clientCache.set(key, existing);
		return existing.client;
	}
	if (existing) {
		clientCache.delete(key);
		await existing.client.dispose?.();
	}
	const client = config.createClient ? config.createClient(config, cwd) : LspLinterClient.create(config, cwd);
	clientCache.set(key, { client, config, sessionCwd });
	if (clientCache.size > MAX_CACHED_CLIENTS) {
		const oldest = clientCache.entries().next().value;
		if (oldest) {
			clientCache.delete(oldest[0]);
			await oldest[1].client.dispose?.();
		}
	}
	return client;
}

/** Drop all policy variants owned by a cwd and join their native cleanup. */
export async function clearLinterClientCache(cwd?: string): Promise<void> {
	const pending: Array<void | Promise<void>> = [];
	for (const [key, entry] of clientCache) {
		if (cwd !== undefined && entry.sessionCwd !== cwd) continue;
		clientCache.delete(key);
		pending.push(entry.client.dispose?.());
	}
	await Promise.all(pending);
}
