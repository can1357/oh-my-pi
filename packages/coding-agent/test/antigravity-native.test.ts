import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { AuthStorage, Effort } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { parseAgyModelList } from "../src/antigravity/catalog";
import { agyEnv } from "../src/antigravity/cli";
import { parseUsageGroups, usageCandidate, usageReport } from "../src/antigravity/usage";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { loadCliExtensionProviders } from "../src/sdk";

test("the bundled Antigravity extension registers its native provider for CLI resolution", async () => {
	await using tmp = await TempDir.create("antigravity-provider-");
	const authStorage = await AuthStorage.create(":memory:");
	const settings = await Settings.init({
		inMemory: true,
		cwd: tmp.path(),
		overrides: { extensions: [], disabledExtensions: [] },
	});
	const modelRegistry = new ModelRegistry(authStorage);
	try {
		await loadCliExtensionProviders(modelRegistry, settings, tmp.path(), {
			disableExtensionDiscovery: true,
			discoverModels: false,
		});
		const models = modelRegistry.getAll("all").filter(model => model.provider === "antigravity");
		expect(models.some(model => model.id === "gemini-nano-banana-3")).toBe(true);
		expect(modelRegistry.getDiscoveryProviderId("antigravity")).toBe("antigravity");
		expect(modelRegistry.getAvailable().filter(model => model.provider === "antigravity")).toEqual([]);
	} finally {
		authStorage.close();
		resetSettingsForTest();
	}
});

test("uses the explicit CLI cwd and binds each SDK request to its own root or child", async () => {
	await using tmp = await TempDir.create("antigravity-cli-probe-");
	const accountId = "abcdefabcdefabcdefabcdef";
	const home = tmp.join("home");
	const accountHome = path.join(home, ".gemini", "antigravity-accounts", accountId);
	await fs.mkdir(accountHome, { recursive: true });
	await Bun.write(
		path.join(home, ".gemini", "antigravity-accounts", "accounts.json"),
		`${JSON.stringify([{ id: accountId, email: "probe@example.com", home: accountHome }])}\n`,
	);
	const fakeAgy = tmp.join("fake-agy.ts");
	await Bun.write(
		fakeAgy,
		`#!/usr/bin/env bun
const args = Bun.argv.slice(2);
if (args[0] === "models") {
  process.stdout.write("gemini-4-carbon-low\\tGemini Carbon (Low)\\ngemini-4-carbon-medium\\tGemini Carbon (Medium)\\ngemini-4-carbon-high\\tGemini Carbon (High)\\n");
  process.exit(0);
}
if (args[0] === "usage") {
  process.stdout.write(JSON.stringify({ status: "SUCCESS", command: { name: "usage", data: { groups: [] } } }));
  process.exit(0);
}
const input = await Bun.stdin.text();
const sawSystem = input.includes("System prompt");
const text = input.includes("session_owner") ? process.cwd().split(/[\\\\/]/).at(-1) : "CLI_OK:" + sawSystem;
process.stdout.write(JSON.stringify({ event: "init", conversation_id: "11111111-1111-4111-8111-111111111111" }) + "\\n");
process.stdout.write(JSON.stringify({ event: "step_update", step_update: { step_type: "agent_response", state: "DONE", text_delta: text } }) + "\\n");
process.stdout.write(JSON.stringify({ event: "result", result: { status: "SUCCESS", conversation_id: "11111111-1111-4111-8111-111111111111", response: text, stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }) + "\\n");
`,
	);
	await fs.chmod(fakeAgy, 0o755);
	const probe = path.join(import.meta.dir, "fixtures", "antigravity-cli-probe.ts");
	const child = Bun.spawn(["bun", probe], {
		cwd: path.join(import.meta.dir, ".."),
		env: { ...process.env, HOME: home, AGY_BIN: fakeAgy },
		stdout: "pipe",
		stderr: "pipe",
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		Bun.readableStreamToText(child.stdout as ReadableStream<Uint8Array>),
		Bun.readableStreamToText(child.stderr as ReadableStream<Uint8Array>),
	]);
	if (code !== 0) throw new Error(`Antigravity CLI probe exited with ${code}: ${stderr}`);
	expect(stdout).toContain("TEXT:CLI_OK:true");
	expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual([
		"parent-root",
		"child-root",
		"parent-root",
		expect.stringContaining("session mismatch"),
	]);
});

test("isolates agy subprocess credentials with file-only auth", () => {
	expect(agyEnv("/tmp/antigravity-probe")).toMatchObject({
		HOME: "/tmp/antigravity-probe",
		SSH_TTY: "omp-agy-file-auth",
	});
});

