import { afterEach, expect, test, vi } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as accounts from "../src/antigravity/accounts";
import * as cli from "../src/antigravity/cli";
import { invalidateUsage, nativeUsage } from "../src/antigravity/usage";

const roster = ["a", "b", "c", "d", "e", "f"].map(home => ({
	id: `usage-test-${home}`,
	email: `${home}@example.com`,
	home,
}));
const usage = JSON.stringify({
	status: "SUCCESS",
	command: {
		name: "usage",
		data: { groups: [{ name: "Gemini models", buckets: [{ id: "short", window: "5h", remaining_fraction: 0.5 }] }] },
	},
});
const context = {
	async fetch(): Promise<Response> {
		throw new Error("Unexpected network request");
	},
};

afterEach(() => {
	vi.restoreAllMocks();
	for (const account of roster) invalidateUsage(account.id);
});

function startUsage(tmp: TempDir, signal?: AbortSignal) {
	vi.spyOn(accounts, "ensureAccounts").mockResolvedValue(roster);
	const marker = Bun.file(tmp.join("omp-login"));
	vi.spyOn(Bun, "file").mockReturnValueOnce(marker);
	const deadline = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
	const probes = roster.map(account => ({
		home: account.home,
		started: Promise.withResolvers<void>(),
		result: Promise.withResolvers<string>(),
	}));
	const read = vi.spyOn(cli, "readAgy").mockImplementation((_args, home, probeSignal) => {
		const probe = probes.find(item => item.home === home)!;
		probe.started.resolve();
		probeSignal?.addEventListener("abort", () => probe.result.reject(probeSignal.reason), { once: true });
		return probe.result.promise;
	});
	const report = nativeUsage.fetchUsage({ provider: cli.provider, credential: { type: "api_key" }, signal }, context);
	return { probes, read, report, deadline };
}

test("legacy usage overlaps four probes and keeps account numbers across failures and reordered results", async () => {
	using tmp = TempDir.createSync("antigravity-usage-");
	const { probes, read, report } = startUsage(tmp);
	await probes[0].started.promise;
	expect(read).toHaveBeenCalledTimes(4);
	probes[2].result.resolve(usage);
	await probes[4].started.promise;
	expect(read).toHaveBeenCalledTimes(5);
	probes[1].result.reject(new Error("CLI unavailable"));
	await probes[5].started.promise;
	for (const probe of probes) probe.result.resolve(usage);
	const result = await report;
	expect(result?.metadata?.accountId).toBe(
		"#1 a@example.com · #2 b@example.com (unavailable) · #3 c@example.com · " +
			"#4 d@example.com · #5 e@example.com · #6 f@example.com",
	);
	expect(result?.limits.map(limit => [limit.scope.accountId, limit.label, limit.scope.tier])).toEqual([
		["usage-test-a", "#1 Gemini", "#1 Gemini"],
		["usage-test-c", "#3 Gemini", "#3 Gemini"],
		["usage-test-d", "#4 Gemini", "#4 Gemini"],
		["usage-test-e", "#5 Gemini", "#5 Gemini"],
		["usage-test-f", "#6 Gemini", "#6 Gemini"],
	]);
});

test("one deadline preserves completed limits and marks running and queued accounts unavailable", async () => {
	using tmp = TempDir.createSync("antigravity-usage-");
	const { probes, read, report, deadline } = startUsage(tmp);
	await probes[0].started.promise;
	expect(read).toHaveBeenCalledTimes(4);
	probes[1].result.resolve(usage);
	await probes[4].started.promise;
	deadline.abort();
	const result = await report;
	expect(read).toHaveBeenCalledTimes(5);
	expect(result?.limits.map(limit => limit.label)).toEqual(["#2 Gemini"]);
	expect(result?.metadata?.accountId).toBe(
		"#1 a@example.com (unavailable) · #2 b@example.com · #3 c@example.com (unavailable) · " +
			"#4 d@example.com (unavailable) · #5 e@example.com (unavailable) · #6 f@example.com (unavailable)",
	);
});

test("caller cancellation rejects legacy usage instead of returning a partial report", async () => {
	using tmp = TempDir.createSync("antigravity-usage-");
	const caller = new AbortController();
	const { probes, read, report } = startUsage(tmp, caller.signal);
	await probes[0].started.promise;
	expect(read).toHaveBeenCalledTimes(4);
	probes[0].result.resolve(usage);
	await probes[4].started.promise;
	const reason = new Error("usage cancelled");
	caller.abort(reason);
	await expect(report).rejects.toBe(reason);
	expect(read).toHaveBeenCalledTimes(5);
});

test("legacy usage returns null on total failure and refreshes without reusing the failed probe", async () => {
	using tmp = TempDir.createSync("antigravity-usage-");
	const marker = Bun.file(tmp.join("omp-login"));
	vi.spyOn(Bun, "file").mockReturnValue(marker);
	const account = roster[0];
	vi.spyOn(accounts, "ensureAccounts").mockResolvedValue([account]);
	vi.spyOn(cli, "readAgy").mockRejectedValueOnce(new Error("CLI unavailable")).mockResolvedValueOnce(usage);
	const params = { provider: cli.provider, credential: { type: "api_key" } } as const;
	expect(await nativeUsage.fetchUsage(params, context)).toBeNull();
	const report = await nativeUsage.fetchUsage(params, context);
	expect(report?.metadata).toEqual({ accountId: account.id, email: account.email });
	expect(report?.limits.map(limit => limit.label)).toEqual(["Gemini"]);
});

test("the login marker disables legacy probes but OAuth still refreshes only the matching account", async () => {
	using tmp = TempDir.createSync("antigravity-usage-");
	const marker = Bun.file(tmp.join("omp-login"));
	await Bun.write(marker, "");
	vi.spyOn(Bun, "file").mockReturnValue(marker);
	vi.spyOn(accounts, "ensureAccounts").mockResolvedValue(roster);
	const read = vi.spyOn(cli, "readAgy").mockResolvedValue(usage);
	const provider = cli.provider;
	expect(await nativeUsage.fetchUsage({ provider, credential: { type: "api_key" } }, context)).toBeNull();
	expect(read).not.toHaveBeenCalled();
	const account = roster[1];
	const credential = { type: "oauth", accountId: account.id, email: account.email } as const;
	const report = await nativeUsage.fetchUsage({ provider, credential }, context);
	expect(read.mock.calls.map(([, home]) => home)).toEqual([account.home]);
	expect(report?.metadata).toEqual({ accountId: account.id, email: account.email });
	expect(report?.limits.map(limit => limit.label)).toEqual(["Gemini"]);
});
