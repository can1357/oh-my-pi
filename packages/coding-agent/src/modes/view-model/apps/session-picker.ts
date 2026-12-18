import {
	type SessionListing,
	type SessionSelectorEntry,
	type SessionSelectorLaunchOptions,
} from "../overlays/session-selector";

/** Presentation and capability controls for the standalone session picker. */
export interface SessionPickerOptions<
	T extends SessionSelectorEntry = SessionSelectorEntry,
> extends SessionSelectorLaunchOptions {
	/** Complete listing replacing the preliminary `sessions` once it settles. */
	completeSessions?: Promise<T[]>;
	/** Every project's sessions (Tab), already listed; absent: the host lists them on first Tab. */
	allSessions?: SessionListing<T>;
	/** Heading in place of `Resume Session`; the scope still follows it. */
	title?: string;
	allowDelete?: boolean;
	/** Rename the selected session; resolve with the title as stored, or null when it did not happen. */
	onRename?: (session: T, title: string) => Promise<string | null>;
	historySearch?: boolean;
	pinnedIds?: ReadonlySet<string>;
}
