/**
 * LSP-based linter client.
 * Uses the Language Server Protocol for formatting and diagnostics.
 */
import { untilAborted } from "@oh-my-pi/pi-utils";
import { getOrCreateClient, notifySaved, sendRequest, syncContent } from "../../lsp/client";
import { applyTextEditsToString } from "../../lsp/edits";
import { resolveFormatOptions } from "../../lsp/format-options";
import type { Diagnostic, LinterClient, LspClient, ServerConfig, TextEdit } from "../../lsp/types";
import { fileToUri } from "../../lsp/uri";

const DIAGNOSTICS_TIMEOUT_MS = 3000;

/** LinterClient over the shared LSP client infrastructure (whose lifecycle is managed globally). */
export class LspLinterClient implements LinterClient {
	#client: LspClient | null = null;
	#config: ServerConfig;
	#cwd: string;

	static create(config: ServerConfig, cwd: string): LinterClient {
		return new LspLinterClient(config, cwd);
	}

	constructor(config: ServerConfig, cwd: string) {
		this.#config = config;
		this.#cwd = cwd;
	}

	async #getClient(signal?: AbortSignal): Promise<LspClient> {
		this.#client ??= await getOrCreateClient(this.#config, this.#cwd, undefined, signal);
		return this.#client;
	}

	async format(filePath: string, content: string): Promise<string> {
		const client = await this.#getClient();
		const uri = fileToUri(filePath);
		await syncContent(client, filePath, content);
		if (!client.serverCapabilities?.documentFormattingProvider) return content;

		const edits = (await sendRequest(client, "textDocument/formatting", {
			textDocument: { uri },
			options: resolveFormatOptions(filePath, content),
		})) as TextEdit[] | null;
		return !edits || edits.length === 0 ? content : applyTextEditsToString(content, edits);
	}

	async lint(filePath: string, signal?: AbortSignal): Promise<Diagnostic[]> {
		const client = await this.#getClient(signal);
		const uri = fileToUri(filePath);
		// Saving triggers diagnostics; poll until the server publishes them.
		await notifySaved(client, filePath, signal);
		const start = Date.now();
		while (Date.now() - start < DIAGNOSTICS_TIMEOUT_MS) {
			const published = client.diagnostics.get(uri);
			if (published !== undefined) return published.diagnostics;
			await untilAborted(signal, () => Bun.sleep(100));
		}
		return client.diagnostics.get(uri)?.diagnostics ?? [];
	}
}
