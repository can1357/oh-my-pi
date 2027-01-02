import { cfgBinjaInstall } from "../binja/install";
import { Derived } from "../config/registry";
import type { Settings } from "../config/settings";
import { ghidraHostSupported } from "../ghidra/platform";
import { cfgIdaInstall } from "../ida/install";
import { radare2Available } from "../radare2/install";
import { cfgRadare2R2Path } from "../radare2/settings";
import type { DisasmBackendId } from "./backend";
import { cfgDisassembler } from "./settings";

type BackendInputs = readonly [
	choice: DisasmBackendId | "auto" | "none",
	install: string | undefined,
	r2Path: string | undefined,
];

class ActiveBackend extends Derived<DisasmBackendId | undefined> {
	readonly sources = [
		cfgDisassembler,
		...cfgIdaInstall.sources,
		...cfgBinjaInstall.sources,
		cfgRadare2R2Path,
	];

	inputs(settings: Settings): BackendInputs {
		const choice = cfgDisassembler.get(settings);
		const r2Path = cfgRadare2R2Path.get(settings);
		// Install discovery probes the filesystem. Auto tries IDA, then radare2,
		// then provisionable Ghidra; Binary Ninja is strictly opt-in because its
		// licence may not allow headless use.
		if (choice === "auto" || choice === "ida") return [choice, cfgIdaInstall.get(settings), r2Path];
		if (choice === "binja") return [choice, cfgBinjaInstall.get(settings), r2Path];
		return [choice, undefined, r2Path];
	}

	compute([choice, install, r2Path]: BackendInputs): DisasmBackendId | undefined {
		if (choice === "none") return undefined;
		if (choice === "binja" || choice === "ida") return install !== undefined ? choice : undefined;
		// An explicit choice never falls back to another backend.
		if (choice === "radare2") return radare2Available(r2Path) ? choice : undefined;
		if (choice === "auto") {
			if (install !== undefined) return "ida";
			if (radare2Available(r2Path)) return "radare2";
		}
		return ghidraHostSupported() ? "ghidra" : undefined;
	}
}

/** Backend serving explicit read analysis and eval's dsm namespace; undefined leaves metadata-only reads. */
export const cfgDisasmBackend: Derived<DisasmBackendId | undefined> = new ActiveBackend();
