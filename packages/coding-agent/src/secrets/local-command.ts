/**
 * Hidden values in a `!` / `$` draft. The command runs on this machine, so it
 * gets the real values; everything that keeps or forwards the command (prompt
 * history, transcript, session, model) gets them masked.
 */
import { flattenRichText, type RichText, type RichTextPart } from "@oh-my-pi/pi-wire";
import { richTextToLlmText } from "../atoms/format";
import { SECRET_MENTION_RE } from "../atoms/parse";
import type { SecretObfuscator } from "./obfuscator";
import { isMintedPlaceholderShape, PLACEHOLDER_RE } from "./placeholder";

type SecretAtom = Extract<RichTextPart, { type: "secret" }>;

/** How one run with hidden values is kept from showing them. */
export interface HiddenExecution {
	/** Kept in place of the code that ran. */
	recorded: string;
	mask(text: string): string;
	/** `onChunk` fed only with masked output; a value split across chunks is held until whole. */
	maskStream(onChunk: (chunk: string) => void): (chunk: string) => void;
}

export type LocalDraft =
	/** Nothing hidden: the draft runs as submitted. */
	| { kind: "plain" }
	/** `text` is what runs; `hide` covers one run of `code` taken from it. */
	| { kind: "hidden"; text: string; mask(text: string): string; hide(code: string): HiddenExecution }
	| { kind: "refused"; reason: string };

/** The session capabilities a draft's secret references resolve against. */
export interface LocalDraftSession {
	readonly obfuscator: SecretObfuscator | undefined;
	activateNamedSecret(id: string): Promise<unknown>;
}

function mapDraft(
	rich: RichText,
	text: (value: string) => string,
	secret: (atom: SecretAtom) => string,
): RichTextPart[] {
	return flattenRichText(rich).map(part => {
		if (typeof part === "string") return text(part);
		switch (part.type) {
			case "md":
				return text(part.data);
			case "secret":
				return secret(part);
			case "paste":
				return { ...part, content: mapDraft(part.content, text, secret) };
			default:
				return part;
		}
	});
}

/** The draft with every secret chip standing as one word, to tell whether it is a command. */
export function commandSkeleton(rich: RichText): string {
	return richTextToLlmText(
		mapDraft(
			rich,
			value => value,
			() => "x",
		),
	).trim();
}

export function hasSecretChips(rich: RichText): boolean {
	let found = false;
	mapDraft(
		rich,
		value => value,
		() => {
			found = true;
			return "";
		},
	);
	return found;
}

/** Put the real value of every chip, `@s:<id>` and placeholder back into a command draft. */
export async function resolveLocalDraft(rich: RichText, session: LocalDraftSession): Promise<LocalDraft> {
	// Saved secrets this session has not used yet are loaded first: that can replace the obfuscator.
	const ids = new Set<string>();
	mapDraft(
		rich,
		value => {
			for (const match of value.matchAll(SECRET_MENTION_RE)) ids.add(match[2]!);
			return value;
		},
		atom => {
			if (atom.id && !atom.ephemeral) ids.add(atom.id);
			return "";
		},
	);
	for (const id of ids) {
		if (session.obfuscator?.hasNamedSecret(id)) continue;
		try {
			await session.activateNamedSecret(id);
		} catch {
			// An unreadable vault leaves the reference unresolved, which refuses the run below.
		}
	}

	const obfuscator = session.obfuscator;
	const values = new Map(obfuscator?.getNamedSecrets().map(entry => [entry.id, entry.value]));
	const restored: string[] = [];
	let unresolved = false;

	const restorePlaceholders = (value: string): string => {
		if (!value.includes("$$")) return value;
		const scan = new RegExp(PLACEHOLDER_RE.source, "g");
		for (let match = scan.exec(value); match; match = scan.exec(value)) {
			const secret = obfuscator?.deobfuscate(match[0]) ?? match[0];
			if (secret !== match[0]) restored.push(secret);
			else if (isMintedPlaceholderShape(match[0])) unresolved = true;
			// Its closing `$$` can open the next token.
			else scan.lastIndex -= 2;
		}
		return obfuscator?.deobfuscate(value) ?? value;
	};

	const parts = mapDraft(
		rich,
		value => {
			// `split` on the mention pattern yields: text, lead, id, text, …
			const pieces = value.split(SECRET_MENTION_RE);
			let out = restorePlaceholders(pieces[0]!);
			for (let i = 1; i < pieces.length; i += 3) {
				const id = pieces[i + 1]!;
				const secret = values.get(id);
				if (secret !== undefined) restored.push(secret);
				out += `${pieces[i]}${secret ?? `@s:${id}`}${restorePlaceholders(pieces[i + 2]!)}`;
			}
			return out;
		},
		atom => {
			if (!atom.id) {
				const token = `$$${atom.ref}$$`;
				const secret = obfuscator?.deobfuscate(token) ?? token;
				if (secret === token) unresolved = true;
				else restored.push(secret);
				return secret;
			}
			const secret = values.get(atom.id);
			if (secret === undefined) unresolved = true;
			else restored.push(secret);
			return secret ?? "";
		},
	);

	if (unresolved) {
		return { kind: "refused", reason: "Nothing ran: a hidden value in this command is not available here." };
	}
	const text = richTextToLlmText(parts).trim();
	if (!obfuscator) return { kind: "plain" };
	// Forced, so values stay masked with obfuscation switched off too.
	const mask = (value: string) => obfuscator.withOutputRedaction(() => obfuscator.obfuscate(value));
	if (restored.length === 0 && mask(text) === text) return { kind: "plain" };
	if (restored.some(value => mask(value) === value)) {
		return { kind: "refused", reason: "Nothing ran: a hidden value in this command cannot be masked." };
	}
	return {
		kind: "hidden",
		text,
		mask,
		hide: code => ({
			recorded: mask(code),
			mask,
			maskStream: onChunk => {
				let pending = "";
				return chunk => {
					pending += chunk;
					const end = obfuscator.withOutputRedaction(() => obfuscator.streamPrefixEnd(pending));
					if (end === 0) return;
					onChunk(mask(pending.slice(0, end)));
					pending = pending.slice(end);
				};
			},
		}),
	};
}
