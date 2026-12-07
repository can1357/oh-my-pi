import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { clearCache } from "@oh-my-pi/pi-coding-agent/capability/fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { __resetDirsFromEnvForTests, setAgentDir } from "@oh-my-pi/pi-utils";
import { LeanSessionKit } from "./helpers/sdk-lean-session";

const ENV_KEYS = ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;
const originalEnv = ENV_KEYS.map(key => [key, process.env[key]] as const);
const toolSource = (name: string) => `export default api => ({
	name: ${JSON.stringify(name)},
	description: "agentDir fixture",
	parameters: api.arktype({}),
	async execute() { return { content: [{ type: "text", text: "ok" }] }; },
});`;

let kit: LeanSessionKit;

beforeEach(() => {
	kit = new LeanSessionKit("@pi-agent-dir-rules-");
	// The process-global agent dir: a session given its own agentDir must not read it.
	setAgentDir(kit.dir.join("default-agent"));
	clearCache();
});

afterEach(async () => {
	for (const [key, value] of originalEnv) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	__resetDirsFromEnvForTests();
	clearCache();
	await kit[Symbol.asyncDispose]();
});

/** Writes `file` with `scoped`/`fallback` bodies under the scoped and default agent dirs, then starts a session. */
async function startScoped(file: string, scoped: string, fallback: string, discovery = false) {
	const agentDir = kit.dir.join("scoped-agent");
	await Bun.write(path.join(agentDir, file), scoped);
	await Bun.write(kit.dir.join("default-agent", file), fallback);
	fs.mkdirSync(kit.dir.join("project"));
	return kit.start({
		cwd: kit.dir.join("project"),
		agentDir,
		settings: Settings.isolated({ "compaction.enabled": false }),
		disableExtensionDiscovery: !discovery,
	});
}

describe("createAgentSession with agentDir", () => {
	it.each([
		{ lane: "rules/ directory", file: "rules/marker.md", body: (m: string) => `---\nalwaysApply: true\n---\n${m}\n` },
		{ lane: "RULES.md", file: "RULES.md", body: (m: string) => `${m}\n` },
	])("loads user rules from its agentDir's $lane, not the default agent dir", async ({ file, body }) => {
		const session = await startScoped(file, body("SCOPED_RULE"), body("DEFAULT_RULE"));
		// Session creation reads rules once; a session reset re-reads them from disk.
		for (let pass = 0; pass < 2; pass++) {
			if (pass === 1) expect(await session.newSession()).toBeTruthy();
			const prompt = session.systemPrompt.join("\n");
			expect(prompt).toContain("SCOPED_RULE");
			expect(prompt).not.toContain("DEFAULT_RULE");
		}
	});

	it("loads custom tools from its agentDir, not the default agent dir", async () => {
		const session = await startScoped(
			"tools/probe.ts",
			toolSource("scoped_agent_dir_tool"),
			toolSource("default_agent_dir_tool"),
			true,
		);
		expect(session.getAllToolNames()).toContain("scoped_agent_dir_tool");
		expect(session.getAllToolNames()).not.toContain("default_agent_dir_tool");
	});
});
