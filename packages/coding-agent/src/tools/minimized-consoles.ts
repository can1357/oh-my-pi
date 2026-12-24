import { type Accessor, signal } from "@oh-my-pi/pi-tui/reactive";

/** A minimized interactive console as its line shows it. */
export interface ConsoleLine {
	readonly id: string;
	/** The command line it runs. */
	readonly command: string;
	/** Its state: running, then how it ended (reactive). */
	readonly state: Accessor<{ readonly tone: string; readonly text: string }>;
	/** Epoch ms its clock counts from. */
	readonly start: number;
	/** Show the console's sheet again. */
	show(): void;
	/** Show the console with the question whether to force-kill the program. */
	kill(): void;
}

/**
 * The consoles whose sheet is minimized, oldest first: the interactive `bash` runner adds one while
 * its program runs on with the sheet hidden, and takes it out when the sheet shows again or the
 * program ends.
 */
export const minimizedConsoles = signal<readonly ConsoleLine[]>([]);
