/**
 * The desktop's open-file dialog: Windows Forms through PowerShell, AppleScript's
 * `choose file` on macOS, zenity or kdialog on Linux. Unavailable over SSH and
 * without a display, where the dialog would open on a screen nobody sees.
 */
import { $which } from "@oh-my-pi/pi-utils";
import { $ } from "bun";

/** What the dialog came back with. */
export type FileDialogResult = { kind: "picked"; path: string } | { kind: "cancelled" } | { kind: "unavailable" };

export interface FileDialogOptions {
	readonly title: string;
	/** What the filter calls the files (`Pictures`). */
	readonly label: string;
	/** Extensions offered, without dots (`png`). */
	readonly extensions: readonly string[];
}

/** Let the user pick one existing file in the desktop's dialog. */
export async function chooseFile(options: FileDialogOptions): Promise<FileDialogResult> {
	const env = Bun.env;
	if (env.SSH_CONNECTION || env.SSH_TTY || env.SSH_CLIENT) return { kind: "unavailable" };
	const command = dialogCommand(options);
	if (!command) return { kind: "unavailable" };
	const result = await $`${command}`.quiet().nothrow();
	const picked = result.text().trim();
	return result.exitCode === 0 && picked ? { kind: "picked", path: picked } : { kind: "cancelled" };
}

function dialogCommand({ title, label, extensions }: FileDialogOptions): string[] | undefined {
	if (process.platform === "win32") {
		const powershell = $which("powershell") ?? $which("pwsh");
		if (!powershell) return undefined;
		const filter = `${label}|${extensions.map(ext => `*.${ext}`).join(";")}`;
		const script = [
			// Redirected stdout otherwise encodes in the OEM code page, mangling non-ASCII paths.
			"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
			"Add-Type -AssemblyName System.Windows.Forms",
			"$d = New-Object System.Windows.Forms.OpenFileDialog",
			`$d.Title = '${title.replaceAll("'", "''")}'`,
			`$d.Filter = '${filter.replaceAll("'", "''")}'`,
			"if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($d.FileName) }",
		].join("; ");
		return [powershell, "-NoProfile", "-NonInteractive", "-STA", "-Command", script];
	}
	if (process.platform === "darwin") {
		const types = extensions.map(ext => JSON.stringify(ext)).join(", ");
		return ["osascript", "-e", `POSIX path of (choose file with prompt ${JSON.stringify(title)} of type {${types}})`];
	}
	if (!Bun.env.DISPLAY && !Bun.env.WAYLAND_DISPLAY) return undefined;
	const zenity = $which("zenity");
	if (zenity) {
		const filter = `${label} | ${extensions.map(ext => `*.${ext}`).join(" ")}`;
		return [zenity, "--file-selection", `--title=${title}`, `--file-filter=${filter}`];
	}
	const kdialog = $which("kdialog");
	if (kdialog) {
		const filter = `${extensions.map(ext => `*.${ext}`).join(" ")}|${label}`;
		return [kdialog, "--title", title, "--getopenfilename", ".", filter];
	}
	return undefined;
}
