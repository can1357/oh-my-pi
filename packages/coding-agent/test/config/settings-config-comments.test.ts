import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { useSettingsSandbox } from "../helpers/tcodingagen35-settings";

// A hand-maintained config: comments document the choices, quoted scalars and blank lines are part of the file.
const HAND_WRITTEN = `# omp global config, hand maintained
# fallback ladder documented below
modelRoles:
  default: openai/gpt-5-codex   # daily driver

# deny floor, keep in step with dotfiles
bash:
  patterns:
    - match: "git push --force*"
      approval: deny
`;

describe("Settings config.yml writes keep the user's text", () => {
	const box = useSettingsSandbox();

	it("adds one role and leaves comments, quoting and blank lines in place", async () => {
		fs.mkdirSync(box.agentDir, { recursive: true });
		fs.writeFileSync(box.configPath, HAND_WRITTEN);
		const settings = await Settings.loadIsolated({ agentDir: box.agentDir, cwd: box.cwd });
		settings.setModelRole("smol", "anthropic/claude-haiku-4-5");
		await settings.flush();

		expect(fs.readFileSync(box.configPath, "utf8")).toBe(
			HAND_WRITTEN.replace(
				"  default: openai/gpt-5-codex   # daily driver\n",
				"  default: openai/gpt-5-codex   # daily driver\n  smol: anthropic/claude-haiku-4-5\n",
			),
		);
	});

	it("appends a top-level setting and keeps every existing line", async () => {
		fs.mkdirSync(box.agentDir, { recursive: true });
		fs.writeFileSync(box.configPath, HAND_WRITTEN);
		const settings = await Settings.loadIsolated({ agentDir: box.agentDir, cwd: box.cwd });
		settings.set("theme.dark", "titanium");
		await settings.flush();

		expect(fs.readFileSync(box.configPath, "utf8")).toBe(`${HAND_WRITTEN}theme:\n  dark: titanium\n`);
	});
});
