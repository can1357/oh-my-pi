import { flattenRichText, type RichText, type RichTextAtom, type RichTextPart } from "@oh-my-pi/pi-wire";
import type { SecretObfuscator } from "../secrets/obfuscator";
import { richTextFromProviderText } from "./format";

type Media = Extract<RichTextAtom, { type: "image" | "video" }>;

function mapImageAtoms(parts: readonly RichTextPart[], map: (atom: Media) => Media): readonly RichTextPart[] {
	return parts.map(part => {
		if (typeof part === "string") return part;
		if (part.type === "paste") return { ...part, content: mapImageAtoms(flattenRichText(part.content), map) };
		return part.type === "image" || part.type === "video" ? map(part) : part;
	});
}

/** Expand temporary composer-collapsed pastes (`!wrapped`) to inline parts; keep real attachments (`wrapped: true`). */
export function expandUnwrappedPastes(rich: RichText): readonly RichTextPart[] {
	let changed = false;
	const parts = flattenRichText(rich);
	const out: RichTextPart[] = [];
	for (const part of parts) {
		if (typeof part !== "string" && part.type === "paste") {
			if (part.wrapped) {
				const content = typeof part.content === "string" ? part.content : expandUnwrappedPastes(part.content);
				if (content !== part.content) {
					changed = true;
					out.push({ ...part, content });
				} else {
					out.push(part);
				}
			} else {
				changed = true;
				out.push(...expandUnwrappedPastes(part.content));
			}
		} else {
			out.push(part);
		}
	}
	return changed ? flattenRichText(out) : parts;
}

/** Strip session-scoped wire reference numbers before placing atoms into a draft or clipboard. */
export function stripAtomRefs(rich: RichText): readonly RichTextPart[] {
	let changed = false;
	const parts = flattenRichText(rich);
	const out = parts.map(part => {
		if (typeof part === "string") return part;
		if (part.type === "paste") {
			const content = typeof part.content === "string" ? part.content : stripAtomRefs(part.content);
			if (part.ref === undefined && content === part.content) return part;
			changed = true;
			const { ref: _ref, ...rest } = part;
			return { ...rest, content };
		}
		if ((part.type === "image" || part.type === "video" || part.type === "audio") && part.ref !== undefined) {
			changed = true;
			const { ref: _ref, ...rest } = part;
			return rest;
		}
		return part;
	});
	return changed ? out : parts;
}

export function shiftImageAtoms(rich: RichText, offset: number, imageCount?: number): readonly RichTextPart[] {
	const parts = flattenRichText(rich);
	return offset === 0 || imageCount === 0
		? parts
		: mapImageAtoms(parts, atom =>
				imageCount !== undefined && atom.n > imageCount ? atom : { ...atom, n: atom.n + offset },
			);
}

type AudioAtom = Extract<RichTextAtom, { type: "audio" }>;

function mapAudioAtoms(parts: readonly RichTextPart[], map: (atom: AudioAtom) => AudioAtom): readonly RichTextPart[] {
	return parts.map(part => {
		if (typeof part === "string") return part;
		if (part.type === "paste") return { ...part, content: mapAudioAtoms(flattenRichText(part.content), map) };
		return part.type === "audio" ? map(part) : part;
	});
}

export function shiftAudioAtoms(rich: RichText, offset: number, audioCount?: number): readonly RichTextPart[] {
	const parts = flattenRichText(rich);
	return offset === 0 || audioCount === 0
		? parts
		: mapAudioAtoms(parts, atom =>
				audioCount !== undefined && atom.n > audioCount ? atom : { ...atom, n: atom.n + offset },
			);
}

export function compactAudioAtoms(
	rich: RichText,
	audios: readonly unknown[] | number,
	options?: { byAppearance?: boolean },
): { richText: readonly RichTextPart[]; keep: number[] } | null {
	const count = typeof audios === "number" ? audios : audios.length;
	if (!count) return null;
	const parts = flattenRichText(rich);
	const referenced = new Set<number>();
	function collect(list: readonly RichTextPart[]) {
		for (const atom of list) {
			if (typeof atom === "string") continue;
			if (atom.type === "paste") collect(flattenRichText(atom.content));
			else if (atom.type === "audio" && atom.n >= 1 && atom.n <= count) referenced.add(atom.n);
		}
	}
	collect(parts);
	const keep = [...referenced];
	if (!options?.byAppearance) keep.sort((a, b) => a - b);
	if (keep.length === count && keep.every((n, i) => n === i + 1)) return null;
	const indices = new Map(keep.map((n, i) => [n, i + 1]));
	return {
		richText: mapAudioAtoms(parts, atom => {
			const n = indices.get(atom.n);
			return n === undefined || n === atom.n ? atom : { ...atom, n };
		}),
		keep: keep.map(n => n - 1),
	};
}

