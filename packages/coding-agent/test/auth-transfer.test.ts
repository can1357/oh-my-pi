import { expect, it } from "bun:test";
import { type AuthCredential, type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import {
	AuthTransferError,
	exportAuthCredentials,
	importAuthCredentials,
	parseAuthExport,
} from "@oh-my-pi/pi-coding-agent/commands/auth";
import { TempDir } from "@oh-my-pi/pi-utils";

const apiKey: AuthCredential = { type: "api_key", key: "test-laptop-key" };
const login: OAuthCredential = {
	type: "oauth",
	access: "test-access",
	refresh: "test-refresh",
	expires: 1_900_000_000_000,
	email: "dev@example.com",
	accountId: "acct-1",
};
const other = { ...login, email: "other@example.com", accountId: "acct-2" };

it.each([[false], [true]])(
	"round-trips refreshable credentials and replaces matching accounts (seeded: %s)",
	async seeded => {
		using dir = TempDir.createSync("omp-auth-transfer-");
		const laptop = await SqliteAuthCredentialStore.open(dir.join("laptop.db"));
		const cloud = await SqliteAuthCredentialStore.open(dir.join("cloud.db"));
		try {
			await laptop.upsertAuthCredential("openai", apiKey);
			await laptop.upsertAuthCredential("anthropic", login);
			if (seeded) {
				await cloud.upsertAuthCredential("openai", { type: "api_key", key: "old-key" });
				await cloud.upsertAuthCredential("anthropic", {
					...login,
					access: "stale-access",
					refresh: "stale-refresh",
				});
				await cloud.upsertAuthCredential("anthropic", other);
			}
			const doc = parseAuthExport(JSON.stringify(exportAuthCredentials(laptop)));
			expect((await importAuthCredentials(cloud, doc)).imported).toBe(2);
			const stored = (provider: string) => cloud.listAuthCredentials(provider).map(row => row.credential);
			expect(stored("openai")).toEqual([apiKey]);
			expect(stored("anthropic")).toEqual(seeded ? expect.arrayContaining([login, other]) : [login]);
			expect(stored("anthropic")).toHaveLength(seeded ? 2 : 1);
		} finally {
			laptop.close();
			cloud.close();
		}
	},
);

it("imports same-email ChatGPT registrations without merging distinct client IDs", async () => {
	using dir = TempDir.createSync("omp-auth-registration-import-");
	const store = await SqliteAuthCredentialStore.open(dir.join("auth.db"));
	try {
		const first = { ...login, issuer: "https://auth.openai.com", subject: "subject", clientId: "client-a" };
		const second = { ...first, access: "second-access", clientId: "client-b" };
		await store.upsertAuthCredential("openai-chatgpt", first);
		await importAuthCredentials(
			store,
			parseAuthExport(
				JSON.stringify({
					version: 1,
					credentials: [{ provider: "openai-chatgpt", credential: second }],
				}),
			),
		);
		expect(store.listAuthCredentials("openai-chatgpt").map(row => row.credential)).toEqual([first, second]);
	} finally {
		store.close();
	}
});

it("rejects a credential with a broker-owned refresh token", () => {
	const doc = JSON.stringify({
		version: 1,
		credentials: [{ provider: "anthropic", credential: { ...login, refresh: "__remote__" } }],
	});
	expect(() => parseAuthExport(doc)).toThrow(AuthTransferError);
	expect(() => parseAuthExport(doc)).toThrow(/credentials\[0\] \(anthropic\).*refresh token/);
});
