import { unsetEnv } from "@oh-my-pi/pi-utils/unset-env";

/** Set by Tern on the command it runs to wake a hibernated pane's program. */
const HIBERNATE_RESUME_ENV = "TERN_HIBERNATE_RESUME";

let woke = false;

/**
 * Capture whether Tern started this process to wake a hibernated pane, and remove the variable
 * from `process.env` and the OS environment so no child takes itself for the woken program.
 */
export function captureHibernationWake(): void {
	const raw = process.env[HIBERNATE_RESUME_ENV];
	if (raw === undefined) return;
	unsetEnv([HIBERNATE_RESUME_ENV]);
	woke = raw === "1";
}

/**
 * Whether Tern woke this pane from hibernation, true for the first caller only: Tern keeps showing
 * the pane's frozen transcript until this process draws its own, so the surface's first frame
 * waits for the resumed transcript instead of an empty chat replacing it.
 */
export function takeHibernationWake(): boolean {
	const taken = woke;
	woke = false;
	return taken;
}
