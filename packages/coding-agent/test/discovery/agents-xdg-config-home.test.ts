/**
 * User-level `$XDG_CONFIG_HOME/agents` discovery (#22770).
 */
import { expect, test } from "bun:test";
import * as path from "node:path";
import { type ContextFile, contextFileCapability } from "@oh-my-pi/pi-coding-agent/capability/context-file";
import { loadCapability } from "@oh-my-pi/pi-coding-agent/discovery";
import { withEnv } from "../helpers/Ucodingagen4";
import { loadProvider, useDiscoveryDirs } from "../helpers/tcodingagen30-discovery-builtin";

const dirs = useDiscoveryDirs("pi-agents-xdg-", { settings: false });

test("capability loading discovers user instructions from an absolute XDG_CONFIG_HOME", async () => {
	const xdg = path.join(dirs.root, "config");
	const file = path.join(xdg, "agents", "AGENTS.md");
	await Bun.write(file, "XDG instructions\n");

	const result = await withEnv({ XDG_CONFIG_HOME: xdg }, () =>
		loadCapability<ContextFile>(contextFileCapability.id, {
			cwd: dirs.project,
			providers: ["agents"],
			filter: item => item.path === file,
		}),
	);
	expect(result.items.map(item => [item.path, item.content])).toContainEqual([file, "XDG instructions\n"]);
});

test("user instructions in ~/.agents shadow XDG instructions", async () => {
	const xdg = path.join(dirs.root, "config");
	const homeFile = path.join(dirs.home, ".agents", "AGENTS.md");
	const xdgFile = path.join(xdg, "agents", "AGENTS.md");
	await Bun.write(homeFile, "Home instructions\n");
	await Bun.write(xdgFile, "XDG instructions\n");

	const result = await withEnv({ XDG_CONFIG_HOME: xdg }, () =>
		loadCapability<ContextFile>(contextFileCapability.id, { cwd: dirs.project, providers: ["agents"] }),
	);
	expect(result.items.map(item => item.path)).toContain(homeFile);
	expect(result.items.map(item => item.path)).not.toContain(xdgFile);
	expect(result.all.find(item => item.path === xdgFile)?._shadowed).toBe(true);
});

test.each([
	["unset", undefined],
	["relative", path.join("dotfiles", "config")],
])("%s XDG config falls back to the context home", async (_label, xdgConfigHome) => {
	const file = path.join(dirs.home, ".config", "agents", "AGENTS.md");
	await Bun.write(file, "Home config instructions\n");

	const result = await withEnv({ XDG_CONFIG_HOME: xdgConfigHome }, () =>
		loadCapability<ContextFile>(contextFileCapability.id, {
			cwd: dirs.project,
			providers: ["agents"],
			filter: item => item.path === file,
		}),
	);
	expect(result.items.map(item => [item.path, item.content])).toContainEqual([file, "Home config instructions\n"]);
});

test("an isolated context does not read the process XDG config", async () => {
	const xdg = path.join(dirs.root, "host-config");
	const hostFile = path.join(xdg, "agents", "AGENTS.md");
	const homeFile = path.join(dirs.home, ".config", "agents", "AGENTS.md");
	await Bun.write(hostFile, "Host instructions\n");
	await Bun.write(homeFile, "Isolated instructions\n");

	const items = await withEnv({ XDG_CONFIG_HOME: xdg }, () =>
		loadProvider<ContextFile>(contextFileCapability.id, "agents", {
			cwd: dirs.project,
			home: dirs.home,
			repoRoot: dirs.project,
		}),
	);
	expect(items.map(item => item.path)).toContain(homeFile);
	expect(items.map(item => item.path)).not.toContain(hostFile);
});
