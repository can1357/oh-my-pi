import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	advisorConfigFilePath,
	type AdvisorSyncBacklog,
	discoverAdvisorConfigs,
	getOrCreateAdvisorProviderSessionId,
	loadWatchdogConfigFile,
	resolveAdvisorConfigEditPath,
	saveWatchdogConfigFile,
	serializeWatchdogConfig,
	slugifyAdvisorName,
} from "../../src/advisor/config";
import type { WatchdogConfigDoc } from "@oh-my-pi/pi-coding-agent/advisor/advisor-config-types";

let tmp: string;
let agentDir: string;
let file: string;

beforeEach(async () => {
	tmp = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-advisor-config-"));
	await fsp.mkdir(path.join(tmp, ".git"));
	// Empty agent dir so the user-level search path can't pick up a real ~/.omp/WATCHDOG.yml.
	agentDir = await fsp.mkdtemp(path.join(os.tmpdir(), "omp-advisor-agentdir-"));
	file = path.join(tmp, "WATCHDOG.yml");
});

afterEach(async () => {
	await fsp.rm(tmp, { recursive: true, force: true });
	await fsp.rm(agentDir, { recursive: true, force: true });
});

const writeYaml = (...lines: string[]) => Bun.write(file, lines.join("\n"));
const discover = () => discoverAdvisorConfigs(tmp, agentDir);

/** Discovery and the editor loader must agree on what survives and what they warn about. */
async function expectBothLoaders(names: string[], warnings: string[]) {
	const discovered = await discover();
	const edited = await loadWatchdogConfigFile(file);
	for (const result of [discovered, { advisors: edited.advisors, warnings: edited.warnings ?? [] }]) {
		expect(result.advisors.map(a => a.name)).toEqual(names);
		expect(result.warnings).toHaveLength(warnings.length);
		warnings.forEach((warning, i) => expect(result.warnings[i]).toContain(warning));
	}
}

describe("discoverAdvisorConfigs", () => {
	it("parses advisors, the model thinking suffix, cadence, tool filtering, and shared instructions", async () => {
		await writeYaml(
			"instructions: Shared baseline for all advisors.",
			"maxNotesPerUpdate: 4",
			"advisors:",
			"  - name: Architecture",
			"    model: x-ai/grok-code-fast:high",
			"    reviewMode: agent-end",
			"    reviewInterval: 3",
			"    instructions: Watch module boundaries.",
			"    maxNotesPerUpdate: 5",
			"  - name: Security Reviewer",
			"    tools: [read, definitely-not-a-tool]",
			"  - name: No Tools",
			"    tools: []",
			"  - name: Invalid Only",
			"    tools: [reed]",
			"  - name: Numeric Threshold",
			"    syncBacklog: 3",
		);
		const { advisors, sharedInstructions, sharedMaxNotesPerUpdate } = await discover();
		expect(sharedInstructions).toBe("Shared baseline for all advisors.");
		expect(sharedMaxNotesPerUpdate).toBe(4);
		expect(
			advisors.map(
				({
					name,
					model,
					reviewMode,
					reviewInterval,
					instructions,
					tools,
					maxNotesPerUpdate,
				}): Record<string, unknown> => ({
					name,
					model,
					reviewMode,
					reviewInterval,
					instructions,
					tools,
					maxNotesPerUpdate,
				}),
			),
		).toEqual([
			// The model selector (incl. the `:high` thinking suffix) is stored verbatim.
			{
				name: "Architecture",
				model: "x-ai/grok-code-fast:high",
				reviewMode: "agent-end",
				reviewInterval: 3,
				instructions: "Watch module boundaries.",
				maxNotesPerUpdate: 5,
			},
			// Unknown/non-read-only tools drop; an explicit empty list differs from an invalid-only one.
			{ name: "Security Reviewer", tools: ["read"] },
			{ name: "No Tools", tools: [] },
			{ name: "Invalid Only" },
			{ name: "Numeric Threshold" },
		]);
		// Unquoted YAML thresholds parse as numbers and normalize to the string enum.
		expect(advisors.at(-1)?.syncBacklog).toBe("3");
	});

	it.each([
		["malformed YAML", "advisors: [unclosed bracket", "failed to parse YAML"],
		["a non-list advisors field", "advisors: not-an-array", "advisors must be a list"],
		["a non-mapping document", "- just\n- a\n- list\n", "expected a YAML mapping"],
	])("reports %s without throwing", async (_label, yaml, warning) => {
		await writeYaml(yaml);
		await expectBothLoaders([], [warning]);
		expect((await discover()).sharedInstructions).toBeUndefined();
	});

	it("drops only malformed entries and reports one warning per problem", async () => {
		await writeYaml(
			"advisors:",
			"  - name: Good",
			"    reviewMode: agent-end",
			"    syncBacklog: '3'",
			"    scope: main",
			"  - name: Bad Mode",
			"    reviewMode: every-step",
			"  - name: Bad Interval",
			"    reviewInterval: 0",
			"  - name: Bad Value",
			"    syncBacklog: sometimes",
			"  - name: Bad Threshold",
			"    syncBacklog: 2",
			"  - name: Bad Scope",
			"    scope: worker-only",
		);
		await expectBothLoaders(
			["Good"],
			['"Bad Mode"', '"Bad Interval"', '"Bad Value"', '"Bad Threshold"', '"Bad Scope"'],
		);
	});

	it("rejects malformed review intervals consistently during discovery and editing", async () => {
		for (const interval of ["-1", "1.5", "'3'", ".nan", ".inf", "9007199254740992"]) {
			await writeYaml("advisors:", "  - name: Invalid", `    reviewInterval: ${interval}`);
			await expectBothLoaders([], ['"Invalid"']);
		}
	});

	it("returns an empty roster when no config file exists", async () => {
		expect(await discover()).toMatchObject({ advisors: [], sharedInstructions: undefined });
	});
});

