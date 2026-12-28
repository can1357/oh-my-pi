import { afterEach, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as agyBinary from "@oh-my-pi/pi-ai/providers/antigravity-cli/binary";
import { AGY_OAUTH_CLIENT_ID } from "@oh-my-pi/pi-ai/providers/antigravity-cli/credentials";
import { loginAntigravityCli } from "@oh-my-pi/pi-ai/registry/oauth/antigravity-cli";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	vi.restoreAllMocks();
});

/**
 * Stands in for agy 1.5.16+: `--app-data-dir` is joined under `--gemini-dir`, and the grant
 * reaches a file only when file token storage is forced.
 */
const FAKE_AGY = `
import * as fs from "node:fs";
import * as path from "node:path";
const flag = name => {
	const at = process.argv.indexOf(name);
	return at < 0 ? undefined : process.argv[at + 1];
};
console.log("https://accounts.google.com/o/oauth2/auth?client_id=${AGY_OAUTH_CLIENT_ID}");
const code = (await Bun.stdin.text()).trim();
if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE) {
	const directory = path.join(flag("--gemini-dir"), flag("--app-data-dir") ?? "antigravity-cli");
	fs.mkdirSync(directory, { recursive: true });
	fs.writeFileSync(path.join(directory, "antigravity-oauth-token"), JSON.stringify({
		auth_method: "consumer",
		id_token_email: "user@example.com",
		token: { access_token: "access-" + code, refresh_token: "refresh", expiry: "2099-01-01T00:00:00Z" },
	}));
}
`;

it("returns the grant agy wrote to the isolated directory and removes that directory", async () => {
	await using dir = await TempDir.create("@omp-agy-login-");
	const script = dir.join("agy.mjs");
	await Bun.write(script, FAKE_AGY);
	const windows = process.platform === "win32";
	const launcher = dir.join(windows ? "agy.cmd" : "agy");
	const bun = process.execPath;
	await Bun.write(launcher, windows ? `@"${bun}" "${script}" %*\r\n` : `#!/bin/sh\nexec "${bun}" "${script}" "$@"\n`);
	await fs.chmod(launcher, 0o755);
	vi.spyOn(agyBinary, "resolveAgyBinary").mockResolvedValue(launcher);
	vi.spyOn(agyBinary, "agyGeminiDir").mockReturnValue(dir.join("gemini"));

	const credentials = await loginAntigravityCli({ onPrompt: async () => "code-1" });

	expect(credentials).toMatchObject({ access: "access-code-1", refresh: "refresh", email: "user@example.com" });
	expect(await fs.readdir(dir.join("gemini", "logins"))).toEqual([]);
});
