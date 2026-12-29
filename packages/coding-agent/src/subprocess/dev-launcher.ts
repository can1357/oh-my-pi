import { unsetEnv } from "@oh-my-pi/pi-utils/unset-env";

/** Only the bootstrap shim captures the launcher. A direct CLI or worker must ignore inherited state. */
export let devLauncher: string | undefined;

export function captureDevLauncher(): void {
	devLauncher = process.env.OMP_DEV_LAUNCHER;
	unsetEnv(["OMP_DEV_LAUNCHER"]);
}
