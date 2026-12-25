import * as path from "node:path";
import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { accountId } from "../src/antigravity/cli";

async function migrate(preexisting: boolean) {
	await using tmp = await TempDir.create("antigravity-auth-migration-");
	const home = tmp.path();
	const idA = accountId("a@example.com");
	if (preexisting) {
		const state = path.join(home, ".gemini", "antigravity-accounts", idA, ".gemini", "antigravity-cli");
		await Bun.write(
			path.join(home, ".gemini", "antigravity-accounts", "accounts.json"),
			JSON.stringify([{ id: idA, email: "a@example.com" }]),
		);
		await Bun.write(
			path.join(state, "antigravity-oauth-token-unified"),
			JSON.stringify({
				token: { access_token: "newer-a", refresh_token: "newer-refresh", expiry: "2099-01-01T00:00:00Z" },
				auth_method: "consumer",
				unified: true,
				id_token_email: "a@example.com",
			}),
		);
	}
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { importLegacyAccounts, ensureAccounts } from "./src/antigravity/accounts";
const auth = await AuthStorage.create(":memory:");
try {
 await auth.credentials.set("antigravity-cli", ["a", "b"].map(name => ({
  type: "oauth", access: "legacy-" + name, refresh: "refresh-" + name, expires: Date.now() + 3600_000,
  accountId: name + name, email: name + "@example.com",
 })));
 const added = await importLegacyAccounts(auth);
 const second = await importLegacyAccounts(auth);
 const accounts = await ensureAccounts();
 const readToken = async name => JSON.parse(await Bun.file(process.env.HOME + "/.gemini/antigravity-accounts/" + (name === "a" ? "${idA}" : "${accountId("b@example.com")}") + "/.gemini/antigravity-cli/antigravity-oauth-token-unified").text());
 const a = await readToken("a");
 const b = await readToken("b");
 const legacyCount = auth.credentials.list("antigravity-cli").length;
 console.log(JSON.stringify({ added, second, count: accounts.length, a: a.token.access_token, b: b.token.access_token, authMethod: b.auth_method, unified: b.unified, legacyCount }));
} finally { auth.close(); }
`,
		],
		{
			cwd: path.resolve(import.meta.dir, ".."),
			env: { HOME: home, PATH: path.dirname(process.execPath), PI_TEST_RUNTIME: "1" },
			stdout: "pipe",
			stderr: "pipe",
			timeout: 5_000,
		},
	);
	const [code, stdout, stderr] = await Promise.all([
		child.exited,
		Bun.readableStreamToText(child.stdout),
		Bun.readableStreamToText(child.stderr),
	]);
	if (code !== 0) throw new Error(`Migration probe exited ${code}: ${stderr}`);
	return JSON.parse(stdout);
}

test("imports legacy OAuth once without browser login or duplicate accounts", async () => {
	expect(await migrate(false)).toEqual({
		added: 2,
		second: 2,
		count: 2,
		a: "legacy-a",
		b: "legacy-b",
		authMethod: "consumer",
		unified: true,
		legacyCount: 2,
	});
});

test("does not overwrite a newer token during migration", async () => {
	expect(await migrate(true)).toEqual({
		added: 1,
		second: 1,
		count: 2,
		a: "newer-a",
		b: "legacy-b",
		authMethod: "consumer",
		unified: true,
		legacyCount: 2,
	});
});
