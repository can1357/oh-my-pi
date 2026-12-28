import {
	classifyMultiplexer,
	type Env,
	isHerdrDesktopTerminal,
	type MultiplexerId,
} from "@oh-my-pi/pi-tui/driver/mux/detect";
import { terminalLaunchCapabilities } from "./providers";
import type {
	TerminalLaunchMultiplexer,
	TerminalLaunchPlacement,
	TerminalLaunchPlacementInfo,
	TerminalLaunchRequest,
} from "./types";
import { validateRequest } from "./validate";

function isSupportedMultiplexer(multiplexer: MultiplexerId): multiplexer is TerminalLaunchMultiplexer {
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
 * The multiplexer that places terminal launches from `env`: the classified one (pass it when
 * already known), else Herdr in a Herdr desktop (herdr-core) terminal, which renders as a direct
 * terminal but launches through `hc`.
 */
export function detectTerminalLaunchMultiplexer(
	env: Env,
	classified: MultiplexerId | null = classifyMultiplexer(env),
): MultiplexerId | null {
	return classified ?? (isHerdrDesktopTerminal(env) ? "herdr" : null);
}

/** Resolve the provider's support and user-facing placement metadata. */
export function getTerminalLaunchPlacement(
	multiplexer: MultiplexerId | null,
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
		...(placementCapabilities.name === true ? { name: true } : {}),
	};
}

/** Build a provider-default request after checking the canonical provider and placement capabilities. */
export function createDefaultTerminalLaunchRequest(
	multiplexer: MultiplexerId | null,
	placement: TerminalLaunchPlacement,
	command: readonly string[],
	cwd: string,
	shellGrammar?: "posix",
	options?: { readonly name?: string },
): { error: string } | { request: TerminalLaunchRequest } {
	const placementInfo = getTerminalLaunchPlacement(multiplexer, placement);
	if ("error" in placementInfo) return placementInfo;

	const request = {
		multiplexer: placementInfo.multiplexer,
		placement,
		command,
		cwd,
		...(shellGrammar === undefined ? {} : { shellGrammar }),
		...(options?.name === undefined ? {} : { name: options.name }),
	} as TerminalLaunchRequest;

	try {
		validateRequest(request);
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
	return { request };
}
