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

it("rejects a credential with a broker-owned refresh token", () => {
	const doc = JSON.stringify({
		version: 1,
		credentials: [{ provider: "anthropic", credential: { ...login, refresh: "__remote__" } }],
	});
	expect(() => parseAuthExport(doc)).toThrow(AuthTransferError);
	expect(() => parseAuthExport(doc)).toThrow(/credentials\[0\] \(anthropic\).*refresh token/);
});

it("keeps a legacy refresh-less Kilo row when importing a Personal UTS credential for the same account", async () => {
	using dir = TempDir.createSync("omp-auth-transfer-kilo-");
	const store = await SqliteAuthCredentialStore.open(dir.join("target.db"));
	try {
		const legacyKilo: OAuthCredential = {
			type: "oauth",
			access: "legacy-kilo-token",
			refresh: "",
			expires: 1_900_000_000_000,
			email: "dev@example.com",
			accountId: "user-123",
		};
		const utsKilo: OAuthCredential = {
			type: "oauth",
			access: "uts-kilo-token",
			refresh: "rt-uts-kilo",
			expires: 1_900_000_000_000,
			email: "dev@example.com",
			accountId: "user-123",
			scope: "kilo-gateway:inference kilo-gateway:profile.read",
		};
		await store.upsertAuthCredential("kilo", legacyKilo);
		const doc = parseAuthExport(
			JSON.stringify({ version: 1, credentials: [{ provider: "kilo", credential: utsKilo }] }),
		);
		expect((await importAuthCredentials(store, doc)).imported).toBe(1);
		const stored = store.listAuthCredentials("kilo").map(row => row.credential);
		expect(stored).toEqual([legacyKilo, utsKilo]);
	} finally {
		store.close();
	}
});
