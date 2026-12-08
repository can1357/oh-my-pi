/**
 * `omp spot`: Stencil Spotlight's attention over one file's lines, printed
 * with each line heat-tinted by its score.
 */
import { formatBytes, formatDuration, formatNumber } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { cfgNoSpotlight, cfgOffline } from "../config/auxiliary-model-policy";
import { Settings } from "../config/settings";
import { closeDaemonClient } from "../daemon/client";
import { InternalUrlFilesystem } from "../internal-urls/url-filesystem";
import { SpotlightClient, SpotlightError } from "../spotlight/client";
import { shapeProbeFor } from "../spotlight/shape";
import { scoreBatches } from "../spotlight/shape/run";
import { cfgSpotlightModel, cfgSpotlightThinking, cfgSpotlightUrl } from "../spotlight/settings";
import { encodeHeat, SPOTLIGHT_VIEW_LINES } from "../tools/details/spotlight";
import { lines as splitLines, readText, ReadTextError, type ReadText } from "../tools/jfind/text";
import { replaceTabs, truncateToWidth } from "../utils/text-width";

export interface SpotCommandArgs {
	path: string;
	/** Goal the lines should matter for; unset spots overall importance. */
	query?: string;
	json?: boolean;
}

/** Largest file read: past it the head is scored, and a note says so. */
const FILE_BYTES = 1024 * 1024;

/**
 * Budget of one ranking. A human is waiting and a failed spot costs a rerun,
 * so a cold service (the client's own 120 s warm-up budget) must fit; a tool
 * call's shaping budget does not apply outside a session.
 */
const RANK_TIMEOUT_MS = 120_000;

/** Cells of the heat bar beside each line's digit. */
const BAR_CELLS = 3;

/** Left-anchored block of 0–7 eighths of a cell. */
const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"];

/** Heat bar of each digit `0`–`9`: (digit + 1) tenths of {@link BAR_CELLS} cells, space-padded to them. */
const HEAT_BARS = Array.from({ length: 10 }, (_, heat) => {
	const eighths = Math.round(((heat + 1) * BAR_CELLS * 8) / 10);
	return `${"█".repeat(eighths >> 3)}${EIGHTHS[eighths & 7]}`.padEnd(BAR_CELLS);
});

/** Bar of an unscored line. */
const NO_BAR = " ".repeat(BAR_CELLS);

/** Text style of one heat digit: cold lines faint, hotter lines cyan → yellow → red. */
function heatPaint(digit: string): (text: string) => string {
	if (digit === "-") return chalk.dim;
	const heat = digit.charCodeAt(0) - 48;
	if (heat >= 9) return chalk.redBright;
	if (heat >= 8) return chalk.red;
	if (heat >= 6) return chalk.yellow;
	if (heat >= 3) return chalk.cyan;
	return chalk.dim;
}

/** The scored file, each line after its number, heat digit, heat bar and a `│` rule, tinted by heat. */
function printHeat(source: readonly string[], heat: string): void {
	const digits = heat.padEnd(source.length, "-");
	const width = String(source.length).length;
	// Cut to the terminal on a TTY, past the `NNN d bar │ ` gutter; keep full lines when piped.
	const room = process.stdout.isTTY ? Math.max(1, process.stdout.columns - width - BAR_CELLS - 6) : undefined;
	const rule = chalk.dim("│");
	const out: string[] = [];
	for (let i = 0; i < source.length; i++) {
		const digit = digits[i];
		const paint = heatPaint(digit);
		const text = replaceTabs(source[i]);
		const shown = room === undefined ? text : truncateToWidth(text, room);
		const mark =
			digit === "-"
				? `${chalk.dim("·")} ${NO_BAR}`
				: `${chalk.dim(paint(digit))} ${paint(HEAT_BARS[digit.charCodeAt(0) - 48])}`;
		const gutter = `${chalk.dim(String(i + 1).padStart(width))} ${mark} ${rule}`;
		out.push(shown ? `${gutter} ${paint(shown)}` : gutter);
	}
	process.stdout.write(`${out.join("\n")}\n`);
}

