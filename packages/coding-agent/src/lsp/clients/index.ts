import type { LinterClient, ServerConfig } from "../../lsp/types";
import { LspLinterClient } from "./lsp-linter-client";

/**
 * Linter client implementations: a common format/lint API over LSP, CLI tools, or other mechanisms.
 */
export { BiomeClient } from "./biome-client";
export { LspLinterClient } from "./lsp-linter-client";
export { SwiftLintClient } from "./swiftlint-client";

// Cache of linter clients by server name + cwd
const clientCache = new Map<string, LinterClient>();

/** Get or create a linter client; uses the server's custom factory if provided, otherwise LSP. */
export function getLinterClient(serverName: string, config: ServerConfig, cwd: string): LinterClient {
	const key = `${serverName}:${cwd}`;
	let client = clientCache.get(key);
	if (!client) {
		client = config.createClient ? config.createClient(config, cwd) : LspLinterClient.create(config, cwd);
		clientCache.set(key, client);
	}
	return client;
}
