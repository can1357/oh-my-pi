import {
	classifyMultiplexer,
	type Env,
	isHerdrDesktopTerminal,
	type MultiplexerId,
} from "@oh-my-pi/pi-tui/driver/mux/detect";
import { terminalLaunchCapabilities } from "./providers";
import { resolveRexBlock } from "./rex";
import type {
	TerminalLaunchHost,
	TerminalLaunchMultiplexer,
	TerminalLaunchPlacement,
	TerminalLaunchPlacementInfo,
	TerminalLaunchRequest,
} from "./types";
import { validateRequest } from "./validate";

function isSupportedMultiplexer(multiplexer: TerminalLaunchHost): multiplexer is TerminalLaunchMultiplexer {
	return terminalLaunchCapabilities[multiplexer].supported;
}

function supportedProvidersMessage(placement: TerminalLaunchPlacement): string {
	const providers = Object.values(terminalLaunchCapabilities)
		.filter(provider => provider.supported && provider[placement] !== undefined)
		.map(provider => provider.displayName);
	return providers.length > 0
		? `Supported ${placement} launch providers: ${providers.join(", ")}.`
		: `No supported ${placement} launch providers are configured.`;
}

/**
 * Detect the terminal launch host, preferring a multiplexer running inside a desktop
 * terminal. Herdr desktop and Rex keep the direct-terminal rendering path.
 */
export function detectTerminalLaunchMultiplexer(
	env: Env,
	classified: MultiplexerId | null = classifyMultiplexer(env),
): TerminalLaunchHost | null {
	return classified ?? (isHerdrDesktopTerminal(env) ? "herdr" : resolveRexBlock(env) ? "rex" : null);
}

/** Resolve the provider's support and user-facing placement metadata. */
export function getTerminalLaunchPlacement(
	multiplexer: TerminalLaunchHost | null,
	placement: TerminalLaunchPlacement,
): { error: string } | TerminalLaunchPlacementInfo {
	if (multiplexer === null) {
		return { error: `No terminal multiplexer was detected. ${supportedProvidersMessage(placement)}` };
	}

	if (!isSupportedMultiplexer(multiplexer)) {
		const unsupported = terminalLaunchCapabilities[multiplexer];
		return {
			error: `${unsupported.displayName} does not support terminal launches: ${unsupported.reason} ${supportedProvidersMessage(placement)}`,
		};
	}

	const provider = terminalLaunchCapabilities[multiplexer];
	const placementCapabilities = provider[placement];
	if (!placementCapabilities) {
		return {
			error: `${provider.displayName} does not support ${placement} launches. ${supportedProvidersMessage(placement)}`,
		};
	}

	const shellGrammar = "shellGrammar" in placementCapabilities ? placementCapabilities.shellGrammar : undefined;
	return {
		multiplexer,
		displayName: provider.displayName,
		placementLabel: placementCapabilities.displayName,
		...(shellGrammar === "posix" ? { shellGrammar } : {}),
	};
}

/** Build a provider-default request after checking the canonical provider and placement capabilities. */
export function createDefaultTerminalLaunchRequest(
	multiplexer: TerminalLaunchHost | null,
	placement: TerminalLaunchPlacement,
	command: readonly string[],
	cwd: string,
	shellGrammar?: "posix",
): { error: string } | { request: TerminalLaunchRequest } {
	const placementInfo = getTerminalLaunchPlacement(multiplexer, placement);
	if ("error" in placementInfo) return placementInfo;

	const request = {
		multiplexer: placementInfo.multiplexer,
		placement,
		command,
		cwd,
		...(shellGrammar === undefined ? {} : { shellGrammar }),
	} as TerminalLaunchRequest;

	try {
		validateRequest(request);
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
	return { request };
}
