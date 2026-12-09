import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { spawnAgyAcp } from "../src/providers/antigravity-cli/acp";
import * as agyBinary from "../src/providers/antigravity-cli/binary";
import { loginAntigravityCli } from "../src/registry/oauth/antigravity-cli";

describe("antigravity-cli subprocess spawn options", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("spawnAgyAcp sets AGY_CLI_DISABLE_AUTO_UPDATE=true and windowsHide=true", () => {
		let capturedOpts: Record<string, unknown> | undefined;
		vi.spyOn(Bun, "spawn").mockImplementation(((_cmd: unknown, opts?: Record<string, unknown>) => {
			capturedOpts = opts;
			throw new Error("captured-spawn");
		}) as unknown as typeof Bun.spawn);

		expect(() =>
			spawnAgyAcp({
				binary: "/fake/agy",
				agent: "omp",
				geminiDir: "/tmp/gemini",
				cwd: "/tmp",
				onUpdate: () => {},
			}),
		).toThrow("captured-spawn");

		expect(capturedOpts).toBeDefined();
		expect(capturedOpts?.windowsHide).toBe(true);
		const env = capturedOpts?.env as Record<string, string> | undefined;
		expect(env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
		expect(env?.SSH_TTY).toBe("omp-agy-file-auth");
	});

	it("loginAntigravityCli sets AGY_CLI_DISABLE_AUTO_UPDATE=true and windowsHide=true", async () => {
		const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-login-spawn-test-"));
		try {
			let capturedOpts: Record<string, unknown> | undefined;
			vi.spyOn(agyBinary, "resolveAgyBinary").mockResolvedValue("/fake/agy");
			vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(tempRoot);
			vi.spyOn(Bun, "spawn").mockImplementation(((_cmd: unknown, opts?: Record<string, unknown>) => {
				capturedOpts = opts;
				throw new Error("captured-login-spawn");
			}) as unknown as typeof Bun.spawn);

			await expect(
				loginAntigravityCli({
					onAuth: () => {},
					onPrompt: async () => "",
				}),
			).rejects.toThrow("Antigravity CLI sign-in failed");

			expect(capturedOpts).toBeDefined();
			expect(capturedOpts?.windowsHide).toBe(true);
			const env = capturedOpts?.env as Record<string, string> | undefined;
			expect(env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
			expect(env?.SSH_TTY).toBe("omp-agy-file-auth");
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});
});
