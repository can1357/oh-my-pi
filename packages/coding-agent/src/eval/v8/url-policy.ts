import { extractUriScheme, InternalUrlRouter } from "../../internal-urls";
import type { SchemeWriteScope } from "../../internal-urls/url-scheme";
import type { ToolSession } from "../../tools";
import { normalizeApprovalDecision } from "../../tools/approval";
import { cfgToolsApproval } from "../../tools/settings";

/**
 * Explicit allowlist of sandbox-local and static documentation schemes safe for
 * direct reads in the V8 sandbox (`local://`, `help://`, `omp://`). All other
 * schemes (`agent://`, `rule://`, `skill://`, `history://`, `attachment://`,
 * `git://`, `cfg://`, `ssh://`, etc.) delegate through `tool.read` so session
 * tool enablement, approval policies, cached grants, and `tool_call` hooks apply.
 */
const DIRECT_READ_ALLOWED_SCHEMES: ReadonlySet<string> = new Set(["local", "help", "omp"]);

const DIRECT_WRITE_SCOPES: ReadonlySet<SchemeWriteScope> = new Set(["sandbox", "reply"]);
export type DirectReadPolicy = { allowed: true; normalized: string } | { allowed: false };

export type DirectWritePolicy =
	| {
			allowed: true;
			normalized: string;
			peeled: string;
			scope: SchemeWriteScope;
			via: "file" | "handler";
			maxBytes?: number;
	  }
	| { allowed: false; denyReason?: string };

function mustDelegateToTool(session: ToolSession, toolName: "read" | "write"): boolean {
	const approvalMap = cfgToolsApproval.get(session.settings) as Record<string, unknown> | undefined;
	const rawPolicy = approvalMap?.[toolName];
	const policy = typeof rawPolicy === "string" ? rawPolicy.trim().toLowerCase() : undefined;
	if (policy === "deny" || policy === "prompt") return true;
	return Boolean(session.getExtensionRunner?.()?.hasHandlers("tool_call") && session.getToolByName?.(toolName));
}

/** Pure scheme/tier check for safe internal URLs in V8, independent of tool-delegation hooks. */
export function isAllowedV8InternalReadUrl(rawPath: string): DirectReadPolicy {
	const router = InternalUrlRouter.instance();
	const normalized = router.normalize(rawPath);
	if (!router.canHandle(normalized)) return { allowed: false };
	const scheme = extractUriScheme(normalized);
	if (!scheme || !DIRECT_READ_ALLOWED_SCHEMES.has(scheme)) return { allowed: false };
	const spec = router.spec(scheme);
	if (!spec || spec.backing === "remote") return { allowed: false };
	if (router.readTier(normalized) !== "read") return { allowed: false };
	return { allowed: true, normalized };
}

export function isDirectReadableV8Url(rawPath: string, session?: ToolSession): DirectReadPolicy {
	const allowed = isAllowedV8InternalReadUrl(rawPath);
	if (!allowed.allowed) return allowed;
	if (session && mustDelegateToTool(session, "read")) return { allowed: false };
	return allowed;
}

export function isDirectWritableV8Url(
	rawPath: string,
	content: string | undefined,
	session: ToolSession,
): DirectWritePolicy {
	const router = InternalUrlRouter.instance();
	const normalized = router.normalize(rawPath);
	const target = router.writeTarget(normalized);
	if (!target) return { allowed: false };
	const { url, spec } = target;
	if (!spec.write || (spec.write.via === "file" && spec.immutable)) return { allowed: false };
	if (!DIRECT_WRITE_SCOPES.has(spec.write.scope)) return { allowed: false };
	const peeled = router.peelWriteSelector(normalized, "write");
	if (spec.write.scope !== "reply" && mustDelegateToTool(session, "write")) {
		return { allowed: false };
	}
	const decision = normalizeApprovalDecision(spec.write.tier(url, content, session));
	if (decision.policy === "deny") {
		return { allowed: false, denyReason: decision.reason ?? `Cannot write ${normalized}` };
	}
	if (decision.policy === "prompt" || decision.tier !== "read") {
		return { allowed: false };
	}
	return {
		allowed: true,
		normalized,
		peeled,
		scope: spec.write.scope,
		via: spec.write.via,
		maxBytes: spec.write.maxBytes,
	};
}
