import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { isRecord, relativePathWithinNormalizedRoot, sanitizeText } from "@oh-my-pi/pi-utils";
import { parseArchivePathCandidates } from "@oh-my-pi/pi-utils/ar";
import type { Settings } from "../config/settings";
import type { FinalToolCallEvent, ToolApprovalRequestedEvent } from "../extensibility/extensions/types";
import { extractUriScheme } from "../internal-urls/parse";
import { InternalUrlRouter } from "../internal-urls/router";
import { formatApprovalPrompt, resolveApproval, resolveApprovalFromContext } from "../tools/approval";
import { approvalCacheKeyForPath } from "../tools/approval-cache";
import { approvalTreeSearchFolderKey } from "../tools/approval-targets";
import { recoverConflictUriPrefix } from "../tools/conflict-detect";
import { globSearchPath } from "../tools/details/glob";
import { isReadableUrlPath } from "../tools/details/read";
import type { FileTouchingTool } from "../tools/earlier-calls";
import { unwrapHashlineHeaderPath } from "../tools/hashline-header-path";
import { normalizePathLikeInput, resolveToCwd } from "../tools/path-utils";
import { approvalRootCandidates } from "../tools/search-approval-targets";
import { parseSqlitePathCandidates } from "../tools/sqlite-reader";
import { shortenPath, toPathList } from "../utils/render-utils";
import type { GuardAction, GuardInstructionFile } from "./context";

const PROTECTED_NAMES: Record<string, true> = {
	".git": true,
	".omp": true,
	".pi": true,
	".claude": true,
	".codex": true,
	".cursor": true,
	".agents": true,
	".agent": true,
	".mcp.json": true,
	"mcp.json": true,
	".husky": true,
	".envrc": true,
	"agents.md": true,
	"claude.md": true,
	"gemini.md": true,
};

function localRead(name: string, args: unknown): boolean {
	if (!isRecord(args)) return false;
	let raw: unknown;
	switch (name) {
		case "ask":
		case "bash":
		case "context_notes":
		case "debug":
		case "propose":
		case "reject":
		case "resolve":
		case "think":
		case "todo":
		case "video_read":
		case "wait":
		case "yield":
			return true;
		case "read":
			raw = args.path;
			break;
		case "glob":
			raw = globSearchPath(args) ?? ".";
			break;
		case "grep":
		case "ast_grep":
		case "find":
			raw = args.path ?? args.paths ?? ".";
			break;
		default:
			return false;
	}
	// Cached approval omits public web targets. Check the paths before that filtering.
	if (typeof raw !== "string" && !Array.isArray(raw)) return false;
	const router = InternalUrlRouter.instance();
	for (const entry of toPathList(raw)) {
		if (typeof entry !== "string") return false;
		for (const candidate of approvalRootCandidates(entry)) {
			const target = normalizePathLikeInput(candidate);
			if (isReadableUrlPath(target)) return false;
			const scheme = extractUriScheme(router.normalize(target));
			if (scheme && scheme !== "file" && (!router.isBuiltin(scheme) || router.spec(scheme)?.backing === "remote")) {
				return false;
			}
		}
	}
	return true;
}

function writtenTargets(tool: AgentTool & Partial<FileTouchingTool>, args: unknown, cwd: string): readonly string[] {
	if (tool.name === "write" && isRecord(args) && typeof args.path === "string" && args.path) {
		const router = InternalUrlRouter.instance();
		const target = recoverConflictUriPrefix(
			router.peelWriteSelector(unwrapHashlineHeaderPath(args.path), "write"),
		).path;
		if (!router.canHandle(target)) {
			// A member write can follow a symlink at any possible container split.
			const files = new Set([resolveToCwd(target, cwd)]);
			for (const { archivePath } of parseArchivePathCandidates(target)) files.add(resolveToCwd(archivePath, cwd));
			for (const { sqlitePath } of parseSqlitePathCandidates(target)) files.add(resolveToCwd(sqlitePath, cwd));
			return [...files];
		}
	}
	// A URL such as conflict://3 can rewrite a different file than its grant names.
	return (tool.touchedFiles ? tool.touchedFiles(args) : tool.approvalCacheTargets?.(args)) ?? [];
}

/** Only the active native implementation may establish locality. Pass undefined for a replacement. */
export function guardAction(
	tool: AgentTool | undefined,
	event: ToolApprovalRequestedEvent | FinalToolCallEvent,
	cwd: string,
	settings: Settings,
	instructionFiles: readonly GuardInstructionFile[],
): GuardAction | undefined {
	const { toolCallId, toolName, masked } = event;
	const args = event.type === "tool_call_final" && event.prelude ? event.input.parameters : event.input;
	const subject = tool ?? { name: toolName };
	const { userPolicies } = resolveApprovalFromContext({ settings: settings.grantAuthority() });
	// A prompting mode preserves built-in safety overrides even when the active mode is yolo.
	const { tier, reason: toolReason, policy, source } = resolveApproval(subject, args, "always-ask", userPolicies);
	if (policy === "allow" && (source === "user" || source === "tool")) return undefined;
	if (
		event.type === "tool_approval_requested" &&
		event.source === "tool" &&
		resolveApproval(subject, args, "yolo").policy === "prompt"
	)
		return undefined;
	let reason = event.type === "tool_approval_requested" ? (event.reason ?? toolReason) : toolReason;
	if (tool && !masked && tier === "read" && localRead(toolName, args)) return undefined;
	const targets = tool && !masked && tier !== "read" ? writtenTargets(tool, args, cwd) : [];
	if (tier === "write" && targets.length && cwd) {
		const router = InternalUrlRouter.instance();
		const roots = [cwd, os.tmpdir(), ...(path.sep === "/" ? ["/tmp"] : [])].map(approvalCacheKeyForPath);
		const config = approvalCacheKeyForPath(settings.getAgentDir());
		const instructions = instructionFiles
			.flatMap(file => [file.path, ...(file.imports ?? [])])
			.map(approvalCacheKeyForPath);
		let inside = true;
		for (const target of targets) {
			const url = router.normalize(target);
			if (router.canHandle(url)) {
				const scheme = extractUriScheme(url);
				if (!scheme || !router.isBuiltin(scheme) || router.spec(scheme)?.write?.scope !== "sandbox") inside = false;
				continue;
			}
			const file = approvalTreeSearchFolderKey(target) ?? target;
			if (!path.isAbsolute(file)) {
				inside = false;
				continue;
			}
			const key = approvalCacheKeyForPath(file);
			// A checkout below ~/.cursor/worktrees is an ordinary workspace.
			const below = roots.map(root => relativePathWithinNormalizedRoot(root, key)).find(found => found !== null);
			if (below === undefined) {
				inside = false;
			} else if (
				relativePathWithinNormalizedRoot(config, key) !== null ||
				instructions.includes(key) ||
				below.split(/[\\/]/).some(segment => Object.hasOwn(PROTECTED_NAMES, segment.toLowerCase()))
			) {
				inside = false;
				reason ??= `Protected path (agent configuration, instructions or hooks): ${sanitizeText(shortenPath(key))}`;
			}
		}
		if (inside) return undefined;
	}
	const details =
		event.type === "tool_approval_requested" ? event.prompt.full : formatApprovalPrompt(subject, args, reason);
	return { toolCallId, toolName, tier, cwd, args, masked, targets, reason, details };
}
