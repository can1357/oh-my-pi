import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { claimLoginExpiryNotices } from "@oh-my-pi/pi-coding-agent/session/login-expiry";
import type { UsageAccountIdentity } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/usage-accounts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function login(email: string, extra: Partial<UsageAccountIdentity>): UsageAccountIdentity {
	return { provider: "anthropic", type: "oauth", email, ...extra };
}

describe("Claude login expiry notices", () => {
	let dir: string;

	beforeEach(async () => {
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-login-expiry-"));
	});

	afterEach(async () => {
		AgentStorage.close();
		await fs.rm(dir, { recursive: true, force: true });
	});

	/** Reopens agent.db for each check, as a new omp launch would. */
	async function check(accounts: UsageAccountIdentity[], nowMs: number): Promise<string[]> {
		const storage = await AgentStorage.open(path.join(dir, "agent.db"));
		const notices = claimLoginExpiryNotices(accounts, nowMs, (key, expiresAtMs) =>
			storage.claimNotice(key, expiresAtMs),
		);
		AgentStorage.close();
		return notices;
	}

	it("warns once on each of the last three days, across restarts, and not before or after", async () => {
		const start = Date.now();
		const accounts = [login("a@example.test", { refreshExpires: start + 4 * DAY })];
		const warnedAtHour: number[] = [];
		for (let hour = 0; hour <= 5 * 24; hour += 6) {
			if ((await check(accounts, start + hour * HOUR)).length > 0) warnedAtHour.push(hour);
		}
		expect(warnedAtHour).toEqual([24, 48, 72]);
	});

	it("warns for each login separately and names it", async () => {
		const now = Date.now();
		const notices = await check(
			[
				login("a@example.test", { refreshExpires: now + 2 * DAY }),
				login("b@example.test", { refreshExpires: now + 5 * HOUR }),
			],
			now,
		);
		expect(notices).toEqual([
			"Anthropic login for a@example.test expires in 2d. Run /login anthropic to renew it.",
			"Anthropic login for b@example.test expires in 5h. Run /login anthropic to renew it.",
		]);
	});

	it("estimates 30 days from login, and stays quiet for renewed, long-lived, undated and other logins", async () => {
		const now = Date.now();
		const notices = await check(
			[
				login("estimated@example.test", { authorizedAt: now - 28 * DAY }),
				login("renewed@example.test", { authorizedAt: now }),
				login("year@example.test", { authorizedAt: now - 28 * DAY, expires: now + 337 * DAY }),
				login("undated@example.test", {}),
				login("codex@example.test", { provider: "openai-codex", refreshExpires: now + DAY }),
			],
			now,
		);
		expect(notices).toEqual([
			"Anthropic login for estimated@example.test expires in 2d. Run /login anthropic to renew it.",
		]);
	});

	it("sends a 1-year login back to the 1-year login, whatever order its scopes were granted in", async () => {
		const now = Date.now();
		const year = { authorizedAt: now - 363 * DAY, expires: now + 2 * DAY };
		const notices = await check(
			[
				login("year@example.test", { ...year, scope: "user:profile user:inference" }),
				login("month@example.test", {
					refreshExpires: now + 2 * DAY,
					scope: "user:inference user:profile user:file_upload",
				}),
			],
			now,
		);
		expect(notices).toEqual([
			"Anthropic login for year@example.test expires in 2d. Run /login anthropic-long-lived to renew it.",
			"Anthropic login for month@example.test expires in 2d. Run /login anthropic to renew it.",
		]);
	});
});
