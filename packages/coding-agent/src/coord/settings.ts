/**
 * Settings declared by this domain (see `config/registry.ts`). Declaration order is the
 * settings-panel order; `config/all-settings.ts` registers every domain.
 */
import { register } from "../config/registry";

/** One `mutex.guards` rule: a tool call it matches needs the calling agent to hold `mutex`. */
export interface MutexGuardRule {
	/** The mutex the call needs. */
	mutex: string;
	/** Tool the rule applies to, `*` for every tool; default `bash`. */
	tool?: string;
	/** Regex over the bash command, or over the JSON of another tool's arguments. */
	pattern: string;
	flags?: string;
	/** What the resource is and when to give it back, appended to the refusal. */
	message?: string;
	/** The mutex also needs a motion: holding it takes every other interactive session's `aye`. */
	motion?: boolean;
}

const NO_GUARDS: MutexGuardRule[] = [];

export const cfgMutexEnabled = register({
	id: "mutex.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Mutexes",
		description:
			"Enable the mutex tool: agents of every omp session on this machine take named locks on resources they share, and wait in line for a held one",
	},
});

export const cfgMutexGuards = register({
	id: "mutex.guards",
	type: "array",
	default: NO_GUARDS,
	merge: "prepend",
});

export const cfgMotionEnabled = register({
	id: "motion.enabled",
	type: "boolean",
	default: false,
	ui: {
		tab: "tools",
		group: "Available Tools",
		label: "Motions",
		description:
			"Enable the motion tool: a session announces an action that affects the others, and every other interactive omp session on this machine must answer aye, hold or nay before it goes ahead",
	},
});
