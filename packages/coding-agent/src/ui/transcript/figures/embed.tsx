/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * Embeds of a reply's HTML: `<img src alt width height>` and `<iframe src>`.
 *
 * An image's file is loaded (a path from the session's working directory, a
 * `data:` URL or an `http(s)` URL) into an `image` node: natively its bytes
 * as a blob (an SVG too, which the host draws as a vector, sharp at any
 * zoom), for the terminal a raster (an SVG drawn as a figure). Natively a
 * frame is a `web` node; for the terminal its page is captured as a still
 * through the host. Until then, or when that fails, the embed is a one-row
 * note naming it (with why it is not shown where the terminal draws images).
 * With images off nothing is loaded.
 *
 * Terminal look: `src/ui/styles/figures/figure.ts` (`omp.embed`).
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	computed,
	effect,
	type JSXNode,
	nativeRendering,
	nativeSupports,
	onCleanup,
	type Reactive,
	read,
	signal,
	untrack,
} from "@oh-my-pi/pi-tui";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { readImageHeaderDimensions } from "../../../utils/image-resize";
import { holdSettle } from "../../shell/transcript";
import { closePartialSvg, type FigureRaster, PX_PER_ROW, trackFigureWork } from "./svg";
import { type FigureOptions, SvgRaster } from "./svg-figure";

/** An embed of a reply. */
export interface Embed {
	readonly kind: "img" | "iframe";
	readonly src: string;
	/** `alt` of an image, `title` of a frame; may be empty. */
	readonly label: string;
	/** Stated size in CSS px. */
	readonly size?: { readonly w?: number; readonly h?: number };
}

/** Where embeds load from. */
export interface EmbedHost {
	/** Directory relative image paths resolve against. */
	cwd(): string;
	/** A still of the page at `url` (PNG bytes); rejects when no browser can capture it. */
	capturePage?(url: string, signal: AbortSignal): Promise<Uint8Array>;
}

const ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'" };

