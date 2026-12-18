/**
 * omp Wrapped's share GIF: the cards the user starred (or the one shown), drawn from a copy of the report with
 * everything private taken out, animated like the deck and saved as a looping GIF.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WrappedReport } from "@oh-my-pi/omp-stats/shared-types";
import { rasterizeSvg } from "@oh-my-pi/pi-natives";
import { readRgba } from "@oh-my-pi/pi-utils/image-pixels";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { WRAPPED_GIF_WORKER_ARG } from "../cli/worker-selectors";
import { buildWrappedCards, WRAPPED_TRANSITION_MS, type WrappedCard } from "../modes/view-model/overlays/wrapped";
import { BUILTIN_TOOL_NAMES, HIDDEN_TOOL_NAMES, normalizeToolName } from "../tools/builtin-names";
import { replaceFileAtomically } from "../utils/atomic-file";
import {
	WRAPPED_ENTRANCE_MS,
	WRAPPED_SCENE_HEIGHT,
	WRAPPED_SCENE_WIDTH,
	type WrappedScene,
	wrappedCardMoves,
	wrappedSceneSvg,
} from "./card-svg";
import { GifWriter } from "./gif";
import type { WrappedGifReply, WrappedGifRequest } from "./gif-worker";

/** How long each card stays in the GIF, its entrance included (ms). */
const SHARE_CARD_MS = 3500;
/** Frame step while something moves (ms): 20 fps. */
const MOTION_STEP_MS = 50;
/** Frame step once only the progress bar moves (ms). */
const HOLD_STEP_MS = 250;
/** Frames rasterizing ahead of the one being encoded: one per core keeps the native pool busy. */
const RENDER_AHEAD = Math.max(2, os.availableParallelism());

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

/** The GIF's frames for `cards` in order; the first card arrives without a change, so the GIF opens on it alone. */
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
 * `cards` as a looping animated GIF. Frames rasterize {@link RENDER_AHEAD} ahead of the encoder, so the native pool
 * keeps drawing while each finished frame is quantized and compressed in order.
 */
export async function renderWrappedGif(cards: readonly WrappedCard[], year: number): Promise<Uint8Array<ArrayBuffer>> {
	const gif = new GifWriter(WRAPPED_SCENE_WIDTH, WRAPPED_SCENE_HEIGHT);
	const encoder = new TextEncoder();
	const render = async (scene: WrappedScene) => {
		const png = await rasterizeSvg(encoder.encode(wrappedSceneSvg(scene)), WRAPPED_SCENE_WIDTH, WRAPPED_SCENE_HEIGHT);
		const rgba = await readRgba(new Bun.Image(png));
		if (!rgba || rgba.width !== WRAPPED_SCENE_WIDTH || rgba.height !== WRAPPED_SCENE_HEIGHT)
			throw new Error("Wrapped GIF frame did not rasterize to the frame size");
		return rgba.pixels;
	};
	const ahead: { pixels: Promise<Uint8Array>; ms: number }[] = [];
	for (const { scene, ms } of shareScenes(cards, `omp Wrapped ${year}`)) {
		const pixels = render(scene);
		// A frame behind a failed one is never awaited; its own failure must not surface as unhandled.
		pixels.catch(() => {});
		ahead.push({ pixels, ms });
		if (ahead.length < RENDER_AHEAD) continue;
		const next = ahead.shift()!;
		gif.add(await next.pixels, next.ms);
	}
	for (const next of ahead) gif.add(await next.pixels, next.ms);
	return gif.finish();
}

/** {@link renderWrappedGif} in a worker, so quantizing and compressing a long deck never stalls the UI. */
export async function renderWrappedGifInWorker(cards: readonly WrappedCard[], year: number): Promise<Uint8Array> {
	const host = workerHostEntry();
	const worker = host
		? new Worker(host, { type: "module", argv: [WRAPPED_GIF_WORKER_ARG] })
		: new Worker(new URL("./gif-worker.ts", import.meta.url).href, { type: "module" });
	const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
	worker.addEventListener("message", (event: MessageEvent<WrappedGifReply>) =>
		"gif" in event.data ? resolve(event.data.gif) : reject(new Error(event.data.error)),
	);
	worker.addEventListener("error", (event: ErrorEvent) => reject(event.error ?? new Error(event.message)));
	worker.addEventListener("close", () => reject(new Error("Wrapped GIF worker exited before replying")));
	try {
		worker.postMessage({ cards, year } satisfies WrappedGifRequest);
		return await promise;
	} finally {
		worker.terminate();
	}
}

/** Bundle probe: the worker renders a one-card GIF. */
export async function smokeTestWrappedGifWorker(): Promise<void> {
	const card: WrappedCard = {
		id: "smoke",
		category: "outro",
		ord: "",
		kicker: "smoke test",
		hero: "omp",
		unit: "",
		copy: "",
		visual: { kind: "none" },
	};
	const gif = await renderWrappedGifInWorker([card], 2026);
	if (new TextDecoder().decode(gif.subarray(0, 6)) !== "GIF89a")
		throw new Error("Wrapped GIF worker smoke failed: reply is not a GIF");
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
	readonly waiters: PromiseWithResolvers<string>[];
}

/** Per file, the save that waits for the one rendering; a newer request replaces it. */
const pendingSaves = new Map<string, SaveRequest | undefined>();

/**
 * Save the share cards `ids` (in deck order; ids of {@link buildWrappedCards}`(shareableReport(report))`) as
 * `omp-wrapped-<year>.gif` in `dir` (default {@link wrappedShareDir}); the path written. The file is replaced whole,
 * or left as it was on failure.
 * One save per file renders at a time and only the newest request waits behind it, so the latest selection lands
 * last; a request replaced before it started settles with the save that replaced it.
 */
export function saveWrappedGif(
	report: WrappedReport,
	ids: readonly string[],
	dir = wrappedShareDir(),
): Promise<string> {
	const file = path.join(dir, `omp-wrapped-${report.year}.gif`);
	const waiter = Promise.withResolvers<string>();
	if (pendingSaves.has(file)) {
		const waiters = pendingSaves.get(file)?.waiters ?? [];
		waiters.push(waiter);
		pendingSaves.set(file, { report, ids, waiters });
	} else {
		runSave(file, { report, ids, waiters: [waiter] });
	}
	return waiter.promise;
}

/** Render and publish `request` to `file`, then the request that queued behind it, if any. */
function runSave(file: string, request: SaveRequest): void {
	pendingSaves.set(file, undefined);
	writeWrappedGif(file, request.report, request.ids)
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

async function writeWrappedGif(file: string, report: WrappedReport, ids: readonly string[]): Promise<string> {
	const chosen = new Set(ids);
	const cards = buildWrappedCards(shareableReport(report)).filter(card => chosen.has(card.id));
	if (cards.length === 0) throw new Error("none of the chosen cards can be shared");
	const gif = await renderWrappedGifInWorker(cards, report.year);
	const staged = `${file}.${crypto.randomUUID()}.tmp`;
	try {
		await Bun.write(staged, gif);
		await replaceFileAtomically(staged, file);
	} catch (error) {
		await fs.promises.rm(staged, { force: true });
		throw error;
	}
	return file;
}
