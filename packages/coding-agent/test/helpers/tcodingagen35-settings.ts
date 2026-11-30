import { afterEach, beforeEach } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./settings-test-state";

/** Per-test settings sandbox: an isolated temp root holding `agent/` and `project/`. */
export interface SettingsSandbox {
	agentDir: string;
	cwd: string;
	configPath: string;
	path(...parts: string[]): string;
}

/** Registers hooks that give each test fresh dirs and restore global settings state, env, and mocks after it. */
export function useSettingsSandbox(): SettingsSandbox {
	let state: SettingsTestState | undefined;
	let tempDir: TempDir | undefined;
	const box: SettingsSandbox = {
		agentDir: "",
		cwd: "",
		configPath: "",
		path: (...parts) => path.join(tempDir?.path() ?? "", ...parts),
	};
	beforeEach(() => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("@pi-settings-");
		box.agentDir = box.path("agent");
		box.cwd = box.path("project");
		box.configPath = path.join(box.agentDir, "config.yml");
		for (const dir of [box.agentDir, box.cwd]) fs.mkdirSync(dir, { recursive: true });
	});
	afterEach(() => {
		restoreSettingsTestState(state);
		state = undefined;
		AgentStorage.close();
		// SQLite keeps agent.db open until GC finalizes its statements; Windows cannot delete an open file.
		Bun.gc(true);
		tempDir?.removeSync();
	});
	return box;
}

export const writeYaml = (file: string, value: unknown): Promise<number> => Bun.write(file, YAML.stringify(value));

export const readYaml = async (file: string): Promise<unknown> => YAML.parse(await Bun.file(file).text());
