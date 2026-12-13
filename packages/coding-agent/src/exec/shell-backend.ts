import { resolveWindowsPowerShell, type WindowsPowerShellEdition } from "@oh-my-pi/pi-utils/procmgr";
import type { Settings } from "../config/settings";
import { cfgShellBackendSelection, type ShellBackendSelectionSettings } from "./settings";

export type ShellBackendKind = "bash" | "powershell" | "configured";
export type ResolvedPowerShellEdition = Exclude<WindowsPowerShellEdition, "auto">;

export type ShellBackendUnavailableReason =
	| "unsupported-platform"
	| "configured-shell-missing"
	| "powershell-edition-unavailable";

export interface PowerShellUnavailable {
	reason: ShellBackendUnavailableReason;
	message: string;
}

export interface BashShellBackendResolution {
	status: "ready";
	backend: "bash";
	/** Diagnostic details when PowerShell was considered before the bash fallback. */
	powerShell?: PowerShellUnavailable;
}

export interface PowerShellBackendResolution {
	status: "ready";
	backend: "powershell";
	edition: ResolvedPowerShellEdition;
	requestedEdition: WindowsPowerShellEdition;
	shellPath: string;
}

export interface ConfiguredShellBackendResolution {
	status: "ready";
	backend: "configured";
	shellPath: string;
}

export interface UnavailableShellBackendResolution {
	status: "unavailable";
	backend: ShellBackendKind;
	reason: ShellBackendUnavailableReason;
	message: string;
}

export type ShellBackendResolution =
	| BashShellBackendResolution
	| PowerShellBackendResolution
	| ConfiguredShellBackendResolution
	| UnavailableShellBackendResolution;

/** Environment/injection seam for backend resolution; production callers normally pass no overrides. */
export interface ResolveShellBackendOptions {
	platform?: NodeJS.Platform;
	env?: Record<string, string | undefined>;
	resolvePowerShell?: PowerShellExecutableResolver;
}

export type PowerShellExecutableResolver = (
	edition: WindowsPowerShellEdition,
	env: Record<string, string | undefined>,
) => string | undefined;

const POWERSHELL_EDITION_ORDER: ResolvedPowerShellEdition[] = ["7", "5.1"];

function powerShellEditionLabel(edition: ResolvedPowerShellEdition): string {
	return edition === "7" ? "PowerShell 7 (pwsh)" : "Windows PowerShell 5.1 (powershell.exe)";
}

function readyBash(powerShell?: PowerShellUnavailable): BashShellBackendResolution {
	if (!powerShell) return { status: "ready", backend: "bash" };
	return { status: "ready", backend: "bash", powerShell };
}

function configuredBackend(shellPath: string): ConfiguredShellBackendResolution {
	return { status: "ready", backend: "configured", shellPath };
}

function unavailable(
	backend: ShellBackendKind,
	reason: ShellBackendUnavailableReason,
	message: string,
): UnavailableShellBackendResolution {
	return { status: "unavailable", backend, reason, message };
}

function powerShellUnavailableMessage(requestedEdition: WindowsPowerShellEdition): PowerShellUnavailable {
	if (requestedEdition === "auto") {
		return {
			reason: "powershell-edition-unavailable",
			message:
				"No supported PowerShell executable was found; auto discovery tries PowerShell 7 (pwsh), then Windows PowerShell 5.1.",
		};
	}
	return {
		reason: "powershell-edition-unavailable",
		message: `${powerShellEditionLabel(requestedEdition)} was requested by shell.powerShell.edition, but no executable was found.`,
	};
}

function probePowerShell(
	requestedEdition: WindowsPowerShellEdition,
	options: Required<Pick<ResolveShellBackendOptions, "env" | "resolvePowerShell">>,
): PowerShellBackendResolution | { status: "unavailable"; unavailable: PowerShellUnavailable } {
	const editions: ResolvedPowerShellEdition[] =
		requestedEdition === "auto" ? POWERSHELL_EDITION_ORDER : [requestedEdition];
	for (const edition of editions) {
		const shellPath = options.resolvePowerShell(edition, options.env);
		if (!shellPath) continue;
		return { status: "ready", backend: "powershell", edition, requestedEdition, shellPath };
	}
	return { status: "unavailable", unavailable: powerShellUnavailableMessage(requestedEdition) };
}

/**
 * Resolve the shell backend implied by operator/user settings without starting a process.
 *
 * Backward-compatibility contract:
 * - `shell.default: "bash"` always selects the existing bash path.
 * - `shell.default: "configured"` requires explicit `shellPath` and does not reinterpret it.
 * - `shell.default: "auto"` keeps explicit `shellPath` authoritative; otherwise non-Windows
 *   stays on bash, while native Windows tries PowerShell before falling back to bash.
 *
 * Standalone `omp shell` consumes this resolution directly. Interactive `!` commands use
 * {@link isInteractivePowerShellEligible}, which keeps them behind the `powershell.enabled` opt-in.
 */
export function resolveShellBackend(
	selection: ShellBackendSelectionSettings,
	options: ResolveShellBackendOptions = {},
): ShellBackendResolution {
	const platform = options.platform ?? process.platform;
	const env = options.env ?? Bun.env;
	const resolvePowerShell = options.resolvePowerShell ?? resolveWindowsPowerShell;

	if (selection.default === "bash") return readyBash();

	if (selection.default === "configured") {
		if (!selection.shellPath) {
			return unavailable(
				"configured",
				"configured-shell-missing",
				'shell.default is "configured" but shellPath is not set.',
			);
		}
		return configuredBackend(selection.shellPath);
	}

	if (selection.default === "powershell") {
		if (platform !== "win32") {
			return unavailable(
				"powershell",
				"unsupported-platform",
				`shell.default is "powershell", but native PowerShell execution is available only on Windows (current platform: ${platform}).`,
			);
		}
		const probed = probePowerShell(selection.powerShellEdition, { env, resolvePowerShell });
		if (probed.status === "ready") return probed;
		return unavailable("powershell", probed.unavailable.reason, probed.unavailable.message);
	}

	// auto: preserve the historical explicit-shellPath override before considering PowerShell.
	if (selection.shellPath) return configuredBackend(selection.shellPath);
	if (platform !== "win32") return readyBash();

	const probed = probePowerShell(selection.powerShellEdition, { env, resolvePowerShell });
	if (probed.status === "ready") return probed;
	return readyBash(probed.unavailable);
}

export function isInteractivePowerShellEligible(
	selection: ShellBackendSelectionSettings,
	powerShellEnabled: boolean,
	options: ResolveShellBackendOptions = {},
): boolean {
	if (!powerShellEnabled) return false;
	const platform = options.platform ?? process.platform;
	if (platform !== "win32") return false;
	return resolveShellBackend(selection, options).backend === "powershell";
}

/** Resolve the effective backend selection from a Settings object. */
export function resolveShellBackendFromSettings(
	settings: Settings,
	options: ResolveShellBackendOptions = {},
): ShellBackendResolution {
	return resolveShellBackend(cfgShellBackendSelection.get(settings), options);
}
