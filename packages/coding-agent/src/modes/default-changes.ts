/**
 * The history of setting defaults that changed. A user on the defaults moves to the new one
 * silently; after the update, omp asks those whose global config explicitly sets a different value
 * whether to keep it or try the new default, recording each acknowledged default in `seenDefaults`.
 *
 * Kept free of UI/TUI imports so the cold-launch gate in `main.ts` can check
 * {@link hasPendingDefaultChanges} without loading the setup wizard barrel.
 *
 * Changing any default shown in /settings: append an entry with the old value and what users should
 * know. Changing a released default again: append another entry and keep the old one so users who
 * skipped releases still get accurate copy. `scripts/setting-defaults.ts` (part of `bun check`)
 * fails while an entry is missing or stale.
 */
import type { AnySetting, Setting } from "../config/registry";
import type { Settings } from "../config/settings";
import { cfgSeenDefaults, cfgSteeringTarget } from "./settings";

/**
 * What the question tells the user, beyond the setting's name and values. Each is a sentence or two
 * about what they will notice, not how it works inside.
 */
export interface ChangedDefaultCopy {
	/** What the setting decides. */
	readonly about: string;
	/** What omp does under the old default: shown when the user's own value is that one. */
	readonly before: string;
	/** What omp does under the new default. */
	readonly now: string;
	/** Why someone might want the new default. */
	readonly why: string;
}

/**
 * Why nobody is prompted for a change (e.g. a silent or internal change where asking would not
 * make sense). It also ends the history before it, so no later question describes a default that
 * old.
 */
export interface UnannouncedChange {
	readonly unannounced: string;
}

/** One changed default, oldest first per setting. */
export interface DefaultChange {
	readonly setting: AnySetting;
	/** The default before this change. */
	readonly previous: unknown;
	/** What the question says about the two values, or why there is no prompt. */
	readonly text: ChangedDefaultCopy | UnannouncedChange;
}

/** One prompt to present to the user for a changed default. */
export interface PendingDefaultChange {
	readonly setting: AnySetting;
	readonly current: unknown;
	readonly previous: unknown;
	readonly copy: ChangedDefaultCopy;
}

function changed<T>(
	setting: Setting<T>,
	previous: NoInfer<T>,
	text: ChangedDefaultCopy | UnannouncedChange,
): DefaultChange {
	return { setting: setting as AnySetting, previous, text };
}

/** Every change, oldest first for each setting. */
export const DEFAULT_CHANGES: readonly DefaultChange[] = [
	changed(cfgSteeringTarget, "steer", {
		about: "What happens to a message you send while omp is working.",
		before: "Your message goes straight into the running task, and omp takes it from there.",
		now: "omp answers on the side with an extra request and keeps working. Only instructions reach the task.",
		why: "You can ask a question mid-task without derailing the work or waiting for it to finish.",
	}),
];

/** Canonical representation of a default stored in `seenDefaults` and `setting-defaults.json`. */
export function storedDefault(value: unknown): unknown {
	return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

function normalizedGlobalValue(settings: Settings, setting: AnySetting): unknown {
	const raw = settings.globalValue(setting);
	if (raw === undefined) return undefined;
	const normalize = setting.definition.normalize;
	if (!normalize) return raw;
	try {
		return normalize(raw);
	} catch {
		return raw;
	}
}

/** Record that the user has seen `setting`'s current default so this change is not asked again. */
export function acknowledgeDefaultChange(settings: Settings, setting: AnySetting): void {
	cfgSeenDefaults.setEntry(settings, setting.id, storedDefault(setting.default));
}

/**
 * When `setting` has a tracked default change, mark its current default as seen. Interactive
 * config writers (`/settings`, `omp config set`) call this so explicitly setting a value under the
 * current version does not trigger a prompt on the next startup.
 */
export function acknowledgeDefaultIfTracked(
	settings: Settings,
	setting: AnySetting,
	changes: readonly DefaultChange[] = DEFAULT_CHANGES,
): void {
	if (changes.some(change => change.setting === setting)) {
		acknowledgeDefaultChange(settings, setting);
	}
}

interface AnnouncedStep {
	readonly previous: unknown;
	readonly text: ChangedDefaultCopy;
}

/** The announced steps strictly after the last `unannounced` change for a setting. */
function announcedTail(steps: readonly DefaultChange[]): AnnouncedStep[] {
	let start = 0;
	for (let i = 0; i < steps.length; i++) {
		if ("unannounced" in steps[i]!.text) start = i + 1;
	}
	const active: AnnouncedStep[] = [];
	for (let i = start; i < steps.length; i++) {
		const step = steps[i]!;
		if (!("unannounced" in step.text)) active.push({ previous: step.previous, text: step.text });
	}
	return active;
}

function resolveQuestion(
	steps: readonly DefaultChange[],
	current: unknown,
	hasSeen: boolean,
	seenValue: unknown,
	currentDefault: unknown,
): { readonly previous: unknown; readonly copy: ChangedDefaultCopy } | undefined {
	const active = announcedTail(steps);
	if (active.length === 0) return undefined;
	const latest = active[active.length - 1]!;
	// 1. If the user's configured value matches an active prior default, compare against it directly.
	let origin: AnnouncedStep | undefined;
	for (let i = active.length - 1; i >= 0; i--) {
		if (Bun.deepEquals(active[i]!.previous, current)) {
			origin = active[i];
			break;
		}
	}
	// 2. Otherwise, if they already acknowledged an intermediate default, compare from there.
	if (!origin && hasSeen) {
		for (let i = active.length - 1; i >= 0; i--) {
			if (Bun.deepEquals(storedDefault(active[i]!.previous), seenValue)) {
				origin = active[i];
				break;
			}
		}
	}
	// 3. Otherwise compare from the oldest active change.
	origin ??= active[0]!;
	// A default that bounced back to what the user started from (without them seeing the middle) has no net change.
	if (Bun.deepEquals(origin.previous, currentDefault)) return undefined;
	return {
		previous: origin.previous,
		copy: { ...latest.text, before: origin.text.before },
	};
}

/**
 * Every setting with an unacknowledged default change whose global config explicitly holds a
 * different value (including custom values that were never a default). Unset settings silently
 * follow the new default.
 */
export function pendingDefaultChanges(
	settings: Settings,
	changes: readonly DefaultChange[] = DEFAULT_CHANGES,
): PendingDefaultChange[] {
	const grouped = Map.groupBy(changes, change => change.setting);
	const seen = cfgSeenDefaults.get(settings);
	const pending: PendingDefaultChange[] = [];
	for (const [setting, steps] of grouped) {
		const current = normalizedGlobalValue(settings, setting);
		if (current === undefined || Bun.deepEquals(current, setting.default)) continue;
		const token = storedDefault(setting.default);
		const hasSeen = Object.hasOwn(seen, setting.id);
		if (hasSeen && Bun.deepEquals(seen[setting.id], token)) continue;
		const question = resolveQuestion(steps, current, hasSeen, seen[setting.id], setting.default);
		if (!question) continue;
		pending.push({ setting, current, ...question });
	}
	return pending;
}

/** Cheap cold-launch check: whether any changed-default prompt is waiting for the user. */
export function hasPendingDefaultChanges(
	settings: Settings,
	changes: readonly DefaultChange[] = DEFAULT_CHANGES,
): boolean {
	return pendingDefaultChanges(settings, changes).length > 0;
}
