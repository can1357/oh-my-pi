import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { runUsageCommand } from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import { type CapturedOutput, captureOutput, useUsageEnv } from "./helpers/tcodingagen35-usage";

let db: Database;
let out: CapturedOutput;

beforeEach(async () => {
	db = new Database(":memory:");
	const authStorage = new AuthStorage(new SqliteAuthCredentialStore(db));
	await authStorage.credentials.reload();
	await authStorage.credentials.set("groq", { type: "api_key", key: "gsk-test" });
	useUsageEnv(authStorage);
	out = captureOutput();
});

afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = 0;
});

test.each([
	["omp usage --provider", undefined, "claude"],
	["omp usage invalidate", "invalidate" as const, "nosuch"],
])("%s with no stored credentials names the providers that have them", async (_name, action, provider) => {
	await runUsageCommand({ action, provider, noExtensions: true });
	const message = Bun.stripANSI(out.stderr);
	expect(message).toContain(`"${provider}"`);
	expect(message).toContain("groq");
	expect(message).not.toContain("usage endpoint");
	if (action) expect(out.stdout).toBe("");
	expect(process.exitCode).toBe(1);
});

test.each([
	["a provider with stored credentials", "groq"],
	// A usage provider can report through env or runtime keys with nothing stored.
	["a provider with a usage endpoint but no stored credential", "anthropic"],
	// Another process stored this credential after the snapshot was loaded.
	["a credential missing from a stale snapshot", "xai"],
])("omp usage invalidate accepts %s", async (_name, provider) => {
	const writer = new AuthStorage(new SqliteAuthCredentialStore(db));
	await writer.credentials.reload();
	await writer.credentials.set("xai", { type: "api_key", key: "xai-test" });

	await runUsageCommand({ action: "invalidate", provider, noExtensions: true });
	expect(out.stderr).toBe("");
	expect(out.stdout).toBe(`Invalidated cached usage reports for provider "${provider}".\n`);
	expect(process.exitCode).toBe(0);
});
