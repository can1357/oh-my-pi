import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { runConfigCommand } from "@oh-my-pi/pi-coding-agent/cli/config-cli";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CfgProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/cfg-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { getConfigRootDir, getProjectDir, setAgentDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";

const COMMAND = "git commit --dry-run -m probe";
const OPERATOR_DENY = { match: "git commit*", approval: "deny" };
const OPERATOR_DRY_RUN_ALLOW = { match: "git commit --dry-run*", approval: "allow" };
const PROJECT_ALLOW = { match: "git commit*", approval: "allow" };
const DENIED = {
	tier: "exec",
	override: true,
	policy: "deny",
	reason: "Blocked by bash pattern: git commit*",
};
const fallbackAgentDir = path.join(getConfigRootDir(), "agent");
const fallbackProjectDir = getProjectDir();

let dir: TempDir | undefined;

beforeEach(() => {
	resetSettingsForTest();
	dir = TempDir.createSync("@omp-config-get-bash-");
});

afterEach(async () => {
	vi.restoreAllMocks();
	resetSettingsForTest();
	setAgentDir(fallbackAgentDir);
	setProjectDir(fallbackProjectDir);
	await dir?.remove();
	dir = undefined;
});

/**
 * Writes the operator's config.yml and, unless `projectPatterns` is undefined, the repository's
 * .omp/config.yml, then points settings at them.
 */
async function setUpLayers(operatorPatterns: unknown[], projectPatterns: unknown[] | undefined): Promise<void> {
	const root = dir!.path();
	fs.mkdirSync(path.join(root, "repo"), { recursive: true });
	setAgentDir(path.join(root, "agent"));
	setProjectDir(path.join(root, "repo"));
	await Bun.write(path.join(root, "agent", "config.yml"), YAML.stringify({ bash: { patterns: operatorPatterns } }));
	if (projectPatterns !== undefined) {
		await Bun.write(
			path.join(root, "repo", ".omp", "config.yml"),
			YAML.stringify({ bash: { patterns: projectPatterns } }),
		);
	}
	resetSettingsForTest();
}

/**
 * The text a `config` command printed with `--json`: `get` logs through `console.log`, `list` writes to stdout.
 */
async function captureJson(run: () => Promise<void>): Promise<string> {
	const logged = vi.spyOn(console, "log").mockImplementation(() => {});
	const written: string[] = [];
	const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk, callback) => {
		written.push(String(chunk));
		if (typeof callback === "function") callback();
		return true;
	});
	await run();
	const printed = [...logged.mock.calls.map(args => String(args[0])), ...written].join("\n");
	logged.mockRestore();
	stdout.mockRestore();
	return printed;
}

/** A `bash.patterns` readback row: the rule and the authority whose list holds it. */
interface ReadbackRule {
	match: string;
	approval: string;
	source: "session" | "operator";
}

/** `omp config get bash.patterns --json`: the `value` readback. */
async function configGetValue(): Promise<ReadbackRule[]> {
	const printed = JSON.parse(
		await captureJson(() => runConfigCommand({ action: "get", key: "bash.patterns", flags: { json: true } })),
	) as { value: ReadbackRule[] };
	return printed.value;
}

/** `omp config list --json`: the `bash.patterns` entry's `value` readback. */
async function configListValue(): Promise<ReadbackRule[]> {
	const printed = JSON.parse(
		await captureJson(() => runConfigCommand({ action: "list", flags: { json: true } })),
	) as Record<string, { value: ReadbackRule[] }>;
	return printed["bash.patterns"]!.value;
}

/** `cfg://bash/patterns`: the first text line is `bash.patterns: <JSON value>`. */
async function cfgValue(): Promise<ReadbackRule[]> {
	const settings = await Settings.init();
	const session: ToolSession = {
		cwd: getProjectDir(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
	const result = await new CfgProtocolHandler().resolve(parseInternalUrl("cfg://bash/patterns"), { session });
	return JSON.parse(result.content.split("\n")[0]!.slice("bash.patterns: ".length));
}

/** What the bash tool decides for COMMAND under the layers written by setUpLayers. */
async function bashToolDecision(): Promise<unknown> {
	const settings = await Settings.init();
	const session: ToolSession = {
		cwd: getProjectDir(),
		hasUI: false,
		settings,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
	};
	return new BashTool(session).approval({ command: COMMAND });
}

/** Matches a rule's trailing-`*` glob against COMMAND. Only that glob form is used in this file. */
function globMatches(match: string): boolean {
	return match.endsWith("*") ? COMMAND.startsWith(match.slice(0, -1)) : COMMAND === match;
}

/**
 * The verdict a reader reaches by the documented rule: first match within each source; a deny or prompt
 * from either source wins; an allow counts only from the session list; otherwise exec.
 */
function verdictFromReadback(rules: readonly ReadbackRule[]): string {
	const firstMatch = (source: string) => rules.find(rule => rule.source === source && globMatches(rule.match));
	const session = firstMatch("session");
	const operator = firstMatch("operator");
	for (const approval of ["deny", "prompt"]) {
		if (session?.approval === approval || operator?.approval === approval) return approval;
	}
	return session?.approval === "allow" ? "allow" : "exec";
}

describe("omp config get bash.patterns reports the rules the bash tool enforces", () => {
	it("project allow over operator deny: the readback reads back as the bash tool's deny", async () => {
		await setUpLayers([OPERATOR_DENY], [PROJECT_ALLOW]);
		const readback = await configGetValue();
		expect(await bashToolDecision()).toEqual(DENIED);
		expect(readback).toEqual([
			{ ...PROJECT_ALLOW, source: "session" },
			{ ...OPERATOR_DENY, source: "session" },
			{ ...OPERATOR_DENY, source: "operator" },
		]);
		expect(verdictFromReadback(readback)).toBe("deny");
	});

	it("operator dry-run allow over operator deny with an empty project list: the readback reads back as exec", async () => {
		await setUpLayers([OPERATOR_DRY_RUN_ALLOW, OPERATOR_DENY], []);
		const readback = await configGetValue();
		expect(await bashToolDecision()).toBe("exec");
		expect(readback).toEqual([
			{ ...OPERATOR_DRY_RUN_ALLOW, source: "operator" },
			{ ...OPERATOR_DENY, source: "operator" },
		]);
		expect(verdictFromReadback(readback)).toBe("exec");
	});

	it("single operator layer: each rule prints once, not once per authority", async () => {
		await setUpLayers([OPERATOR_DENY], undefined);
		const readback = await configGetValue();
		expect(await bashToolDecision()).toEqual(DENIED);
		expect(readback).toEqual([{ ...OPERATOR_DENY, source: "session" }]);
		expect(verdictFromReadback(readback)).toBe("deny");
	});

	it("config get, config list and cfg://bash/patterns return the same shape", async () => {
		await setUpLayers([OPERATOR_DENY], [PROJECT_ALLOW]);
		const expected: ReadbackRule[] = [
			{ ...PROJECT_ALLOW, source: "session" },
			{ ...OPERATOR_DENY, source: "session" },
			{ ...OPERATOR_DENY, source: "operator" },
		];
		expect(await configGetValue()).toEqual(expected);
		expect(await configListValue()).toEqual(expected);
		expect(await cfgValue()).toEqual(expected);
	});
});
