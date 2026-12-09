/**
 * `omp spot`: Stencil Spotlight's attention over the lines of one file (or of
 * text piped on stdin), printed with each line heat-tinted by its score.
 */
import { formatBytes, formatDuration, formatNumber, mixHex } from "@oh-my-pi/pi-utils";
import chalk, { type ChalkInstance } from "@oh-my-pi/pi-utils/chalk";
import { cfgNoSpotlight, cfgOffline } from "../config/auxiliary-model-policy";
import { Settings } from "../config/settings";
import { closeDaemonClient } from "../daemon/client";
import { InternalUrlFilesystem } from "../internal-urls/url-filesystem";
import { SpotlightClient, SpotlightError } from "../spotlight/client";
import { shapeProbeFor } from "../spotlight/shape";
import { scoreBatches } from "../spotlight/shape/run";
import { cfgSpotlightModel, cfgSpotlightThinking, cfgSpotlightUrl } from "../spotlight/settings";
import { encodeHeat, heatRanks, SPOTLIGHT_VIEW_LINES } from "../tools/details/spotlight";
import { decodeText, lines as splitLines, readText, ReadTextError, type ReadText } from "../tools/jfind/text";
import { replaceTabs, truncateToWidth } from "../utils/text-width";

export interface SpotCommandArgs {
	/** File to score; unset or `-` reads stdin. */
	path?: string;
	/** Name Spotlight reads the text under (`read <name>`); defaults to the path, or `stdin`. */
	name?: string;
	/** Goal the lines should matter for; unset spots overall importance. */
	query?: string;
	json?: boolean;
}

/** Largest file or stdin read: past it the head is scored, and a note says so. */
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

/** Heat bar of each length in eighths, 0 through {@link BAR_CELLS} full cells, space-padded to them. */
const BARS = Array.from({ length: BAR_CELLS * 8 + 1 }, (_, eighths) =>
	`${"█".repeat(eighths >> 3)}${EIGHTHS[eighths & 7]}`.padEnd(BAR_CELLS),
);

/** Minimap ticks, one to eight eighths of a cell tall. */
const TICKS = "▁▂▃▄▅▆▇█";

/** Heat gradient by rank, cold grey → cyan → yellow → red, each stop with its 16-color stand-in. */
const HEAT_STOPS = [
	{ at: 0, hex: "#6e7681", basic: chalk.dim },
	{ at: 0.33, hex: "#4fb3c8", basic: chalk.cyan },
	{ at: 0.67, hex: "#e5c07b", basic: chalk.yellow },
	{ at: 0.89, hex: "#f07050", basic: chalk.red },
	{ at: 1, hex: "#ff3b3b", basic: chalk.redBright },
];

/** Steps of the smooth gradient: ranks round to the nearest. */
const RAMP_STEPS = 32;

/** Style of a heat rank (0 coldest … 1 hottest; null unscored). */
type HeatPaint = (rank: number | null) => ChalkInstance;

/** Color of the heat gradient at rank `t`, blended between its neighboring {@link HEAT_STOPS}. */
function heatHex(t: number): string {
	let i = 1;
	while (i < HEAT_STOPS.length - 1 && t > HEAT_STOPS[i].at) i++;
	const from = HEAT_STOPS[i - 1];
	const to = HEAT_STOPS[i];
	return mixHex(from.hex, to.hex, (t - from.at) / (to.at - from.at));
}

/**
 * Heat styles for this terminal: the gradient in {@link RAMP_STEPS} steps with 256 colors or more; with 16, the basic
 * color of the stop at or below the rank, since the gradient's greys would map to cyan. Unscored lines are faint.
 */
function heatPainter(): HeatPaint {
	if (chalk.level < 2) {
		return rank =>
			rank === null ? chalk.dim : (HEAT_STOPS.findLast(stop => rank >= stop.at) ?? HEAT_STOPS[0]).basic;
	}
	const ramp = Array.from({ length: RAMP_STEPS + 1 }, (_, step) => chalk.hex(heatHex(step / RAMP_STEPS)));
	return rank => (rank === null ? chalk.dim : ramp[Math.round(rank * RAMP_STEPS)]);
}

/**
 * The whole file's heat in at most `width` cells, one run of lines per cell: each cell's tick as tall and as hot as
 * the run's mean rank, stretched so the coldest run sits lowest and the hottest highest. A run with no scored line
 * stays blank.
 */
function minimap(ranks: readonly (number | null)[], width: number, paintOf: HeatPaint): string {
	const cells = Math.min(width, ranks.length);
	const means: (number | null)[] = [];
	let lo = 1;
	let hi = 0;
	for (let cell = 0; cell < cells; cell++) {
		const end = Math.floor(((cell + 1) * ranks.length) / cells);
		let sum = 0;
		let count = 0;
		for (let i = Math.floor((cell * ranks.length) / cells); i < end; i++) {
			const rank = ranks[i];
			if (rank === null) continue;
			sum += rank;
			count++;
		}
		const mean = count ? sum / count : null;
		if (mean !== null) {
			lo = Math.min(lo, mean);
			hi = Math.max(hi, mean);
		}
		means.push(mean);
	}
	let out = "";
	for (const mean of means) {
		if (mean === null) {
			out += " ";
			continue;
		}
		const level = hi > lo ? (mean - lo) / (hi - lo) : mean;
		out += paintOf(level)(TICKS[Math.round(level * (TICKS.length - 1))]);
	}
	return out;
}

