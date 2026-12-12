/**
 * Biome diagnostics bridge between the main thread and subagent workers.
 *
 * `lsp/clients/biome-scheduler.ts` runs one native Biome scan at a time with
 * module state, and each worker loads its own copy of that module. A worker
 * therefore runs every Biome lint through main's scheduler: one native scan
 * runs per process, and requests coalesce and supersede across threads. A
 * worker that exits closes its link, which aborts the signals main imported
 * from it; its requests are then cancelled on main, which reaps their native
 * trees as for any cancelled request.
 */
import { BiomeClient, type BiomeLintRoute, setBiomeLintRoute } from "../../lsp/clients/biome-client";
import type { ThreadService } from "../services";

/** Boot globals of {@link biomeThreadService}. */
export interface BiomeServiceGlobals {
	/** Lint on main with the worker client's executable, arguments and project directory. */
	readonly lint: BiomeLintRoute;
}

function isBiomeGlobals(value: unknown): value is BiomeServiceGlobals {
	return typeof value === "object" && value !== null && typeof Reflect.get(value, "lint") === "function";
}

/** Runs each worker's Biome lints on main's process-wide scheduler. */
export const biomeThreadService: ThreadService = {
	name: "biome",

	globals(): BiomeServiceGlobals {
		return {
			// The worker's signal carries its client's lifetime, so this client needs no disposal.
			lint: ({ command, args, cwd }, filePath, signal) =>
				new BiomeClient({ command, args }, cwd).lint(filePath, signal),
		};
	},

	boot(globals: unknown): void {
		if (!isBiomeGlobals(globals)) throw new Error("biome service: boot globals lack the lint route");
		setBiomeLintRoute(globals.lint);
	},
};