function decodeEntities(text: string): string {
	return text.replace(/&(amp|lt|gt|quot|apos|#39);/g, (_match, name: string) => ENTITIES[name] ?? _match);
}

function attribute(tag: string, name: string): string | undefined {
	const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
	return match ? decodeEntities(match[1] ?? match[2] ?? match[3] ?? "") : undefined;
}

function pixels(value: string | undefined): number | undefined {
	const match = value === undefined ? null : /^\s*(\d+(?:\.\d+)?)\s*(?:px)?\s*$/.exec(value);
	return match ? Number(match[1]) : undefined;
}

/** The embed an HTML block is (one `<img>` or `<iframe>` with a `src`), else undefined. */
export function parseEmbed(html: string): Embed | undefined {
	const source = html.trim();
	const img = /^<img\b[^>]*\/?>$/i.exec(source);
	const frame = /^<iframe\b[^>]*>\s*(?:<\/iframe>)?$/i.exec(source);
	const tag = img?.[0] ?? (frame ? source.slice(0, source.indexOf(">") + 1) : undefined);
	if (!tag) return undefined;
	const src = attribute(tag, "src");
	if (!src) return undefined;
	const w = pixels(attribute(tag, "width"));
	const h = pixels(attribute(tag, "height"));
	return {
		kind: img ? "img" : "iframe",
		src,
		label: attribute(tag, img ? "alt" : "title") ?? "",
		...(w !== undefined || h !== undefined ? { size: { ...(w ? { w } : {}), ...(h ? { h } : {}) } } : {}),
	};
}

/** What an embed is called in its note: its label, else its URL (a nameless `data:` image is `image`). */
export function embedLabel(embed: Embed): string {
	if (embed.label.trim()) return embed.label.trim();
	return embed.kind === "img" && embed.src.startsWith("data:") ? "image" : embed.src;
}

/** Terminal facts of an embed. */
export type EmbedTerm = {
	/** The terminal draws a visit link for a page, even without a live native web node. */
	readonly page?: boolean;
	readonly label: string;
	/** Why it is not shown (`couldn't load: …`). */
	readonly error?: string;
	/** A frame's captured still. */
	readonly still?: FigureRaster;
	/** Where the embed's `src` points: a local file or a web page (none for `data:`). */
	readonly link?: EmbedLink;
	/** Rows the picture may take (the figure's room); undefined: its natural height. */
	readonly maxRows?: number;
};

/** An embed's link target: its address, and for a local one the file on disk. */
export type EmbedLink = { readonly url: string } | { readonly file: string; readonly url: string };

/**
 * Where `src` points, read as {@link fetchSource} loads it: a web URL, a `file:` URL, else a path under `cwd`.
 * As in an HTML `src`, a `?query` or `#fragment` after a path stays on the address, not in the file name.
 */
export function embedLink(src: string, cwd: string): EmbedLink | undefined {
	if (/^data:/i.test(src)) return undefined;
	if (/^https?:\/\//i.test(src)) {
		const url = URL.parse(src);
		return url ? { url: url.href } : undefined;
	}
	try {
		if (/^file:\/\//i.test(src)) return { file: Bun.fileURLToPath(src), url: new URL(src).href };
		if (/^[a-z][\w+.-]*:/i.test(src) && !/^[a-z]:[/\\]/i.test(src)) return undefined;
		const at = src.search(/[?#]/);
		const file = path.resolve(cwd, at < 0 ? src : src.slice(0, at));
		return { file, url: new URL(at < 0 ? "" : src.slice(at), Bun.pathToFileURL(file)).href };
	} catch {
		return undefined;
	}
}

type Loaded =
	| { readonly status: "idle" }
	| { readonly status: "pending" }
	| { readonly status: "image"; readonly raster: FigureRaster }
	| { readonly status: "svg"; readonly source: string; readonly blob: string }
	| { readonly status: "failed"; readonly error: string };

/** The largest image an embed loads; a reply's `<img>` or Markdown image must not exhaust memory. */
const MAX_EMBED_BYTES = 32 * 1024 * 1024;

/** A local file's bytes: only a regular file, and only up to {@link MAX_EMBED_BYTES}. */
async function readLocalFile(file: string, signal: AbortSignal): Promise<Uint8Array> {
	const handle = await fs.open(file, "r");
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error("not a regular file");
		if (stat.size > MAX_EMBED_BYTES) throw new Error(`larger than ${MAX_EMBED_BYTES / (1024 * 1024)} MiB`);
		return await handle.readFile({ signal });
	} finally {
		await handle.close();
	}
}

/** A response body's bytes, cancelled once it passes {@link MAX_EMBED_BYTES}. */
async function readResponseBody(response: Response): Promise<Uint8Array> {
	const declared = Number(response.headers.get("content-length"));
	if (declared > MAX_EMBED_BYTES) throw new Error(`larger than ${MAX_EMBED_BYTES / (1024 * 1024)} MiB`);
	if (!response.body) return new Uint8Array();
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
		size += chunk.value.byteLength;
		if (size > MAX_EMBED_BYTES) {
			await reader.cancel();
			throw new Error(`larger than ${MAX_EMBED_BYTES / (1024 * 1024)} MiB`);
		}
		chunks.push(chunk.value);
	}
	return Buffer.concat(chunks);
}

/** The bytes and type `src` names. */
async function fetchSource(
	src: string,
	link: EmbedLink | undefined,
	signal: AbortSignal,
): Promise<{ bytes: Uint8Array; mime?: string }> {
	const data = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(src);
	if (data) {
		const body = data[2] ? Buffer.from(data[3]!, "base64") : Buffer.from(decodeURIComponent(data[3]!));
		return { bytes: body, mime: data[1] || undefined };
	}
	if (!link) throw new Error("not a web address or file");
	if ("file" in link) return { bytes: await readLocalFile(link.file, signal) };
	const response = await fetch(link.url, { signal });
	if (!response.ok) throw new Error(`HTTP ${response.status}`);
	return {
		bytes: await readResponseBody(response),
		mime: response.headers.get("content-type") ?? undefined,
	};
}

/** See the module docs. */
export function EmbedFigure(
	props: {
		readonly embed: Reactive<Embed | undefined>;
		/** Load and draw the picture (the images setting). */
		readonly showImages: Reactive<boolean>;
		readonly nodeKey?: string;
		readonly host?: EmbedHost;
	} & FigureOptions,
): JSXNode {
	const loaded = signal<Loaded>({ status: "idle" });
	const svg = new SvgRaster(props);
	const link = computed(() => {
		const embed = read(props.embed);
		return embed && embedLink(embed.src, props.host?.cwd() ?? process.cwd());
	});
	const url = computed(() => link()?.url);
	holdSettle(() => loaded().status === "pending");
	effect(() => {
		const embed = read(props.embed);
		const show = read(props.showImages);
		if (!embed || !show || (embed.kind === "iframe" && nativeRendering())) {
			loaded.set({ status: "idle" });
			return;
		}
		const from = link();
		const page = embed.kind === "iframe" ? url() : undefined;
		const controller = new AbortController();
		onCleanup(() => controller.abort());
		const timeout = AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]);
		untrack(() => {
			loaded.set({ status: "pending" });
			const load = async (): Promise<Loaded> => {
				if (embed.kind === "iframe") {
					if (!page || !props.host?.capturePage) throw new Error("no browser or page address");
					const bytes = await props.host.capturePage(page, timeout);
					controller.signal.throwIfAborted();
					return picture(bytes, "image/png") ?? { status: "failed", error: "couldn't capture: no image" };
				}
				const { bytes, mime } = await fetchSource(embed.src, from, timeout);
				controller.signal.throwIfAborted();
				if (mime?.includes("svg") || /^\s*(?:<\?xml|<svg)/.test(Buffer.from(bytes.subarray(0, 256)).toString())) {
					const source = Buffer.from(bytes).toString("utf8");
					if (closePartialSvg(source) === null) return { status: "failed", error: "couldn't draw the SVG" };
					return { status: "svg", source, blob: registerBlob(bytes, "image/svg+xml") };
				}
				return picture(bytes, mime) ?? { status: "failed", error: "couldn't decode the image" };
			};
			void trackFigureWork(
				load().then(
					next => {
						if (!controller.signal.aborted) loaded.set(next);
					},
					error => {
						if (controller.signal.aborted) return;
						const action = embed.kind === "iframe" ? "capture" : "load";
						loaded.set({ status: "failed", error: `couldn't ${action}: ${errorMessage(error)}` });
					},
				),
			);
		});
	});
	// Only the terminal needs an SVG's raster: a native host draws the SVG itself.
	effect(() => {
		const state = loaded();
		if (state.status === "svg" && !nativeRendering()) untrack(() => svg.update(state.source, true));
	});
	// The room follows the terminal's height without building the node again.
	const sized = (term: EmbedTerm) => (): EmbedTerm => {
		const rows = read(props.maxRows);
		return rows === undefined ? term : { ...term, maxRows: rows };
	};
	return () => {
		const embed = read(props.embed);
		if (!embed) return undefined;
		const state = loaded();
		const label = embedLabel(embed);
		const target = link();
		const page = embed.kind === "iframe" ? url() : undefined;
		const web = page !== undefined && read(props.showImages) && nativeSupports("web");
		const native = state.status === "svg" && nativeRendering();
		const vector = state.status === "svg" && !native ? svg.state() : undefined;
		const raster = state.status === "image" ? state.raster : vector?.status === "ready" ? vector.raster : undefined;
		// A native SVG sizes itself from its own markup.
		const shown: { blob: string; w?: number; h?: number } | undefined = native ? { blob: state.blob } : raster;
		const error =
			state.status === "failed" ? state.error : vector?.status === "failed" ? "couldn't draw the SVG" : undefined;
		const max =
			embed.size?.w !== undefined || embed.size?.h !== undefined
				? {
						...(embed.size.w
							? { w: `${Math.max(1, Math.round(embed.size.w / (PX_PER_ROW / 2)))}ch` as const }
							: {}),
						...(embed.size.h ? { h: `${Math.max(1, Math.round(embed.size.h / PX_PER_ROW))}lines` as const } : {}),
					}
				: undefined;
		return untrack(() => {
			if (embed.kind === "iframe") {
				const term: EmbedTerm = {
					label,
					page: true,
					...(error ? { error } : {}),
					...(raster ? { still: raster } : {}),
					...(target ? { link: target } : {}),
				};
				return web ? (
					<web
						key={props.nodeKey}
						role="omp.embed"
						url={page}
						title={embed.label.trim() || undefined}
						term={sized(term)}
					/>
				) : (
					<text key={props.nodeKey} role="omp.embed" text={label} term={sized(term)} />
				);
			}
			const term: EmbedTerm = { label, ...(error ? { error } : {}), ...(target ? { link: target } : {}) };
			return (
				<image
					key={props.nodeKey}
					role="omp.embed"
					blob={shown?.blob}
					w={shown?.w}
					h={shown?.h}
					alt={label}
					max={max}
					term={sized(term)}
				/>
			);
		});
	};
}

/** A loaded picture registered as a blob, or undefined when its size cannot be read. */
function picture(bytes: Uint8Array, mime: string | undefined): Loaded | undefined {
	const size = readImageHeaderDimensions(bytes);
	if (!size) return undefined;
	const type = mime?.startsWith("image/") ? mime.split(";")[0]! : size.mimeType;
	return { status: "image", raster: { blob: registerBlob(bytes, type), w: size.width, h: size.height } };
}
