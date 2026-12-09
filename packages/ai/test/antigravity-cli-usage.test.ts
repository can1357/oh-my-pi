import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { quotaTierFor } from "@oh-my-pi/pi-catalog/compat/behavior";
import { TempDir } from "@oh-my-pi/pi-utils";
import { REMOTE_REFRESH_SENTINEL } from "../src/auth/types";
import { ProviderHttpError } from "../src/error/classes";
import * as agyBinary from "../src/providers/antigravity-cli/binary";
import { type UsageFetchContext, type UsageFetchParams, type UsageReport, usageReportSchema } from "../src/usage";
import { antigravityCliRankingStrategy, fetchAgyUsage, parseAgyUsage } from "../src/usage/antigravity-cli";

const JSON_USAGE_OUTPUT = JSON.stringify({
	conversation_id: "",
	status: "SUCCESS",
	response:
		"Gemini Models\tWeekly Limit Remaining\t88%\t2026-12-12T21:51:41Z\n" +
		"Gemini Models\tFive Hour Limit Remaining\t96%\t2026-12-07T16:36:24Z\n" +
		"Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z\n" +
		"Claude and GPT models\tFive Hour Limit Remaining\t100%\t1970-01-01T00:00:00Z\n",
	command: {
		name: "usage",
		data: {
			groups: [
				{
					name: "Gemini Models",
					buckets: [
						{
							id: "gemini-weekly",
							name: "Weekly Limit Remaining",
							window: "weekly",
							remaining_fraction: 0.88115,
							reset_time: "2026-12-12T21:51:41Z",
						},
						{
							id: "gemini-5h",
							name: "Five Hour Limit Remaining",
							window: "5h",
							remaining_fraction: 0.95996,
							reset_time: "2026-12-07T16:36:24Z",
						},
					],
				},
				{
					name: "Claude and GPT models",
					buckets: [
						{
							id: "3p-weekly",
							name: "Weekly Limit Remaining",
							window: "weekly",
							remaining_fraction: 1,
							reset_time: "1970-01-01T00:00:00Z",
						},
						{
							id: "3p-5h",
							name: "Five Hour Limit Remaining",
							window: "5h",
							remaining_fraction: 1,
							reset_time: "1970-01-01T00:00:00Z",
						},
					],
				},
			],
		},
	},
});

const credential = {
	type: "oauth" as const,
	accessToken: "fixture-access",
	refreshToken: "fixture-refresh",
	expiresAt: Date.now() + 3_600_000,
	email: "account@example.test",
	accountId: "fixture-account",
};

const params: UsageFetchParams = { provider: "antigravity-cli", credential };
const context: UsageFetchContext = {
	fetch: async () => {
		throw new Error("network disabled");
	},
};

afterEach(() => {
	vi.restoreAllMocks();
});

async function writeFakeCli(dir: string, name: string, body: string): Promise<string> {
	const scriptPath = path.join(dir, `${name}.ts`);
	if (process.platform === "win32") {
		await Bun.write(scriptPath, body);
		const cmdPath = path.join(dir, `${name}.cmd`);
		await Bun.write(cmdPath, `@"${process.execPath}" "${scriptPath}" %*\r\n`);
		return cmdPath;
	}
	await Bun.write(scriptPath, `#!${process.execPath}\n${body}`);
	await fs.chmod(scriptPath, 0o755);
	return scriptPath;
}

