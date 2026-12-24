/**
 * Run on-disk storage maintenance.
 */

import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { gcHelp as commandHelp } from "../cli/command-help";
import { collectGcErrors, type GcCommandArgs, runGcCommand } from "../cli/gc-cli";

export default class Gc extends Command {
	static description = commandHelp.description;
	static flags = {
		apply: Flags.boolean({ description: "Apply changes (default is dry-run)" }),
		json: Flags.boolean({ description: "Output JSON" }),
		"agent-dir": Flags.string({ description: "Agent directory to maintain" }),
		blobs: Flags.boolean({ description: "Sweep unreferenced blobs" }),
		archive: Flags.boolean({ description: "Archive cold sessions" }),
		wal: Flags.boolean({ description: "Checkpoint history/model database WAL files" }),
		stale: Flags.boolean({
			description: "Prune dangling session markers/breadcrumbs and old debug reports and collab replicas",
		}),
		compress: Flags.boolean({
			description: "Store idle sessions with filesystem compression in place (APFS, NTFS)",
		}),
		strip: Flags.boolean({
			description:
				"Strip provider replay data (signatures, encrypted reasoning, cached responses) from idle sessions",
		}),
		"subagent-output": Flags.boolean({
			description:
				"Replace old tool output in finished subagents' transcripts, never in ones from before omp 19.8.14 (logs stay)",
		}),
		"cold-archive-after-days": Flags.integer({ description: "Minimum session age before archiving" }),
		"retain-newest-global": Flags.integer({ description: "Always keep this many newest sessions active" }),
		"retain-newest-per-cwd": Flags.integer({ description: "Always keep this many newest sessions per cwd active" }),
		"stale-retain-newest": Flags.integer({
			description: "Always keep this many newest debug reports and collab replicas",
		}),
		"stale-retain-days": Flags.integer({ description: "Minimum debug report/collab replica age before pruning" }),
		"compress-after-days": Flags.integer({ description: "Minimum idle days before compressing a session" }),
		"strip-after-days": Flags.integer({ description: "Minimum idle days before stripping a session" }),
		"subagent-output-after-days": Flags.integer({
			description: "Minimum idle days of a session and all its subagents before replacing subagent output",
		}),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(Gc);
		const cmd: GcCommandArgs = {
			flags: {
				apply: flags.apply,
				json: flags.json,
				agentDir: flags["agent-dir"],
				blobs: flags.blobs,
				archive: flags.archive,
				wal: flags.wal,
				stale: flags.stale,
				compress: flags.compress,
				strip: flags.strip,
				subagentOutput: flags["subagent-output"],
				coldArchiveAfterDays: flags["cold-archive-after-days"],
				retainNewestGlobal: flags["retain-newest-global"],
				retainNewestPerCwd: flags["retain-newest-per-cwd"],
				staleRetainNewest: flags["stale-retain-newest"],
				staleRetainDays: flags["stale-retain-days"],
				compressAfterDays: flags["compress-after-days"],
				stripAfterDays: flags["strip-after-days"],
				subagentOutputAfterDays: flags["subagent-output-after-days"],
			},
			progress: process.stderr,
		};
		if (!flags.apply && process.stderr.isTTY) {
			process.stderr.write("Dry run: nothing will be changed. Pass --apply to apply.\n");
		}
		const result = await runGcCommand(cmd);
		const errors = collectGcErrors(result);
		if (errors.length > 0) {
			process.stderr.write(
				`GC completed with ${errors.length} error${errors.length === 1 ? "" : "s"}:\n${errors.map(error => `- ${error}`).join("\n")}\n`,
			);
			process.exitCode = 1;
		}
	}
}
