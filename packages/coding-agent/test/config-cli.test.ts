import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { getProjectDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { expectConfigExit, runConfig, runConfigJson, useTempAgentDir } from "./helpers/ucodingagen22";

const agentDir = useTempAgentDir("omp-config-cli-");
const cliEntry = path.join(import.meta.dir, "..", "src", "cli.ts");

async function runCliProcess(args: string[], env: Record<string, string>) {
	const proc = Bun.spawn([process.execPath, cliEntry, ...args], {
		stdout: "pipe",
		stderr: "pipe",
		// A lone delimiter names no overlay yet stays set, so `.env` files cannot fill it at startup.
		env: { ...process.env, NO_COLOR: "1", PI_CODING_AGENT_DIR: agentDir(), PI_CONFIG_FILES: path.delimiter, ...env },
	});
	const [exitCode, output, error] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return { exitCode, output, error };
}

describe("config CLI schema coverage", () => {
	it("renders record settings as JSON with their record type in text output", async () => {
		const line = (await runConfig({ action: "list", flags: {} })).split("\n").find(l => l.includes("modelRoles ="));
		expect(line).toMatch(/modelRoles = \{.*\}.*\(record\)/);
		expect(line).not.toContain("[object Object]");
	});

	it.each([
		["modelRoles", '{"default":"claude-opus-4-6"}', "record", { default: "claude-opus-4-6" }],
		["providers.maxInFlightRequests", '{"openai":2.8,"anthropic":1}', "record", { openai: 2, anthropic: 1 }],
		["enabledModels", '["claude-opus-4-6","gpt-5.3-codex"]', "array", ["claude-opus-4-6", "gpt-5.3-codex"]],
		["compaction.idleThresholdTokens", "300000", "number", 300000],
		["compaction.idleTimeoutSeconds", "600", "number", 600],
		["defaultThinkingLevel", "max", "enum", "max"],
	])("sets and gets %s from %s", async (key, value, type, expected) => {
		await runConfig({ action: "set", key, value, flags: { json: true } });
		expect(await runConfigJson({ action: "get", key, flags: {} })).toMatchObject({ key, type, value: expected });
	});

	it.each([
		[
			"providers.maxInFlightRequests",
			'{"openai":"2","anthropic":0}',
			"Provider request limits must be positive numbers: openai, anthropic",
		],
		[
			"statusLine.leftSegments",
			'["modle","git"]',
			'Unknown status line segment: "modle". Valid status line segments: pi, status, model',
		],
	])("rejects invalid %s values", async (key, value, message) => {
		await expectConfigExit({ action: "set", key, value, flags: { json: true } }, message);
	});

	it("fully flushes JSON larger than a pipe buffer", async () => {
		const { exitCode, output, error } = await runCliProcess(["config", "list", "--json"], {});
		expect([exitCode, error]).toEqual([0, ""]);
		expect(Buffer.byteLength(output)).toBeGreaterThan(65_536);
		expect(JSON.parse(output)).toMatchObject({ modelRoles: { type: "record" } });
	});

	it("reports the value written to config.yml and the layer that still overrides it", async () => {
		const overlayPath = path.join(agentDir(), "overlay.yml");
		await Bun.write(overlayPath, "compaction:\n  enabled: false\n");
		const previousConfigFiles = process.env.PI_CONFIG_FILES;
		process.env.PI_CONFIG_FILES = overlayPath;
		try {
			expect(await runConfigJson({ action: "set", key: "compaction.enabled", value: "true", flags: {} })).toEqual({
				key: "compaction.enabled",
				value: true,
				overriddenBy: "overlay",
			});
		} finally {
			if (previousConfigFiles === undefined) delete process.env.PI_CONFIG_FILES;
			else process.env.PI_CONFIG_FILES = previousConfigFiles;
		}
	});

	it("loads PI_CONFIG_FILES overlays in path-list order", async () => {
		const overlays = ["high", "max"].map(level => path.join(agentDir(), `${level}-overlay.yml`));
		await Promise.all(
			overlays.map(file => Bun.write(file, `defaultThinkingLevel: ${path.basename(file, "-overlay.yml")}\n`)),
		);
		const { exitCode, output, error } = await runCliProcess(["config", "get", "defaultThinkingLevel", "--json"], {
			PI_CONFIG_FILES: overlays.join(path.delimiter),
		});
		expect([exitCode, error]).toEqual([0, ""]);
		expect(JSON.parse(output)).toMatchObject({ key: "defaultThinkingLevel", value: "max", type: "enum" });
	});
});

describe("config list --scope", () => {
	let projectDir: TempDir;
	const originalProjectDir = getProjectDir();
	const writeConfigs = (global: string, project = "defaultThinkingLevel: high\n") =>
		Promise.all([
			Bun.write(path.join(agentDir(), "config.yml"), global),
			Bun.write(path.join(projectDir.path(), ".omp", "config.yml"), project),
		]);
	const listLayer = (scope: "global" | "project") =>
		runConfigJson<Record<string, Record<string, unknown>>>({ action: "list", flags: { scope } });

	beforeEach(() => {
		projectDir = TempDir.createSync("omp-config-cli-project-");
		setProjectDir(projectDir.path());
	});

	afterEach(async () => {
		setProjectDir(originalProjectDir);
		await projectDir.remove().catch(() => {});
	});

	it("lists only the keys the global file sets, path-scoped entries as written", async () => {
		await writeConfigs(
			[
				"enabledModels:",
				"  - anthropic/claude-sonnet-4-5",
				`  - path: ${projectDir.path()}`,
				"    models: [openai/gpt-5]",
				"compaction:",
				"  enabled: false",
				"hindsight:",
				"  apiToken: secret-token",
				"",
			].join("\n"),
		);
		const layer = await listLayer("global");
		expect(Object.keys(layer).toSorted()).toEqual(["compaction.enabled", "enabledModels", "hindsight.apiToken"]);
		expect(layer.enabledModels.value).toEqual([
			"anthropic/claude-sonnet-4-5",
			{ path: projectDir.path(), models: ["openai/gpt-5"] },
		]);
		expect(layer["compaction.enabled"]).toMatchObject({ value: false, type: "boolean" });
		expect(layer["hindsight.apiToken"]).toEqual({ redacted: true, type: "string", description: expect.any(String) });
		for (const key in layer) expect(layer[key]).not.toHaveProperty("source");
	});

	it("lists the project layer of the current directory", async () => {
		await writeConfigs(
			"compaction:\n  enabled: false\n",
			"defaultThinkingLevel: high\nenabledModels: [openai/gpt-5]\n",
		);
		expect(await listLayer("project")).toEqual({
			defaultThinkingLevel: expect.objectContaining({ value: "high" }),
			enabledModels: expect.objectContaining({ value: ["openai/gpt-5"], type: "array" }),
		});
	});

	it("prints the layer's keys in text output and masks credentials", async () => {
		await writeConfigs("compaction:\n  enabled: false\nhindsight:\n  apiToken: secret-token\n");
		const text = await runConfig({ action: "list", flags: { scope: "global" } });
		expect(text).toContain("compaction.enabled = false");
		expect(text).toContain("hindsight.apiToken = ********");
		expect(text).not.toContain("secret-token");
		expect(text).not.toContain("defaultThinkingLevel");
	});

	it("rejects --scope on actions other than list", async () => {
		await expectConfigExit({ action: "set", key: "compaction.enabled", value: "false", flags: { scope: "project" } });
	});
});

describe("a setting read from one fixed config", () => {
	const key = "judgment.pruneCache";
	// The daemon falls back to config.yaml; naming config.yml alone would make its users shadow their config.
	const note = expect.stringContaining(
		`${path.join(os.homedir(), ".omp", "agent", "config.yml")} (or config.yaml when that is missing)`,
	);

	it("names that file when another agent directory or an overlay supplies the value, and stays out of the panel", async () => {
		// This agent directory is not the config root's own, so the saved value does not count.
		expect(await runConfigJson({ action: "set", key, value: "true", flags: {} })).toEqual({ key, value: true, note });
		expect(await Bun.file(path.join(agentDir(), "config.yml")).text()).toContain("pruneCache: true");

		resetSettingsForTest();
		const overlay = path.join(agentDir(), "overlay.yml");
		await Bun.write(overlay, "judgment:\n  pruneCache: false\n");
		expect(await runConfigJson({ action: "get", key, flags: { config: [overlay] } })).toMatchObject({
			value: false,
			note,
		});
		const listed = await runConfigJson({ action: "list", flags: {} });
		expect(listed[key]).toMatchObject({ value: false, note });
		expect(createSettingsHost().entries.map(entry => entry.path)).not.toContain(key);
	});
});
