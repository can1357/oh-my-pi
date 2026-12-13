/** @jsxImportSource @oh-my-pi/pi-tui */
import { registerToolPresenter } from "./registry";
import { shellPresenter } from "./bash";

export interface PowerShellArgs {
	readonly command?: string;
	readonly timeout?: number;
}

export const powerShellPresenter = shellPresenter<PowerShellArgs>({
	title: () => "PowerShell",
	command: args => args?.command,
	header: false,
});

registerToolPresenter("powershell", powerShellPresenter);
