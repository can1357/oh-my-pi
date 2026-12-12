import type { ImageContent } from "@oh-my-pi/pi-ai";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import type { RichTextAtom, TspPropNode } from "@oh-my-pi/pi-wire";
import { modelAgentRefNumber, richTextToSpans, type WireReferenceResolver } from "../../atoms";
import { FALLBACK_AUDIO_WAVEFORM, formatAudioDuration } from "../../utils/audio";
import { shortenPath } from "../../utils/render-utils";
import { imageBlob } from "./messages/image";

const PASTE_PREVIEW_LINES = 10;
const PASTE_PREVIEW_CHARS = 600;

export interface AtomHovercardContext {
	readonly image?: ImageContent;
	readonly sourcePath?: string;
	readonly resolver?: WireReferenceResolver;
}

function pastePreview(atom: Extract<RichTextAtom, { type: "paste" }>): { header: string; body: string } {
	const text = replaceTabs(
		richTextToSpans(atom.content)
			.map(span => span.t)
			.join(""),
	);
	const lines = text.split(/\r\n|\r|\n/);
	const shownLines = lines.slice(0, PASTE_PREVIEW_LINES);
	let body = shownLines.join("\n");
	let truncated = lines.length > PASTE_PREVIEW_LINES;
	if (body.length > PASTE_PREVIEW_CHARS) {
		body = `${body.slice(0, PASTE_PREVIEW_CHARS)}…`;
		truncated = true;
	} else if (truncated) {
		body += `\n… ${lines.length - PASTE_PREVIEW_LINES} more line${lines.length - PASTE_PREVIEW_LINES === 1 ? "" : "s"}`;
	}
	const count = lines.length;
	const header = `Attachment #${atom.ref ?? atom.n} · ${count} line${count === 1 ? "" : "s"}`;
	return { header, body: body || "(empty)" };
}

/** Build a native Tern hovercard tree (`TspPropNode`) for a transcript atom chip. Never exposes secret plaintext. */
export function buildAtomHovercard(atom: RichTextAtom, context: AtomHovercardContext = {}): TspPropNode | undefined {
	switch (atom.type) {
		case "image":
		case "video": {
			const kind = atom.type === "video" ? "VID" : "IMG";
			const resolved = context.resolver?.resolve(kind, atom.ref ?? atom.n);
			const image = context.image ?? resolved?.image;
			const blob = image ? imageBlob(image) : atom.blob;
			const sourcePath = context.sourcePath ?? atom.link ?? resolved?.sourcePath;
			const caption = [
				atom.type === "video" ? "Video preview" : undefined,
				atom.dims ? `${atom.dims.w}×${atom.dims.h}` : undefined,
				sourcePath ? shortenPath(sourcePath) : undefined,
			]
				.filter((part): part is string => Boolean(part))
				.join(" · ");
			if (blob) {
				const children: TspPropNode[] = [
					{
						k: "image",
						p: {
							blob,
							max: { w: "36ch", h: "12lines" },
							...(atom.dims ? { size: atom.dims } : {}),
						},
					},
				];
				if (caption) children.push({ k: "text", p: { spans: [{ t: caption, s: "muted" }] } });
				return { k: "col", p: { gap: "xs", max: { w: "38ch" } }, c: children };
			}
			return caption ? { k: "text", p: { spans: [{ t: caption, s: "muted" }] } } : undefined;
		}
		case "audio": {
			const resolved = context.resolver?.resolve("AUD", atom.ref ?? atom.n);
			const resolvedAudio = resolved?.atom.type === "audio" ? resolved.atom : undefined;
			const sourcePath = context.sourcePath ?? atom.link ?? resolved?.sourcePath;
			const duration = atom.duration ?? resolvedAudio?.duration;
			const waveform = atom.waveform ?? resolvedAudio?.waveform;
			const caption = ["Audio", formatAudioDuration(duration), sourcePath ? shortenPath(sourcePath) : undefined]
				.filter((part): part is string => Boolean(part))
				.join(" · ");
			const children: TspPropNode[] = [
				{
					k: "meter",
					p: {
						style: "wave",
						size: "md",
						value: null,
						peaks: waveform && waveform.length > 0 ? waveform : FALLBACK_AUDIO_WAVEFORM,
					},
				},
			];
			if (caption) children.push({ k: "text", p: { spans: [{ t: caption, s: "muted" }] } });
			return { k: "col", p: { gap: "xs", max: { w: "38ch" } }, c: children };
		}
		case "paste": {
			const { header, body } = pastePreview(atom);
			return {
				k: "col",
				p: { gap: "xs", max: { w: "56ch" } },
				c: [
					{ k: "text", p: { spans: [{ t: header, s: "muted" }] } },
					{ k: "text", p: { spans: [{ t: body, s: "mono" }] } },
				],
			};
		}
		case "model": {
			const n = modelAgentRefNumber(atom.agent);
			const resolved = n !== undefined ? context.resolver?.resolve("MDL", n) : undefined;
			const modelAtom = resolved?.atom.type === "model" ? resolved.atom : atom;
			const detail = [modelAtom.agent ? `agent ${modelAtom.agent}` : undefined, modelAtom.selector || undefined]
				.filter((part): part is string => Boolean(part))
				.join(" · ");
			const children: TspPropNode[] = [
				{ k: "text", p: { spans: [{ t: modelAtom.name, s: "statusLineModel strong" }] } },
			];
			if (detail) children.push({ k: "text", p: { spans: [{ t: detail, s: "muted mono" }] } });
			return { k: "col", p: { gap: "xs", max: { w: "44ch" } }, c: children };
		}
		case "secret": {
			const header = atom.ephemeral
				? `Session secret #${atom.n ?? 1}`
				: atom.id
					? "Saved secret"
					: "Redacted secret";
			const detail = atom.ephemeral
				? "ephemeral · substituted at tool execution"
				: atom.id
					? `@s:${atom.id} · substituted at tool execution`
					: "substituted at tool execution";
			return {
				k: "col",
				p: { gap: "xs", max: { w: "42ch" } },
				c: [
					{ k: "text", p: { spans: [{ t: header, s: "warning strong" }] } },
					{ k: "text", p: { spans: [{ t: detail, s: "muted" }] } },
				],
			};
		}
		default:
			return undefined;
	}
}
