import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import { YAML } from "bun";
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

	it("fills an empty role without gluing the value to its colon or comment", async () => {
		fs.mkdirSync(box.agentDir, { recursive: true });
		fs.writeFileSync(box.configPath, "modelRoles:\n  default:   # pick one\n  smol: anthropic/claude-haiku-4-5\n");
		const settings = await Settings.loadIsolated({ agentDir: box.agentDir, cwd: box.cwd });
		settings.setModelRole("default", "openai/gpt-5-codex");
		await settings.flush();

		const text = fs.readFileSync(box.configPath, "utf8");
		expect(YAML.parse(text)).toEqual({
			modelRoles: { default: "openai/gpt-5-codex", smol: "anthropic/claude-haiku-4-5" },
		});
		expect(text).toContain("# pick one");
	});

	it("keeps a block scalar and the key after it intact when another role is written", async () => {
		const notes = "notes: |\n  keep this\n  as written\nmodelRoles:\n  default: openai/gpt-5-codex\n";
		fs.mkdirSync(box.agentDir, { recursive: true });
		fs.writeFileSync(box.configPath, notes);
		const settings = await Settings.loadIsolated({ agentDir: box.agentDir, cwd: box.cwd });
		settings.setModelRole("default", "anthropic/claude-fable-5-1");
		await settings.flush();

		expect(fs.readFileSync(box.configPath, "utf8")).toBe(
			notes.replace("openai/gpt-5-codex", "anthropic/claude-fable-5-1"),
		);
	});

	it("writes a file whose alias reads an anchored value as the settings layer reads it", async () => {
		fs.mkdirSync(box.agentDir, { recursive: true });
		fs.writeFileSync(box.configPath, "modelRoles:\n  default: &chosen openai/gpt-5-codex\n  smol: *chosen\n");
		const settings = await Settings.loadIsolated({ agentDir: box.agentDir, cwd: box.cwd });
		settings.setModelRole("default", "anthropic/claude-fable-5-1");
		await settings.flush();

		expect(YAML.parse(fs.readFileSync(box.configPath, "utf8"))).toEqual({
			modelRoles: { default: "anthropic/claude-fable-5-1", smol: "openai/gpt-5-codex" },
		});
	});

	it("appends a top-level setting and keeps every existing line", async () => {
		const settings = await loadHandWritten();
		cfgThemeDark.set(settings, "titanium");
		await settings.flush();

		expect(fs.readFileSync(box.configPath, "utf8")).toBe(`${HAND_WRITTEN}theme:\n  dark: titanium\n`);
	});
});