test("only the host executes approved writes; simultaneous sessions and images stay isolated", async () => {
	await using tmp = await TempDir.create("antigravity-write-gate-");
	const id = "abcdefabcdefabcdefabcdef";
	const home = tmp.join("home");
	await Bun.write(
		path.join(home, ".gemini", "antigravity-accounts", "accounts.json"),
		JSON.stringify([{ id, email: "probe@example.com" }]),
	);
	const fixture = path.join(import.meta.dir, "fixtures");
	const child = Bun.spawn(["bun", path.join(fixture, "antigravity-write-gate-probe.ts")], {
		cwd: tmp.path(),
		env: { ...process.env, HOME: home, AGY_BIN: path.join(fixture, "antigravity-print.ts") },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 4500,
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		Bun.readableStreamToText(child.stdout),
		Bun.readableStreamToText(child.stderr),
	]);
	if (code !== 0) throw new Error(`Antigravity probe exited with ${code}: ${stderr}`);
	expect(JSON.parse(stdout)).toEqual({
		denied: { decisions: 1, preexisting: false, executions: 0, contents: null, response: "denied:denied:resumed" },
		approved: {
			decisions: 1,
			preexisting: false,
			executions: 1,
			contents: "HOST_WRITE",
			response: "granted:written:resumed",
		},
		noOwner: expect.stringContaining("working directory"),
		readonly: [expect.objectContaining({ type: "text", text: "READ_ONLY" })],
		unexpected: expect.stringContaining("unexpected native tool"),
		imageSize: "1x1",
		tokens: 5,
		conflict: expect.stringContaining("already running"),
		independent: "two",
	});
});

test("parses the live agy roster into effort-capable model families and drops images", () => {
	const roster = [
		"gemini-4-neon-high  Gemini Neon (high)",
		"gemini-4-neon-medium\tGemini Neon (medium)",
		"gemini-4-carbon-low\tGemini Carbon (Low)",
		"gemini-4-carbon-high\tGemini Carbon (High)",
		"gpt-oss-120b-medium\tGPT-OSS 120B (Medium)",
		"gemini-nano-banana-3\tNano Banana 3",
		"",
	].join("\n");
	const models = parseAgyModelList(roster);
	expect(models.map(model => model.id)).toEqual(["gemini-4-neon", "gemini-4-carbon", "gpt-oss-120b-medium"]);
	const neon = models[0];
	expect(neon?.name).toBe("Gemini Neon");
	expect(neon?.reasoning).toBe(true);
	expect(neon?.thinking?.defaultLevel).toBe(Effort.High);
	expect(neon?.thinking?.efforts).toEqual([Effort.Medium, Effort.High]);
	expect(models[1]?.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
	const fixed = models[2];
	expect(fixed?.reasoning).toBe(false);
	expect(fixed?.thinking).toBeUndefined();
	expect(fixed?.contextWindow).toBe(131072);
	expect(() => parseAgyModelList("no parseable rows")).toThrow(/parse the agy model list/);
});

test("normalizes agy usage groups into account-scoped limits and ranks by usable reset", () => {
	const payload = {
		status: "SUCCESS",
		command: {
			name: "usage",
			data: {
				groups: [
					{
						name: "Gemini models",
						buckets: [
							{ id: "gemini-5h", window: "5h", remaining_fraction: 0.25, reset_time: "2026-12-20T12:00:00Z" },
							{ id: "gemini-week", window: "weekly", remaining_fraction: 1, reset_time: "2026-12-25T00:00:00Z" },
						],
					},
					{
						name: "Claude and GPT models",
						buckets: [
							{ id: "third-party-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-20T11:30:00Z" },
						],
					},
				],
			},
		},
	};
	const text = JSON.stringify(payload);
	const groups = parseUsageGroups(text);
	expect(groups).not.toBeNull();
	const report = usageReport(text, "pilot@example.com", "account-1");
	expect(report?.metadata).toEqual({ email: "pilot@example.com", accountId: "account-1" });
	expect(report?.limits.map(limit => [limit.label, limit.window?.id, limit.status])).toEqual([
		["Gemini", "5h", "ok"],
		["Gemini", "7d", "ok"],
		["Claude/GPT", "5h", "exhausted"],
	]);
	expect(report?.limits[1]?.window?.durationMs).toBe(7 * 86_400_000);
	expect(report?.limits[0]?.scope).toMatchObject({ provider: "antigravity", accountId: "account-1", tier: "Gemini" });

	const gemini = usageCandidate(groups!, "gemini-4-carbon");
	expect(gemini.available).toBe(true);
	expect(gemini.expiresAt).toBe(Date.parse("2026-12-20T12:00:00Z"));
	const claude = usageCandidate(groups!, "claude-opus-5-5");
	expect(claude.available).toBe(false);
	expect(claude.expiresAt).toBe(Date.parse("2026-12-20T11:30:00Z"));
	const claudeOnly = groups!.filter(group => /claude/i.test(group.name));
	const geminiWithoutGroup = usageCandidate(claudeOnly, "gemini-4-carbon");
	expect(geminiWithoutGroup.available).toBe(true);
	expect(geminiWithoutGroup.expiresAt).toBeUndefined();
	expect(parseUsageGroups(JSON.stringify({ ...payload, status: "ERROR" }))).toBeNull();
});
