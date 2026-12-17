/**
 * omp Wrapped's share file: the cards the user starred (or the one shown), drawn from a copy of the report with
 * everything private taken out, animated like the deck and saved as a looping GIF or an MP4 with the keygen tune.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WrappedReport } from "@oh-my-pi/omp-stats/shared-types";
import { rasterizeSvg } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	buildWrappedCards,
	WRAPPED_TRANSITION_MS,
	type WrappedCard,
	type WrappedShareFormat,
} from "../modes/view-model/overlays/wrapped";
import { BUILTIN_TOOL_NAMES, HIDDEN_TOOL_NAMES, normalizeToolName } from "../tools/builtin-names";
import { replaceFileAtomically } from "../utils/atomic-file";
import { readRgba } from "../utils/image-resize";
import { findMediaBinary, runFfmpeg } from "../utils/video";
import {
	WRAPPED_ENTRANCE_MS,
	WRAPPED_SCENE_HEIGHT,
	WRAPPED_SCENE_WIDTH,
	type WrappedScene,
	wrappedCardMoves,
	wrappedSceneSvg,
} from "./card-svg";
import { GifWriter } from "./gif";
import { createKeygenSynth, KEYGEN_SAMPLE_RATE } from "./music";

/** How long each card stays in the share file, its entrance included (ms). */
const SHARE_CARD_MS = 3500;
/** Frame step while something moves (ms): 20 fps. */
const MOTION_STEP_MS = 50;
/** Frame step once only the progress bar moves (ms). */
const HOLD_STEP_MS = 250;
/** Frames rasterized at once. */
const RENDER_BATCH = 8;
/** The tune's fade at the end of the video (s). */
const TUNE_FADE_S = 1;

/** omp's own tools, whose names say nothing about the user. */
const OWN_TOOLS: ReadonlySet<string> = new Set([...BUILTIN_TOOL_NAMES, ...HIDDEN_TOOL_NAMES]);

/**
 * `report` with what the user wrote or named taken out: prompt text, session titles, project names, the names of
 * tools omp doesn't ship (MCP tools carry the user's server name) and anything before a model's last `/` or `\`
 * (a model loaded from a path keeps only its file name; `vendor/model` becomes `model`). Projects become
 * `Project A`, `Project B`… and other tools `Tool A`, `Tool B`… by rank, so the cards keep their shape.
 */
export function shareableReport(report: WrappedReport): WrappedReport {
	const { voice, models, agent, projects } = report;
	const letter = (rank: number) => `Project ${String.fromCharCode(65 + rank)}`;
	let otherTools = 0;
	const tool = (name: string) =>
		OWN_TOOLS.has(normalizeToolName(name)) ? name : `Tool ${String.fromCharCode(65 + otherTools++)}`;
	const model = (id: string) => id.replace(/^.*[\\/]/, "");
	const back = projects.comeback;
	// Projects are told apart by folder but named by its last segment; a name shared by two can't say which came back.
	const backRanks = back ? projects.top.flatMap((p, rank) => (p.name === back.project ? [rank] : [])) : [];
	const backName =
		backRanks.length === 1
			? letter(backRanks[0]!)
			: backRanks.length === 0
				? letter(projects.top.length)
				: "one of your projects";
	return {
		...report,
		voice: { ...voice, first: voice.first && { ...voice.first, text: null } },
		models: {
			...models,
			top: models.top && { ...models.top, model: model(models.top.model) },
			eras: models.eras.map(era => ({ ...era, model: model(era.model) })),
		},
		agent: {
			...agent,
			topTools: agent.topTools.map(t => ({ ...t, name: tool(t.name) })),
			swarm: agent.swarm && { ...agent.swarm, title: null },
			marathon: agent.marathon && { ...agent.marathon, title: null },
		},
		projects: {
			...projects,
			milestones: projects.milestones.map(m => ({ ...m, text: null })),
			top: projects.top.map((p, rank) => ({ ...p, name: letter(rank) })),
			titles: projects.titles.map(() => null),
			comeback: back && { ...back, project: backName },
		},
	};
}

/** One frame of the GIF and how long it shows. */
interface TimedScene {
	readonly scene: WrappedScene;
	readonly ms: number;
}

