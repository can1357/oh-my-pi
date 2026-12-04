import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { createReportBundle } from "@oh-my-pi/pi-coding-agent/debug/report-bundle";
import { exportSessionToHtml, type SessionData } from "@oh-my-pi/pi-coding-agent/export/html";
import { redactSessionDataForShare } from "@oh-my-pi/pi-coding-agent/export/share";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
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
		ENV_NAMES.forEach((name, i) => {
			const val = ORIGINAL_ENV[i];
			if (val === undefined) delete process.env[name];
			else process.env[name] = val;
		});
		setAgentDir(ORIGINAL_ENV[0] ?? FALLBACK_AGENT_DIR);
		if (!ORIGINAL_ENV[0]) delete process.env.PI_CODING_AGENT_DIR;
		for (const temp of temps.splice(0)) await temp.remove();
	});

	it("redactSessionDataForShare redacts model_usage errorMessage, completion.prompt, and completion.reply", () => {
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

	it("customShare passes session.obfuscator to exportToHtml only when share.redactSecrets is true", async () => {
		const temp = TempDir.createSync("@omp-custom-share-");
		temps.push(temp);
		const obfuscator = makeObfuscator();
		vi.spyOn(CommandController.prototype, "openInBrowser").mockImplementation(() => {});
		vi.spyOn(customShareLoader, "loadCustomShare").mockResolvedValue({
			path: "/tmp/share.ts",
			fn: async filePath => `https://share.example/${path.basename(filePath)}`,
		});

		const calls: Array<{ obfuscator?: SecretObfuscator }> = [];
		const exportToHtml = vi.fn(
			async (outputPath?: string, _useUserThemes?: boolean, opts?: { obfuscator?: SecretObfuscator }) => {
				calls.push(opts ?? {});
				if (outputPath) await Bun.write(outputPath, "<html></html>");
				return outputPath ?? "";
			},
		);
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

		expect(calls[0]?.obfuscator).toBe(obfuscator);
		expect(calls[1]?.obfuscator).toBeUndefined();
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
			rawSseText: `data: {"delta":"${REGEX_SECRET}"}\n`,
			obfuscator: makeObfuscator(),
		});
		const members = await new Bun.Archive(await Bun.file(bundle.path).bytes()).files();
		for (const name of [
			"session.jsonl",
			"raw-sse.txt",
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
});
