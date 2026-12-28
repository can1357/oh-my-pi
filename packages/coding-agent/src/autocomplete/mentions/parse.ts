/**
 * Lexical parser for unified mention triggers (`@`, `^`, `#<N>` / `pr #N` / `issue #N`).
 *
 * Pure and zero-I/O: inspects only the text before the caret plus optional
 * synchronous predicates (`isKnownDir`, `isKnownProvider`) to disambiguate
 * `head/tail` queries between provider-scoped models and directory-scoped files.
 */
import { parseModelMentionModifier } from "../../session/model-mention-syntax";
import { getGithubRefContext } from "../github-ref";
import { extractAtFilePrefix, isExplicitFilePath, MODEL_MENTION_CONTEXT_RE } from "../tokens";
import type { MentionCategoryId, MentionModelSuffix, MentionQuery, MentionSubKind } from "./types";

/** What an `@<namespace>:` token locks a mention to. */
export interface MentionNamespaceRule {
	readonly category: MentionCategoryId;
}

/** Explicit category prefixes in palette order. */
export const MENTION_NAMESPACES = {
	m: { category: "models" },
	chat: { category: "chat" },
	git: { category: "vcs" },
	int: { category: "integrations" },
	ssh: { category: "ssh" },
	s: { category: "secrets" },
} as const satisfies Readonly<Record<string, MentionNamespaceRule>>;

export type MentionNamespace = keyof typeof MENTION_NAMESPACES;

function isMentionNamespace(key: string): key is MentionNamespace {
	return Object.hasOwn(MENTION_NAMESPACES, key);
}

/** The `<namespace>:` token the text after an `@` opens with (`m:opus` → `m`), and what follows it. */
export function splitMentionNamespace(body: string): { readonly namespace?: MentionNamespace; readonly rest: string } {
	const colon = body.indexOf(":");
	if (colon > 0) {
		const key = body.slice(0, colon).toLowerCase();
		if (isMentionNamespace(key)) return { namespace: key, rest: body.slice(colon + 1) };
	}
	return { rest: body };
}

/**
 * Where what is typed for a mention sits in its `prefix` (the draft from the mention's start to
 * the caret): `from`, the offset right after the trigger character, and `typed`, the text from
 * there with any `@<namespace>:` token stripped (`@m:opus` → 1 and `opus`, `pr #12` → 4 and `12`).
 */
export function mentionTypedPart(
	trigger: MentionQuery["trigger"],
	prefix: string,
): { readonly from: number; readonly typed: string } {
	const from = prefix.indexOf(trigger) + 1;
	const body = prefix.slice(from);
	return { from, typed: trigger === "@" ? splitMentionNamespace(body).rest : body };
}

function vcsSubKind(key: string): MentionSubKind | undefined {
	switch (key) {
		case "branch":
		case "commit":
		case "tag":
		case "diff":
		case "pr":
		case "issue":
		case "github":
			return key;
	}
}

/**
 * The `@git:` sub-kind and the query after it: `@git:pr:opus` narrows to pull requests, `@git:#12`
 * names a GitHub number, and `@git:main` stays a plain ref query.
 */
function splitVcsSubKind(rest: string): { subKind?: MentionSubKind; rest: string } {
	if (rest.startsWith("#")) return { subKind: "github", rest: rest.slice(1) };
	const colon = rest.indexOf(":");
	if (colon > 0) {
		const subKind = vcsSubKind(rest.slice(0, colon).toLowerCase());
		if (subKind) return { subKind, rest: rest.slice(colon + 1) };
	}
	return { rest };
}

/** Optional synchronous hints for disambiguating `head/tail` slash tokens. */
export interface MentionParseOptions {
	readonly isKnownProvider?: (head: string) => boolean;
	readonly isKnownDir?: (head: string) => boolean;
}

