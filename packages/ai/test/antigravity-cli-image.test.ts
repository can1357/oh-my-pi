import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import type { ApiKeyResolveContext } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { generateAntigravityCliImage } from "@oh-my-pi/pi-ai/images";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RequestError } from "@oh-my-pi/pi-utils/acp";
import { testModel } from "./helpers/uai2";

afterEach(() => {
	vi.restoreAllMocks();
});

/**
 * Minimal ACP peer that rejects `session/new` until `test-token-refreshed` is
 * staged on disk, then answers `session/prompt` with a 1x1 GIF in the brain dir.
 */
const FAKE_AGY = `
import * as fs from "node:fs";
import * as path from "node:path";

const geminiDir = process.argv[process.argv.indexOf("--gemini-dir") + 1];
const tokenFile = path.join(geminiDir, "antigravity-cli", "antigravity-oauth-token");
let sessionId = "";

function send(message) {
	process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
}

let buffer = "";
const decoder = new TextDecoder();
for await (const chunk of Bun.stdin.stream()) {
	buffer += decoder.decode(chunk, { stream: true });
	let newline = buffer.indexOf("\\n");
	while (newline >= 0) {
		const line = buffer.slice(0, newline).trim();
		buffer = buffer.slice(newline + 1);
		newline = buffer.indexOf("\\n");
		if (!line) continue;
		const request = JSON.parse(line);
		if (request.method === "initialize") {
			send({ id: request.id, result: { protocolVersion: 1 } });
		} else if (request.method === "session/new") {
			const staged = JSON.parse(fs.readFileSync(tokenFile, "utf8"));
			if (staged.token.access_token !== "test-token-refreshed") {
				send({ id: request.id, error: { code: -32000, message: "Authentication required" } });
			} else {
				sessionId = crypto.randomUUID();
				send({ id: request.id, result: { sessionId } });
			}
		} else if (request.method === "session/prompt") {
			const brain = path.join(geminiDir, "antigravity-cli", "brain", sessionId);
			fs.mkdirSync(brain, { recursive: true });
			fs.writeFileSync(path.join(brain, "image.gif"), new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]));
			send({ id: request.id, result: { stopReason: "end_turn" } });
		}
	}
}
`;

function credentialEnvelope(token: string): string {
	return JSON.stringify({
		token,
		refreshToken: "test-refresh",
		expiresAt: Date.now() + 3_600_000,
		email: "user@example.com",
	});
}

it("refreshes a rejected Antigravity CLI sign-in during image generation", async () => {
	await using dir = await TempDir.create("@omp-agy-image-");
	const script = dir.join("agy.mjs");
	await Bun.write(script, FAKE_AGY);
	const windows = process.platform === "win32";
	const launcher = dir.join(windows ? "agy.cmd" : "agy");
	const bun = process.execPath;
	await Bun.write(launcher, windows ? `@"${bun}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${bun}" "${script}" "$@"\n`);
	await fs.chmod(launcher, 0o755);
	vi.spyOn(agyBinary, "resolveAgyBinary").mockResolvedValue(launcher);
	vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(dir.join("gemini"));

	const contexts: ApiKeyResolveContext[] = [];
	const result = await generateAntigravityCliImage(
		testModel("antigravity-acp", "antigravity-cli", "gemini-3.8-flash"),
		{ prompt: "a dot" },
		{
			apiKey: (ctx: ApiKeyResolveContext) => {
				contexts.push(ctx);
				return credentialEnvelope(ctx.error === undefined ? "test-token-expired" : "test-token-refreshed");
			},
		},
	);

	expect(result.images).toEqual([
		{ data: new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]).toBase64(), mimeType: "image/gif" },
	]);
	expect(contexts).toHaveLength(2);
	expect(contexts[1]?.lastChance).toBe(false);
	expect(AIError.status(contexts[1]?.error)).toBe(401);
	expect(contexts[1]?.error).toBeInstanceOf(AIError.ProviderHttpError);
	const cause = contexts[1]?.error instanceof Error ? contexts[1].error.cause : undefined;
	expect(cause).toBeInstanceOf(RequestError);
	expect(cause instanceof RequestError ? cause.code : undefined).toBe(-32000);
});
