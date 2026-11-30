import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgThemeDark } from "@oh-my-pi/pi-coding-agent/modes/settings";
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

	async function loadHandWritten(): Promise<Settings> {
		fs.mkdirSync(box.agentDir, { recursive: true });
		fs.writeFileSync(box.configPath, HAND_WRITTEN);
		return Settings.loadIsolated({ agentDir: box.agentDir, cwd: box.cwd });
	}

	it("keeps the file byte for byte when the role is picked again unchanged", async () => {
		const settings = await loadHandWritten();
		settings.setModelRole("default", "openai/gpt-5-codex");
		await settings.flush();

		expect(fs.readFileSync(box.configPath, "utf8")).toBe(HAND_WRITTEN);
	});

	it("changes only the value of the picked role and keeps its inline comment", async () => {
		const settings = await loadHandWritten();
		settings.setModelRole("default", "anthropic/claude-fable-5-1");
		await settings.flush();

		expect(fs.readFileSync(box.configPath, "utf8")).toBe(
			HAND_WRITTEN.replace("openai/gpt-5-codex   # daily driver", "anthropic/claude-fable-5-1   # daily driver"),
		);
	});

	it("adds one role and leaves comments, quoting and blank lines in place", async () => {
		const settings = await loadHandWritten();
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
		const settings = await loadHandWritten();
		cfgThemeDark.set(settings, "titanium");
		await settings.flush();

		expect(fs.readFileSync(box.configPath, "utf8")).toBe(`${HAND_WRITTEN}theme:\n  dark: titanium\n`);
	});
});