/** The share frames for `cards` in order; the first card arrives without a change, so the file opens on it alone. */
function* shareScenes(cards: readonly WrappedCard[], footer: string): Generator<TimedScene> {
	const count = cards.length;
	for (let index = 0; index < count; index++) {
		const card = cards[index]!;
		const from = index > 0 ? cards[index - 1] : undefined;
		const moves = wrappedCardMoves(card);
		for (let age = 0; age < SHARE_CARD_MS;) {
			const change =
				from && age < WRAPPED_TRANSITION_MS
					? { from, t: age / WRAPPED_TRANSITION_MS, fromAge: SHARE_CARD_MS + age }
					: undefined;
			const step = change || moves || age < WRAPPED_ENTRANCE_MS ? MOTION_STEP_MS : HOLD_STEP_MS;
			const ms = Math.min(step, SHARE_CARD_MS - age);
			yield {
				scene: { card, age, change, progress: { index, count, fill: age / SHARE_CARD_MS }, footer },
				ms,
			};
			age += ms;
		}
	}
}

/**
 * Rasterize the frames of `cards` to PNG, {@link RENDER_BATCH} at a time, each mapped by `decode` within its batch;
 * `take` gets them in order with how long each shows.
 */
async function eachShareFrame<T>(
	cards: readonly WrappedCard[],
	year: number,
	decode: (png: Uint8Array) => T | Promise<T>,
	take: (frame: T, ms: number) => void | Promise<void>,
): Promise<void> {
	const encoder = new TextEncoder();
	const render = async ({ scene }: TimedScene) =>
		decode(await rasterizeSvg(encoder.encode(wrappedSceneSvg(scene)), WRAPPED_SCENE_WIDTH, WRAPPED_SCENE_HEIGHT));
	let batch: TimedScene[] = [];
	const flush = async () => {
		const frames = await Promise.all(batch.map(render));
		for (let i = 0; i < frames.length; i++) await take(frames[i]!, batch[i]!.ms);
		batch = [];
	};
	for (const timed of shareScenes(cards, `omp Wrapped ${year}`)) {
		batch.push(timed);
		if (batch.length === RENDER_BATCH) await flush();
	}
	await flush();
}

/** `cards` as a looping animated GIF. */
export async function renderWrappedGif(cards: readonly WrappedCard[], year: number): Promise<Uint8Array> {
	const gif = new GifWriter(WRAPPED_SCENE_WIDTH, WRAPPED_SCENE_HEIGHT);
	await eachShareFrame(
		cards,
		year,
		async png => {
			const rgba = await readRgba(new Bun.Image(png));
			if (!rgba || rgba.width !== WRAPPED_SCENE_WIDTH || rgba.height !== WRAPPED_SCENE_HEIGHT)
				throw new Error("Wrapped GIF frame did not rasterize to the frame size");
			return rgba.pixels;
		},
		(pixels, ms) => gif.add(pixels, ms),
	);
	return gif.finish();
}

/**
 * `cards` as an MP4 at `file`: H.264 at the GIF's motion rate (20 fps) with the keygen tune in AAC, fading out over
 * the last second. The frames reach ffmpeg through its concat demuxer, each with how long it shows. ffmpeg runs in
 * the spool with relative inputs: it resolves concat entries as URLs, which a `#` or `?` in the temp path would cut.
 */
