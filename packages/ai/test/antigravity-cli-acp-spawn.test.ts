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

	it("spawnAgyAcp passes AGY_CLI_DISABLE_AUTO_UPDATE=true without detaching console", () => {
		const spawnSpy = vi.spyOn(Bun, "spawn").mockImplementation(() => {
			throw new Error("captured-spawn");
		});

		expect(() =>
			spawnAgyAcp({
				binary: "/fake/agy",
				agent: "omp",
				geminiDir: "/tmp/gemini",
				cwd: "/tmp",
				onUpdate: () => {},
			}),
		).toThrow("captured-spawn");

		const opts = spawnSpy.mock.calls[0]?.[1];
		expect(opts?.windowsHide).toBeUndefined();
		expect(opts?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
	});

	it("loginAntigravityCli passes AGY_CLI_DISABLE_AUTO_UPDATE=true and windowsHide=true", async () => {
		const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "agy-login-spawn-test-"));
		try {
			vi.spyOn(agyBinary, "resolveAgyBinary").mockResolvedValue("/fake/agy");
			vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(tempRoot);
			const spawnSpy = vi.spyOn(Bun, "spawn").mockImplementation(() => {
				throw new Error("captured-login-spawn");
			});

			await expect(
				loginAntigravityCli({
					onAuth: () => {},
					onPrompt: async () => "",
				}),
			).rejects.toThrow("Antigravity CLI sign-in failed");

			const opts = spawnSpy.mock.calls[0]?.[1];
			expect(opts?.windowsHide).toBe(true);
			expect(opts?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe("true");
		} finally {
			await fs.rm(tempRoot, { recursive: true, force: true });
		}
	});
});
