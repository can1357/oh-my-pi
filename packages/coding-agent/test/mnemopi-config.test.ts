import { expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig, type MnemopiBackendConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { getMemoriesDir } from "@oh-my-pi/pi-utils";

function config(overrides: Record<string, unknown>, agentDir = "/tmp/mnemopi-config-test"): MnemopiBackendConfig {
	return loadMnemopiConfig(Settings.isolated({ "mnemopi.scoping": "global", ...overrides }), agentDir);
}

function withEnv<T>(key: string, value: string | undefined, run: () => T): T {
	const previous = Bun.env[key];
	if (value === undefined) delete Bun.env[key];
	else Bun.env[key] = value;
	try {
		return run();
	} finally {
		if (previous === undefined) delete Bun.env[key];
		else Bun.env[key] = previous;
	}
}

const configured = "openai/text-embedding-3-small";
const environment = "BAAI/bge-large-en-v1.5";
it.each([
	["en", undefined, undefined, "BAAI/bge-base-en-v1.5"],
	["multilingual", undefined, undefined, "intfloat/multilingual-e5-large"],
	["en", "  ", undefined, "BAAI/bge-base-en-v1.5"],
	["en", undefined, environment, environment],
	["en", "  ", environment, environment],
	["en", null, environment, environment],
	["multilingual", configured, environment, configured],
] as const)("resolves embedding variant %s with model %s and env %s", (variant, model, env, expected) => {
	const overrides = {
		"mnemopi.embeddingVariant": variant,
		...(model === undefined ? {} : { "mnemopi.embeddingModel": model }),
	};
	const actual = withEnv("MNEMOPI_EMBEDDING_MODEL", env, () => config(overrides).providerOptions.embeddingModel);
	expect(actual).toBe(expected);
});

it("falls back to the input-type env flag unless an explicit false suppresses it", () => {
	withEnv("MNEMOPI_EMBEDDING_INPUT_TYPE", "1", () => {
		expect(config({}).providerOptions.embeddings).toMatchObject({ inputType: true });
		expect(config({ "mnemopi.embeddingInputType": false }).providerOptions.embeddings).toMatchObject({
			inputType: false,
		});
	});
});

const agentDir = "/tmp/mnemopi-blank-db-path-test";
it.each([
	[" \t ", path.join(getMemoriesDir(agentDir), "mnemopi", "mnemopi.db")],
	["  ~/custom.db  ", path.join(os.homedir(), "custom.db")],
	["/tmp/link/../db.sqlite3", "/tmp/link/../db.sqlite3"],
] as const)("resolves dbPath %s", (dbPath, expected) => {
	expect(config({ "mnemopi.dbPath": dbPath }, agentDir).dbPath).toBe(expected);
});
