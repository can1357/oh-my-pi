import { describe, expect, it } from "bun:test";
import { isIdleClient, sendRequest } from "@oh-my-pi/pi-coding-agent/lsp/client";
import type { LspClient } from "@oh-my-pi/pi-coding-agent/lsp/types";

const IDLE_TIMEOUT_MS = 60_000;

/** In-memory LSP client whose `stdin` is a sink: requests stay in flight until the test settles them. */
function makeClient(): LspClient {
	return {
		name: "test-lsp",
		cwd: process.cwd(),
		sessionCwd: process.cwd(),
		config: { command: "test-lsp", fileTypes: [".ts"], rootMarkers: [] },
		proc: {
			exited: new Promise<number>(() => {}),
			exitCode: null,
			stdin: {
				write(chunk: string | Uint8Array) {
					return typeof chunk === "string" ? Buffer.byteLength(chunk, "utf-8") : chunk.byteLength;
				},
				flush: () => 0,
			},
			stdout: new ReadableStream<Uint8Array>(),
			peekStderr: () => "",
			kill() {},
		} as unknown as LspClient["proc"],
		requestId: 0,
		diagnostics: new Map(),
		publishedDiagnostics: new Map(),
		pulledDiagnostics: new Map(),
		diagnosticsVersion: 0,
		openFiles: new Map(),
		pendingRequests: new Map(),
		isReading: false,
		status: "ready",
		lastActivity: Date.now(),
		writeQueue: Promise.resolve(),
		activeProgressTokens: new Set(),
		projectLoaded: Promise.resolve(),
		resolveProjectLoaded: () => {},
	};
}

/** Settles a request as the message reader does: it drops the pending entry *before* calling the resolver. */
function settle(client: LspClient, id: number, outcome: { value: unknown } | { error: Error }): void {
	const entry = client.pendingRequests.get(id);
	if (!entry) throw new Error(`no pending request with id ${id}`);
	client.pendingRequests.delete(id);
	if ("error" in outcome) entry.reject(outcome.error);
	else entry.resolve(outcome.value);
}

describe("idle checker (#8390)", () => {
	it("never reports a client with an in-flight request as idle", async () => {
		const client = makeClient();
		const pending = sendRequest(client, "textDocument/hover", {}, undefined, 10 * IDLE_TIMEOUT_MS);
		// One clock read drives the stamp and every sweep, so the margins do not depend on runner load.
		const now = Date.now();
		// Sent long ago and still outstanding: the old `now - lastActivity > timeoutMs` check reaped this mid-flight.
		client.lastActivity = now - 10 * IDLE_TIMEOUT_MS;
		expect(isIdleClient(client, now, IDLE_TIMEOUT_MS)).toBe(false);
		expect(isIdleClient(client, now + 24 * 60 * 60_000, IDLE_TIMEOUT_MS)).toBe(false);
		settle(client, 1, { value: { contents: "ok" } });
		await expect(pending).resolves.toEqual({ contents: "ok" });
	});

	it("reports a quiet client idle exactly once the window elapses", () => {
		const client = makeClient();
		const now = Date.now();
		client.lastActivity = now;
		expect(isIdleClient(client, now + IDLE_TIMEOUT_MS - 1, IDLE_TIMEOUT_MS)).toBe(false);
		expect(isIdleClient(client, now + IDLE_TIMEOUT_MS + 1, IDLE_TIMEOUT_MS)).toBe(true);
	});

	it.each([
		["an answer", { value: { contents: "ok" } }],
		["an error", { error: new Error("LSP error -32601: Unknown request") }],
	] as const)("refreshes lastActivity when a request settles with %s", async (_label, outcome) => {
		const client = makeClient();
		const pending = sendRequest(client, "textDocument/hover", {}, undefined, 10 * IDLE_TIMEOUT_MS).catch(
			(error: unknown) => error,
		);
		const sentAt = Date.now() - 10 * IDLE_TIMEOUT_MS;
		client.lastActivity = sentAt;
		settle(client, 1, outcome);
		expect(await pending).toEqual("value" in outcome ? outcome.value : outcome.error);
		// The map drained: only the refreshed stamp keeps a just-answered client from the next sweep.
		expect(client.pendingRequests.size).toBe(0);
		expect(client.lastActivity).toBeGreaterThan(sentAt);
		expect(isIdleClient(client, Date.now(), IDLE_TIMEOUT_MS)).toBe(false);
		expect(isIdleClient(client, client.lastActivity + IDLE_TIMEOUT_MS + 1, IDLE_TIMEOUT_MS)).toBe(true);
	});
});
