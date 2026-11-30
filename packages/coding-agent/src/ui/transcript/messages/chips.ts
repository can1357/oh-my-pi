/**
 * Composer tokens in a sent prompt: what the composer showed as chips stays a
 * chip in the transcript.
 *
 * - `[Image #N, WxH]` / `[Video #N]` markers collapse to `📷 #N` / `🎬 #N`
 *   (linked to the attachment's file when one is known).
 * - `<model agent="m1" name="x"/>` mention tags show as `⬢ x`.
 * - Mention URLs (`agent://`, `session://`, `git://`, `pr://`, `issue://`,
 *   `mcp://`, `ssh://`) show as the chip the composer drew, in its kind's color.
 * - Skill chips (`✦ name`) are kept and linked to their SKILL.md.
 *
 * The glyphs are the active symbol preset's (`chip.*`, `icon.model`,
 * `icon.extensionSkill`), as the composer drew the chip; reading them
 * subscribes a reactive caller to preset switches.
 *
 * Natively each token is an `md` mark styled as the composer decorates it;
 * the terminal colors attachment chips with their composer identity color.
 */
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import type { TspSpan, TspTrayStatus } from "@oh-my-pi/pi-wire";
import { type ChipKind, chipColor, chipLabel } from "../../composer/attachments";
import { type MentionChipHost, mentionUrlChips } from "../../composer/mention-chips";

const VISION_MARKER = /\[(Image|Video) #([1-9]\d*)(?:,[^\]\n]*)?\](?: attachment:\/\/\2)?/g;
const MODEL_MENTION = /<model agent="m\d+" name="([^"]*)"\/>/g;
/** A skill name after its chip glyph (`ns/name`, dotted segments). */
const SKILL_NAME = String.raw` ((?:[\w-]+\/)?[\w-]+(?:\.[\w-]+)*)(?![\w-])`;

/** The chip of skill `name`: the symbol preset's skill glyph and the name, as the composer shows an invocation. */
export function skillChipLabel(name: string): string {
	return `${currentTheme().symbols.symbol("icon.extensionSkill")} ${name}`;
}

/** Skill chips drawn with `glyph`; a word glyph (the ASCII preset's `SK`) does not continue a word before it. */
function skillChips(glyph: string): RegExp {
	const lead = /^[a-z]+$/i.test(glyph) ? `(?<![A-Za-z])${glyph}` : RegExp.escape(glyph);
	return new RegExp(`${lead}${SKILL_NAME}`, "gu");
}

/** One chip in the display text. */
export interface Chip {
	readonly label: string;
	readonly kind: ChipKind | "skill" | "mention";
	/** Attachment number (`#N`) of image and video chips. */
	readonly n?: number;
	/** File the chip opens (an attachment's materialized file, a skill's SKILL.md). */
	readonly path?: string;
	/** Mark style of a mention chip drawn in a non-model kind's color. */
	readonly style?: string;
	/** A local agent's id (an `agent://<id>` mention): the chip is a fleet mark. */
	readonly agent?: string;
}

/** The local agent an `agent://<id>` mention names (not a mesh peer's `agent://<pid>[/<id>]`). */
function mentionedAgent(url: string): string | undefined {
	const id = url.startsWith("agent://") ? url.slice("agent://".length) : "";
	return id && !id.includes("/") && !/^\d+$/.test(id) ? id : undefined;
}

/** A prompt as the transcript shows it. */
export interface ChipText {
	readonly text: string;
	readonly chips: readonly Chip[];
}

