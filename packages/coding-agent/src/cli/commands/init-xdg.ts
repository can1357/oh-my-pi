import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getDaemonStateDir, getLogsDir, getRunDir } from "@oh-my-pi/pi-utils";

const APP_NAME = "omp";

export async function initXdg(): Promise<void> {
	if (process.platform !== "linux" && process.platform !== "darwin") {
		console.error("XDG directory setup is only supported on Linux and macOS.");
		process.exit(1);
	}

	const dataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local/share");
	const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local/state");
	const cacheHome = process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");

	// Create exactly what the runtime resolvers select — including the
	// OMP_*/legacy/XDG-fallback branches — so initialization matches runtime.
	// (Creating the state dir is resolution-neutral: it only takes effect
	// once a daemon store is written there.)
	const dirs = [
		path.join(dataHome, APP_NAME),
		path.join(stateHome, APP_NAME),
		path.join(cacheHome, APP_NAME),
		getRunDir(),
		getLogsDir(),
		getDaemonStateDir(),
	];

	for (const dir of new Set(dirs)) {
		await fs.mkdir(dir, { recursive: true });
		console.log(`Created ${dir.replace(os.homedir(), "~")}`);
	}

	console.log("\nXDG directories initialized.");
	console.log("Logs resolve to $XDG_STATE_HOME/omp/logs (per-profile for named profiles);");
	console.log("durable daemon state (store, token, unit logs) to $XDG_STATE_HOME/omp/daemon;");
	console.log("run state (daemon socket, session leases) resolves to $XDG_RUNTIME_DIR/omp when that is set");
	console.log("(else $TMPDIR/omp on macOS, else $XDG_STATE_HOME/omp/run).");
	console.log("OMP_LOGS_DIR and OMP_RUN_DIR override both locations outright.");
	console.log("Pre-existing <config-root>/logs and <config-root>/run keep working");
	console.log("(deprecated): when both the legacy and XDG targets exist, the legacy path wins with a warning.");
	console.log("Ensure XDG_DATA_HOME, XDG_STATE_HOME, and XDG_CACHE_HOME");
	console.log("are set in your shell profile for omp to use them.");
}
