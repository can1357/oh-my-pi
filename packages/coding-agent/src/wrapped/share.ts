/**
 * omp Wrapped's share GIF: the cards the user starred (or the one shown), drawn from a copy of the report with
 * everything private taken out, animated like the deck and saved as a looping GIF.
 */
import * as path from "node:path";
import type { WrappedReport } from "@oh-my-pi/omp-stats/shared-types";
import { rasterizeSvg } from "@oh-my-pi/pi-natives";
import { buildWrappedCards, WRAPPED_TRANSITION_MS, type WrappedCard } from "../modes/view-model/overlays/wrapped";
import { readRgba } from "../utils/image-resize";
import {
	WRAPPED_ENTRANCE_MS,
	WRAPPED_SCENE_HEIGHT,
	WRAPPED_SCENE_WIDTH,
	type WrappedScene,
	wrappedCardMoves,
	wrappedSceneSvg,
} from "./card-svg";
import { GifWriter } from "./gif";

/** How long each card stays in the GIF, its entrance included (ms). */
const SHARE_CARD_MS = 3500;
/** Frame step while something moves (ms): 20 fps. */
const MOTION_STEP_MS = 50;
/** Frame step once only the progress bar moves (ms). */
const HOLD_STEP_MS = 250;
/** Frames rasterized at once. */
const RENDER_BATCH = 8;

/**
 * `report` with what the user wrote taken out: prompt text, session titles and project names. Project names
 * become `Project A`, `Project B`… (one letter per project, the comeback's included), so the cards keep their shape.
 */
export function shareableReport(report: WrappedReport): WrappedReport {
	const { voice, agent, projects } = report;
	const letters = new Map<string, string>();
	const label = (name: string) => {
		let shown = letters.get(name);
		if (!shown) {
			shown = `Project ${letterName(letters.size)}`;
			letters.set(name, shown);
		}
		return shown;
	};
	const top = projects.top.map(p => ({ ...p, name: label(p.name) }));
	return {
		...report,
		voice: { ...voice, first: voice.first && { ...voice.first, text: null } },
		agent: {
			...agent,
			swarm: agent.swarm && { ...agent.swarm, title: null },
			marathon: agent.marathon && { ...agent.marathon, title: null },
		},
		projects: {
			...projects,
			milestones: projects.milestones.map(m => ({ ...m, text: null })),
			top,
			titles: projects.titles.map(() => null),
			comeback: projects.comeback && { ...projects.comeback, project: label(projects.comeback.project) },
		},
	};
}

/** `A`…`Z`, then `AA`, `AB`… */
function letterName(n: number): string {
	const letter = String.fromCharCode(65 + (n % 26));
	return n < 26 ? letter : `${letterName(Math.floor(n / 26) - 1)}${letter}`;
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

/** `cards` as a looping animated GIF. */
export async function renderWrappedGif(cards: readonly WrappedCard[], year: number): Promise<Uint8Array> {
	const gif = new GifWriter(WRAPPED_SCENE_WIDTH, WRAPPED_SCENE_HEIGHT);
	const encoder = new TextEncoder();
	const render = async ({ scene }: TimedScene) => {
		const png = await rasterizeSvg(encoder.encode(wrappedSceneSvg(scene)), WRAPPED_SCENE_WIDTH, WRAPPED_SCENE_HEIGHT);
		const rgba = await readRgba(new Bun.Image(png));
		if (!rgba || rgba.width !== WRAPPED_SCENE_WIDTH || rgba.height !== WRAPPED_SCENE_HEIGHT)
			throw new Error("Wrapped GIF frame did not rasterize to the frame size");
		return rgba.pixels;
	};
	let batch: TimedScene[] = [];
	const flush = async () => {
		const frames = await Promise.all(batch.map(render));
		frames.forEach((pixels, i) => {
			gif.add(pixels, batch[i]!.ms);
		});
		batch = [];
	};
	for (const timed of shareScenes(cards, `omp Wrapped ${year}`)) {
		batch.push(timed);
		if (batch.length === RENDER_BATCH) await flush();
	}
	await flush();
	return gif.finish();
}

/**
 * Save the share cards `ids` (in deck order; ids of {@link buildWrappedCards}`(shareableReport(report))`) as
 * `omp-wrapped-<year>.gif` in `dir`; the path written.
 */
export async function saveWrappedGif(
	report: WrappedReport,
	ids: readonly string[],
	dir = process.cwd(),
): Promise<string> {
	const chosen = new Set(ids);
	const cards = buildWrappedCards(shareableReport(report)).filter(card => chosen.has(card.id));
	if (cards.length === 0) throw new Error("none of the chosen cards can be shared");
	const file = path.join(dir, `omp-wrapped-${report.year}.gif`);
	await Bun.write(file, await renderWrappedGif(cards, report.year));
	return file;
}
