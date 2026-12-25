/**
 * The scopes of the mention palette's scope bar: one per category a mention can be locked to.
 * Files is the bare `@` pinned to files (a path already says files); every other scope is its
 * `@<namespace>:` token in the draft.
 */
import { MENTION_NAMESPACES, type MentionNamespace, type MentionNamespaceRule } from "./parse";
import { MENTION_STYLES, type MentionCategoryStyle } from "./style";
import type { MentionCategoryId, MentionQuery, MentionScopeId } from "./types";

/** One scope: how the draft names it, what it searches and how it shows. */
export interface MentionScopeDef {
	readonly id: MentionScopeId;
	/** The `@<namespace>:` token that puts a mention in it; Files has none. */
	readonly namespace?: MentionNamespace;
	readonly category: MentionCategoryId;
	readonly label: string;
	/** Native icon name. */
	readonly icon: string;
	/** Theme symbol key (`mention.*`) of its glyph. */
	readonly symbol: string;
}

function defineScope(id: MentionScopeId, label: string, icon: string, namespace?: MentionNamespace): MentionScopeDef {
	const rule: MentionNamespaceRule = namespace ? MENTION_NAMESPACES[namespace] : { category: "files" };
	return {
		id,
		label,
		icon,
		category: rule.category,
		symbol: MENTION_STYLES[rule.category].symbol,
		...(namespace ? { namespace } : {}),
	};
}

/** Every scope, in the order Tab walks them. */
export const MENTION_SCOPES: readonly MentionScopeDef[] = [
	defineScope("files", "Files", "file"),
	defineScope("models", "Models", "cpu", "m"),
	defineScope("chat", "Chat", "message", "chat"),
	defineScope("git", "Git", "git-branch", "git"),
	defineScope("integrations", "Integrations", "link", "int"),
	defineScope("ssh", "SSH", "host", "ssh"),
	defineScope("secrets", "Secrets", "lock", "s"),
];

const BY_ID = new Map<string, MentionScopeDef>();
for (const def of MENTION_SCOPES) BY_ID.set(def.id, def);

/** Glyph and color of the scope `id`, the color its category's; `undefined` for an unknown id. */
export function mentionScopeStyle(id: string): MentionCategoryStyle | undefined {
	const def = BY_ID.get(id);
	return def && { symbol: def.symbol, color: MENTION_STYLES[def.category].color };
}

/** The scope `query` is explicitly in: the one its syntax (or the files lock) names. */
export function mentionScopeOf(query: MentionQuery): MentionScopeId | undefined {
	const category = query.syntaxLock;
	if (!category) return undefined;
	for (const def of MENTION_SCOPES) {
		if (def.category === category) return def.id;
	}
	return undefined;
}

/** The draft token of a mention in `scope` (none: unscoped) with `typed` after it. */
export function mentionScopeToken(scope: MentionScopeId | undefined, typed: string): string {
	const namespace = scope && BY_ID.get(scope)?.namespace;
	return namespace ? `@${namespace}:${typed}` : `@${typed}`;
}
