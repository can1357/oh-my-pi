import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { RETRY_AFTER_WINDOW_ID, type UsageProvider, type UsageReport } from "@oh-my-pi/pi-ai/usage";
import { removeWithRetries } from "../../utils/src/temp";

const PROVIDER = "unit-retry-after";
const MODEL = "unit-model";
const HOUR = 3_600_000;

describe("usage reports derived from retry-after blocks", () => {
	let tempDir: string;
	let store: SqliteAuthCredentialStore;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-retry-after-"));
		store = await SqliteAuthCredentialStore.open(path.join(tempDir, "agent.db"));
	});

	afterEach(async () => {
		store.close();
		await removeWithRetries(tempDir);
	});

	/** Two stored keys, the session pinned to one; returns the pinned and sibling row ids. */
	async function pool(auth: AuthStorage, sessionId: string): Promise<{ pinned: number; sibling: number }> {
		await auth.credentials.set(PROVIDER, [
			{ type: "api_key", key: "key-a" },
			{ type: "api_key", key: "key-b" },
		]);
		const key = await auth.keys.get(PROVIDER, sessionId);
		const rows = store.listAuthCredentials(PROVIDER);
		const pinned = rows.find(row => row.credential.type === "api_key" && row.credential.key === key)?.id;
		const sibling = rows.find(row => row.id !== pinned)?.id;
		if (pinned === undefined || sibling === undefined) throw new Error("expected two stored keys");
		return { pinned, sibling };
	}

	async function providerReports(auth: AuthStorage): Promise<UsageReport[]> {
		return ((await auth.usage.reports()) ?? []).filter(report => report.provider === PROVIDER);
	}

	test("a model-scoped quota refusal reads as one spent account of two until its stated reset", async () => {
		const auth = new AuthStorage(store, { usageProviderResolver: () => undefined });
		const { pinned, sibling } = await pool(auth, "sess");
		expect(await providerReports(auth)).toEqual([]);

		const before = Date.now();
		await auth.limits.markReached(PROVIDER, "sess", {
			retryAfterMs: 10 * HOUR,
			providerTimed: true,
			modelScoped: true,
			modelId: MODEL,
		});
		const after = Date.now();

		const reports = await providerReports(auth);
		const limitOf = (credentialId: number) =>
			reports.find(report => report.metadata?.credentialId === credentialId)?.limits;
		const [spent] = limitOf(pinned) ?? [];
		expect(spent).toMatchObject({
			scope: { provider: PROVIDER, modelId: MODEL },
			window: { id: RETRY_AFTER_WINDOW_ID },
			amount: { usedFraction: 1 },
			status: "exhausted",
		});
		expect(spent?.window?.resetsAt).toBeGreaterThanOrEqual(before + 10 * HOUR);
		expect(spent?.window?.resetsAt).toBeLessThanOrEqual(after + 10 * HOUR);
		const [free] = limitOf(sibling) ?? [];
		expect(free).toMatchObject({ id: spent?.id, amount: { usedFraction: 0 }, status: "ok" });
		expect(free?.window?.resetsAt).toBeUndefined();
	});

	test("an auth refusal is not quota and derives nothing", async () => {
		const auth = new AuthStorage(store, { usageProviderResolver: () => undefined });
		await pool(auth, "sess");
		await auth.limits.rotate(PROVIDER, "sess", {
			error: Object.assign(new Error("401 unauthorized"), { status: 401 }),
		});
		expect(await providerReports(auth)).toEqual([]);
	});

	test("a provider with its own usage endpoint keeps only what that endpoint reports", async () => {
		const endpoint: UsageProvider = { id: PROVIDER, fetchUsage: async () => null };
		const auth = new AuthStorage(store, {
			usageProviderResolver: provider => (provider === PROVIDER ? endpoint : undefined),
		});
		await pool(auth, "sess");
		await auth.limits.markReached(PROVIDER, "sess", { retryAfterMs: 10 * HOUR, providerTimed: true });
		expect(await providerReports(auth)).toEqual([]);
	});
});
