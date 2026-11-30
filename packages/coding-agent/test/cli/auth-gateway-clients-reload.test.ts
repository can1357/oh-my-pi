import { describe, expect, it } from "bun:test";
import { hashAuthGatewayToken } from "@oh-my-pi/pi-ai/auth-gateway";
import { createAuthGatewayClientsReloader } from "@oh-my-pi/pi-coding-agent/cli/auth-gateway-cli";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("auth-gateway serve --clients reload", () => {
	it("applies edits, refuses every client while the file is invalid, and recovers once it is fixed", async () => {
		using dir = TempDir.createSync("@omp-gateway-clients-");
		const file = dir.join("clients.json");
		const original = JSON.stringify({ ci: { tokenSha256: hashAuthGatewayToken("ci-token") } });
		await Bun.write(file, original);
		const applied: string[][] = [];
		const reload = createAuthGatewayClientsReloader(file, original, clients =>
			applied.push(clients.map(client => client.name)),
		);

		await reload();
		expect(applied).toEqual([]);

		await Bun.write(
			file,
			JSON.stringify({
				ci: { tokenSha256: hashAuthGatewayToken("ci-token") },
				ops: { tokenSha256: hashAuthGatewayToken("ops-token") },
			}),
		);
		await reload();
		expect(applied).toEqual([["ci", "ops"]]);

		await Bun.write(file, '{ "ci": { "tokenSha256": "');
		await reload();
		await reload();
		expect(applied).toEqual([["ci", "ops"], []]);

		// The file the gateway started with is applied again after a failure.
		await Bun.write(file, original);
		await reload();
		expect(applied).toEqual([["ci", "ops"], [], ["ci"]]);
	});
});
