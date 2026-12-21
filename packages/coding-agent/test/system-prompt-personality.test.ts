import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Personality } from "@oh-my-pi/pi-coding-agent/session/settings";
import { buildSystemPrompt } from "@oh-my-pi/pi-coding-agent/system-prompt";
import { __resetDirsFromEnvForTests, removeSyncWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import { restoreEnvValue } from "./helpers/settings-test-state";

// Distinctive line from the bundled default preset (prompts/system/personalities/default.md).
const DEFAULT_PRESET_MARKER = "Evidence-first terse engineer";
const OVERRIDE = "Follow ASD-STE100 Simplified Technical English for all responses.";
const ENV_KEYS = ["PI_CODING_AGENT_DIR", "OMP_PROFILE", "PI_PROFILE"] as const;

let tempDir = "";
let tempAgentDir = "";
let originalEnv: Array<string | undefined> = [];

beforeEach(() => {
	originalEnv = ENV_KEYS.map(key => process.env[key]);
	tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-personality-"));
	tempAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-personality-agent-"));
	setAgentDir(tempAgentDir);
});

afterEach(() => {
	ENV_KEYS.forEach((key, index) => restoreEnvValue(key, originalEnv[index]));
	__resetDirsFromEnvForTests();
	removeSyncWithRetries(tempDir);
	removeSyncWithRetries(tempAgentDir);
});

// PERSONALITY.md contract (#8528): `<agentDir>/PERSONALITY.md` replaces the selected preset's text; `none` still
// omits the block (subagents always run with `none`); an empty file falls back to the configured preset.
it.each([
	{ file: OVERRIDE, personality: "default", shown: OVERRIDE, hidden: DEFAULT_PRESET_MARKER },
	{ file: OVERRIDE, personality: "none", shown: undefined, hidden: OVERRIDE },
	{ file: "   \n", personality: "default", shown: DEFAULT_PRESET_MARKER, hidden: undefined },
	{ file: undefined, personality: "default", shown: DEFAULT_PRESET_MARKER, hidden: undefined },
] satisfies Array<{ file?: string; personality: Personality; shown?: string; hidden?: string }>)(
	"PERSONALITY.md $file with personality $personality",
	async ({ file, personality, shown, hidden }) => {
		if (file !== undefined) fs.writeFileSync(path.join(tempAgentDir, "PERSONALITY.md"), file);
		const { systemPrompt } = await buildSystemPrompt({
			cwd: tempDir,
			contextFiles: [],
			skills: [],
			rules: [],
			toolNames: [],
			personality,
			workspaceTree: { rootPath: tempDir, rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
		});
		const rendered = systemPrompt.join("\n\n");

		expect(rendered.includes("# Personality")).toBe(shown !== undefined);
		if (shown) expect(rendered).toContain(shown);
		if (hidden) expect(rendered).not.toContain(hidden);
	},
);