/** The scored file, each line after its number, heat digit, heat bar and a `│` rule, tinted by heat. */
function printHeat(source: readonly string[], ranks: readonly (number | null)[], paintOf: HeatPaint): void {
	const width = String(source.length).length;
	// Cut to the terminal on a TTY, past the `NNN d bar │ ` gutter; keep full lines when piped.
	const room = process.stdout.isTTY ? Math.max(1, process.stdout.columns - width - BAR_CELLS - 6) : undefined;
	const rule = chalk.dim("│");
	const out: string[] = [];
	for (let i = 0; i < source.length; i++) {
		const rank = ranks[i];
		const paint = paintOf(rank);
		const text = replaceTabs(source[i]);
		const shown = room === undefined ? text : truncateToWidth(text, room);
		// Digit as `encodeHeat` writes it; the bar from one eighth up, so a scored line never draws blank.
		const mark =
			rank === null
				? `${chalk.dim("·")} ${BARS[0]}`
				: `${chalk.dim(paint(String(Math.round(rank * 9))))} ${paint(BARS[1 + Math.round(rank * (BARS.length - 2))])}`;
		const gutter = `${chalk.dim(String(i + 1).padStart(width))} ${mark} ${rule}`;
		out.push(shown ? `${gutter} ${paint(shown)}` : gutter);
	}
	process.stdout.write(`${out.join("\n")}\n`);
}

/** Why the input could not be scored, phrased for the user. */
function readFailure(label: string, error: ReadTextError): string {
	if (error.kind === "binary") return `${label} is not text`;
	if (error.kind === "empty") return `${label} is empty`;
	return error.message;
}

/** Run `omp spot`: read the file or stdin, rank its lines with Spotlight, and print them heat-tinted (or emit JSON). */
export async function runSpotCommand(cmd: SpotCommandArgs): Promise<void> {
	// Unset reads stdin.
	const path = cmd.path === "-" ? undefined : cmd.path;
	if (path === undefined && process.stdin.isTTY) {
		console.error(chalk.red("Error: pass a file to score, or pipe text on stdin"));
		process.exit(1);
	}
	if (path !== undefined && !path.trim()) {
		console.error(chalk.red("Error: path is empty"));
		process.exit(1);
	}
	const label = cmd.name?.trim() || (path ?? "stdin");
	const cwd = process.cwd();
	const settings = await Settings.init({ cwd });
	if (cfgNoSpotlight.get(settings) || cfgOffline.get(settings)) {
		console.error(chalk.red("Error: Spotlight calls are disabled by settings (models.noSpotlight / models.offline)"));
		process.exit(1);
	}
	let read: ReadText;
	try {
		read =
			path === undefined
				? decodeText(await Bun.stdin.bytes(), FILE_BYTES)
				: await readText(new InternalUrlFilesystem({ context: { cwd }, tier: "read" }), path, FILE_BYTES);
	} catch (error) {
		if (!(error instanceof ReadTextError)) throw error;
		console.error(chalk.red(`Error: ${readFailure(label, error)}`));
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
			console.error(chalk.yellow(`${label}: no scorable lines`));
			process.exitCode = 1;
			return;
		}
		const started = performance.now();
		const replies = await Promise.all(
			batches.map(batch =>
				client.rank({
					state: query ? { task: query, intent: query } : {},
					source: `read ${label}`,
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
		if (cmd.json) {
			const payload = {
				path: path ?? "-",
				name: label,
				model: client.model,
				thinking,
				lines: source.length,
				totalLines: all.length,
				truncated: read.truncated,
				scores,
				heat: encodeHeat(scores),
				usage: { calls: batches.length, ms, inputTokens: tokens, costUsd: cost },
			};
			process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
			return;
		}
		if (read.truncated) {
			process.stderr.write(chalk.dim(`note: scored only the first ${formatBytes(read.bytes)} of ${label}\n`));
		}
		if (all.length > source.length) {
			process.stderr.write(chalk.dim(`note: scored only the first ${source.length} of ${all.length} lines\n`));
		}
		process.stderr.write(
			chalk.dim(
				`spot ${label} · ${source.length} lines · ${client.model}/${thinking} · ${batches.length} request${batches.length === 1 ? "" : "s"} · ${formatDuration(ms)} · ${formatNumber(tokens)} tokens · $${cost.toFixed(4)}\n`,
			),
		);
		const ranks = heatRanks(scores);
		const paintOf = heatPainter();
		if (process.stderr.isTTY) process.stderr.write(`${minimap(ranks, process.stderr.columns, paintOf)}\n`);
		printHeat(source, ranks, paintOf);
	} catch (error) {
		if (!(error instanceof SpotlightError)) throw error;
		console.error(chalk.red(`Error: ${error.message}`));
		process.exitCode = 1;
	} finally {
		client.close();
		await closeDaemonClient();
	}
}
