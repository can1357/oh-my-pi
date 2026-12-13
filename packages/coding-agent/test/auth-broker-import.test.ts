import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { runAuthBrokerCommand } from "@oh-my-pi/pi-coding-agent/cli/auth-broker-cli";
import { getAgentDbPath, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { captureStdout, saveEnv, startTestBroker } from "./helpers/t-coding-agen-41";

let agentDir = "";
let cliproxyDir = "";
let restoreEnv: () => void;

beforeEach(async () => {
	restoreEnv = saveEnv(["OMP_AGENT_DIR", "OMP_AUTH_BROKER_URL", "OMP_AUTH_BROKER_TOKEN"]);
	delete process.env.OMP_AUTH_BROKER_URL;
	delete process.env.OMP_AUTH_BROKER_TOKEN;
	agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-import-agent-"));
	cliproxyDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-import-cliproxy-"));
	setAgentDir(agentDir);
});

afterEach(async () => {
	await removeWithRetries(agentDir);
	await removeWithRetries(cliproxyDir);
	restoreEnv();
});

/** Writes a CLIProxyAPI credential JSON (a Claude login unless `body` overrides it). */
function writeCliProxyJson(name: string, body: Record<string, unknown>): Promise<number> {
	return Bun.write(
		path.join(cliproxyDir, name),
		JSON.stringify({
			type: "claude",
			access_token: "a",
			refresh_token: "b",
			expired: "2099-12-31T23:59:59Z",
			...body,
		}),
	);
}

/** Runs `auth-broker import` from the CLIProxyAPI dir; returns its stdout. */
const runImport = (flags: Record<string, unknown> = {}) =>
	captureStdout(() => runAuthBrokerCommand({ action: "import", flags: { source: cliproxyDir, ...flags } }));

async function localCredentials(provider?: string) {
	const store = await SqliteAuthCredentialStore.open(getAgentDbPath());
	try {
		return store.listAuthCredentials(provider).map(row => row.credential);
	} finally {
		store.close();
	}
}

describe("auth-broker import (CLIProxyAPI)", () => {
	test("imports a directory of CLIProxyAPI JSONs, maps types to omp providers, and skips disabled rows", async () => {
		await writeCliProxyJson("claude-sample.json", {
			access_token: "claude-access-1",
			refresh_token: "claude-refresh-1",
			email: "claude-user@example.com",
			id_token: "ignored",
			last_refresh: "2025-01-01T00:00:00Z",
		});
		await writeCliProxyJson("codex-sample.json", {
			type: "codex",
			access_token: "codex-access-1",
			email: "codex-user@example.com",
			account_id: "acct-codex-1",
			websockets: true,
		});
		await writeCliProxyJson("disabled.json", { email: "disabled@example.com", disabled: true });
		await runImport({ json: false });

		expect(await localCredentials("anthropic")).toEqual([
			expect.objectContaining({
				type: "oauth",
				access: "claude-access-1",
				refresh: "claude-refresh-1",
				email: "claude-user@example.com",
				expires: Date.parse("2099-12-31T23:59:59Z"),
			}),
		]);
		expect(await localCredentials("openai-codex")).toEqual([
			expect.objectContaining({ access: "codex-access-1", accountId: "acct-codex-1" }),
		]);
	});

	test("dry-run does not write any credentials", async () => {
		await writeCliProxyJson("claude.json", { email: "dryrun@example.com" });
		const output = await runImport({ dryRun: true, json: true });
		expect(await localCredentials()).toHaveLength(0);
		const parsed = JSON.parse(output.trim().split("\n").pop() ?? "{}");
		expect(parsed).toMatchObject({ dryRun: true, plan: [{ provider: "anthropic" }] });
		expect(parsed.plan).toHaveLength(1);
	});

	test.each([
		[
			"--provider forces a provider id for an unrecognized type",
			{ type: "some-future-type" },
			{ provider: "anthropic" },
		],
		["--include-disabled imports rows marked disabled", { disabled: true }, { includeDisabled: true }],
	])("%s", async (_label, body, flags) => {
		await writeCliProxyJson("row.json", { email: "row@example.com", ...body });
		await runImport(flags);
		expect(await localCredentials("anthropic")).toHaveLength(1);
	});
});

describe("auth-broker import (broker-routed)", () => {
	const routed = async () => {
		const broker = await startTestBroker(path.join(agentDir, "broker.db"), "broker-import-bearer");
		process.env.OMP_AUTH_BROKER_URL = broker.url;
		process.env.OMP_AUTH_BROKER_TOKEN = "broker-import-bearer";
		return broker;
	};

	test("uploads CLIProxyAPI JSONs to the broker when configured, not the local store", async () => {
		await using broker = await routed();
		await writeCliProxyJson("claude-foo@bar.json", {
			access_token: "broker-access",
			refresh_token: "broker-refresh-real",
			email: "foo@bar.com",
		});
		const output = await runImport();
		// The broker persisted the real refresh token; the local store was not touched.
		expect(broker.store.getOAuth("anthropic")).toMatchObject({
			access: "broker-access",
			refresh: "broker-refresh-real",
			email: "foo@bar.com",
		});
		expect(await localCredentials()).toHaveLength(0);
		expect(output).toContain("uploaded");
		expect(output).toContain(broker.url);
	});

	test("dry-run does not upload even when broker is configured", async () => {
		await using broker = await routed();
		await writeCliProxyJson("claude-dry.json", { email: "dry@example.com" });
		await runImport({ dryRun: true });
		expect(broker.store.listAuthCredentials()).toHaveLength(0);
	});
});