describe("parseAgyUsage", () => {
	it("parses structured JSON buckets, omits epoch-zero resets, skips disabled buckets, and treats omitted zero remaining_fraction with reset_time as exhausted", () => {
		const payload = JSON.stringify({
			status: "SUCCESS",
			command: {
				name: "usage",
				data: {
					groups: [
						{
							name: "Gemini Models",
							buckets: [
								{
									id: "gemini-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 0.88115,
									reset_time: "2026-12-12T21:51:41Z",
								},
								{
									id: "gemini-5h",
									name: "Five Hour Limit Remaining",
									window: "5h",
									// Proto3 omits remaining_fraction when 0.
									reset_time: "2026-12-07T16:36:24Z",
								},
								{
									id: "gemini-disabled",
									name: "Disabled",
									window: "daily",
									disabled: true,
									remaining_fraction: 0.5,
								},
							],
						},
						{
							name: "Claude and GPT models",
							buckets: [
								{
									id: "3p-weekly",
									name: "Weekly Limit Remaining",
									window: "weekly",
									remaining_fraction: 1,
									reset_time: "1970-01-01T00:00:00Z",
								},
							],
						},
					],
				},
			},
		});
		expect(parseAgyUsage(payload)).toEqual([
			{
				group: "Gemini Models",
				bucketId: "gemini-weekly",
				windowId: "weekly",
				windowLabel: "Weekly Limit Remaining",
				remainingFraction: 0.88115,
				resetsAt: Date.parse("2026-12-12T21:51:41Z"),
			},
			{
				group: "Gemini Models",
				bucketId: "gemini-5h",
				windowId: "5h",
				windowLabel: "Five Hour Limit Remaining",
				remainingFraction: 0,
				resetsAt: Date.parse("2026-12-07T16:36:24Z"),
			},
			{
				group: "Claude and GPT models",
				bucketId: "3p-weekly",
				windowId: "weekly",
				windowLabel: "Weekly Limit Remaining",
				remainingFraction: 1,
			},
		]);
	});

	it("falls back to tab-separated response rows when command.data is absent and rejects non-SUCCESS payloads", () => {
		const fallback = JSON.stringify({
			status: "SUCCESS",
			response:
				"Gemini Models\tFive Hour Limit Remaining\t97%\t2026-12-07T16:36:24Z\n" +
				"Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z\n",
		});
		expect(parseAgyUsage(fallback)).toEqual([
			{
				group: "Gemini Models",
				windowLabel: "Five Hour Limit Remaining",
				remainingFraction: 0.97,
				resetsAt: Date.parse("2026-12-07T16:36:24Z"),
			},
			{
				group: "Claude and GPT models",
				windowLabel: "Weekly Limit Remaining",
				remainingFraction: 1,
			},
		]);
		expect(parseAgyUsage(JSON.stringify({ status: "ERROR", response: "failed" }))).toEqual([]);
	});
});

