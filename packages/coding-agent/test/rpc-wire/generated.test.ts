import * as path from "node:path";
import { describe, expect, test } from "bun:test";
import { isJsonSchemaValueValid } from "@oh-my-pi/pi-ai/utils/schema";
import { REMOTE_REFRESH_SENTINEL } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { toLogoutAccounts } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/logout";
import { generateRpcArtifacts } from "../../scripts/gen-rpc";
import type { LogoutAccount } from "../../src/modes/rpc/wire/rpc-wire.generated";

describe("RPC wire artifacts", () => {
	test("committed schema bundle and generated clients match a fresh `bun run gen:rpc`", async () => {
		for (const [file, contents] of generateRpcArtifacts()) {
			expect(await Bun.file(file).text(), file).toBe(contents);
		}
	});

	test("a manage-only Kilo logout account payload validates against the wire schema", async () => {
		const bundle = JSON.parse(
			await Bun.file(path.join(import.meta.dir, "../../src/modes/rpc/wire/rpc-wire.schema.json")).text(),
		) as { $defs: Record<string, unknown> };
		const [account] = toLogoutAccounts("kilo", [
			{
				id: 1,
				provider: "kilo",
				disabledCause: null,
				credential: {
					type: "oauth",
					access: "synthetic-access",
					refresh: REMOTE_REFRESH_SENTINEL,
					expires: Date.now() + 60_000,
					accountId: "broker-user",
					email: "person@example.com",
				},
			},
		]);
		if (!account) throw new Error("expected one logout account");
		// Broker-held row: Manage only, no Disconnect label to offer.
		expect(account.connection?.disconnectLabel).toBeUndefined();
		expect(account.connection?.manage?.url).toBe("https://uts.kiloapps.io/signin/apps");
		const wireAccount: LogoutAccount = account;
		expect(isJsonSchemaValueValid(bundle.$defs.LogoutAccount, wireAccount, bundle)).toBe(true);
		expect(isJsonSchemaValueValid(bundle.$defs.GetLogoutAccountsResult, { accounts: [wireAccount] }, bundle)).toBe(
			true,
		);
	});
});