export function compactImageAtoms(
	rich: RichText,
	images: readonly unknown[] | number,
	options?: { byAppearance?: boolean },
): { richText: readonly RichTextPart[]; keep: number[] } | null {
	const count = typeof images === "number" ? images : images.length;
	if (!count) return null;
	const parts = flattenRichText(rich);
	const referenced = new Set<number>();
	function collect(list: readonly RichTextPart[]) {
		for (const atom of list) {
			if (typeof atom === "string") continue;
			if (atom.type === "paste") collect(flattenRichText(atom.content));
			else if ((atom.type === "image" || atom.type === "video") && atom.n >= 1 && atom.n <= count)
				referenced.add(atom.n);
		}
	}
	collect(parts);
	const keep = [...referenced];
	if (!options?.byAppearance) keep.sort((a, b) => a - b);
	if (keep.length === count && keep.every((n, i) => n === i + 1)) return null;
	const indices = new Map(keep.map((n, i) => [n, i + 1]));
	return {
		richText: mapImageAtoms(parts, atom => {
			const n = indices.get(atom.n);
			return n === undefined || n === atom.n ? atom : { ...atom, n };
		}),
		keep: keep.map(n => n - 1),
	};
}

export function obfuscateRichText(rich: RichText, obfuscator?: SecretObfuscator): readonly RichTextPart[] {
	const active = obfuscator?.obfuscates() ? obfuscator : undefined;
	const projection = (text: string) => richTextFromProviderText(active?.obfuscate(text) ?? text, obfuscator);
	const safe = (text: string | undefined) => text === undefined || projection(text) === text;
	const visit = (value: RichText): readonly RichTextPart[] => {
		const out: RichTextPart[] = [];
		function append(text: string, md = false): void {
			const masked = projection(text);
			if (typeof masked === "string") {
				if (masked) out.push(md ? { type: "md", data: masked } : masked);
				return;
			}
			const nodes = flattenRichText(masked);
			for (const node of nodes) {
				if (typeof node !== "string") out.push(node);
				else if (node) out.push(md ? { type: "md", data: node } : node);
			}
		}
		for (const part of flattenRichText(value)) {
			if (typeof part === "string") {
				append(part);
				continue;
			}
			switch (part.type) {
				case "md":
					append(part.data, true);
					break;
				case "paste":
					out.push({ ...part, content: visit(part.content) });
					break;
				case "image":
				case "video": {
					const link = safe(part.link) ? part.link : undefined;
					const blob = safe(part.blob) ? part.blob : undefined;
					out.push(link === part.link && blob === part.blob ? part : { ...part, link, blob });
					break;
				}
				case "audio": {
					const link = safe(part.link) ? part.link : undefined;
					out.push(link === part.link ? part : { ...part, link });
					break;
				}
				case "model": {
					if (!safe(part.selector)) {
						append(`^${part.selector}`);
						break;
					}
					const name = safe(part.name) ? part.name : "Model";
					const agent = safe(part.agent) ? part.agent : undefined;
					out.push(name === part.name && agent === part.agent ? part : { ...part, name, agent });
					break;
				}
				case "skill":
					if (!safe(part.name)) append(`/skill:${part.name}`);
					else out.push(safe(part.path) ? part : { ...part, path: undefined });
					break;
				case "mention": {
					if (!safe(part.url)) {
						append(part.url);
						break;
					}
					const label = safe(part.label) ? part.label : "Mention";
					const fallbackLabel = safe(part.fallbackLabel) ? part.fallbackLabel : undefined;
					const agent = safe(part.agent) ? part.agent : undefined;
					out.push(
						label === part.label && fallbackLabel === part.fallbackLabel && agent === part.agent
							? part
							: { ...part, label, fallbackLabel, agent },
					);
					break;
				}
				case "secret":
					out.push(safe(part.id) ? part : { type: "secret", id: "", n: part.n, ephemeral: part.ephemeral });
					break;
			}
		}
		return out;
	};
	return visit(rich);
}

export function collectSecretIdsFromRichText(rich: RichText): Set<string> {
	const ids = new Set<string>();
	function collect(value: RichText) {
		for (const part of flattenRichText(value)) {
			if (typeof part === "string") continue;
			if (part.type === "paste") collect(part.content);
			else if (part.type === "secret" && part.id && !part.ephemeral) ids.add(part.id);
		}
	}
	collect(rich);
	return ids;
}
