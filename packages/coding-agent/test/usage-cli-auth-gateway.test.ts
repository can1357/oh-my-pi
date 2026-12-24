/**
 * `omp usage` on a machine whose providers ride an auth gateway
 * (`transport: pi-native`) merges the gateway's `/v1/usage` reports.
 */
import { afterEach, beforeEach, expect, test, vi } from "bun:test";
import * as utils from "@oh-my-pi/pi-utils";
import { TempDir } from "@oh-my-pi/pi-utils";
import { captureOutput, memoryAuthStorage, runUsageJson, useUsageEnv } from "./helpers/tcodingagen35-usage";
import { runUsageCommand } from "@oh-my-pi/pi-coding-agent/cli/usage-cli";

const CLIENT_TOKEN = "client-token";

let tmp: TempDir;
let server: Bun.Server<undefined> | undefined;
let usageHits = 0;
let previousAgentDir: string;
let previousAgentDirEnv: string | undefined;

beforeEach(async () => {
	tmp = await TempDir.create("usage-gateway-");
	usageHits = 0;
	previousAgentDir = utils.getAgentDir();
	previousAgentDirEnv = process.env.PI_CODING_AGENT_DIR;
	utils.setAgentDir(tmp.path());
	const authStorage = memoryAuthStorage();
	await authStorage.credentials.reload();
	useUsageEnv(authStorage, undefined, { gateways: true });
	server = Bun.serve({
		port: 0,
		fetch(req) {
			const url = new URL(req.url);
			if (req.method !== "GET" || url.pathname !== "/v1/usage") return new Response("not found", { status: 404 });
			usageHits++;
			if (req.headers.get("Authorization") !== `Bearer ${CLIENT_TOKEN}`) {
				return Response.json(
					{ error: 'client token cannot read usage; set "usage": true on its entry' },
					{ status: 403 },
				);
			}
			return Response.json({
				generatedAt: Date.now(),
				reports: [
					{
						provider: "anthropic",
						fetchedAt: Date.now(),
						limits: [
							{
								id: "anthropic:5h",
								label: "Claude 5 Hour",
								scope: { provider: "anthropic", windowId: "5h" },
								window: { id: "5h", label: "5 Hour", durationMs: 5 * 3_600_000 },
								amount: { used: 40, limit: 100, unit: "percent", usedFraction: 0.4 },
							},
						],
						metadata: { email: "me@example.com" },
					},
				],
			});
		},
	});
});

afterEach(async () => {
	await server?.stop(true);
	server = undefined;
	vi.restoreAllMocks();
	utils.setAgentDir(previousAgentDir);
	if (previousAgentDirEnv === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDirEnv;
	await tmp.remove();
});

async function writeModels(apiKey: string): Promise<void> {
	const provider = { baseUrl: server!.url.href, apiKey, transport: "pi-native" };
	await Bun.write(
		tmp.join("models.yml"),
		Bun.YAML.stringify({ providers: { anthropic: provider, "openai-codex": provider } }),
	);
}

interface UsageOutput {
	reports: Array<{ provider: string; metadata?: { email?: string } }>;
}

test("omp usage lists the accounts of a gateway its pi-native providers ride, fetched once per gateway", async () => {
	await writeModels(CLIENT_TOKEN);
	const output = await runUsageJson<UsageOutput>({ noExtensions: true });
	expect(output.reports[0]?.provider).toBe("anthropic");
	expect(output.reports[0]?.metadata?.email).toBe("me@example.com");
	expect(usageHits).toBe(1);
});

test("omp usage warns, rather than fails, when the gateway refuses the client token", async () => {
	await writeModels("wrong-token");
	const out = captureOutput();
	await runUsageCommand({ noExtensions: true, json: true });
	expect((JSON.parse(out.stdout) as UsageOutput).reports).toEqual([]);
	expect(out.stderr).toContain("usage unavailable");
	expect(out.stderr).toContain('"usage": true');
});

const REMOTE_PROVIDERS = ["anthropic", "openai-codex", "github-copilot"];

/** Replaces the stub with one that answers every bearer with all of {@link REMOTE_PROVIDERS}. */
async function serveEveryProvider(): Promise<void> {
	await server!.stop(true);
	server = Bun.serve({
		port: 0,
		fetch: () =>
			Response.json({
				generatedAt: Date.now(),
				reports: REMOTE_PROVIDERS.map(provider => ({
					provider,
					fetchedAt: Date.now(),
					limits: [],
					resetCredits: { availableCount: 1 },
				})),
			}),
	});
}

test("keeps only the providers routed through the gateway, without its saved resets", async () => {
	await serveEveryProvider();
	await Bun.write(
		tmp.join("models.yml"),
		Bun.YAML.stringify({
			providers: { anthropic: { baseUrl: server!.url.href, apiKey: CLIENT_TOKEN, transport: "pi-native" } },
		}),
	);
	const { reports } = await runUsageJson<UsageOutput>({ noExtensions: true });
	expect(reports.map(report => report.provider)).toEqual(["anthropic"]);
	expect(reports[0]).not.toHaveProperty("resetCredits");
});

test("lists each account once when providers reach one gateway with different bearers", async () => {
	await serveEveryProvider();
	const provider = (apiKey: string) => ({ baseUrl: server!.url.href, apiKey, transport: "pi-native" });
	await Bun.write(
		tmp.join("models.yml"),
		Bun.YAML.stringify({ providers: { anthropic: provider("one"), "openai-codex": provider("two") } }),
	);
	const { reports } = await runUsageJson<UsageOutput>({ noExtensions: true });
	expect(reports.map(report => report.provider).sort()).toEqual(["anthropic", "openai-codex"]);
});
