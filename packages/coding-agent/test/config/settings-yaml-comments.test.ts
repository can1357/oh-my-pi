import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgThemeDark } from "@oh-my-pi/pi-coding-agent/modes/settings";
import { getProjectAgentDir } from "@oh-my-pi/pi-utils";
import { readYaml, useSettingsSandbox } from "../helpers/tcodingagen35-settings";

// A hand-maintained config like the one in #11477: comments, a quoted scalar, blank lines, a list
// level with its key, and a trailing newline.
const HAND_WRITTEN = `# omp global config, hand maintained
# fallback ladder documented below
modelRoles:
  default: anthropic/claude-fable-5-1:xhigh   # daily driver

# deny floor, keep in step with dotfiles
bash:
  patterns:
  - match: "git push --force*"
    approval: deny
defaultThinkingLevel: high
`;

describe("Settings config.yml comment preservation (#11477)", () => {
	const box = useSettingsSandbox();
	const load = () => Settings.init({ cwd: box.cwd, agentDir: box.agentDir });
	const readText = () => fs.readFileSync(box.configPath, "utf8");

	it("keeps comments, quoting, blank lines and list style across a role write and a setting write", async () => {
		await Bun.write(box.configPath, HAND_WRITTEN);
		const settings = await load();

		settings.setModelRole("smol", "anthropic/claude-haiku-4-5");
		cfgThemeDark.set(settings, "titanium");
		await settings.flush();

		expect(readText()).toBe(`# omp global config, hand maintained
# fallback ladder documented below
modelRoles:
  default: anthropic/claude-fable-5-1:xhigh # daily driver
  smol: anthropic/claude-haiku-4-5

# deny floor, keep in step with dotfiles
bash:
  patterns:
  - match: "git push --force*"
    approval: deny
defaultThinkingLevel: high
theme:
  dark: titanium
`);
	});

	it("keeps the file's own indentation when it nests by four spaces", async () => {
		const source =
			"# note\nmodelRoles:\n    default: a/b\nbash:\n    patterns:\n        - match: x\n          approval: deny\n";
		await Bun.write(box.configPath, source);
		const settings = await load();

		settings.setModelRole("smol", "c/d");
		await settings.flush();

		expect(readText()).toBe(source.replace("a/b\n", "a/b\n    smol: c/d\n"));
	});

	it("rewrites only the replaced value, and removes only the cleared entry", async () => {
		await Bun.write(box.configPath, HAND_WRITTEN);
		const settings = await load();

		settings.setModelRole("default", "openai/gpt-5");
		settings.setModelRole("smol", "openai/gpt-5-mini");
		await settings.flush();
		settings.setModelRole("smol", undefined);
		await settings.flush();

		expect(readText()).toBe(HAND_WRITTEN.replace("anthropic/claude-fable-5-1:xhigh   #", "openai/gpt-5 #"));
	});

	it("keeps the project config's comments on a project role write", async () => {
		const projectConfig = path.join(getProjectAgentDir(box.cwd), "config.yml");
		const source = "# project pins\nmodelRoles:\n  plan: openai/plan # keep\n";
		await Bun.write(projectConfig, source);
		const settings = await load();

		settings.setProjectModelRole("slow", "openai/project");
		await settings.flush();

		expect(fs.readFileSync(projectConfig, "utf8")).toBe(`${source}  slow: openai/project\n`);
	});

	it("replaces an aliased mapping it cannot edit through", async () => {
		await Bun.write(box.configPath, "shared: &roles\n  default: a/b\nmodelRoles: *roles\n");
		const settings = await load();

		settings.setModelRole("smol", "c/d");
		await settings.flush();

		expect(await readYaml(box.configPath)).toEqual({
			shared: { default: "a/b" },
			modelRoles: { default: "a/b", smol: "c/d" },
		});
	});
});
