import { cmuxLaunchProvider } from "./cmux";
import { herdrLaunchProvider } from "./herdr";
import { orcaLaunchProvider } from "./orca";
import { tmuxLaunchProvider } from "./tmux";
import type {
	SupportedMultiplexerCapabilities,
	TerminalLaunchProviderId,
	UnsupportedMultiplexerCapabilities,
} from "./types";
import { wincLaunchProvider } from "./winc";
import { zellijLaunchProvider } from "./zellij";

/**
 * Launch provider for every recognized multiplexer or outer terminal. Supported
 * entries carry the capability metadata that drives request construction and
 * user-facing names plus their backend; unsupported entries stay explicit so
 * adding a multiplexer requires an intentional launch decision.
 */
export const terminalLaunchProviders = {
	herdr: herdrLaunchProvider,
	tmux: tmuxLaunchProvider,
	screen: {
		capabilities: {
			displayName: "screen",
			supported: false,
			reason: "screen has no supported native launch command.",
		},
	},
	zellij: zellijLaunchProvider,
	cmux: cmuxLaunchProvider,
	wmux: {
		capabilities: {
			displayName: "wmux",
			supported: false,
			reason: "wmux launch is not implemented by this API.",
		},
	},
	orca: orcaLaunchProvider,
	winc: wincLaunchProvider,
} as const satisfies Record<
	TerminalLaunchProviderId,
	{ capabilities: SupportedMultiplexerCapabilities | UnsupportedMultiplexerCapabilities }
>;

/** Canonical launch capabilities and presentation metadata, keyed by provider. */
export const terminalLaunchCapabilities = Object.fromEntries(
	Object.entries(terminalLaunchProviders).map(([multiplexer, provider]) => [multiplexer, provider.capabilities]),
) as { [M in TerminalLaunchProviderId]: (typeof terminalLaunchProviders)[M]["capabilities"] };