describe("fetchAgyUsage", () => {
	it("runs `agy usage --json` in an isolated temp home, stages credentials safely, omits sentinel refresh tokens, and removes the temp directory", async () => {
		await using temp = await TempDir.create("@agy-usage-test-");
		const capturePath = path.join(temp.path(), "capture.json");
		const fakeCli = await writeFakeCli(
			temp.path(),
			"fake-agy",
			`import * as fs from "node:fs";
import * as path from "node:path";
const home = process.env.HOME ?? "";
const tokenPath = path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
const token = JSON.parse(fs.readFileSync(tokenPath, "utf8"));
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({
	args: process.argv.slice(2),
	cwd: process.cwd(),
	home,
	userProfile: process.env.USERPROFILE,
	xdgConfigHome: process.env.XDG_CONFIG_HOME,
	sshTty: process.env.SSH_TTY,
	disableAutoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE,
	token,
}));
process.stdout.write(${JSON.stringify(JSON_USAGE_OUTPUT)});
`,
		);
		vi.spyOn(agyBinary, "findInstalledAgyBinary").mockResolvedValue(fakeCli);

		const report = await fetchAgyUsage(
			{
				provider: "antigravity-cli",
				credential: { ...credential, refreshToken: REMOTE_REFRESH_SENTINEL },
			},
			context,
		);
		expect(report).not.toBeNull();
		const captured = await Bun.file(capturePath).json();
		expect(captured.args).toEqual(["usage", "--json"]);
		expect(captured.cwd).toBe(captured.home);
		expect(captured.userProfile).toBe(captured.home);
		expect(captured.xdgConfigHome).toBe(path.join(captured.home, ".config"));
		expect(captured.sshTty).toBe("omp-agy-file-auth");
		expect(captured.disableAutoUpdate).toBe("true");
		expect(captured.token.auth_method).toBe("consumer");
		expect(captured.token.token.access_token).toBe("fixture-access");
		expect(captured.token.token.refresh_token).toBeUndefined();
		expect(captured.token.id_token_email).toBe("account@example.test");
		// Temp home must be cleaned up after the probe exits.
		expect(await fs.stat(captured.home).catch(() => null)).toBeNull();

		// 5h precedes weekly within each group; untouched epoch-0 resets are omitted.
		expect(report!.limits.map(limit => limit.id)).toEqual([
			"antigravity-cli:gemini:5h",
			"antigravity-cli:gemini:weekly",
			"antigravity-cli:claude-gpt:5h",
			"antigravity-cli:claude-gpt:weekly",
		]);
		expect(report!.limits[0]?.amount.remainingFraction).toBeCloseTo(0.95996, 5);
		expect(report!.limits[0]?.window?.resetsAt).toBe(Date.parse("2026-12-07T16:36:24Z"));
		expect(report!.limits[2]?.window?.resetsAt).toBeUndefined();
		expect(report!.limits[0]?.scope.tier).toBe("Gemini Models");
		expect(report!.limits[2]?.scope.tier).toBe("Claude and GPT models");
		expect(report!.metadata).toMatchObject({
			endpoint: "agy usage",
			email: "account@example.test",
			accountId: "fixture-account",
		});
		const validated = usageReportSchema(report);
		expect(validated instanceof type.errors ? validated.summary : "valid").toBe("valid");
	});

	it("surfaces explicit 401 authentication rejections as ProviderHttpError so cached quota is purged", async () => {
		await using temp = await TempDir.create("@agy-usage-auth-");
		const fakeCli = await writeFakeCli(
			temp.path(),
			"fake-agy-401",
			`process.stderr.write("Error: Eligibility check failed: UNAUTHENTICATED (code 401): invalid credentials\\n");
process.exit(1);
`,
		);
		vi.spyOn(agyBinary, "findInstalledAgyBinary").mockResolvedValue(fakeCli);

		let caught: unknown;
		try {
			await fetchAgyUsage(params, context);
		} catch (error) {
			caught = error;
		}
		if (!(caught instanceof ProviderHttpError)) {
			expect.unreachable("expected ProviderHttpError");
		}
		expect(caught.status).toBe(401);
	});

	it("returns null instead of throwing on non-auth failures or bare PERMISSION_DENIED without HTTP 403", async () => {
		await using temp = await TempDir.create("@agy-usage-nonauth-");
		const genericCli = await writeFakeCli(
			temp.path(),
			"fake-agy-err",
			`process.stderr.write("Error: temporary network timeout\\n");
process.exit(1);
`,
		);
		const permDeniedCli = await writeFakeCli(
			temp.path(),
			"fake-agy-perm",
			`process.stderr.write("Error: PERMISSION_DENIED: API not enabled for project\\n");
process.exit(1);
`,
		);
		const spy = vi.spyOn(agyBinary, "findInstalledAgyBinary");
		spy.mockResolvedValueOnce(genericCli);
		expect(await fetchAgyUsage(params, context)).toBeNull();

		spy.mockResolvedValueOnce(permDeniedCli);
		expect(await fetchAgyUsage(params, context)).toBeNull();
	});

	it("returns null without spawning when the credential is expired or no managed binary is installed", async () => {
		const spy = vi.spyOn(agyBinary, "findInstalledAgyBinary").mockResolvedValue(undefined);
		expect(await fetchAgyUsage(params, context)).toBeNull();
		expect(spy).toHaveBeenCalledTimes(1);

		spy.mockClear();
		expect(
			await fetchAgyUsage(
				{ provider: "antigravity-cli", credential: { ...credential, expiresAt: Date.now() - 1000 } },
				context,
			),
		).toBeNull();
		expect(spy).not.toHaveBeenCalled();
	});

	it("resolves a relative PI_AGY_PATH override against cwd before running in the temp home", async () => {
		await using temp = await TempDir.create("@agy-usage-rel-");
		const fakeCli = await writeFakeCli(
			temp.path(),
			"fake-agy-rel",
			`process.stdout.write(${JSON.stringify(JSON_USAGE_OUTPUT)});
`,
		);
		const previous = Bun.env.PI_AGY_PATH;
		Bun.env.PI_AGY_PATH = path.relative(process.cwd(), fakeCli);
		try {
			const report = await fetchAgyUsage(params, context);
			expect(report?.limits).toHaveLength(4);
		} finally {
			if (previous === undefined) delete Bun.env.PI_AGY_PATH;
			else Bun.env.PI_AGY_PATH = previous;
		}
	});
});

