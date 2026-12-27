import type { LinterClient, ServerConfig } from "../../lsp/types";
import { LspLinterClient } from "./lsp-linter-client";

/**
 * Linter client implementations: a common format/lint API over LSP, CLI tools, or other mechanisms.
 */
export { BiomeClient } from "./biome-client";
export { LspLinterClient } from "./lsp-linter-client";
export { SwiftLintClient } from "./swiftlint-client";

/**
 * Linter clients per config object, then cwd. Each source policy loads its own config objects, so a
 * client never runs a binary another policy resolved, and a client goes away with the config a reload replaces.
 */
const clientCache = new WeakMap<ServerConfig, Map<string, LinterClient>>();

/** Get or create a linter client; uses the server's custom factory if provided, otherwise LSP. */
export function getLinterClient(config: ServerConfig, cwd: string): LinterClient {
	let byCwd = clientCache.get(config);
	if (!byCwd) {
		byCwd = new Map();
		clientCache.set(config, byCwd);
	}
	let client = byCwd.get(cwd);
	if (!client) {
		client = config.createClient ? config.createClient(config, cwd) : LspLinterClient.create(config, cwd);
		byCwd.set(cwd, client);
	}
	return client;
}
