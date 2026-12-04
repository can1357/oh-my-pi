import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { clearCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildSessionOptions } from "@oh-my-pi/pi-coding-agent/main";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

let kit: LeanSessionKit;

beforeEach(() => {
	kit = new LeanSessionKit("@pi-agent-name-flag-");
	clearCache();
});

afterEach(async () => {
	clearCache();
	await kit[Symbol.asyncDispose]();
});

/** Starts a session from CLI argv whose agentDir holds a `main`-scoped and an `implementer`-scoped rule. */
async function promptFor(argv: string[]): Promise<string> {
	const agentDir = kit.dir.join("agent");
	await Bun.write(`${agentDir}/rules/main-only.md`, "---\nalwaysApply: true\nagents: main\n---\nMAIN_ONLY_RULE\n");
	await Bun.write(
		`${agentDir}/rules/implementer.md`,
		"---\nalwaysApply: true\nagents: [implementer, reviewer]\n---\nIMPLEMENTER_RULE\n",
	);
	fs.mkdirSync(kit.dir.join("project"), { recursive: true });
	const settings = Settings.isolated({ "compaction.enabled": false });
	const options = await buildSessionOptions(
		parseArgs(argv),
		[],
		SessionManager.inMemory(),
		kit.modelRegistry,
		settings,
	);
	const session = await kit.start({ ...options, cwd: kit.dir.join("project"), agentDir, settings });
	return session.systemPrompt.join("\n");
}

describe("--agent-name", () => {
	it("scopes rules to the named agent instead of main", async () => {
		const prompt = await promptFor(["--mode", "rpc", "--agent-name", "Implementer"]);
		expect(prompt).toContain("IMPLEMENTER_RULE");
		expect(prompt).not.toContain("MAIN_ONLY_RULE");
	});

	it("keeps main rule scoping when omitted", async () => {
		const prompt = await promptFor(["--mode", "rpc"]);
		expect(prompt).toContain("MAIN_ONLY_RULE");
		expect(prompt).not.toContain("IMPLEMENTER_RULE");
	});
});