/** Why a file could not be scored, phrased for the user. */
function readFailure(path: string, error: ReadTextError): string {
	if (error.kind === "binary") return `${path} is not a text file`;
	if (error.kind === "empty") return `${path} is empty`;
	return error.message;
}

/** Run `omp spot`: read the file, rank its lines with Spotlight, and print them heat-tinted (or emit JSON). */
export async function runSpotCommand(cmd: SpotCommandArgs): Promise<void> {
	if (!cmd.path.trim()) {
		console.error(chalk.red("Error: path is required"));
		process.exit(1);
	}
	const cwd = process.cwd();
	const settings = await Settings.init({ cwd });
	if (cfgNoSpotlight.get(settings) || cfgOffline.get(settings)) {
		console.error(chalk.red("Error: Spotlight calls are disabled by settings (models.noSpotlight / models.offline)"));
		process.exit(1);
	}
	let read: ReadText;
	try {
		const filesystem = new InternalUrlFilesystem({ context: { cwd }, tier: "read" });
		read = await readText(filesystem, cmd.path, FILE_BYTES);
	} catch (error) {
		if (!(error instanceof ReadTextError)) throw error;
		console.error(chalk.red(`Error: ${readFailure(cmd.path, error)}`));
		process.exit(1);
	}
	const all = splitLines(read.text);
	const source = all.slice(0, SPOTLIGHT_VIEW_LINES);
	const query = cmd.query?.trim() ?? "";
	const thinking = cfgSpotlightThinking.get(settings);
	const client = new SpotlightClient({
		url: cfgSpotlightUrl.get(settings),
		model: cfgSpotlightModel.get(settings),
		timeoutMs: RANK_TIMEOUT_MS,
	});
	try {
		const { index, batches } = scoreBatches(source);
		if (!index.length) {
			console.error(chalk.yellow(`${cmd.path}: no scorable lines`));
			process.exitCode = 1;
			return;
		}
		const started = performance.now();
		const replies = await Promise.all(
			batches.map(batch =>
				client.rank({
					state: query ? { task: query, intent: query } : {},
					source: `read ${cmd.path}`,
					items: batch.items,
					questions: { line: shapeProbeFor(query) },
					thinking,
				}),
			),
		);
		const ms = Math.round(performance.now() - started);
		const scores: (number | null)[] = source.map(() => null);
		batches.forEach((batch, at) => {
			replies[at].scores.line.forEach((score, k) => {
				scores[index[batch.from + k]] = score;
			});
		});
		const tokens = replies.reduce((total, reply) => total + reply.inputTokens, 0);
		const cost = replies.reduce((total, reply) => total + reply.costUsd, 0);
		const heat = encodeHeat(scores);
		if (cmd.json) {
			const payload = {
				path: cmd.path,
				model: client.model,
				thinking,
				lines: source.length,
				totalLines: all.length,
				truncated: read.truncated,
				scores,
				heat,
				usage: { calls: batches.length, ms, inputTokens: tokens, costUsd: cost },
			};
			process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
			return;
		}
		if (read.truncated) {
			process.stderr.write(chalk.dim(`note: scored only the first ${formatBytes(read.bytes)} of ${cmd.path}\n`));
		}
		if (all.length > source.length) {
			process.stderr.write(chalk.dim(`note: scored only the first ${source.length} of ${all.length} lines\n`));
		}
		process.stderr.write(
			chalk.dim(
				`spot ${cmd.path} · ${source.length} lines · ${client.model}/${thinking} · ${batches.length} request${batches.length === 1 ? "" : "s"} · ${formatDuration(ms)} · ${formatNumber(tokens)} tokens · $${cost.toFixed(4)}\n`,
			),
		);
		printHeat(source, heat);
	} catch (error) {
		if (!(error instanceof SpotlightError)) throw error;
		console.error(chalk.red(`Error: ${error.message}`));
		process.exitCode = 1;
	} finally {
		client.close();
		await closeDaemonClient();
	}
}