describe("slugifyAdvisorName", () => {
	it("lowercases, collapses non-alphanumeric runs, and falls back to 'advisor'", () => {
		expect(slugifyAdvisorName("Security Reviewer")).toBe("security-reviewer");
		expect(slugifyAdvisorName("  Arch/Boundaries!  ")).toBe("arch-boundaries");
		expect(slugifyAdvisorName("!!!")).toBe("advisor");
	});
});

describe("getOrCreateAdvisorProviderSessionId", () => {
	const sessionA = "018f8f5d-75b0-7cc6-8a6f-2f1c0b8e4c9d";
	const sessionB = "018f8f5d-75b1-7cc6-8a6f-2f1c0b8e4c9d";

	it("memoizes one generated UUIDv7 per primary session and advisor slug", () => {
		const generated = ["7b1a", "7b1b", "7b1c"].map(part => `0193c8f2-${part}-7c4d-9e2f-123456789abc`);
		let next = 0;
		const ids = new Map<string, string>();
		const get = (session: string, slug: string) =>
			getOrCreateAdvisorProviderSessionId(ids, session, slug, () => {
				const id = generated[next++];
				if (!id) throw new Error("unexpected generator call");
				return id;
			});
		expect(get(sessionA, "architecture")).toBe(generated[0]);
		expect(get(sessionA, "architecture")).toBe(generated[0]);
		expect(get(sessionA, "security")).toBe(generated[1]);
		expect(get(sessionB, "architecture")).toBe(generated[2]);
		expect(next).toBe(3);
	});

	it("rejects generated values that are not UUIDv7", () => {
		expect(() =>
			getOrCreateAdvisorProviderSessionId(
				new Map(),
				sessionA,
				"architecture",
				() => "550e8400-e29b-41d4-a716-446655440000",
			),
		).toThrow("non-UUIDv7");
	});
});

