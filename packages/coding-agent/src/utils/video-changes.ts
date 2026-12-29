/**
 * Finds when and where the picture of a video changes, on every frame. A model that is shown a few small frames
 * misses a brief flash or a small change between them; told where to look, it finds it.
 */
import { requireMediaBinary, VideoError } from "./video";
import { countSamples, samplingFilters, samplingInput } from "./video-read";

/** One change, or a movement or fade: changes that follow each other closely. */
export interface PictureChange {
	start: number;
	end: number;
	/** Changes seen from `start` to `end`. */
	count: number;
}

/** An area of the picture in source pixels. */
export interface PictureArea {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface PictureChanges {
	/** Frames compared per second. */
	fps: number;
	/** In order of their first change; one that changes again and again, such as a cursor, is listed once. */
	areas: (PictureArea & { changes: PictureChange[] })[];
}

/** Longer parts take too long to decode for a hint. */
export const MAX_COMPARED_SECONDS = 300;
const MAX_COMPARED_FRAMES = 3_600;
const MAX_FPS = 30;
const MIN_USUAL_FPS = 20;
/** Long edge of the frames compared: enough for a changed character on a 1080p screen. */
const COMPARED_LONG_EDGE = 640;
const BLOCK = 8;
/** What a pixel must move by to count, above what lossy video does to a still picture. */
const LUMA_STEP = 18;
const CHROMA_STEP = 10;
const MIN_PIXELS = 3;
/** Changes in one place at most this far apart are one event, such as a progress bar. */
const JOIN_SECONDS = 0.3;
/** More areas than this changing at once are one: a new page, or the noise of a poor recording. */
const MAX_AREAS = 8;

/** An area in blocks, both ends included. */
interface Box {
	left: number;
	top: number;
	right: number;
	bottom: number;
}

interface Event extends PictureChange {
	box: Box;
}

const touches = (a: Box, b: Box): boolean =>
	a.left <= b.right && b.left <= a.right && a.top <= b.bottom && b.top <= a.bottom;

function join(a: Box, b: Box): void {
	a.left = Math.min(a.left, b.left);
	a.top = Math.min(a.top, b.top);
	a.right = Math.max(a.right, b.right);
	a.bottom = Math.max(a.bottom, b.bottom);
}

/** The areas, in blocks, where two `yuv420p` frames differ. */
function changedAreas(
	before: Uint8Array,
	after: Uint8Array,
	width: number,
	height: number,
	counts: Uint16Array,
): Box[] {
	counts.fill(0);
	const columns = Math.ceil(width / BLOCK);
	const rows = Math.ceil(height / BLOCK);
	const plane = (offset: number, w: number, h: number, block: number, step: number) => {
		for (let y = 0, i = offset; y < h; y++) {
			const row = Math.floor(y / block) * columns;
			for (let x = 0; x < w; x++, i++) {
				const delta = before[i]! - after[i]!;
				if (delta > step || delta < -step) counts[row + Math.floor(x / block)]!++;
			}
		}
	};
	const luma = width * height;
	const chroma = luma / 4;
	plane(0, width, height, BLOCK, LUMA_STEP);
	plane(luma, width / 2, height / 2, BLOCK / 2, CHROMA_STEP);
	plane(luma + chroma, width / 2, height / 2, BLOCK / 2, CHROMA_STEP);

	const boxes: Box[] = [];
	const queue: number[] = [];
	for (let first = 0; first < columns * rows; first++) {
		if (counts[first]! < MIN_PIXELS) continue;
		const box: Box = { left: columns, top: rows, right: 0, bottom: 0 };
		counts[first] = 0;
		queue.push(first);
		while (queue.length > 0) {
			const at = queue.pop()!;
			const x = at % columns;
			const y = Math.floor(at / columns);
			join(box, { left: x, top: y, right: x, bottom: y });
			// Two blocks away still belongs to it: letters of one word leave gaps.
			for (let ny = Math.max(0, y - 2); ny <= Math.min(rows - 1, y + 2); ny++) {
				for (let nx = Math.max(0, x - 2); nx <= Math.min(columns - 1, x + 2); nx++) {
					const next = ny * columns + nx;
					if (counts[next]! < MIN_PIXELS) continue;
					counts[next] = 0;
					queue.push(next);
				}
			}
		}
		boxes.push(box);
	}
	if (boxes.length <= MAX_AREAS) return boxes;
	const all = boxes[0]!;
	for (const box of boxes) join(all, box);
	return [all];
}

/** Copies the pixels of `box` from one `yuv420p` frame to another. */
function copyArea(from: Uint8Array, to: Uint8Array, box: Box, width: number, height: number): void {
	const plane = (offset: number, w: number, h: number, block: number) => {
		const left = box.left * block;
		const right = Math.min(w, (box.right + 1) * block);
		const bottom = Math.min(h, (box.bottom + 1) * block);
		for (let y = box.top * block; y < bottom; y++) {
			const row = offset + y * w;
			to.set(from.subarray(row + left, row + right), row + left);
		}
	};
	const luma = width * height;
	plane(0, width, height, BLOCK);
	plane(luma, width / 2, height / 2, BLOCK / 2);
	plane(luma * 1.25, width / 2, height / 2, BLOCK / 2);
}

/** Puts events of the same area together, give or take a block, in order of their first change. */
function groupByArea(events: Event[], columns: number): { box: Box; changes: PictureChange[] }[] {
	events.sort((a, b) => a.start - b.start);
	const groups: { box: Box; right: number; bottom: number; changes: PictureChange[] }[] = [];
	const byCorner = new Map<number, typeof groups>();
	const find = ({ left, top, right, bottom }: Box) => {
		for (let y = top - 1; y <= top + 1; y++) {
			for (let x = left - 1; x <= left + 1; x++) {
				if (x < 0 || x >= columns) continue;
				const group = byCorner
					.get(y * columns + x)
					?.find(other => Math.abs(other.right - right) <= 1 && Math.abs(other.bottom - bottom) <= 1);
				if (group) return group;
			}
		}
		return undefined;
	};
	for (const { box, ...change } of events) {
		const group = find(box);
		if (group) {
			join(group.box, box);
			group.changes.push(change);
			continue;
		}
		const added = { box: { ...box }, right: box.right, bottom: box.bottom, changes: [change] };
		const corner = box.top * columns + box.left;
		const others = byCorner.get(corner);
		if (others) others.push(added);
		else byCorner.set(corner, [added]);
		groups.push(added);
	}
	return groups;
}

/**
 * Finds the areas that change from `start` to `end`, at most {@link MAX_COMPARED_SECONDS} apart, within `crop`.
 * Each frame is compared with how its areas last looked when they counted as changed, so that a slow fade adds up.
 */
export async function findPictureChanges(
	absolutePath: string,
	video: { width: number; height: number; source_fps?: number | null },
	start: number,
	end: number,
	crop?: PictureArea,
	signal?: AbortSignal,
): Promise<PictureChanges> {
	const length = end - start;
	// The average rate of a recording that holds still says nothing about when it changes: only a usual one is
	// taken over, so that comparisons fall on the video's own frames.
	const sourceFps = video.source_fps ?? 0;
	const usualFps = sourceFps >= MIN_USUAL_FPS && sourceFps <= MAX_FPS ? sourceFps : MAX_FPS;
	const fps = Math.min(usualFps, MAX_COMPARED_FRAMES / length);
	const area = crop ?? { x: 0, y: 0, width: video.width, height: video.height };
	const scale = Math.min(1, COMPARED_LONG_EDGE / Math.max(area.width, area.height));
	const width = Math.max(2, Math.round((area.width * scale) / 2) * 2);
	const height = Math.max(2, Math.round((area.height * scale) / 2) * 2);
	const filters = [
		...samplingFilters(start, fps),
		// A crop is given in displayed pixels, which are not always the stored ones.
		...(crop
			? [`scale=${video.width}:${video.height}`, `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`]
			: []),
		`scale=${width}:${height}:flags=area`,
		"format=yuv420p",
	];
	const child = Bun.spawn(
		[
			requireMediaBinary("ffmpeg"),
			"-hide_banner",
			"-nostdin",
			"-loglevel",
			"error",
			...samplingInput(absolutePath, start),
			"-vf",
			filters.join(","),
			"-frames:v",
			String(countSamples(start, end, fps)),
			"-f",
			"rawvideo",
			"-",
		],
		{ stdout: "pipe", stderr: "ignore", signal, killSignal: "SIGKILL" },
	);

	const frameSize = (width * height * 3) / 2;
	const columns = Math.ceil(width / BLOCK);
	const counts = new Uint16Array(columns * Math.ceil(height / BLOCK));
	const reference = new Uint8Array(frameSize);
	const current = new Uint8Array(frameSize);
	let filled = 0;
	let index = 0;
	const events: Event[] = [];
	/** Those that a change can still belong to. */
	let recent: Event[] = [];
	const compare = () => {
		const time = start + index / fps;
		if (index === 0) reference.set(current);
		const areas = index > 0 ? changedAreas(reference, current, width, height, counts) : [];
		recent = recent.filter(event => {
			const open = time - event.end <= JOIN_SECONDS + 1e-6;
			if (!open) events.push(event);
			return open;
		});
		for (const box of areas) {
			copyArea(current, reference, box, width, height);
			// Growing can make it reach other places that are changing: those are the same event then.
			const event = { box, start: time, end: time, count: 1 };
			const same = recent.filter(other => touches(other.box, box));
			for (const other of same) {
				join(box, other.box);
				event.start = Math.min(event.start, other.start);
				event.count = Math.max(event.count, other.count + (other.end === time ? 0 : 1));
			}
			if (same.length > 0) recent = recent.filter(other => !same.includes(other));
			recent.push(event);
		}
		filled = 0;
		index++;
	};
	try {
		for await (const chunk of child.stdout) {
			for (let at = 0; at < chunk.length;) {
				const part = chunk.subarray(at, at + frameSize - filled);
				current.set(part, filled);
				filled += part.length;
				at += part.length;
				if (filled === frameSize) compare();
			}
		}
	} catch (error) {
		child.kill("SIGKILL");
		throw error;
	}
	if ((await child.exited) !== 0) throw new VideoError("The decoder could not compare the frames of this part.");
	events.push(...recent);

	const toSourceX = (value: number) => Math.min(area.width, Math.round((value * area.width) / width));
	const toSourceY = (value: number) => Math.min(area.height, Math.round((value * area.height) / height));
	return {
		fps,
		areas: groupByArea(events, columns).map(({ box, changes }) => {
			const x = toSourceX(box.left * BLOCK);
			const y = toSourceY(box.top * BLOCK);
			return {
				x: area.x + x,
				y: area.y + y,
				width: toSourceX((box.right + 1) * BLOCK) - x,
				height: toSourceY((box.bottom + 1) * BLOCK) - y,
				changes,
			};
		}),
	};
}
