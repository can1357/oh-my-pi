/** Resolves Mistral Vibe's ACP entrypoint (`vibe-acp`) from PATH, the user's uv tool install, or an override. */
import * as os from "node:os";
import * as path from "node:path";
import { $env, $which } from "@oh-my-pi/pi-utils";

/** Explicit binary override for tests and unusual installs. */
export const VIBE_ACP_PATH_ENV = "PI_VIBE_ACP_PATH";

/** Candidate install locations outside PATH, matching `uv tool install mistral-vibe` and the Vibe installer. */
export function vibeAcpCandidates(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): string[] {
	const bin = process.platform === "win32" ? "vibe-acp.exe" : "vibe-acp";
	const candidates = [path.join(home, ".local", "bin", bin)];
	if (process.platform === "win32") {
		const appData = env.APPDATA;
		if (appData) candidates.push(path.join(appData, "uv", "tools", "mistral-vibe", "Scripts", bin));
	} else {
		candidates.push(path.join(home, ".local", "share", "uv", "tools", "mistral-vibe", "bin", bin));
	}
	return candidates;
}

/** Resolve an installed `vibe-acp`; throws an actionable error when the CLI is missing. */
export async function resolveVibeAcpBinary(): Promise<string> {
	const override = $env[VIBE_ACP_PATH_ENV];
	if (override) return override;
	const onPath = $which("vibe-acp");
	if (onPath) return onPath;
	for (const candidate of vibeAcpCandidates()) {
		if (await Bun.file(candidate).exists()) return candidate;
	}
	throw new Error(
		"Mistral Vibe CLI (`vibe-acp`) was not found. Install it with `uv tool install mistral-vibe`, or set PI_VIBE_ACP_PATH.",
	);
}
