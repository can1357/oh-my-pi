import { cmuxLaunchProvider } from "./cmux";
import { herdrLaunchProvider } from "./herdr";
import { orcaLaunchProvider } from "./orca";
import { rexLaunchProvider } from "./rex";
import { tmuxLaunchProvider } from "./tmux";
import type { SupportedMultiplexerCapabilities, TerminalLaunchHost, UnsupportedMultiplexerCapabilities } from "./types";
import { zellijLaunchProvider } from "./zellij";

/**
 * Launch provider for every recognized terminal launch host. Supported entries carry the
 * capability metadata that drives request construction and user-facing names
 * plus their backend; unsupported entries stay explicit so adding a multiplexer
 * requires an intentional launch decision.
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
	rex: rexLaunchProvider,
} as const satisfies Record<
	TerminalLaunchHost,
	{ capabilities: SupportedMultiplexerCapabilities | UnsupportedMultiplexerCapabilities }
>;

/** Canonical multiplexer launch capabilities and presentation metadata, keyed by multiplexer. */
export const terminalLaunchCapabilities = Object.fromEntries(
	Object.entries(terminalLaunchProviders).map(([multiplexer, provider]) => [multiplexer, provider.capabilities]),
) as { [M in TerminalLaunchHost]: (typeof terminalLaunchProviders)[M]["capabilities"] };