describe("antigravity-cli quota tiers and ranking strategy", () => {
	it("maps catalog models to their quota tiers and isolates Argon, Gemini, and Claude/GPT counters", () => {
		expect(quotaTierFor("antigravity-cli", "gemini-4-neon")).toBe("gemini");
		expect(quotaTierFor("antigravity-cli", "gemini-4-carbon")).toBe("gemini");
		expect(quotaTierFor("antigravity-cli", "gemini-4-argon")).toBe("argon");
		expect(quotaTierFor("antigravity-cli", "claude-opus-5-5")).toBe("claude-gpt");
		expect(quotaTierFor("antigravity-cli", "gpt-oss-120b-medium")).toBe("claude-gpt");

		const reportWithArgon: UsageReport = {
			provider: "antigravity-cli",
			fetchedAt: Date.now(),
			limits: [
				{
					id: "antigravity-cli:gemini:5h",
					label: "Gemini Models",
					scope: { provider: "antigravity-cli", tier: "Gemini Models", windowId: "5h" },
					window: { id: "5h", label: "5 Hour", durationMs: 5 * 3_600_000 },
					amount: { usedFraction: 0.1, remainingFraction: 0.9, unit: "percent" },
					status: "ok",
				},
				{
					id: "antigravity-cli:gemini:weekly",
					label: "Gemini Models",
					scope: { provider: "antigravity-cli", tier: "Gemini Models", windowId: "weekly" },
					window: { id: "weekly", label: "Weekly", durationMs: 7 * 86_400_000 },
					amount: { usedFraction: 0.2, remainingFraction: 0.8, unit: "percent" },
					status: "ok",
				},
				{
					id: "antigravity-cli:argon:weekly",
					label: "Gemini 4 Argon",
					scope: { provider: "antigravity-cli", tier: "Gemini 4 Argon", windowId: "weekly" },
					window: { id: "weekly", label: "Weekly", durationMs: 7 * 86_400_000 },
					amount: { usedFraction: 1, remainingFraction: 0, unit: "percent" },
					status: "exhausted",
				},
				{
					id: "antigravity-cli:claude-gpt:5h",
					label: "Claude and GPT models",
					scope: { provider: "antigravity-cli", tier: "Claude and GPT models", windowId: "5h" },
					window: { id: "5h", label: "5 Hour", durationMs: 5 * 3_600_000 },
					amount: { usedFraction: 0, remainingFraction: 1, unit: "percent" },
					status: "ok",
				},
			],
		};

		expect(
			antigravityCliRankingStrategy.scopeLimits?.(reportWithArgon, { modelId: "gemini-4-argon" }).map(l => l.id),
		).toEqual(["antigravity-cli:argon:weekly"]);
		expect(
			antigravityCliRankingStrategy.scopeLimits?.(reportWithArgon, { modelId: "gemini-4-neon" }).map(l => l.id),
		).toEqual(["antigravity-cli:gemini:5h", "antigravity-cli:gemini:weekly"]);
		expect(
			antigravityCliRankingStrategy.scopeLimits?.(reportWithArgon, { modelId: "claude-opus-5-5" }).map(l => l.id),
		).toEqual(["antigravity-cli:claude-gpt:5h"]);
		expect(antigravityCliRankingStrategy.scopeLimits?.(reportWithArgon, {})).toEqual([]);

		const geminiWindows = antigravityCliRankingStrategy.findWindowLimits(reportWithArgon, {
			modelId: "gemini-4-carbon",
		});
		expect(geminiWindows.primary?.id).toBe("antigravity-cli:gemini:5h");
		expect(geminiWindows.secondary?.id).toBe("antigravity-cli:gemini:weekly");

		expect(antigravityCliRankingStrategy.blockScope?.({ modelId: "gemini-4-argon" })).toBe("counter:argon");
		expect(antigravityCliRankingStrategy.blockScopes?.()).toEqual([
			"counter:gemini",
			"counter:argon",
			"counter:claude-gpt",
			"counter:unknown",
		]);
	});

	it("falls back Argon scoping and healing to the shared Gemini pool when no separate Argon bucket is reported", () => {
		const reportWithoutArgon: UsageReport = {
			provider: "antigravity-cli",
			fetchedAt: Date.now(),
			limits: [
				{
					id: "antigravity-cli:gemini:5h",
					label: "Gemini Models",
					scope: { provider: "antigravity-cli", tier: "Gemini Models", windowId: "5h" },
					window: { id: "5h", label: "5 Hour", durationMs: 5 * 3_600_000 },
					amount: { usedFraction: 0.04, remainingFraction: 0.96, unit: "percent" },
					status: "ok",
				},
				{
					id: "antigravity-cli:gemini:weekly",
					label: "Gemini Models",
					scope: { provider: "antigravity-cli", tier: "Gemini Models", windowId: "weekly" },
					window: { id: "weekly", label: "Weekly", durationMs: 7 * 86_400_000 },
					amount: { usedFraction: 0.12, remainingFraction: 0.88, unit: "percent" },
					status: "ok",
				},
			],
		};

		expect(
			antigravityCliRankingStrategy.scopeLimits?.(reportWithoutArgon, { modelId: "gemini-4-argon" }).map(l => l.id),
		).toEqual(["antigravity-cli:gemini:5h", "antigravity-cli:gemini:weekly"]);
		expect(
			antigravityCliRankingStrategy.healableBlockScopes?.(reportWithoutArgon).map(entry => entry.blockScope),
		).toEqual(["counter:gemini", "counter:argon"]);
	});
});