const SECRET_MENTION_PREFIX_RE = /(?:^|[\s"'`(<=])(@s:[^\s"'`()<>@=]*)$/i;
const FILE_LINE_SUFFIX_RE = /^(.+)(:\d+(?:-\d*)?)$/;
const MODIFIER_FRAGMENT_RE = /^[a-z]*$/i;
const HEX_SHA_LOCK_RE = /^[0-9a-f]{7,40}$/i;

/**
 * Split a model mention body at its trailing `:<effort>`/`:<speed>` fragment and at most one
 * complete modifier before it: `opus:high:f` → base `opus`, fixed `high`, typed `f`.
 */
export function splitModelSuffix(body: string): { base: string; suffix?: MentionModelSuffix } {
	const colon = body.lastIndexOf(":");
	if (colon <= 0) return { base: body };
	const typed = body.slice(colon + 1);
	if (!MODIFIER_FRAGMENT_RE.test(typed)) return { base: body };
	let base = body.slice(0, colon);
	const previous = base.lastIndexOf(":");
	const fixed = previous > 0 ? parseModelMentionModifier(base.slice(previous + 1).toLowerCase()) : undefined;
	if (fixed) base = base.slice(0, previous);
	return { base, suffix: { typed: typed.toLowerCase(), literal: body, ...(fixed ? { fixed } : {}) } };
}

/** Detect an explicit `@s:` token even when no Secrets source is registered. */
export function extractSecretMentionPrefix(text: string): string | undefined {
	const prefix = extractAtFilePrefix(text);
	if (prefix) return /^@s:/i.test(prefix) ? prefix : undefined;
	return SECRET_MENTION_PREFIX_RE.exec(text)?.[1];
}

/**
 * Parse a unified mention token ending at the caret, or `null` when the cursor
 * is not on a `@`, `^`, or `#<N>` mention token.
 */
export function parseMentionQuery(textBeforeCursor: string, options?: MentionParseOptions): MentionQuery | null {
	if (!textBeforeCursor) return null;

	// 1. `^model[:effort][:speed]` shortcut → unified engine locked to Models.
	const modelMatch = MODEL_MENTION_CONTEXT_RE.exec(textBeforeCursor);
	if (modelMatch) {
		const prefix = modelMatch[1]!;
		const rawBody = prefix.slice(1);
		const { base, suffix } = splitModelSuffix(rawBody);
		return {
			trigger: "^",
			prefix,
			rawBody,
			query: base,
			syntaxLock: "models",
			...(suffix ? { modelSuffix: suffix } : {}),
		};
	}

	// 2. `#<N>` / `pr #<N>` / `issue #<N>` shortcut → the GitHub half of Git.
	const ghRef = getGithubRefContext(textBeforeCursor);
	if (ghRef) {
		return {
			trigger: "#",
			prefix: ghRef.prefix,
			rawBody: ghRef.number,
			query: ghRef.number,
			syntaxLock: "vcs",
			subKind: ghRef.qualifier ?? "github",
		};
	}

	// 3. `@...` unified trigger (quoted or unquoted).
	const atPrefix = extractAtFilePrefix(textBeforeCursor) ?? SECRET_MENTION_PREFIX_RE.exec(textBeforeCursor)?.[1];
	if (!atPrefix) return null;

	const quoted = atPrefix.startsWith('@"');
	const rawBody = quoted ? atPrefix.slice(2) : atPrefix.slice(1);
	if (quoted) {
		return {
			trigger: "@",
			prefix: atPrefix,
			rawBody,
			query: rawBody,
			syntaxLock: "files",
			quoted: true,
		};
	}

	// `@#` or `@#123` → hard-lock the GitHub half of Git.
	if (rawBody.startsWith("#")) {
		return {
			trigger: "@",
			prefix: atPrefix,
			rawBody,
			query: rawBody.slice(1),
			syntaxLock: "vcs",
			subKind: "github",
		};
	}

	// Explicit category tokens take precedence over provider and path inference.
	const scoped = splitMentionNamespace(rawBody);
	if (scoped.namespace) {
		const rule: MentionNamespaceRule = MENTION_NAMESPACES[scoped.namespace];
		let subKind: MentionSubKind | undefined;
		let rest = scoped.rest;
		if (rule.category === "vcs") {
			const split = splitVcsSubKind(rest);
			subKind = split.subKind;
			rest = split.rest;
		}
		const modelSplit = rule.category === "models" ? splitModelSuffix(rest) : undefined;
		return {
			trigger: "@",
			prefix: atPrefix,
			rawBody,
			query: modelSplit?.base ?? rest,
			syntaxLock: rule.category,
			...(subKind ? { subKind } : {}),
			...(modelSplit?.suffix ? { modelSuffix: modelSplit.suffix } : {}),
		};
	}

	// Explicit filesystem path syntax (`@./`, `@../`, `@~/`, `@/`, `@C:\`).
	if (isExplicitFilePath(rawBody)) {
		const lineMatch = FILE_LINE_SUFFIX_RE.exec(rawBody);
		return {
			trigger: "@",
			prefix: atPrefix,
			rawBody,
			query: lineMatch ? lineMatch[1]! : rawBody,
			syntaxLock: "files",
			...(lineMatch ? { fileLineSuffix: lineMatch[2]! } : {}),
		};
	}

	// File path with trailing `:line` / `:start-end` (e.g. `@composer.tsx:42-80`).
	const lineMatch = FILE_LINE_SUFFIX_RE.exec(rawBody);
	if (lineMatch && (lineMatch[1]!.includes(".") || lineMatch[1]!.includes("/"))) {
		return {
			trigger: "@",
			prefix: atPrefix,
			rawBody,
			query: lineMatch[1]!,
			syntaxLock: "files",
			fileLineSuffix: lineMatch[2]!,
		};
	}

	// `head/tail` disambiguation between provider-scoped models (`anthropic/opus`) and directories (`src/ui`).
	let syntaxLock: MentionCategoryId | undefined;
	const firstSlash = rawBody.indexOf("/");
	if (firstSlash > 0) {
		const head = rawBody.slice(0, firstSlash);
		const isProvider = options?.isKnownProvider?.(head) ?? false;
		const isDir = options?.isKnownDir?.(head) ?? false;
		if (isProvider && !isDir) syntaxLock = "models";
		else if (isDir && !isProvider) syntaxLock = "files";
	} else if (HEX_SHA_LOCK_RE.test(rawBody)) {
		syntaxLock = "vcs";
	}

	// Optional `:effort`/`:speed` suffix on an unlocked or model-locked query (`@opus:high:fast`).
	const modelSplit = syntaxLock === undefined || syntaxLock === "models" ? splitModelSuffix(rawBody) : undefined;

	return {
		trigger: "@",
		prefix: atPrefix,
		rawBody,
		query: modelSplit?.base ?? rawBody,
		...(syntaxLock ? { syntaxLock } : {}),
		...(modelSplit?.suffix ? { modelSuffix: modelSplit.suffix } : {}),
	};
}
