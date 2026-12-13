import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	cfgOperatorShellPowerShellAllowedDirectories,
	cfgShellBackendSelection,
	cfgShellPowerShellAllowedDirectories,
	type ShellBackendSelectionSettings,
} from "@oh-my-pi/pi-coding-agent/exec/settings";
import {
	isInteractivePowerShellEligible,
	resolveShellBackend,
	resolveShellBackendFromSettings,
	type PowerShellExecutableResolver,
	type ResolvedPowerShellEdition,
} from "@oh-my-pi/pi-coding-agent/exec/shell-backend";
import { useSettingsSandbox, writeYaml } from "./helpers/tcodingagen35-settings";

const filesystemRoot = path.parse(process.cwd()).root;
const approvedWorkspaceRoot = path.join(filesystemRoot, "omp-approved-workspace");
const powerShell7Path = path.join(filesystemRoot, "Program Files", "PowerShell", "7", "pwsh.exe");
const windowsPowerShell51Path = path.join(
	filesystemRoot,
	"Windows",
	"System32",
	"WindowsPowerShell",
	"v1.0",
	"powershell.exe",
);

function selection(overrides: Partial<ShellBackendSelectionSettings> = {}): ShellBackendSelectionSettings {
	return {
		default: "auto",
		shellPath: undefined,
		powerShellEdition: "auto",
		powerShellAllowedDirectories: [],
		...overrides,
	};
}

function powerShellResolver(paths: Partial<Record<ResolvedPowerShellEdition, string>>): PowerShellExecutableResolver {
	return edition => {
		if (edition === "7") return paths["7"];
		if (edition === "5.1") return paths["5.1"];
		return paths["7"] ?? paths["5.1"];
	};
}

const noPowerShellResolver: PowerShellExecutableResolver = () => undefined;

