import * as path from "node:path";
import type { RichTextAtom, RichTextPart } from "@oh-my-pi/pi-wire";
import { mentionedPrelude } from "../eval/mentionable-preludes";
import { allowsSkillTokens, isLocalExecutionDraft, SKILL_TOKEN_RE } from "../extensibility/skill-tokens";
import { MODEL_MENTION_RE, resolveModelMentionToken, trimTokenPunctuation } from "../session/model-mention-syntax";
import { parseSessionFileName } from "../session/session-header-id";
import { splitCardTitle } from "../utils/title-card";

type SecretAtom = Extract<RichTextAtom, { type: "secret" }>;
type ModelAtom = Extract<RichTextAtom, { type: "model" }>;
type MentionAtom = Extract<RichTextAtom, { type: "mention" }>;

export const SECRET_MENTION_RE = /(^|[\s"'`(<=])@s:([a-z0-9][a-z0-9._-]{0,63})(?![a-z0-9._-])/g;
const MENTION_URL_RE = /(^|[\s"'`(<=])((?:agent|session|git|pr|issue|mcp|ssh|help):\/\/[^\s"'`()<>\p{Cc}]+)/gu;
/** Tern's "Copy link to chat", bare or as a Markdown link (its title may hold escapes and bracket pairs). */
const TERN_CHAT_LINK_RE =
	/(^|[\s"'`(<=])(?:\[((?:\\.|[^[\]\\\n]|\[(?:\\.|[^[\]\\\n])*\])*)\]\((tern:\/\/omp\?[^\s"'`()<>\p{Cc}]+)\)|(tern:\/\/omp\?[^\s"'`()<>\p{Cc}]+))/gu;
const SKILL_TOKEN_SCAN = new RegExp(SKILL_TOKEN_RE);
const SECRET_MENTION_SCAN = new RegExp(SECRET_MENTION_RE);

/** Live names behind mention URLs; a chip without one shows the bare id or pid. */
export interface MentionChipHost {
	/** Display name of local agent `id` (`agent://<id>`). */
	readonly localAgentLabel?: (id: string) => string | undefined;
	/** Session title of the live omp instance `pid` (`agent://<pid>[/<id>]`). */
	readonly peerTitle?: (pid: number) => string | undefined;
	/** Title of past session `id` (`session://<id>`). */
	readonly sessionTitle?: (id: string) => string | undefined;
}

export interface ParseTypedRichTextOptions {
	readonly resolveSecret?: (id: string) => SecretAtom | boolean | undefined;
	readonly resolveModel?: (selector: string) => Omit<ModelAtom, "type"> | undefined;
	readonly resolveSkill?: (name: string) => string | undefined;
	readonly mentionHost?: MentionChipHost;
	/** If provided, resolve URLs against the host rather than the built-in mention grammar. */
	readonly resolveMention?: (url: string) => MentionAtom | undefined;
}

export interface RichTextAtomRange {
	readonly from: number;
	readonly to: number;
	readonly matchEnd: number;
	/** When the token is a reference with nothing behind it: always, or only once pasted (typing may go on). */
	readonly closed?: "always" | "pasted";
	readonly atom: RichTextAtom;
}

/** A session title as a chip label: a card title keeps its icon, the text after it is cut to 32 characters. */
function titleChipLabel(title: string): string {
	const card = splitCardTitle(title);
	const label = card ? `${card.code}: ${card.title}` : title;
	const short = label.length > 32 ? `${label.slice(0, 31)}…` : label;
	return card ? `${card.icon} ${short}` : short;
}

function mentionAtom(url: string, host: MentionChipHost): MentionAtom | undefined {
	const sep = url.indexOf("://");
	const scheme = url.slice(0, sep);
	const rest = url.slice(sep + 3);
	if (!rest) return undefined;
	const make = (category: string, label: string, fallbackLabel?: string, agent?: string): MentionAtom => ({
		type: "mention",
		url,
		category,
		label,
		...(fallbackLabel ? { fallbackLabel } : {}),
		...(agent ? { agent } : {}),
	});
	switch (scheme) {
		case "agent": {
			if (rest === "all") return undefined;
			const [head, id, extra] = rest.split("/");
			if (!head || extra !== undefined) return undefined;
			if (!/^\d+$/.test(head))
				return id === undefined ? make("chat", host.localAgentLabel?.(head) || head, undefined, head) : undefined;
			const pid = Number(head);
			if (!Number.isSafeInteger(pid)) return undefined;
			const sub = id ? `/${id}` : "";
			const title = host.peerTitle?.(pid)?.replace(/\s+/g, " ").trim();
			if (!title) return make("chat", `pid ${pid}${sub}`);
			const label = titleChipLabel(title) + sub;
			return make("chat", label, `${label} #${pid}`);
		}
		case "session": {
			if (rest.includes("/")) return undefined;
			const title = host.sessionTitle?.(rest.split("?", 1)[0]!)?.replace(/\s+/g, " ").trim();
			if (!title) return make("chat", rest.slice(0, 8));
			const label = titleChipLabel(title);
			return make("chat", label, `${label} (${rest.slice(0, 6)})`);
		}
		case "git": {
			const slash = rest.indexOf("/");
			const ref = slash === -1 ? "" : rest.slice(slash + 1);
			const kind = slash === -1 ? rest : rest.slice(0, slash);
			if (kind === "diff")
				return make("vcs", !ref ? "uncommitted" : ref === "staged" || ref === "unstaged" ? ref : `vs ${ref}`);
			if (ref && (kind === "branch" || kind === "tag" || kind === "commit"))
				return make("vcs", kind === "commit" ? ref.slice(0, 7) : ref);
			return undefined;
		}
		case "pr":
		case "issue":
			return /^[1-9]\d*$/.test(rest) ? make("vcs", `#${rest}`) : undefined;
		case "mcp": {
			const tail = rest.replace(/\/+$/, "").split("/").at(-1) || rest;
			return make("integrations", tail, tail === rest ? undefined : rest);
		}
		case "help": {
			const prelude = mentionedPrelude(url);
			return prelude && make("integrations", prelude.label);
		}
		case "ssh": {
			const slash = rest.indexOf("/");
			let remote = slash === -1 ? rest : rest.slice(0, slash);
			try {
				const decoded = decodeURIComponent(remote);
				if (!/[\s\p{Cc}]/u.test(decoded)) remote = decoded;
			} catch {
				// Leave a malformed or non-printing escape literal.
			}
			const path = slash === -1 ? "" : rest.slice(slash + 1);
			return remote ? make("ssh", `${remote}${path ? `:${path}` : ""}`) : undefined;
		}
		default:
			return undefined;
	}
}

/** The `session://` URL of the chat a `tern://omp` link opens; undefined when its file name records no session id. */
export function ternChatSessionUrl(link: string): string | undefined {
	const file = new URL(link).searchParams.get("session");
	// The link may come from another OS: win32 splits on both separators.
	const id = file ? parseSessionFileName(path.win32.basename(file))?.id : undefined;
	return id && /^[\w-]+$/.test(id) ? `session://${id}` : undefined;
}

/**
 * A Tern chat mention as this machine sees it: `session://` for a session it has a title for, else the whole link,
 * since the chat may live on another machine. Clipboard mentions carry the choice of the machine they were copied on.
 */
export function rebindTernChatMention(atom: MentionAtom, host: MentionChipHost): MentionAtom {
	const link = atom.link ?? (atom.url.startsWith("tern:") ? atom.url : undefined);
	const url = link && ternChatSessionUrl(link);
	if (!url) return atom;
	if (host.sessionTitle?.(url.slice(10))) return { ...mentionAtom(url, host)!, link };
	const { link: _, ...rest } = atom;
	return { ...rest, url: link };
}

export function mentionAtomRanges(
	text: string,
	host: MentionChipHost = {},
	resolve?: ParseTypedRichTextOptions["resolveMention"],
): RichTextAtomRange[] {
	const ranges: RichTextAtomRange[] = [];
	if (!text.includes("://") || isLocalExecutionDraft(text)) return ranges;
	for (const match of text.matchAll(MENTION_URL_RE)) {
		const url = trimTokenPunctuation(match[2]!);
		const atom = resolve ? resolve(url) : mentionAtom(url, host);
		if (!atom) continue;
		const from = match.index + match[1]!.length;
		ranges.push({ from, to: from + url.length, matchEnd: match.index + match[0].length, atom });
	}
	if (!text.includes("tern://omp?")) return ranges;
	for (const match of text.matchAll(TERN_CHAT_LINK_RE)) {
		const link = match[3] ?? trimTokenPunctuation(match[4]!);
		const url = ternChatSessionUrl(link);
		if (!url) continue;
		const local = resolve ? resolve(url) : host.sessionTitle?.(url.slice(10)) && mentionAtom(url, host);
		// A chat this machine has no title for may live on another one: the agent keeps the whole link.
		const pasted = () => match[2]?.replace(/\\([\\[\]])/g, "$1");
		const atom = local ? { ...local, link } : { ...mentionAtom(url, { sessionTitle: pasted })!, url: link };
		const from = match.index + match[1]!.length;
		const matchEnd = match.index + match[0].length;
		const to = match[3] ? matchEnd : from + link.length;
		ranges.push({ from, to, matchEnd, closed: match[3] ? "always" : "pasted", atom });
	}
	return ranges;
}

export function typedRichTextRanges(text: string, options: ParseTypedRichTextOptions = {}): RichTextAtomRange[] {
	const ranges = mentionAtomRanges(text, options.mentionHost, options.resolveMention);
	const add = (match: RegExpExecArray, atom: RichTextAtom, suffix = "") => {
		const matchEnd = match.index + match[0].length;
		ranges.push({ from: match.index + match[1]!.length, to: matchEnd - suffix.length, matchEnd, atom });
	};
	if (options.resolveSecret && text.includes("@s:")) {
		for (const match of text.matchAll(SECRET_MENTION_SCAN)) {
			const id = match[2]!;
			const result = options.resolveSecret(id);
			if (result) add(match, result === true ? { type: "secret", id } : result);
		}
	}
	if (options.resolveSkill && text.includes("/skill:") && allowsSkillTokens(text)) {
		for (const match of text.matchAll(SKILL_TOKEN_SCAN)) {
			const name = match[2]!;
			const path = options.resolveSkill(name);
			if (path) add(match, { type: "skill", name, path });
		}
	}
	if (options.resolveModel && text.includes("^") && !isLocalExecutionDraft(text)) {
		for (const match of text.matchAll(MODEL_MENTION_RE)) {
			const model = resolveModelMentionToken(match[2]!, options.resolveModel);
			if (model) add(match, { type: "model", ...model.value }, model.suffix);
		}
	}
	// Prefer the earliest complete token, including when a URL contains another trigger.
	ranges.sort((a, b) => a.from - b.from || b.to - a.to);
	let count = 0;
	for (const range of ranges) if (count === 0 || range.from >= ranges[count - 1]!.to) ranges[count++] = range;
	ranges.length = count;
	return ranges;
}

export function richTextFromRanges(text: string, ranges: readonly RichTextAtomRange[]): readonly RichTextPart[] {
	const parts: RichTextPart[] = [];
	let at = 0;
	for (const { from, to, atom } of ranges) {
		if (from < at) continue;
		if (at < from) parts.push(text.slice(at, from));
		parts.push(atom);
		at = to;
	}
	if (at < text.length) parts.push(text.slice(at));
	return parts;
}

export function parseTypedRichText(text: string, options?: ParseTypedRichTextOptions): readonly RichTextPart[] {
	return richTextFromRanges(text, typedRichTextRanges(text, options));
}
