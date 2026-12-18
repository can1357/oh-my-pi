/**
 * `omp wrapped [year]`: sync the session logs, build the year's recap and present it fullscreen with
 * its soundtrack until the user closes it.
 */
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb } from "@oh-my-pi/omp-stats/db";
import { computeWrappedReport } from "@oh-my-pi/omp-stats/wrapped";
import type { WrappedReport } from "@oh-my-pi/omp-stats/shared-types";
import { settings } from "../config/settings";
import { withStandaloneShell } from "../ui/apps/fullscreen";
import { defaultWrappedYear, isWrappedEligible, notEnoughActivityMessage, spendWrappedOffer } from "../wrapped/offer";
import { playWrapped } from "../wrapped/play";
import { createSyncProgressReporter } from "./stats-cli";

/**
 * Present `year`'s Wrapped (default: the season's year, else this year). Settings and the theme must be
 * initialized. Sets exit code 1 when the year has too little activity.
 */
export async function runWrappedCommand(year: number | undefined): Promise<void> {
	const now = new Date();
	const target = year ?? defaultWrappedYear(now);
	process.stderr.write(`Wrapping up your ${target} in omp…\n`);
	const report = await loadReport(target);
	if (!report || !isWrappedEligible(report)) {
		process.stderr.write(`${notEnoughActivityMessage(target)}\n`);
		process.exitCode = 1;
		return;
	}
	const storage = settings.getStorage();
	if (storage) spendWrappedOffer(storage, target, now);
	await withStandaloneShell({ title: `omp Wrapped ${target}` }, shell => {
		const { promise, resolve } = Promise.withResolvers<void>();
		playWrapped(shell, report, resolve);
		return promise;
	});
}

/** Sync the session logs (with a progress line on a TTY), then build `year`'s report and release the DB. */
async function loadReport(year: number): Promise<WrappedReport | null> {
	const progress = createSyncProgressReporter();
	try {
		await syncAllSessions({ onProgress: progress.onProgress });
		return await computeWrappedReport(year);
	} finally {
		progress.finish();
		closeDb();
	}
}
