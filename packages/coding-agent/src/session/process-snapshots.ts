/**
 * The process-wide skill and rule lists a top-level session publishes for callers that name no session: the lists
 * `skill://` and `rule://` fall back to ({@link getActiveSkills}, {@link getActiveRules}), which the TUI's `skill://`
 * completion and a worker thread's rules read.
 *
 * Holds stack, like the settings holds (`bindEffects`, `initializeWithSettings`): the newest outstanding hold is
 * published, and releasing it hands the lists back to the previous hold or, once none is left, to what the process
 * held before the first one. A list set outside the holds in the meantime (a worker thread mirrors its host's rules)
 * stays, unless the newest hold published over it since. A hold's later lists (a skill reload, a prompt rebuild's
 * rules) replace its own and are published only while it is the newest, so an older session's refresh never takes the
 * lists from a newer one.
 */
import { getActiveRules, type Rule, setActiveRules } from "../capability/rule";
import { getActiveSkills, type Skill, setActiveSkills } from "../extensibility/skills";

/** What one session publishes while it holds the process snapshots. */
export interface ProcessSnapshots {
	skills: readonly Skill[];
	rules: readonly Rule[];
}

/** One session's hold on the process snapshots ({@link holdProcessSnapshots}). */
export interface ProcessSnapshotHold {
	/** Replaces this hold's skills; published while the hold is the newest. */
	readonly setSkills: (skills: readonly Skill[]) => void;
	/** Replaces this hold's rules; published while the hold is the newest. */
	readonly setRules: (rules: readonly Rule[]) => void;
	/** Ends the hold and hands the snapshots back. Idempotent; never ends another holder's hold. */
	readonly release: () => void;
}

const holds: ProcessSnapshots[] = [];
/** What the process published before the first outstanding hold; published again once the last is released. */
let unheld: ProcessSnapshots | undefined;

/** Publishes `snapshots` until the returned hold is released (see the module comment for the stacking). */
export function holdProcessSnapshots(snapshots: ProcessSnapshots): ProcessSnapshotHold {
	if (holds.length === 0) unheld = { skills: getActiveSkills(), rules: getActiveRules() };
	const hold: ProcessSnapshots = { ...snapshots };
	holds.push(hold);
	publish();
	return {
		setSkills: skills => {
			hold.skills = skills;
			if (holds.at(-1) === hold && getActiveSkills() !== skills) setActiveSkills(skills);
		},
		setRules: rules => {
			hold.rules = rules;
			if (holds.at(-1) === hold && getActiveRules() !== rules) setActiveRules(rules);
		},
		release: () => {
			const index = holds.indexOf(hold);
			if (index === -1) return;
			holds.splice(index, 1);
			publish(hold);
			if (holds.length === 0) unheld = undefined;
		},
	};
}

function publish(released?: ProcessSnapshots): void {
	const newest = holds.at(-1) ?? unheld;
	if (!newest) return;
	const skills = getActiveSkills();
	if (skills !== newest.skills && (!released || skills === released.skills)) setActiveSkills(newest.skills);
	const rules = getActiveRules();
	if (rules !== newest.rules && (!released || rules === released.rules)) setActiveRules(newest.rules);
}

/** Drops every outstanding hold without publishing, so a test that left a session undisposed cannot leak its hold. */
export function resetProcessSnapshotsForTests(): void {
	holds.length = 0;
	unheld = undefined;
}
