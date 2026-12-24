#!/usr/bin/env bun
/**
 * Fails when a setting users see in /settings has another default than in the last stable release and
 * nobody wrote what that means for them (`src/modes/default-changes.ts`).
 *
 * `--release` records the current defaults as released; `scripts/release.ts` runs it. Loading the
 * settings needs the native addon, which CI's type-check job lacks: there, the setup wizard tests run
 * {@link findProblems}.
 */
import "../src/config/all-settings";
import { all } from "../src/config/registry";
import { DEFAULT_CHANGES, type DefaultChange, storedDefault } from "../src/modes/default-changes";
import released from "./setting-defaults.json" with { type: "json" };

const SNAPSHOT = `${import.meta.dir}/setting-defaults.json`;

export interface ReleasedDefaultsSnapshot {
	readonly defaults: Readonly<Record<string, unknown>>;
	readonly entryCounts?: Readonly<Record<string, number>>;
}

export function findProblems(
	changes: readonly DefaultChange[] = DEFAULT_CHANGES,
	snapshot: ReleasedDefaultsSnapshot = released,
): string[] {
	const problems: string[] = [];
	const bySetting = Map.groupBy(changes, change => change.setting);
	const defaults = snapshot.defaults;
	const entryCounts = snapshot.entryCounts ?? {};
	for (const setting of all()) {
		if (!setting.ui || !(setting.id in defaults)) continue;
		const before = defaults[setting.id];
		const now = storedDefault(setting.default);
		if (Bun.deepEquals(before, now)) continue;
		const flip = `${setting.id}: default changed from ${JSON.stringify(before)} to ${JSON.stringify(now)}`;
		// Entries recorded at the last release describe changes users already passed; the first new
		// entry since then starts from the released default.
		const steps = bySetting.get(setting) ?? [];
		const added = steps.slice(entryCounts[setting.id] ?? 0);
		if (added.length === 0) {
			problems.push(`${flip}, but no new entry in DEFAULT_CHANGES tells users.`);
		} else if (!Bun.deepEquals(storedDefault(added[0]!.previous), before)) {
			problems.push(`${flip}, but its first new entry says it was ${JSON.stringify(added[0]!.previous)}.`);
		}
	}
	for (const [setting, steps] of bySetting) {
		const now = storedDefault(setting.default);
		let prevStored: unknown;
		let hasPrev = false;
		for (const { previous, text } of steps) {
			const stored = storedDefault(previous);
			if (hasPrev && Bun.deepEquals(prevStored, stored)) {
				problems.push(`${setting.id}: consecutive duplicate \`previous\` value ${JSON.stringify(stored)}.`);
			}
			prevStored = stored;
			hasPrev = true;
			for (const [field, words] of Object.entries(text)) {
				if (words.trim() === "") problems.push(`${setting.id}: \`${field}\` is empty.`);
			}
		}
		const latest = steps[steps.length - 1]!;
		if (Bun.deepEquals(storedDefault(latest.previous), now)) {
			problems.push(
				`${setting.id}: latest entry \`previous\` matches current default ${JSON.stringify(now)} (stale or reverted change).`,
			);
		}
	}
	return problems;
}

async function main(): Promise<void> {
	const problems = findProblems();
	if (problems.length > 0) {
		console.error(`Changed defaults need a blurb:\n\n${problems.map(problem => `  - ${problem}`).join("\n")}

Add an entry to DEFAULT_CHANGES in packages/coding-agent/src/modes/default-changes.ts that tells
users what the old default did, what the new one does, and why they might want it. Those who set
their own value are asked once, after the update, whether to keep it. If asking would be wrong, give
the entry \`{ unannounced: "<reason>" }\` instead.`);
		process.exit(1);
	}

	if (process.argv.includes("--release")) {
		const visible = all()
			.filter(setting => setting.ui)
			.toSorted((a, b) => (a.id < b.id ? -1 : 1));
		const defaults = Object.fromEntries(visible.map(setting => [setting.id, storedDefault(setting.default)]));
		const counts = Map.groupBy(DEFAULT_CHANGES, change => change.setting.id);
		const entryCounts = Object.fromEntries(
			[...counts.entries()].toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([id, entries]) => [id, entries.length]),
		);
		await Bun.write(SNAPSHOT, `${JSON.stringify({ defaults, entryCounts }, null, "\t")}\n`);
		console.log(`Recorded ${visible.length} released defaults.`);
	}
}

if (import.meta.main) await main();
