import * as path from "node:path";
import type { Env } from "@oh-my-pi/pi-tui/driver/mux/detect";
import { launchError, parseJson, runStep } from "./shared";
import type { SupportedMultiplexerCapabilities, TerminalLaunchBackend, TerminalLaunchProvider } from "./types";

const capabilities = {
	displayName: "Rex",
	supported: true,
	pane: { displayName: "pane", target: false, direction: ["right", "left", "up", "down"], focus: true },
	window: { displayName: "tab", target: false, focus: true },
} as const satisfies SupportedMultiplexerCapabilities;

export function resolveRexBlock(environment: Env): string | undefined {
	return environment.REX_BLOCK?.trim() || undefined;
}

const launchRex: TerminalLaunchBackend<"rex", typeof capabilities> = async (
	request,
	{ environment, platform, runCli },
) => {
	const block = resolveRexBlock(environment);
	if (!block) throw launchError(request, "target", "Rex launch requires REX_BLOCK.");

	const operation = request.placement === "pane" ? "split" : "run";
	const binDir = environment.REX_BIN_DIR?.trim();
	const executable = binDir ? path.join(binDir, platform === "win32" ? "rex.exe" : "rex") : "rex";
	const argv = [executable, "--autostart=false", operation];
	if (request.placement === "pane") {
		const direction =
			request.direction === "up" ? "above" : request.direction === "down" ? "below" : request.direction;
		argv.push("-b", block, "--split", direction ?? "right");
	} else {
		// A full block ID also identifies its owning Rex session.
		argv.push("-s", block);
	}
	if (request.focus === false) argv.push("--focus=false");
	// Rex loads the login environment and still passes the command as argv.
	argv.push("-c", request.cwd, "--json", "--", ...request.command);

	const stdout = await runStep(request, operation, argv, request.cwd, runCli);
	const { block_ids: ids } = parseJson(request, operation, stdout);
	const id: unknown = Array.isArray(ids) ? ids[0] : undefined;
	if (typeof id !== "string" || !id.startsWith("block:")) {
		throw launchError(request, operation, "Rex did not return a new block ID.");
	}
	return { multiplexer: "rex", placement: request.placement, id };
};

export const rexLaunchProvider: TerminalLaunchProvider<"rex", typeof capabilities> = {
	capabilities,
	launch: launchRex,
};
