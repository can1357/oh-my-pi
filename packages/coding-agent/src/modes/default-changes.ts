/**
 * The history of setting defaults that changed. After the update, setup asks everyone who was on an
 * old default whether to go back to it or try the new one.
 *
 * Changing any default shown in /settings: append an entry with the old value and what users should
 * know, under a setup version no release has yet (canary included), and raise `CURRENT_SETUP_VERSION`
 * to it. Changes shipped together share a version. Changing a released default again: append another
 * entry and keep the old one, which tells what users who skipped releases had.
 * `scripts/setting-defaults.ts` (part of `bun check`) fails while an entry is missing.
 */
import type { AnySetting, Setting } from "../config/registry";
import type { Settings } from "../config/settings";
import { type ChangedDefaultCopy, changedDefaultScene } from "../ui/setup/scenes/changed-default";
import type { SetupScene } from "../ui/setup/types";
import { cfgSteeringTarget } from "./settings";
import { type SetupSceneSelectionOptions, setupWizardAllowed } from "./view-model/setup/wizard";

/**
 * Why nobody is asked about a change: the old default was unsafe, or its value no longer works. It
 * also ends the history before it, so no later question offers a default that old.
 */
export interface UnannouncedChange {
	readonly unannounced: string;
}

/** One changed default. */
export interface DefaultChange {
	readonly setting: AnySetting;
	/** The default before the change. */
	readonly previous: unknown;
	/** Setup version that introduced the change: users set up before it had the old default. */
	readonly setupVersion: number;
	/** What the question says about the two values, or why there is none. */
	readonly text: ChangedDefaultCopy | UnannouncedChange;
}

function changed<T>(
	setting: Setting<T>,
	previous: NoInfer<T>,
	setupVersion: number,
	text: ChangedDefaultCopy | UnannouncedChange,
): DefaultChange {
	return { setting: setting as AnySetting, previous, setupVersion, text };
}

/** Every change, oldest setup version first. */
export const DEFAULT_CHANGES: readonly DefaultChange[] = [
	// 19.8.12 shipped this default before the question existed, so its fresh installs are asked too.
	changed(cfgSteeringTarget, "steer", 4, {
		about: "What happens to a message you send while omp is working.",
		before: "Your message goes straight into the running task, and omp takes it from there.",
		now: "omp answers on the side with an extra request and keeps working. Only instructions reach the task.",
		why: "You can ask a question mid-task without derailing the work or waiting for it to finish.",
	}),
];

/** The question a user who missed `steps` (one setting's changes, oldest first) needs, if any. */
function pendingQuestion(steps: readonly DefaultChange[]) {
	let first: { previous: unknown; before: string } | undefined;
	let latest: { setupVersion: number; copy: ChangedDefaultCopy } | undefined;
	for (const { previous, setupVersion, text } of steps) {
		if ("unannounced" in text) {
			first = latest = undefined;
			continue;
		}
		first ??= { previous, before: text.before };
		latest = { setupVersion, copy: text };
	}
	if (!first || !latest) return undefined;
	return {
		previous: first.previous,
		minVersion: latest.setupVersion,
		copy: { ...latest.copy, before: first.before },
	};
}

/**
 * A question for each default that differs from the one the user had at `storedVersion`, however many
 * changes lie between (none when it changed back). Fresh installs (version 0) never had the old
 * default, and a value in the user's global config is already their own choice.
 */
export function selectDefaultChangeScenes(
	storedVersion: number,
	settings: Settings,
	options: SetupSceneSelectionOptions = {},
	changes: readonly DefaultChange[] = DEFAULT_CHANGES,
): SetupScene[] {
	if (storedVersion === 0 || !setupWizardAllowed(options)) return [];
	const missed = Map.groupBy(
		changes.filter(change => change.setupVersion > storedVersion && !settings.isConfiguredGlobally(change.setting)),
		change => change.setting,
	);
	const scenes: SetupScene[] = [];
	for (const [setting, steps] of missed) {
		const question = pendingQuestion(steps);
		if (!question || Bun.deepEquals(question.previous, setting.default)) continue;
		scenes.push(
			changedDefaultScene({
				setting,
				...question,
				keepPrevious: async () => {
					setting.set(settings, question.previous);
					await settings.flush();
				},
			}),
		);
	}
	return scenes;
}
