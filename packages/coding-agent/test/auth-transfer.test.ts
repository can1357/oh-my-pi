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

it("omits device-bound grants on export and refuses mixed imports before writing any row", async () => {
	using dir = TempDir.createSync("omp-auth-transfer-device-bound-");
	const store = await SqliteAuthCredentialStore.open(dir.join("auth.db"));
	try {
		const grant = {
			...login,
			issuer: "https://auth.openai.com",
			subject: "subject",
			clientId: "client-a",
			idToken: "test-id",
		};
		await store.upsertAuthCredential("openai-chatgpt", grant);
		await store.upsertAuthCredential("openai", apiKey);
		const before = store.listAuthCredentials();
		expect(exportAuthCredentials(store).credentials).toEqual([{ provider: "openai", credential: apiKey }]);
		await expect(
			importAuthCredentials(store, {
				version: 1,
				credentials: [
					{ provider: "anthropic", credential: login },
					{ provider: "openai-chatgpt", credential: grant },
				],
			}),
		).rejects.toThrow(/Cannot import device-bound credentials for openai-chatgpt/);
		expect(store.listAuthCredentials()).toEqual(before);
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