describe("shell backend resolution", () => {
	const box = useSettingsSandbox();

	it("keeps explicit bash selection and configured shellPath behavior stable", () => {
		const configuredShell = path.join(filesystemRoot, "shells", "custom-shell.exe");
		const resolver = powerShellResolver({ "7": powerShell7Path });

		expect(
			resolveShellBackend(selection({ default: "bash", shellPath: configuredShell }), {
				platform: "win32",
				resolvePowerShell: resolver,
			}),
		).toEqual({ status: "ready", backend: "bash" });

		expect(
			resolveShellBackend(selection({ shellPath: configuredShell }), {
				platform: "win32",
				resolvePowerShell: resolver,
			}),
		).toEqual({ status: "ready", backend: "configured", shellPath: configuredShell });

		expect(
			resolveShellBackend(selection({ default: "configured" }), {
				platform: "win32",
				resolvePowerShell: resolver,
			}),
		).toMatchObject({
			status: "unavailable",
			backend: "configured",
			reason: "configured-shell-missing",
		});
	});

	it("gates interactive PowerShell routing behind opt-in and explicit shell selections", () => {
		const configuredShell = path.join(filesystemRoot, "shells", "custom-shell.exe");
		const resolver = powerShellResolver({ "7": powerShell7Path });
		const options = { platform: "win32" as const, resolvePowerShell: resolver };

		expect(isInteractivePowerShellEligible(selection(), true, options)).toBe(true);
		expect(isInteractivePowerShellEligible(selection(), false, options)).toBe(false);
		expect(isInteractivePowerShellEligible(selection({ default: "bash" }), true, options)).toBe(false);
		expect(isInteractivePowerShellEligible(selection({ shellPath: configuredShell }), true, options)).toBe(false);
		expect(
			isInteractivePowerShellEligible(
				selection({ default: "configured", shellPath: configuredShell }),
				true,
				options,
			),
		).toBe(false);
	});

	it("keeps non-Windows auto on bash and reports explicit PowerShell as unsupported", () => {
		const unexpectedProbe: PowerShellExecutableResolver = () => {
			throw new Error("PowerShell discovery must not run outside Windows");
		};

		expect(
			resolveShellBackend(selection(), {
				platform: "linux",
				resolvePowerShell: unexpectedProbe,
			}),
		).toEqual({ status: "ready", backend: "bash" });

		expect(
			resolveShellBackend(selection({ default: "powershell" }), {
				platform: "linux",
				resolvePowerShell: unexpectedProbe,
			}),
		).toMatchObject({
			status: "unavailable",
			backend: "powershell",
			reason: "unsupported-platform",
		});
	});

	it("prefers PowerShell 7 then Windows PowerShell 5.1 for Windows auto resolution", () => {
		expect(
			resolveShellBackend(selection(), {
				platform: "win32",
				resolvePowerShell: powerShellResolver({ "7": powerShell7Path, "5.1": windowsPowerShell51Path }),
			}),
		).toEqual({
			status: "ready",
			backend: "powershell",
			edition: "7",
			requestedEdition: "auto",
			shellPath: powerShell7Path,
		});

		expect(
			resolveShellBackend(selection(), {
				platform: "win32",
				resolvePowerShell: powerShellResolver({ "5.1": windowsPowerShell51Path }),
			}),
		).toMatchObject({
			status: "ready",
			backend: "powershell",
			edition: "5.1",
			shellPath: windowsPowerShell51Path,
		});

		const missing = resolveShellBackend(selection(), {
			platform: "win32",
			resolvePowerShell: noPowerShellResolver,
		});
		expect(missing).toMatchObject({ status: "ready", backend: "bash" });
		if (missing.status === "ready" && missing.backend === "bash") {
			expect(missing.powerShell).toMatchObject({ reason: "powershell-edition-unavailable" });
		}
	});

	it("does not fall back across editions when an explicit edition is unavailable", () => {
		const resolved = resolveShellBackend(selection({ default: "powershell", powerShellEdition: "7" }), {
			platform: "win32",
			resolvePowerShell: powerShellResolver({ "5.1": windowsPowerShell51Path }),
		});

		expect(resolved).toMatchObject({
			status: "unavailable",
			backend: "powershell",
			reason: "powershell-edition-unavailable",
		});
		if (resolved.status === "unavailable") expect(resolved.message).toContain("PowerShell 7");
	});

	it("does not let an approved workspace outside the executable directory block backend resolution", () => {
		const resolved = resolveShellBackend(selection({ powerShellAllowedDirectories: [approvedWorkspaceRoot] }), {
			platform: "win32",
			resolvePowerShell: powerShellResolver({ "7": powerShell7Path }),
		});

		expect(resolved).toEqual({
			status: "ready",
			backend: "powershell",
			edition: "7",
			requestedEdition: "auto",
			shellPath: powerShell7Path,
		});
	});

	it("reads working-directory roots from operator layers only and exposes the Settings integration seam", async () => {
		const projectApprovedRoot = path.join(filesystemRoot, "omp-project-approved-root");
		await writeYaml(box.configPath, {
			shell: { powerShell: { allowedDirectories: [approvedWorkspaceRoot] } },
		});
		await writeYaml(path.join(box.cwd, ".omp", "config.yml"), {
			shell: { powerShell: { allowedDirectories: [projectApprovedRoot] } },
		});

		const settings = await Settings.loadIsolated({ cwd: box.cwd, agentDir: box.agentDir });
		expect(cfgShellPowerShellAllowedDirectories.get(settings)).toEqual([projectApprovedRoot]);
		expect(cfgOperatorShellPowerShellAllowedDirectories.get(settings)).toEqual([approvedWorkspaceRoot]);
		expect(cfgShellBackendSelection.get(settings).powerShellAllowedDirectories).toEqual([approvedWorkspaceRoot]);

		const resolved = resolveShellBackendFromSettings(settings, {
			platform: "win32",
			resolvePowerShell: powerShellResolver({ "7": powerShell7Path }),
		});
		expect(resolved).toMatchObject({
			status: "ready",
			backend: "powershell",
			edition: "7",
			shellPath: powerShell7Path,
		});
	});
});
