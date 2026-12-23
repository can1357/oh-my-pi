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
import { CURRENT_SETUP_VERSION } from "../src/config/setup-version";
import { DEFAULT_CHANGES } from "../src/modes/default-changes";
import released from "./setting-defaults.json" with { type: "json" };

const SNAPSHOT = `${import.meta.dir}/setting-defaults.json`;

/** A default as JSON keeps it; no default reads as null. */
function stored(value: unknown): unknown {
	return value === undefined ? null : JSON.parse(JSON.stringify(value));
}

export function findProblems(): string[] {
	const problems: string[] = [];
	const defaults: Record<string, unknown> = released.defaults;
	for (const setting of all()) {
		if (!setting.ui || !(setting.id in defaults)) continue;
		const before = defaults[setting.id];
		const now = stored(setting.default);
		if (Bun.deepEquals(before, now)) continue;
		const flip = `${setting.id}: default changed from ${JSON.stringify(before)} to ${JSON.stringify(now)}`;
		// Entries up to the released version describe changes users already passed. The first newer one
		// starts from the released default.
		const change = DEFAULT_CHANGES.find(
			candidate => candidate.setting === setting && candidate.setupVersion > released.setupVersion,
		);
		if (!change) {
			problems.push(`${flip}, but no entry with a setup version above ${released.setupVersion} tells users.`);
		} else if (!Bun.deepEquals(stored(change.previous), before)) {
			problems.push(`${flip}, but its entry says it was ${JSON.stringify(change.previous)}.`);
		}
	}
	let version = 0;
	for (const { setting, setupVersion, text } of DEFAULT_CHANGES) {
		if (setupVersion < version) problems.push(`${setting.id}: entries must be in setup version order.`);
		version = setupVersion;
		for (const [field, words] of Object.entries(text)) {
			if (words.trim() === "") problems.push(`${setting.id}: \`${field}\` is empty.`);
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
		const defaults = Object.fromEntries(visible.map(setting => [setting.id, stored(setting.default)]));
		await Bun.write(SNAPSHOT, `${JSON.stringify({ setupVersion: CURRENT_SETUP_VERSION, defaults }, null, "\t")}\n`);
		console.log(`Recorded ${visible.length} released defaults.`);
	}
}

if (import.meta.main) await main();
