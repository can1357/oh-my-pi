import { Database } from "bun:sqlite";
import { vi } from "bun:test";
import { AuthStorage, type AuthStorageOptions, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { runUsageCommand, type UsageCommandArgs } from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sdkModule from "@oh-my-pi/pi-coding-agent/sdk";

/** Captured process output; fields grow as the spied streams are written. */
export interface CapturedOutput {
	stdout: string;
	stderr: string;
}

/** Silences stdout/stderr and collects what the command writes. */
export function captureOutput(): CapturedOutput {
	const out: CapturedOutput = { stdout: "", stderr: "" };
	vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
		out.stdout += String(chunk);
		return true;
	});
	vi.spyOn(process.stderr, "write").mockImplementation(chunk => {
		out.stderr += String(chunk);
		return true;
	});
	return out;
}

/**
 * Routes `omp usage` to the given auth storage and settings instead of the user's. The user's own
 * `models.yml` may ride an auth gateway, so gateways are stubbed out unless `gateways` is set.
 */
export function useUsageEnv(
	authStorage: AuthStorage,
	settings: Settings = Settings.isolated(),
	{ gateways = false }: { gateways?: boolean } = {},
): void {
	if (!gateways) vi.spyOn(ModelRegistry.prototype, "getAuthGatewayEndpoints").mockResolvedValue([]);
	vi.spyOn(Settings, "loadReadOnly").mockResolvedValue(settings);
	vi.spyOn(sdkModule, "discoverAuthStorage").mockResolvedValue(authStorage);
}

/** Runs `omp usage` with `json: true` and parses its stdout. */
export async function runUsageJson<T>(options: UsageCommandArgs): Promise<T> {
	const out = captureOutput();
	await runUsageCommand({ ...options, json: true });
	return JSON.parse(out.stdout) as T;
}

export function memoryAuthStorage(options?: AuthStorageOptions): AuthStorage {
	return new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), options);
}

/** A `fetch` stand-in answering every request through `handler`. */
export function fakeFetch(handler: (input: string | URL | Request, init?: RequestInit) => Promise<Response>) {
	return Object.assign(handler, { preconnect: fetch.preconnect });
}

/** An unexpired OAuth credential whose refresh token is derived from `access`. */
export function oauthCredential(access: string, identity: Partial<OAuthCredential> = {}): OAuthCredential {
	return { type: "oauth", access, refresh: `refresh-${access}`, expires: Date.now() + 3_600_000, ...identity };
}
