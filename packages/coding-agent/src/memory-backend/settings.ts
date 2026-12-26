/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import * as path from "node:path";
import { expandTilde, pathIsWithin, pathIsWithinLexical } from "@oh-my-pi/pi-utils";
import { Derived, register } from "../config/registry";
import type { Settings } from "../config/settings";
import { cfgMnemopiExcludedDirectories } from "../mnemopi/settings";
import type { MemoryBackendId } from "./types";

// Memory backend selector — picks between local memories pipeline,
// Mnemopi local SQLite, Hindsight remote memory, Sharpshooter project
// decisions, or off. The legacy
// `memories.enabled` flag is migration input only; see config/settings.ts.
// Protocol hosts (RPC/ACP) start with memory off: embedders opt in through their own settings layer.
export const cfgMemoryBackend = register({
	id: "memory.backend",
	protocolDefault: ["rpc", "acp"],
	type: "enum",
	values: ["off", "local", "hindsight", "mnemopi", "sharpshooter"] as const,
	default: "off",
	ui: {
		tab: "memory",
		group: "General",
		label: "Memory Backend",
		description: "Off, local summary pipeline, Mnemopi SQLite, Hindsight remote memory, or Sharpshooter",
		options: [
			{ value: "off", label: "Off", description: "No memory subsystem runs" },
			{ value: "local", label: "Local", description: "Local rollout summarisation pipeline (memory_summary.md)" },
			{ value: "hindsight", label: "Hindsight", description: "Vectorize Hindsight remote memory service" },
			{
				value: "mnemopi",
				label: "Mnemopi",
				description: "Local SQLite recall/retain backend with optional embeddings",
			},
			{
				value: "sharpshooter",
				label: "Sharpshooter",
				description:
					"Friction-gated project decision files (architecture/product/style), consolidated in the background",
			},
		],
	},
});

/** Whether selecting Mnemopi would leave memory off in this working directory. */
export function isMnemopiExcluded(cwd: string, directories: readonly string[]): boolean {
	return directories.some(dir => {
		if (typeof dir !== "string" || !dir.trim()) return false;
		const root = path.resolve(expandTilde(dir));
		// A launcher can canonicalize the cwd (e.g. /tmp to /private/tmp on macOS).
		return pathIsWithinLexical(root, cwd) || pathIsWithin(root, cwd, { throughMissing: true });
	});
}

type BackendInputs = readonly [backend: MemoryBackendId, directories: readonly string[], cwd: string];

class ActiveMemoryBackend extends Derived<MemoryBackendId> {
	readonly sources = [cfgMemoryBackend, cfgMnemopiExcludedDirectories];

	inputs(settings: Settings): BackendInputs {
		// A move can change the match even when both settings stay the same.
		return [cfgMemoryBackend.get(settings), cfgMnemopiExcludedDirectories.get(settings), settings.getCwd()];
	}

	compute([backend, directories, cwd]: BackendInputs): MemoryBackendId {
		return backend === "mnemopi" && isMnemopiExcluded(cwd, directories) ? "off" : backend;
	}
}

/** Backend used by the session and its tools, without changing the configured selection. */
export const cfgActiveMemoryBackend: Derived<MemoryBackendId> = new ActiveMemoryBackend();
