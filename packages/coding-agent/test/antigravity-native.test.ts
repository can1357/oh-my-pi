import * as fs from "node:fs/promises";
import * as path from "node:path";
import { expect, test } from "bun:test";
import { AuthStorage, type Context, Effort } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { parseAgyModelList } from "../src/antigravity/catalog";
import { agyEnv } from "../src/antigravity/cli";
import { preparePrompt } from "../src/antigravity/stream";
import { parseUsageGroups, usageCandidate, usageReport } from "../src/antigravity/usage";
import { ModelRegistry } from "../src/config/model-registry";
import { resetSettingsForTest, Settings } from "../src/config/settings";
import { loadCliExtensionProviders } from "../src/sdk";
import { authService } from "../src/thread/services/auth";
import type { MirrorProbe } from "./fixtures/model-registry-mirror-worker";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { startServiceWorker } from "./helpers/service-worker";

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
const text = input.includes("session_owner") ? process.cwd().split(/[\\\\/]/).at(-1) + (input.includes(":replaced") ? ":replaced" : "") : "CLI_OK:" + sawSystem;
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
	expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toEqual({
		roots: ["parent-root", "child-root", "parent-root", "child-root", "parent-root:replaced"],
		forbidden: expect.stringContaining("No linked Antigravity account"),
		explicitlyPinned: expect.stringContaining("No linked Antigravity account"),
		parentPinned: true,
		sidePinned: false,
		sideResponse: expect.stringContaining(`:chat:allowed-side:${accountId}:`),
	});
});

test("a worker sees the owner's explicit Antigravity pin without applying it to another session", async () => {
	await using tmp = await TempDir.create("antigravity-worker-");
	const auth = await AuthStorage.create(":memory:");
	const registry = new ModelRegistry(auth, tmp.join("models.yml"), { cacheDbPath: tmp.join("models.db") });
	const worker = await startServiceWorker<MirrorProbe>(
		new URL("./fixtures/model-registry-mirror-worker.ts", import.meta.url),
		[authService],
	);
	try {
		const provider = "antigravity";
		await auth.credentials.set(provider, {
			type: "oauth",
			access: "fixture",
			refresh: "fixture",
			accountId: "probe",
			expires: Date.now() + 60_000,
		});
		const credentialId = auth.credentials.list(provider)[0]!.id;
		auth.sessions.pin(provider, "owner", credentialId);
		expect(await worker.probe.sticky(registry, provider, "owner")).toMatchObject({ credentialId, explicit: true });
		expect(await worker.probe.sticky(registry, provider, "other")).toBeUndefined();
	} finally {
		await worker.stop();
		auth.close();
	}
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
		JSON.stringify([
			{ id: "000000000000000000000000", email: "restricted@example.com" },
			{ id, email: "probe@example.com" },
		]),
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
		plain: {
			decisions: 0,
			preexisting: false,
			executions: 0,
			contents: null,
			response: '```tool_code\ndefault_api.write(path="written.txt", content="HOST_WRITE")\n```',
		},
		noOwner: expect.stringContaining("working directory"),
		readonly: [expect.objectContaining({ type: "text", text: "READ_ONLY" })],
		recovered: [expect.objectContaining({ type: "text", text: "RECOVERED" })],
		attempts: ["resume", "replay"],
		unexpected: expect.stringContaining("unexpected native tool"),
		pinned: expect.stringContaining("requested model"),
		pinnedImage: expect.stringContaining("image driver"),
		unsupportedDispatch: false,
		imageSize: "1x1",
		tokens: 5,
		conflict: expect.stringContaining("already running"),
		independent: "two",
	});
});

test("preserves pending tool outcomes, steering and host controls in order on every transport", async () => {
	const messages: Context["messages"] = [
		{ role: "user", content: "first request", timestamp: 0 },
		createAssistantMessage("previous response"),
		{
			role: "toolResult",
			toolName: "read",
			toolCallId: "r1",
			isError: false,
			content: [{ type: "text", text: "file data" }],
			timestamp: 1,
		},
		{
			role: "toolResult",
			toolName: "edit",
			toolCallId: "e2",
			isError: true,
			content: [{ type: "text", text: "denied by user" }],
			timestamp: 2,
		},
		{ role: "user", content: "change direction", steering: true, timestamp: 3 },
		{ role: "developer", synthetic: true, content: "<system-reminder>pending todo</system-reminder>", timestamp: 4 },
		{
			role: "user",
			synthetic: true,
			attribution: "agent",
			content: "<system-reminder>yield now</system-reminder>",
			timestamp: 5,
		},
	];
	for (const resume of [true, false]) {
		const { content } = await preparePrompt({ messages }, resume);
		expect(content.includes("previous response")).toBe(!resume);
		expect(content).toMatch(
			/read.*r1.*file data.*edit.*denied by user.*change direction.*Developer.*pending todo.*yield now/s,
		);
		expect(content.match(/file data/g)).toHaveLength(1);
	}
	for (const reminder of messages.slice(-2)) {
		const { content } = await preparePrompt({ messages: [reminder] }, true);
		expect(content).toContain(String(reminder.content));
	}
});

