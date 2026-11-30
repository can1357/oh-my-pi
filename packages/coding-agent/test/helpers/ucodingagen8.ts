import { expect } from "bun:test";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type { BlobUploader } from "../../src/blob-broker/publication";

export function requiredUploader(uploader: BlobUploader | null): BlobUploader {
	if (!uploader) throw new Error("Expected the factory to handle this destination");
	return uploader;
}

export function formBody(init?: RequestInit): FormData {
	if (!(init?.body instanceof FormData)) throw new Error("Expected a multipart form body");
	return init.body;
}

export function expectExpiry(expiresAt: number | undefined, since: number, ttl: number) {
	expect(expiresAt).toBeGreaterThanOrEqual(since + ttl);
	expect(expiresAt).toBeLessThanOrEqual(Date.now() + ttl);
}

const timestamp = "2026-08-13T17:14:48.125Z";

export function journalEntries<T extends { id: string; type: string }>(entries: T[]) {
	return entries.map((entry, i) => ({ ...entry, timestamp, parentId: entries[i - 1]?.id ?? null }));
}

export function sessionJsonl(id: string, entries: Array<{ id: string; type: string; [key: string]: unknown }> = []) {
	const header = { type: "session", version: CURRENT_SESSION_VERSION, id, timestamp, cwd: "/tmp" };
	return `${[header, ...journalEntries(entries)].map(entry => JSON.stringify(entry)).join("\n")}\n`;
}

export function userMessage(content: string, timestamp = 1) {
	return { role: "user", content, timestamp };
}

export function readText(result: AgentToolResult<unknown>): string {
	return result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}
