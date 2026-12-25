import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { ApiKeyResolveContext } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { generateAntigravityCliImage } from "@oh-my-pi/pi-ai/images";
import * as agyAcp from "@oh-my-pi/pi-ai/providers/antigravity-cli/acp";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import { TempDir } from "@oh-my-pi/pi-utils";
import { RequestError } from "@oh-my-pi/pi-utils/acp";
import { testModel } from "./helpers/uai2";

afterEach(() => {
	vi.restoreAllMocks();
});

const SESSION = "00000000-0000-4000-8000-000000000001";
const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]);

it("refreshes a rejected Antigravity CLI sign-in during image generation", async () => {
	await using dir = await TempDir.create("@omp-agy-image-");
	vi.spyOn(agyBinary, "resolveAgyBinary").mockResolvedValue("agy");
	vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(dir.path());
	const spawn = vi.spyOn(agyAcp, "spawnAgyAcp").mockImplementation(({ geminiDir }) => {
		const rejected = spawn.mock.calls.length === 1;
		const connection = {
			initialize: async () => ({ protocolVersion: 1 }),
			newSession: async () => {
				if (rejected) throw RequestError.internalError(undefined, "Authentication required");
				return { sessionId: SESSION };
			},
			prompt: async () => {
				await Bun.write(path.join(geminiDir, "antigravity-cli", "brain", SESSION, "image.gif"), GIF);
				return { stopReason: "end_turn" };
			},
		} as unknown as agyAcp.AgyAcpProcess["connection"];
		return { connection, exited: Promise.resolve(0), close: () => {} };
	});

	const errors: unknown[] = [];
	const result = await generateAntigravityCliImage(
		testModel("antigravity-acp", "antigravity-cli", "gemini-3.8-flash"),
		{ prompt: "a dot" },
		{
			apiKey: ({ error }: ApiKeyResolveContext) => {
				errors.push(error);
				return JSON.stringify({
					token: error === undefined ? "test-token-expired" : "test-token-refreshed",
					refreshToken: "test-refresh",
					expiresAt: Date.now() + 3_600_000,
					email: "user@example.com",
				});
			},
		},
	);

	expect(result.images).toEqual([{ data: GIF.toBase64(), mimeType: "image/gif" }]);
	expect(errors).toHaveLength(2);
	expect(AIError.status(errors[1])).toBe(401);
});