/** Collapse markers, mention URLs and mention tags of `text`, and list its chips. */
export function chipText(
	text: string,
	options: {
		readonly imageLinks?: readonly (string | undefined)[];
		readonly skillPath?: (name: string) => string | undefined;
		/** Resolvers for the mention chips (`agent://`, `session://`, `ssh://` labels). */
		readonly mentionHost?: MentionChipHost;
	} = {},
): ChipText {
	const chips = new Map<string, Chip>();
	const symbols = currentTheme().symbols;
	// Mention URLs first, on the raw text: their spans anchor the replacements below.
	const mentions = mentionUrlChips(text, options.mentionHost);
	let out = text;
	for (const mention of [...mentions].reverse()) {
		if (!chips.has(mention.label)) {
			const agent = mentionedAgent(mention.url);
			chips.set(mention.label, {
				label: mention.label,
				kind: "mention",
				style: mention.style,
				...(agent ? { agent } : {}),
			});
		}
		out = out.slice(0, mention.from) + mention.label + out.slice(mention.to);
	}
	out = out.replace(VISION_MARKER, (_match, kind: string, idx: string) => {
		const n = Number(idx);
		const chipKind: ChipKind = kind === "Video" ? "video" : "image";
		const label = chipLabel(chipKind, n, key => symbols.symbol(key));
		if (!chips.has(label))
			chips.set(label, {
				label,
				kind: chipKind,
				n,
				path: options.imageLinks?.[n - 1],
			});
		return label;
	});
	out = out.replace(MODEL_MENTION, (_match, name: string) => {
		const label = `${symbols.symbol("mention.model")} ${name}`;
		if (!chips.has(label)) chips.set(label, { label, kind: "mention" });
		return label;
	});
	const skillGlyph = symbols.symbol("icon.extensionSkill");
	// A theme without a skill glyph marks no chip apart from prose.
	for (const match of skillGlyph ? out.matchAll(skillChips(skillGlyph)) : []) {
		const label = match[0];
		if (!chips.has(label))
			chips.set(label, {
				label,
				kind: "skill",
				path: options.skillPath?.(match[1]!),
			});
	}
	return { text: out, chips: [...chips.values()] };
}

function fileHref(path: string): string | undefined {
	try {
		return Bun.pathToFileURL(path).href;
	} catch {
		return undefined;
	}
}

/** The native style of a chip: attachments accent, skills and mentions their pill colors. */
function chipStyle(chip: Chip): string {
	if (chip.kind === "skill") return "customMessageLabel strong";
	if (chip.kind === "mention") return chip.style ?? "statusLineModel strong";
	return "accent strong";
}

/**
 * The `md` marks of `chips` (attachment chips link to their file). An agent chip is a fleet mark:
 * `agent://<id>` with the state `status` knows (Tern draws its glyph; a click opens its thread).
 */
export function chipMarks(chips: readonly Chip[], status?: (id: string) => TspTrayStatus | undefined): TspSpan[] {
	return chips.map(chip => {
		if (chip.agent) {
			const state = status?.(chip.agent);
			const mark: TspSpan = { t: chip.label, s: chipStyle(chip), href: `agent://${chip.agent}` };
			return state ? { ...mark, status: state } : mark;
		}
		const href = chip.kind !== "skill" && chip.kind !== "mention" && chip.path ? fileHref(chip.path) : undefined;
		return href ? { t: chip.label, s: chipStyle(chip), href } : { t: chip.label, s: chipStyle(chip) };
	});
}

/** A chip as the terminal draws it: its label and color (a theme token or a hex attachment color). */
export interface TermChip {
	readonly t: string;
	/** `#rrggbb` for attachment chips, else TSP span tokens. */
	readonly color: string;
	/** Drawn as a soft pill (on the custom-message tint). */
	readonly pill?: boolean;
	/** The file the chip links to (a skill's SKILL.md at its first line, an attachment's file). */
	readonly link?: { readonly path: string; readonly line?: number };
}

/** Terminal chip looks. */
export function termChips(chips: readonly Chip[]): TermChip[] {
	return chips.map(chip => {
		if (chip.kind === "mention") return { t: chip.label, color: chipStyle(chip), pill: true };
		const link = chip.path
			? { link: chip.kind === "skill" ? { path: chip.path, line: 1 } : { path: chip.path } }
			: {};
		return chip.kind === "skill"
			? { t: chip.label, color: chipStyle(chip), pill: true, ...link }
			: { t: chip.label, color: chipColor(chip.kind, chip.n ?? 1), ...link };
	});
}
