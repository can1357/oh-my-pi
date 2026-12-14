import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createReportBundle } from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { exportSessionToHtml, type SessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { buildShareSnapshot, redactSessionDataForShare } from "@oh-my-pi/pi-coding-agent/export/share";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { buildBranchSecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/session-secrets";
import { cfgSecretsEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import { UserSecretStore } from "@oh-my-pi/pi-coding-agent/secrets/store";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import * as customShareLoader from "@oh-my-pi/pi-coding-agent/export/custom-share";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TempDir, getConfigRootDir, getLogsDir, localDay, setAgentDir } from "@oh-my-pi/pi-utils";

const KEY = "Q".repeat(43);
const SECRET = "sk_live_export_secret_123456";
const REGEX_SECRET = "tok_share_xyz123";

function makeObfuscator(): SecretObfuscator {
	return new SecretObfuscator(
		[
			{ type: "plain", content: SECRET, friendlyName: "api-key" },
			{ type: "regex", content: "tok_share_[a-z0-9]+" },
		],
		KEY,
	);
}

function decodeHtmlPayload(html: string): SessionData {
	const match = html.match(/id="session-data"[^>]*>([^<]+)</);
	if (!match?.[1]) throw new Error("Missing embedded session-data payload in HTML export");
	return JSON.parse(Buffer.from(match[1].trim(), "base64").toString("utf8")) as SessionData;
}

const ENV_NAMES = ["PI_CODING_AGENT_DIR", "XDG_STATE_HOME", "HOME", "USERPROFILE", "TMPDIR", "TMP", "TEMP"] as const;
const ORIGINAL_ENV = ENV_NAMES.map(name => process.env[name]);
const FALLBACK_AGENT_DIR = path.join(getConfigRootDir(), "agent");

describe("secrets share, HTML export, and debug report bundle", () => {
	const temps: TempDir[] = [];

	afterEach(async () => {
		vi.restoreAllMocks();
		const agentDirChanged = process.env.PI_CODING_AGENT_DIR !== ORIGINAL_ENV[0];
		ENV_NAMES.forEach((name, i) => {
			const val = ORIGINAL_ENV[i];
			if (val === undefined) delete process.env[name];
			else process.env[name] = val;
		});
		if (agentDirChanged) {
			setAgentDir(ORIGINAL_ENV[0] ?? FALLBACK_AGENT_DIR);
			if (!ORIGINAL_ENV[0]) delete process.env.PI_CODING_AGENT_DIR;
		}
		for (const temp of temps.splice(0)) await temp.remove();
	});

	it("redactSessionDataForShare redacts model_usage errorMessage, completion, and judgment.answers", () => {
		const obfuscator = makeObfuscator();
		const usageEntry = {
			id: "mu-1",
			parentId: null,
			timestamp: "2026-12-04T00:00:00.000Z",
			type: "model_usage",
			purpose: "title",
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-haiku",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "error",
			errorMessage: `failed for ${SECRET}`,
			completion: {
				prompt: `summarize ${REGEX_SECRET}`,
				reply: `Title: ${REGEX_SECRET}`,
			},
			judgment: {
				state: "abc123",
				answers: {
					[`question_${SECRET}`]: [`choice_${REGEX_SECRET}`, 0.91],
					numeric_flag: 0.75,
				},
			},
		} as SessionEntry;
		const data: SessionData = {
			header: { type: "session", version: 3, id: "s1", timestamp: "2026-12-04T00:00:00.000Z", cwd: "/tmp" },
			entries: [usageEntry],
			leafId: "mu-1",
		};
		const redacted = redactSessionDataForShare(obfuscator, data);
		const serialized = JSON.stringify(redacted);
		expect(serialized).not.toContain(SECRET);
		expect(serialized).not.toContain(REGEX_SECRET);
		expect(serialized).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		const redactedEntry = redacted.entries[0];
		expect(redactedEntry?.type).toBe("model_usage");
		if (redactedEntry?.type === "model_usage") {
			expect(redactedEntry.judgment?.answers.numeric_flag).toBe(0.75);
			const answerKeys = Object.keys(redactedEntry.judgment?.answers ?? {});
			const choiceKey = answerKeys.find(k => k !== "numeric_flag");
			expect(choiceKey).toBeDefined();
			expect(choiceKey).not.toContain(SECRET);
			const choiceAnswer = choiceKey ? redactedEntry.judgment?.answers[choiceKey] : undefined;
			expect(Array.isArray(choiceAnswer)).toBe(true);
			if (Array.isArray(choiceAnswer)) {
				expect(choiceAnswer[0]).not.toContain(REGEX_SECRET);
				expect(choiceAnswer[1]).toBe(0.91);
			}
		}
	});

	it("exportSessionToHtml leaves local export unredacted by default and redacts payload + trace when obfuscator is provided", async () => {
		const temp = TempDir.createSync("@omp-export-secrets-");
		temps.push(temp);
		const sm = SessionManager.create(temp.path(), temp.join("sessions"));
		sm.appendMessage({ role: "user", content: [{ type: "text", text: `secret is ${SECRET}` }], timestamp: 1 });
		await sm.flush();

		const plainPath = temp.join("plain.html");
		await exportSessionToHtml(sm, undefined, { outputPath: plainPath, includeSubSessions: false });
		const plainHtml = await Bun.file(plainPath).text();
		expect(JSON.stringify(decodeHtmlPayload(plainHtml))).toContain(SECRET);

		const redactedPath = temp.join("redacted.html");
		await exportSessionToHtml(sm, undefined, {
			outputPath: redactedPath,
			includeSubSessions: false,
			obfuscator: makeObfuscator(),
		});
		const redactedHtml = await Bun.file(redactedPath).text();
		const decodedRedacted = JSON.stringify(decodeHtmlPayload(redactedHtml));
		expect(decodedRedacted).not.toContain(SECRET);
		expect(decodedRedacted).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
	});

	it("customShare uploads redacted HTML payload when share.redactSecrets is true and unredacted when false", async () => {
		const temp = TempDir.createSync("@omp-custom-share-");
		temps.push(temp);
		const obfuscator = makeObfuscator();
		const sm = SessionManager.create(temp.path(), temp.join("sessions"));
		sm.appendMessage({ role: "user", content: [{ type: "text", text: `secret is ${SECRET}` }], timestamp: 1 });
		await sm.flush();

		vi.spyOn(CommandController.prototype, "openInBrowser").mockImplementation(() => {});
		const uploadedPayloads: string[] = [];
		vi.spyOn(customShareLoader, "loadCustomShare").mockResolvedValue({
			path: "/tmp/share.ts",
			fn: async filePath => {
				const html = await Bun.file(filePath).text();
				uploadedPayloads.push(JSON.stringify(decodeHtmlPayload(html)));
				return `https://share.example/${path.basename(filePath)}`;
			},
		});

		const exportToHtml = async (
			outputPath?: string,
			_useUserThemes?: boolean,
			opts?: { obfuscator?: SecretObfuscator },
		) => exportSessionToHtml(sm, undefined, { outputPath, includeSubSessions: false, obfuscator: opts?.obfuscator });
		const makeCtx = (redactSecrets: boolean): InteractiveModeContext =>
			({
				settings: Settings.isolated({ "share.redactSecrets": redactSecrets }),
				session: { obfuscator, exportToHtml } as unknown as AgentSession,
				showEditorAreaDialog: () => ({ close: () => {} }),
				showStatus: () => {},
				showError: () => {},
			}) as unknown as InteractiveModeContext;

		await new CommandController(makeCtx(true)).handleShareCommand();
		await new CommandController(makeCtx(false)).handleShareCommand();

		expect(uploadedPayloads).toHaveLength(2);
		expect(uploadedPayloads[0]).not.toContain(SECRET);
		expect(uploadedPayloads[0]).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		expect(uploadedPayloads[1]).toContain(SECRET);
	});

	it("createReportBundle redacts session, raw SSE, logs, config, and UTF-8 artifacts while preserving binary artifacts", async () => {
		const temp = TempDir.createSync("@omp-bundle-secrets-");
		temps.push(temp);
		const root = temp.path();
		if (process.platform === "linux" || process.platform === "darwin") {
			await fs.mkdir(path.join(root, "state", "omp"), { recursive: true });
			process.env.XDG_STATE_HOME = path.join(root, "state");
		} else {
			process.env.HOME = root;
			process.env.USERPROFILE = root;
		}
		for (const name of ["TMPDIR", "TMP", "TEMP"]) process.env[name] = root;
		setAgentDir(FALLBACK_AGENT_DIR);
		await fs.mkdir(getLogsDir(), { recursive: true });

		const sessionId = "sess-report-1";
		const sessionFile = path.join(root, "sessions", `${sessionId}.jsonl`);
		const artifactsDir = sessionFile.slice(0, -6);
		await Bun.write(
			sessionFile,
			`${JSON.stringify({ type: "session", version: 3, id: sessionId, cwd: root, timestamp: "2026-12-04T00:00:00Z" })}\n${JSON.stringify({ type: "message", id: "m1", parentId: null, message: { role: "user", content: `key=${SECRET}`, timestamp: 1 } })}\n`,
		);
		await Bun.write(path.join(artifactsDir, "notes.txt"), `artifact ${REGEX_SECRET}`);
		const binaryBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]);
		await Bun.write(path.join(artifactsDir, "shot.bin"), binaryBytes);
		const today = localDay(new Date());
		await Bun.write(
			path.join(getLogsDir(), `omp.${today}.${process.pid}.log`),
			`${JSON.stringify({ sessionId, message: `log ${SECRET}` })}\n`,
		);

		const bundle = await createReportBundle({
			sessionFile,
			settings: { token: SECRET },
			agents: [
				{
					id: "main",
					displayName: "Main",
					kind: "main",
					parentId: undefined,
					status: "running",
					sessionFile,
					createdAt: 1,
					lastActivity: 1,
					activity: undefined,
					model: "test/model",
					thinkingLevel: "off",
					request: undefined,
					rawSse: `data: {"delta":"${REGEX_SECRET}"}\n`,
					error: undefined,
				},
			],
			obfuscator: makeObfuscator(),
		});
		const members = await new Bun.Archive(await Bun.file(bundle.path).bytes()).files();
		for (const name of [
			"session.jsonl",
			"raw-sse/main.txt",
			"config.json",
			"logs.txt",
			"session-logs.txt",
			"artifacts/notes.txt",
		]) {
			const text = await members.get(name)!.text();
			expect(text).not.toContain(SECRET);
			expect(text).not.toContain(REGEX_SECRET);
			expect(text).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		}
		expect(await members.get("artifacts/shot.bin")!.bytes()).toEqual(binaryBytes);
	});

	it("createReportBundle redacts JSON-escaped secrets in decoded structured members and does not call SessionManager.open or create missing transcripts", async () => {
		const temp = TempDir.createSync("@omp-bundle-decoded-secrets-");
		temps.push(temp);
		const root = temp.path();
		if (process.platform === "linux" || process.platform === "darwin") {
			await fs.mkdir(path.join(root, "state", "omp"), { recursive: true });
			process.env.XDG_STATE_HOME = path.join(root, "state");
		} else {
			process.env.HOME = root;
			process.env.USERPROFILE = root;
		}
		for (const name of ["TMPDIR", "TMP", "TEMP"]) process.env[name] = root;
		setAgentDir(FALLBACK_AGENT_DIR);
		await fs.mkdir(getLogsDir(), { recursive: true });

		const escapedLiteral = 'sk_"quote"\\slash\nnewline_secret_99';
		const obfuscator = new SecretObfuscator(
			[{ type: "plain", content: escapedLiteral, friendlyName: "escaped-key" }],
			KEY,
		);
		const openSpy = vi.spyOn(SessionManager, "open");

		// Missing sessionFile must not be created on disk by createReportBundle
		const missingSessionFile = path.join(root, "sessions", "missing.jsonl");
		await createReportBundle({ sessionFile: missingSessionFile });
		expect(openSpy).not.toHaveBeenCalled();
		expect(await Bun.file(missingSessionFile).exists()).toBe(false);

		// Existing sessionFile with JSON-escaped literal in transcript, config, logs, SSE, and .jsonl.gz
		const sessionId = "sess-escaped-1";
		const sessionFile = path.join(root, "sessions", `${sessionId}.jsonl`);
		const artifactsDir = sessionFile.slice(0, -6);
		const headerLine = JSON.stringify({
			type: "session",
			version: 3,
			id: sessionId,
			cwd: root,
			timestamp: "2026-12-04T00:00:00Z",
		});
		const msgLine = JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			message: { role: "user", content: `val=${escapedLiteral}`, timestamp: 1 },
		});
		await Bun.write(sessionFile, `${headerLine}\n${msgLine}\n`);
		await fs.mkdir(artifactsDir, { recursive: true });
		await Bun.write(path.join(artifactsDir, "sub.jsonl.gz"), Bun.gzipSync(new TextEncoder().encode(`${msgLine}\n`)));
		const today = localDay(new Date());
		await Bun.write(
			path.join(getLogsDir(), `omp.${today}.${process.pid}.log`),
			`${JSON.stringify({ sessionId, message: `log ${escapedLiteral}` })}\n`,
		);

		const bundle = await createReportBundle({
			sessionFile,
			settings: { nested: { secretVal: escapedLiteral } },
			agents: [
				{
					id: "main",
					displayName: "Main",
					kind: "main",
					parentId: undefined,
					status: "running",
					sessionFile,
					createdAt: 1,
					lastActivity: 1,
					activity: undefined,
					model: "test/model",
					thinkingLevel: "off",
					request: undefined,
					rawSse: `data: ${JSON.stringify({ delta: escapedLiteral })}\n`,
					error: undefined,
				},
			],
			obfuscator,
		});
		expect(openSpy).not.toHaveBeenCalled();

		const members = await new Bun.Archive(await Bun.file(bundle.path).bytes()).files();
		const parsedConfig = JSON.parse(await members.get("config.json")!.text()) as { nested: { secretVal: string } };
		expect(parsedConfig.nested.secretVal).not.toContain(escapedLiteral);
		expect(parsedConfig.nested.secretVal).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);

		const sessionEntry = JSON.parse((await members.get("session.jsonl")!.text()).trim().split("\n")[1]!) as {
			message: { content: string };
		};
		expect(sessionEntry.message.content).not.toContain(escapedLiteral);
		expect(sessionEntry.message.content).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);

		const sessionLog = JSON.parse((await members.get("session-logs.txt")!.text()).trim()) as { message: string };
		expect(sessionLog.message).not.toContain(escapedLiteral);
		expect(sessionLog.message).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);

		const ssePayload = JSON.parse(
			(await members.get("raw-sse/main.txt")!.text()).trim().replace(/^data:\s*/, ""),
		) as {
			delta: string;
		};
		expect(ssePayload.delta).not.toContain(escapedLiteral);
		expect(ssePayload.delta).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);

		const subText = new TextDecoder().decode(Bun.gunzipSync(await members.get("artifacts/sub.jsonl.gz")!.bytes()));
		const subEntry = JSON.parse(subText.trim()) as { message: { content: string } };
		expect(subEntry.message.content).not.toContain(escapedLiteral);
		expect(subEntry.message.content).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
	});

	it("resolves saved @s: grants from an isolated vault in offline auto mode for share, HTML export, and debug report bundles", async () => {
		const temp = TempDir.createSync("@omp-offline-auto-secrets-");
		temps.push(temp);
		const root = temp.path();
		const agentDir = path.join(root, "agent");
		const projectDir = path.join(root, "project");
		if (process.platform === "linux" || process.platform === "darwin") {
			await fs.mkdir(path.join(root, "state", "omp"), { recursive: true });
			process.env.XDG_STATE_HOME = path.join(root, "state");
		} else {
			process.env.HOME = root;
			process.env.USERPROFILE = root;
		}
		for (const name of ["TMPDIR", "TMP", "TEMP"]) process.env[name] = root;
		setAgentDir(agentDir);
		await fs.mkdir(projectDir, { recursive: true });
		await fs.mkdir(getLogsDir(), { recursive: true });

		const grantedSecret = "vault_granted_offline_secret_987654";
		const ungrantedSecret = "vault_ungranted_offline_secret_111222";
		const store = await UserSecretStore.open(agentDir);
		try {
			store.set("deploy-token", grantedSecret);
			store.set("other-token", ungrantedSecret);
		} finally {
			store.close();
		}

		const sessionId = "sess-offline-auto-1";
		const sessionFile = path.join(root, "sessions", `${sessionId}.jsonl`);
		const headerLine = JSON.stringify({
			type: "session",
			version: 3,
			id: sessionId,
			cwd: projectDir,
			timestamp: "2026-12-04T00:00:00Z",
		});
		const grantLine = JSON.stringify({
			type: "message",
			id: "m1",
			parentId: null,
			timestamp: "2026-12-04T00:00:01Z",
			message: {
				role: "user",
				content: [{ type: "text", text: "deploy using saved token" }],
				richText: ["deploy using ", { type: "secret", id: "deploy-token" }],
				timestamp: 1,
			},
		});
		const outputLine = JSON.stringify({
			type: "message",
			id: "m2",
			parentId: "m1",
			timestamp: "2026-12-04T00:00:02Z",
			message: {
				role: "bashExecution",
				command: "echo tokens",
				output: `granted=${grantedSecret} other=${ungrantedSecret}`,
				exitCode: 0,
				cancelled: false,
				truncated: false,
				timestamp: 2,
			},
		});
		await Bun.write(sessionFile, `${headerLine}\n${grantLine}\n${outputLine}\n`);

		const sm = await SessionManager.open(sessionFile, undefined, undefined, { throwIfMissing: true });
		try {
			const settings = await Settings.loadReadOnly({ cwd: sm.getCwd() });
			expect(cfgSecretsEnabled.get(settings)).toBe("auto");

			const obfuscator = await buildBranchSecretObfuscator({
				branch: sm.getEntries(),
				cwd: sm.getCwd(),
				agentDir,
				settings,
			});
			expect(obfuscator).toBeDefined();

			const sharedPayload = JSON.stringify(buildShareSnapshot(sm, { obfuscator }));
			expect(sharedPayload).not.toContain(grantedSecret);
			expect(sharedPayload).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
			expect(sharedPayload).toContain(ungrantedSecret);

			const htmlPath = path.join(root, "offline-auto.html");
			await exportSessionToHtml(sm, undefined, {
				outputPath: htmlPath,
				includeSubSessions: false,
				obfuscator,
			});
			const exportedPayload = JSON.stringify(decodeHtmlPayload(await Bun.file(htmlPath).text()));
			expect(exportedPayload).not.toContain(grantedSecret);
			expect(exportedPayload).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
			expect(exportedPayload).toContain(ungrantedSecret);
		} finally {
			await sm.close();
		}

		const bundle = await createReportBundle({ sessionFile });
		const members = await new Bun.Archive(await Bun.file(bundle.path).bytes()).files();
		const sessionText = await members.get("session.jsonl")!.text();
		expect(sessionText).not.toContain(grantedSecret);
		expect(sessionText).toMatch(/\$\$[A-Z0-9_]+:[LM]\$\$/);
		expect(sessionText).toContain(ungrantedSecret);
	});
});
