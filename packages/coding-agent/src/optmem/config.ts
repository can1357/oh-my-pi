/**
 * OptMem backend configuration and settings.
 *
 * OptMem is one append-only identity per installation: the store lives outside
 * project scoping unless `optmem.dir` points elsewhere.
 */
import * as path from "node:path";
import { expandTilde, getMemoriesDir } from "@oh-my-pi/pi-utils";
import { register } from "../config/registry";
import type { Settings } from "../config/settings";

export const cfgOptmemDir = register({
	id: "optmem.dir",
	type: "string",
	default: undefined,
	ui: {
		tab: "memory",
		group: "OptMem",
		label: "OptMem Store",
		description:
			"Optional memory directory; a leading ~ is the home directory and a relative path resolves against the cwd. Defaults to the agent memories directory.",
		condition: "optmemActive",
	},
});

export const cfgOptmemWakeLines = register({
	id: "optmem.wakeLines",
	type: "number",
	default: 96,
	ui: {
		tab: "memory",
		group: "OptMem",
		label: "OptMem Wake Lines",
		description: "Memory context lines injected at the first prompt; a reading budget, not a storage limit.",
		condition: "optmemActive",
	},
});

export const cfgOptmemEntryBytes = register({
	id: "optmem.entryBytes",
	type: "number",
	default: 280,
	ui: {
		tab: "memory",
		group: "OptMem",
		label: "OptMem Entry Bytes",
		description: "Maximum UTF-8 bytes for one memory or summary; fixed-width records cap it at 280.",
		condition: "optmemActive",
	},
});

export const cfgOptmemAutoWake = register({
	id: "optmem.autoWake",
	type: "boolean",
	default: true,
	ui: {
		tab: "memory",
		group: "OptMem",
		label: "OptMem Auto Wake",
		description: "Inject the current memory tree into the first prompt of a main session.",
		condition: "optmemActive",
	},
});

export interface OptmemConfig {
	dir: string;
	wakeLines: number;
	entryBytes: number;
	autoWake: boolean;
}

export function loadOptmemConfig(settings: Settings, agentDir: string): OptmemConfig {
	const configured = cfgOptmemDir.get(settings)?.trim();
	const dir = configured
		? path.resolve(settings.getCwd(), expandTilde(configured))
		: path.join(getMemoriesDir(agentDir), "optmem");
	return {
		dir,
		wakeLines: Math.min(10_000, Math.max(1, Math.floor(cfgOptmemWakeLines.get(settings)))),
		entryBytes: Math.min(280, Math.max(1, Math.floor(cfgOptmemEntryBytes.get(settings)))),
		autoWake: cfgOptmemAutoWake.get(settings),
	};
}
