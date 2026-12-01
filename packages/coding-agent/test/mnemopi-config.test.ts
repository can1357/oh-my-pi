import { expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { loadMnemopiConfig, type MnemopiBackendConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getMemoriesDir, TempDir } from "@oh-my-pi/pi-utils";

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

it("defaults to one preview window without filtering recall results", () => {
	expect(config({})).toMatchObject({ previewWindows: 1, minWindowCoverage: 0 });
});

it.each([
	[-2, -0.5, 1, 0],
	[8, 1.5, 5, 1],
	[2.9, 0.35, 2, 0.35],
] as const)("bounds recall preview settings %s and %s", (windows, coverage, previewWindows, minWindowCoverage) => {
	expect(config({ "mnemopi.previewWindows": windows, "mnemopi.minWindowCoverage": coverage })).toMatchObject({
		previewWindows,
		minWindowCoverage,
	});
});

it("shows separate passages and filters weak matches in scoped recall when configured", async () => {
	await loadMnemopi();
	const dir = TempDir.createSync("@mnemopi-preview-config-");
	const settings = Settings.isolated({
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.previewWindows": 3,
		"mnemopi.minWindowCoverage": 0.4,
	});
	const sessionId = "preview-config";
	const state = new MnemopiSessionState({
		sessionId,
		config: loadMnemopiConfig(settings, dir.path()),
		session: { sessionId, settings } as never,
	});
	try {
		const filler = "General notes from the weekly planning meeting. ".repeat(45);
		const strong = state.rememberScoped({
			content: `${filler}Orchard pruning needs clean shears. ${filler}Orchard irrigation uses drip. ${filler}`,
		});
		const weak = state.rememberScoped({ content: "Orchard pruning appears in the planning agenda." });
		const query = "orchard pruning shears irrigation drip";
		const unfiltered = await state.memory.recallEnhanced(query, 5, { queryEmbedding: null });
		expect(unfiltered.map(row => row.id)).toContain(weak);
		const results = await state.collectScopedRecallResults(query);
		expect(results.find(row => row.id === strong)?.content).toMatch(/clean shears[\s\S]*\n\[…\]\n[\s\S]*uses drip/);
		expect(results.map(row => row.id)).not.toContain(weak);
	} finally {
		await state.dispose({ consolidate: false, retain: false });
		await dir.remove();
	}
});

it("does not report a change when a delivered multi-passage preview is reused", async () => {
	await loadMnemopi();
	const dir = TempDir.createSync("@mnemopi-preview-resume-");
	const sessionManager = SessionManager.create(dir.path(), dir.join("sessions"));
	const settings = Settings.isolated({
		"mnemopi.scoping": "global",
		"mnemopi.dbPath": dir.join("mnemopi.db"),
		"mnemopi.noEmbeddings": true,
		"mnemopi.llmMode": "none",
		"mnemopi.autoRecall": true,
		"mnemopi.recallRelevance": "off",
		"mnemopi.previewWindows": 3,
	});
	const sessionId = sessionManager.getSessionId();
	const state = new MnemopiSessionState({
		sessionId,
		config: loadMnemopiConfig(settings, dir.path()),
		session: { sessionId, settings, sessionManager } as never,
	});
	try {
		const filler = "General notes from the weekly planning meeting. ".repeat(45);
		state.rememberScoped(
			`${filler}Orchard pruning needs clean shears. ${filler}Orchard irrigation uses drip. ${filler}`,
		);
		const query = "orchard pruning shears irrigation drip";
		const first = await state.beforeAgentStartPrompt(query, undefined, text => text);
		expect(first?.context).toMatch(/clean shears[\s\S]*\[…\][\s\S]*uses drip/);
		expect(first?.commit()).toBe(true);
		sessionManager.appendMessage({ role: "user", content: query, timestamp: Date.now() });
		state.resetConversationTracking();
		const resumed = await state.beforeAgentStartPrompt(query);
		expect(resumed?.context).toBe(first?.context);
		expect(resumed?.notice).toBeUndefined();
	} finally {
		await state.dispose({ consolidate: false });
		await dir.remove();
	}
});