test("failed tool results retain their IDs without claiming the tool never ran", async () => {
	const { content } = await preparePrompt(
		{
			messages: [
				{
					role: "toolResult",
					toolName: "write",
					toolCallId: "partial-1",
					timestamp: 0,
					isError: true,
					content: [{ type: "text", text: "first write completed; second failed" }],
				},
			],
		},
		true,
	);
	expect(content).toMatch(/Tool error.*write.*partial-1.*first write completed/);
	expect(content).not.toContain("was not run");
});

test("video replay uses previews for unavailable sources and distinguishes old from pending media", async () => {
	await using tmp = await TempDir.create("antigravity-preview-");
	const video = { type: "video" as const, videoId: "v", mimeType: "video/mp4", sourcePath: tmp.join("gone.mp4") };
	const preview = { type: "image" as const, mimeType: "image/png", data: btoa("contact sheet") };
	const missing = { role: "user" as const, content: [video], timestamp: 0 };
	const unsupported = tmp.join("clip.mkv");
	await Bun.write(unsupported, "not a preview");
	for (const source of [
		video,
		{ ...video, sourcePath: "local://clip" },
		{ ...video, sourcePath: unsupported, mimeType: "video/x-matroska" },
	]) {
		const input = await preparePrompt({ messages: [{ ...missing, content: [{ ...source, preview }] }] }, true);
		try {
			const [file] = await fs.readdir(input.attachmentDir!);
			expect(input.content).toContain("Video preview only");
			expect(await Bun.file(path.join(input.attachmentDir!, file)).text()).toBe("contact sheet");
		} finally {
			await input.dispose();
		}
		await expect(fs.stat(input.attachmentDir!)).rejects.toMatchObject({ code: "ENOENT" });
	}
	const history = await preparePrompt(
		{ messages: [missing, createAssistantMessage("seen"), { ...missing, content: "continue" }] },
		false,
	);
	try {
		expect(history.content).toMatch(/Previous video unavailable.*seen.*continue/s);
	} finally {
		await history.dispose();
	}
	await expect(preparePrompt({ messages: [missing] }, false)).rejects.toThrow(/local video/);
});

test("stages historical media only for full replay and keeps current attachments distinct", async () => {
	await using tmp = await TempDir.create("antigravity-replay-");
	const video = tmp.join("clip.mp4");
	await Bun.write(video, "clip");
	const context: Context = {
		messages: [
			{
				role: "user",
				timestamp: 0,
				content: [
					{ type: "image", mimeType: "image/png", data: btoa("before") },
					{ type: "audio", mimeType: "audio/wav", data: btoa("sound") },
					{
						type: "video",
						mimeType: "video/mp4",
						videoId: "video",
						sourcePath: video,
						preview: { type: "image", mimeType: "image/png", data: btoa("preview only") },
					},
				],
			},
			createAssistantMessage("describe the next one"),
			{ role: "user", timestamp: 2, content: [{ type: "image", mimeType: "image/png", data: btoa("after") }] },
		],
	};
	for (const resume of [true, false]) {
		const input = await preparePrompt(context, resume);
		try {
			const dir = input.attachmentDir!;
			const files = (await fs.readdir(dir)).sort((a, b) => input.content.indexOf(a) - input.content.indexOf(b));
			const data = await Promise.all(files.map(file => Bun.file(path.join(dir, file)).text()));
			expect(data).toEqual(resume ? ["after"] : ["before", "sound", "clip", "after"]);
			for (const file of files) expect(input.content).toContain(path.join(dir, file));
		} finally {
			await input.dispose();
		}
	}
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

test("keeps the longest concurrent cooldown across migration and briefly caches failed usage probes", async () => {
	await using tmp = await TempDir.create("antigravity-state-");
	const fixture = path.join(import.meta.dir, "fixtures");
	const child = Bun.spawn(["bun", path.join(fixture, "antigravity-state-probe.ts")], {
		cwd: tmp.path(),
		env: { ...process.env, HOME: tmp.path(), AGY_BIN: path.join(fixture, "antigravity-print.ts") },
		stdout: "pipe",
		stderr: "pipe",
		timeout: 4500,
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		Bun.readableStreamToText(child.stdout),
		Bun.readableStreamToText(child.stderr),
	]);
	if (code !== 0) throw new Error(`Antigravity state probe exited with ${code}: ${stderr}`);
	expect(JSON.parse(stdout)).toEqual({
		longestKept: true,
		otherFamilyReady: true,
		ranked: ["available", "unavailable", "exhausted"],
		cached: ["available", "unavailable", "exhausted"],
		refreshed: 0.75,
	});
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
