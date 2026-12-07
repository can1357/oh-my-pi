import { afterEach, beforeEach, expect, test } from "bun:test";
import * as path from "node:path";
import { type CustomTool, toolCapability } from "@oh-my-pi/pi-coding-agent/capability/tool";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { initializeWithSettings, loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { useTempHome, writeFiles, writeRegistry } from "../helpers/tcodingagen30-discovery-plugins";

const ctx = useTempHome("omp-claude-tools-");

beforeEach(async () => {
	resetSettingsForTest();
	await Bun.write(path.join(ctx.home, "project", ".git", "HEAD"), "");
	initializeWithSettings(await Settings.init({ inMemory: true, cwd: path.join(ctx.home, "project") }));
});
afterEach(resetSettingsForTest);

test("filters non-module files from marketplace plugin tools", async () => {
	const project = path.join(ctx.home, "project");
	const pluginPath = path.join(ctx.home, "fixture-plugin");
	await writeFiles(ctx.home, {
		"fixture-plugin/tools/plugin-tool.ts": "export default () => ({});\n",
		"fixture-plugin/tools/helper.sh": "#!/bin/sh\n",
		"fixture-plugin/tools/notes.md": "# Notes\n",
	});
	await writeRegistry(ctx.home, { "fixture@market": pluginPath });

	const result = await loadCapability<CustomTool>(toolCapability.id, { cwd: project, providers: ["claude-plugins"] });
	expect(result.warnings).toEqual([]);
	expect(result.items.map(tool => tool.name)).toEqual(["plugin-tool"]);
});