describe("WATCHDOG.yml file round-trip", () => {
	const doc: WatchdogConfigDoc = {
		instructions: 'Shared baseline.\n\nSecond line with: a colon and "quotes".',
		maxNotesPerUpdate: 3,
		advisors: [
			{
				name: "Architecture",
				model: "x-ai/grok-code-fast:high",
				reviewMode: "agent-end",
				reviewInterval: 3,
				instructions: "Watch module boundaries.\nReport coupling.",
				maxNotesPerUpdate: 5,
			},
			{ name: "Security", tools: ["read", "grep"], reviewInterval: 2 },
		],
	};

	it.each<[string, WatchdogConfigDoc, boolean?]>([
		["multiline and special characters", doc],
		[
			"positive safe-integer interval boundaries",
			{
				advisors: [
					{ name: "Minimum", reviewInterval: 1 },
					{ name: "Maximum", reviewInterval: Number.MAX_SAFE_INTEGER },
				],
			},
		],
		[
			"significant leading whitespace and trailing newlines",
			{
				instructions: "  indented first line\nplain second line\n\n",
				advisors: [{ name: "Whitespace", instructions: "\n  indented after blank\nplain" }],
			},
			// Discovery trims instructions; only the editor must keep them byte-exact.
			false,
		],
		["an explicit empty tools list", { advisors: [{ name: "No Tools", tools: [] }, { name: "Default Tools" }] }],
		[
			"explicit and absent enabled flags",
			{ advisors: [{ name: "On", enabled: true }, { name: "Off", enabled: false }, { name: "Default" }] },
		],
		[
			"explicit off/strict and inherited syncBacklog",
			{
				advisors: [
					{ name: "Never Wait", syncBacklog: "off" },
					{ name: "Gate Final", reviewMode: "agent-end", syncBacklog: "strict" },
					{ name: "Inherit" },
				],
			},
		],
		[
			"scope and includeReasoning",
			{
				advisors: [
					{ name: "Main Only", scope: "main", includeReasoning: true },
					{ name: "Subagent Evidence Only", scope: "subagent", includeReasoning: false },
					{ name: "Both Scopes", scope: "all" },
					{ name: "Default Scope" },
				],
			},
		],
	])("round-trips %s through save, editing, and discovery", async (_label, input, viaDiscovery = true) => {
		await saveWatchdogConfigFile(file, input);
		expect(await loadWatchdogConfigFile(file)).toEqual(input);
		if (!viaDiscovery) return;
		const keys = [...new Set(input.advisors.flatMap(a => Object.keys(a)))];
		const discovered: unknown[] = (await discover()).advisors.map(a =>
			Object.fromEntries(keys.map(k => [k, a[k as keyof typeof a]])),
		);
		expect(discovered).toEqual(input.advisors);
	});

	it("serializes hand-editable block-style YAML, emitting only explicit optional fields", () => {
		const text = serializeWatchdogConfig(doc);
		expect(text).not.toMatch(/^\{/);
		expect(text).toContain("reviewMode: agent-end");
		expect(text).toContain('instructions: |2-\n  Shared baseline.\n  \n  Second line with: a colon and "quotes".');
		expect(text).toContain("    instructions: |2-\n      Watch module boundaries.\n      Report coupling.");
		expect(text).not.toContain("\\n");

		const flags = serializeWatchdogConfig({
			advisors: [
				{ name: "On", enabled: true, syncBacklog: "off" },
				{ name: "Off", enabled: false, syncBacklog: "strict" },
				{ name: "Default" },
			],
		});
		expect(flags.match(/enabled: (true|false)/g)).toEqual(["enabled: true", "enabled: false"]);
		expect(flags.match(/syncBacklog: \S+/g)).toEqual(['syncBacklog: "off"', "syncBacklog: strict"]);
		expect(serializeWatchdogConfig({ advisors: [] })).toBe("");
	});

	it("rejects invalid values on save without replacing the existing roster", async () => {
		await saveWatchdogConfigFile(file, doc);
		const invalid = [
			...[0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1].map(reviewInterval => ({
				name: "Invalid",
				reviewInterval,
			})),
			{ name: "Invalid", syncBacklog: "sometimes" as AdvisorSyncBacklog },
		];
		for (const advisor of invalid) {
			await expect(saveWatchdogConfigFile(file, { advisors: [advisor] })).rejects.toThrow();
			expect(await loadWatchdogConfigFile(file)).toEqual(doc);
		}
	});

	it("removes the file when the doc is empty so legacy discovery resumes", async () => {
		await saveWatchdogConfigFile(file, doc);
		await saveWatchdogConfigFile(file, { advisors: [] });
		expect(await Bun.file(file).exists()).toBe(false);
		expect(await loadWatchdogConfigFile(file)).toEqual({ advisors: [] });
	});

	it("resolves project and user scope paths", () => {
		const dirs = { projectDir: "/repo", agentDir: "/home/.omp" };
		expect(advisorConfigFilePath("project", dirs)).toBe(path.join("/repo", "WATCHDOG.yml"));
		expect(advisorConfigFilePath("user", dirs)).toBe(path.join("/home/.omp", "WATCHDOG.yml"));
	});
});

describe("resolveAdvisorConfigEditPath", () => {
	it.each([
		[[], "WATCHDOG.yml"],
		[["WATCHDOG.yaml"], "WATCHDOG.yaml"],
		[["WATCHDOG.yml", "WATCHDOG.yaml"], "WATCHDOG.yml"],
	])("with existing %j edits %s", async (existing, expected) => {
		for (const name of existing) await Bun.write(path.join(tmp, name), "advisors: []\n");
		expect(await resolveAdvisorConfigEditPath("project", { projectDir: tmp, agentDir: tmp })).toBe(
			path.join(tmp, expected),
		);
	});
});
