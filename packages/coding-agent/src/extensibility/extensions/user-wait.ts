import { isRecord } from "@oh-my-pi/pi-utils";
import type { ExtensionUIContext } from "./types";

/**
 * What the user opens himself while a run is open. A question from any other source stops the time since the last
 * prompt, also one the app asks on its own; these do not. The user's settings, pickers and `/mcp` sign-ins are shown
 * without a wait, so they need no entry.
 */
export type UserOpened =
	/** An extension's command or shortcut, or a custom command, with the plan review it opens. */
	| "command"
	/** A link of an extension the user clicked, with the plan review it opens. */
	| "link"
	/** `/plan-review`. */
	| "plan-review"
	/** A command's terminal, which the user works in. */
	| "terminal";

export interface UserWaitOptions {
	/** A deadline settles the dialog (`ask.timeout`), possibly with nobody at the machine. */
	timed?: boolean;
	/** Not on screen until the dialog says so. */
	shownLater?: boolean;
	/** Set only for a dialog the user opened himself; left out, the dialog is a question to him. */
	userOpened?: UserOpened;
	/** The agent works on beside the dialog instead of waiting for its answer, so it can still reply to other agents. */
	agentGoesOn?: boolean;
}

/**
 * Tells whether a question is on screen, here or for a collab guest who can answer it; its wait lasts only while it
 * is, however late the question settles.
 */
export type OnScreen = (shown: boolean) => void;

/** Runs a dialog that waits for the user's answer, so its session can treat the time as the user's, not the agent's. */
export type UserWaitTracker = <T>(dialog: (onScreen: OnScreen) => Promise<T>, options?: UserWaitOptions) => Promise<T>;

/** The {@link ExtensionUIContext} methods that wait for the user's answer, with the position of their options. */
const DIALOGS: Record<string, number> = {
	select: 2,
	searchSelect: 2,
	confirm: 2,
	input: 2,
	editor: 2,
	custom: 1,
	askDialog: 1,
	formDialog: 1,
	declinableFormDialog: 1,
	approve: 1,
};

type Method = (...args: unknown[]) => unknown;

/** What each tracked UI wraps, for {@link userOpenedUI}. */
const tracked = new WeakMap<ExtensionUIContext, { ui: ExtensionUIContext; track: UserWaitTracker }>();

/**
 * The tracked `ui` for something the user opened himself: its dialogs are not questions to him. Only a terminal is
 * part of a call the agent waits for.
 */
export function userOpenedUI(ui: ExtensionUIContext, userOpened: UserOpened): ExtensionUIContext {
	const source = tracked.get(ui);
	const agentGoesOn = userOpened !== "terminal";
	return source
		? trackUserWaits(source.ui, (dialog, options) => source.track(dialog, { ...options, userOpened, agentGoesOn }))
		: ui;
}

/**
 * `ui` with each dialog run through `track`, as `timed` when its options give it a deadline (`ask.timeout`). Where the
 * host reports what is on screen ({@link ExtensionUIContext.reportsOnScreen}), a dialog is a wait only while it is;
 * elsewhere it is one until it settles. Every other member passes through. Members are read from `ui` on every
 * access, so one it replaces later is the one called.
 */
export function trackUserWaits(ui: ExtensionUIContext, track: UserWaitTracker): ExtensionUIContext {
	// Wrappers keep their identity while the member they wrap does.
	const methods = new Map<PropertyKey, { value: Method; method: Method }>();
	const proxy = new Proxy(ui, {
		get(target, property) {
			const value: unknown = Reflect.get(target, property, target);
			if (typeof value !== "function") return value;
			const cached = methods.get(property);
			if (cached?.value === value) return cached.method;
			const at = Object.hasOwn(DIALOGS, property) ? DIALOGS[property as string] : undefined;
			const method: Method =
				at === undefined
					? value.bind(target)
					: (...args) => {
							const options = isRecord(args[at]) ? args[at] : undefined;
							const timed = typeof options?.timeout === "number" && options.timeout > 0;
							if (target.reportsOnScreen !== true) return track(() => value.apply(target, args), { timed });
							const call = (onScreen: OnScreen) => {
								const passed = [...args];
								passed[at] = { ...options, onScreen };
								return value.apply(target, passed);
							};
							return track(call, { timed, shownLater: true });
						};
			methods.set(property, { value: value as Method, method });
			return method;
		},
	});
	tracked.set(proxy, { ui, track });
	return proxy;
}
