import { expect, test } from "bun:test";
import { resolveAuthBrokerConfig } from "@oh-my-pi/pi-ai/auth-broker";
import { TempDir } from "@oh-my-pi/pi-utils";
import { withEnv } from "./helpers";

const NESTED = "auth:\n  broker:\n    url: https://nested.example\n    token: nested-token\n";

test.each([
	["nested YAML keys resolve broker url and token", NESTED],
	[
		"nested value wins over the flat dotted key",
		`"auth.broker.url": https://flat.example\n"auth.broker.token": flat-token\n${NESTED}`,
	],
])("%s", async (_name, yaml) => {
	await using temp = await TempDir.create("@pi-ai-auth-broker-config-");
	await Bun.write(temp.join("config.yml"), yaml);
	await withEnv({ OMP_AUTH_BROKER_URL: undefined, OMP_AUTH_BROKER_TOKEN: undefined }, async () => {
		expect(await resolveAuthBrokerConfig({ agentDir: temp.path() })).toEqual({
			url: "https://nested.example",
			token: "nested-token",
		});
	});
});