export async function renderWrappedVideo(cards: readonly WrappedCard[], year: number, file: string): Promise<void> {
	await using spool = await TempDir.create("omp-wrapped-video-");
	const list: string[] = [];
	let count = 0;
	await eachShareFrame(
		cards,
		year,
		png => png,
		async (png, ms) => {
			const name = `${String(count++).padStart(5, "0")}.png`;
			await Bun.write(spool.join(name), png);
			list.push(`file '${name}'`, `duration ${(ms / 1000).toFixed(3)}`);
		},
	);
	// The demuxer ignores the last entry's duration unless its file is listed once more.
	list.push(list.at(-2)!);
	const seconds = (cards.length * SHARE_CARD_MS) / 1000;
	const tune = new Float32Array(Math.ceil(seconds * KEYGEN_SAMPLE_RATE));
	createKeygenSynth(KEYGEN_SAMPLE_RATE).render(tune);
	await Promise.all([
		Bun.write(spool.join("frames.txt"), `${list.join("\n")}\n`),
		Bun.write(spool.join("tune.f32"), tune),
	]);
	const args = [
		// A frame ffmpeg cannot read must fail the save, not end the video early.
		"-xerror",
		"-f",
		"concat",
		"-i",
		"frames.txt",
		"-f",
		"f32le",
		"-ar",
		String(KEYGEN_SAMPLE_RATE),
		"-ac",
		"1",
		"-i",
		"tune.f32",
		"-vf",
		`fps=${1000 / MOTION_STEP_MS}`,
		"-af",
		`afade=t=out:st=${Math.max(0, seconds - TUNE_FADE_S)}:d=${TUNE_FADE_S}`,
		"-c:v",
		"libx264",
		"-crf",
		"18",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		"-b:a",
		"160k",
		"-shortest",
		"-movflags",
		"+faststart",
		"-f",
		"mp4",
		path.resolve(file),
	];
	// Allow a minute for startup and twice the deck's playback time for encoding.
	const deadline = AbortSignal.timeout(60_000 + 2 * cards.length * SHARE_CARD_MS);
	try {
		await runFfmpeg(args, deadline, spool.path());
	} catch (error) {
		if (deadline.aborted) throw new Error("FFmpeg timed out", { cause: error });
		throw error;
	}
}

/** Where shared files go: `~/Downloads` when it exists, else the home folder; never the project omp runs in. */
export function wrappedShareDir(home = os.homedir()): string {
	const downloads = path.join(home, "Downloads");
	return fs.existsSync(downloads) ? downloads : home;
}

/** A save asked for and everyone waiting on it. */
interface SaveRequest {
	readonly report: WrappedReport;
	readonly ids: readonly string[];
	readonly format: WrappedShareFormat;
	readonly waiters: PromiseWithResolvers<string>[];
}

/** Per file, the save that waits for the one rendering; a newer request replaces it. */
const pendingSaves = new Map<string, SaveRequest | undefined>();

/**
 * Save the share cards `ids` (in deck order; ids of {@link buildWrappedCards}`(shareableReport(report))`) as
 * `omp-wrapped-<year>.<format>` in `dir` (default {@link wrappedShareDir}); the path written. The file is replaced
 * whole, or left as it was on failure. An MP4 needs ffmpeg on the PATH.
 * One save per file renders at a time and only the newest request waits behind it, so the latest selection lands
 * last; a request replaced before it started settles with the save that replaced it.
 */
export function saveWrappedShare(
	report: WrappedReport,
	ids: readonly string[],
	format: WrappedShareFormat,
	dir = wrappedShareDir(),
): Promise<string> {
	if (format === "mp4" && !findMediaBinary("ffmpeg")) return Promise.reject(new Error("g for GIF; no ffmpeg"));
	const file = path.join(dir, `omp-wrapped-${report.year}.${format}`);
	const waiter = Promise.withResolvers<string>();
	if (pendingSaves.has(file)) {
		const waiters = pendingSaves.get(file)?.waiters ?? [];
		waiters.push(waiter);
		pendingSaves.set(file, { report, ids, format, waiters });
	} else {
		runSave(file, { report, ids, format, waiters: [waiter] });
	}
	return waiter.promise;
}

/** Render and publish `request` to `file`, then the request that queued behind it, if any. */
function runSave(file: string, request: SaveRequest): void {
	pendingSaves.set(file, undefined);
	writeWrappedShare(file, request)
		.then(
			saved => {
				for (const waiter of request.waiters) waiter.resolve(saved);
			},
			(error: unknown) => {
				for (const waiter of request.waiters) waiter.reject(error);
			},
		)
		.finally(() => {
			const next = pendingSaves.get(file);
			if (next) runSave(file, next);
			else pendingSaves.delete(file);
		});
}

async function writeWrappedShare(file: string, { report, ids, format }: SaveRequest): Promise<string> {
	const chosen = new Set(ids);
	const cards = buildWrappedCards(shareableReport(report)).filter(card => chosen.has(card.id));
	if (cards.length === 0) throw new Error("none of the chosen cards can be shared");
	const staged = `${file}.${crypto.randomUUID()}.tmp`;
	try {
		if (format === "gif") await Bun.write(staged, await renderWrappedGif(cards, report.year));
		else await renderWrappedVideo(cards, report.year, staged);
		await replaceFileAtomically(staged, file);
	} catch (error) {
		await fs.promises.rm(staged, { force: true });
		throw error;
	}
	return file;
}
