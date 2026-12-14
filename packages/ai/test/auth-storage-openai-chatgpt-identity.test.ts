import { Database } from "bun:sqlite";
import { expect, it } from "bun:test";
import { type OAuthCredential, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { diskAuthFixture, oauthCredential } from "./helpers/uai1";

it("replaces only the matching ChatGPT registration and persists both renewable sessions across reopen", async () => {
	const dir = await TempDir.create();
	try {
		const dbPath = dir.join("agent.db");
		const first: OAuthCredential = {
			type: "oauth",
			issuer: "https://auth.openai.com",
			subject: "person",
			email: "person@example.test",
			clientId: "oaiapp_first",
			access: "first access",
			refresh: "first refresh",
			idToken: "first identity token",
			scope: "openid resource.invoke chatgpt.tokens.use.direct",
			expires: 1_900_000_000_000,
		};
		const second = { ...first, clientId: "oaiapp_second", access: "second access", refresh: "second refresh" };
		const renewed = {
			...first,
			email: "renamed@example.test",
			access: "renewed access",
			refresh: "rotated refresh",
			idToken: "renewed identity token",
			expires: 1_900_003_600_000,
		};
		const provider = "openai-chatgpt";
		const store = await SqliteAuthCredentialStore.open(dbPath);
		let firstId: number | null;
		try {
			const [original] = await store.upsertAuthCredential(provider, first);
			firstId = original!.id;
			await store.upsertAuthCredential(provider, second);
			await store.upsertAuthCredential(provider, renewed);
		} finally {
			store.close();
		}
		const reopened = await SqliteAuthCredentialStore.open(dbPath);
		try {
			const rows = reopened.listAuthCredentials(provider);
			expect(rows.map(row => row.credential)).toEqual([renewed, second]);
			expect(rows[0]?.id).toBe(firstId);
		} finally {
			reopened.close();
		}
	} finally {
		await dir.remove();
	}
});

const fixture = diskAuthFixture();
it.each(["one registration", "entire provider"] as const)(
	"removes previously disabled ChatGPT tokens when deleting %s",
	async mode => {
		const { store, dbPath } = fixture;
		const [row] = await store.upsertAuthCredential(
			"openai-chatgpt",
			oauthCredential("old-login", {
				clientId: "oaiapp_old",
				issuer: "https://auth.openai.com",
				subject: "person",
			}),
		);
		const id = row!.id!;
		using db = new Database(dbPath);
		db.query("UPDATE auth_credentials SET disabled_cause = ? WHERE id = ?").run("legacy refresh failure", id);
		if (mode === "one registration") expect(await store.deleteAuthCredential(id, "deleted by user")).toBe(true);
		else await store.deleteAuthCredentials("openai-chatgpt", "deleted by user");
		expect(db.query("SELECT data FROM auth_credentials WHERE provider = ?").all("openai-chatgpt")).toEqual([]);
	},
);
