import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { InternalUrlRouter } from "../internal-urls";
import { sessionResolveContext } from "../internal-urls/context";
import type { ToolSession } from ".";
import { unwrapHashlineHeaderPath } from "./hashline-header-path";
import { resolveToCwd } from "./path-utils";
import { ToolError } from "./tool-errors";

/** Where a write lands: its deepest existing ancestor realpathed plus the missing tail; `undefined`
 *  through a dangling symlink (the write would follow it somewhere unknowable) or on inspect failure. */
async function canonicalWritePath(absolutePath: string): Promise<string | undefined> {
	const tail: string[] = [];
	for (let current = absolutePath; ; current = path.dirname(current)) {
		try {
			return path.join(await fs.realpath(current), ...tail);
		} catch (error) {
			if (!isEnoent(error)) return undefined;
		}
		try {
			await fs.lstat(current);
			return undefined;
		} catch (error) {
			if (!isEnoent(error)) return undefined;
		}
		if (path.dirname(current) === current) return undefined;
		tail.unshift(path.basename(current));
	}
}

/** True when `targetPath` resolves (via {@link resolvePlanPath}, like the eventual write) into the
 *  session-local artifact sandbox, which plan mode treats as freely writable scratch/plan space. */
export async function targetsLocalSandbox(
	session: ToolSession,
	targetPath: string,
	signal?: AbortSignal,
): Promise<boolean> {
	const roots = InternalUrlRouter.instance().sandboxRoots(sessionResolveContext(session, { signal }));
	if (roots.length === 0) return false;
	const resolved = await resolvePlanPath(session, targetPath, signal).catch(() => undefined);
	if (resolved === undefined || !path.isAbsolute(resolved)) return false;
	// Compare canonical paths: symlinked ancestors, `/tmp` vs `/private/tmp` on macOS.
	const target = await canonicalWritePath(path.resolve(resolved));
	if (target === undefined) return false;
	for (const root of roots) {
		const realRoot = await canonicalWritePath(root);
		if (realRoot !== undefined && (target === realRoot || target.startsWith(`${realRoot}${path.sep}`))) return true;
	}
	return false;
}

/**
 * Resolve a write/edit target (hashline header `[path#TAG]` unwrapped) to its absolute path:
 * internal URLs locate through their scheme handler (entry need not exist; non-local URLs throw),
 * plain paths resolve against the session cwd. `signal` aborts a vault root lookup.
 */
export async function resolvePlanPath(session: ToolSession, targetPath: string, signal?: AbortSignal): Promise<string> {
	const router = InternalUrlRouter.instance();
	const normalized = router.normalize(unwrapHashlineHeaderPath(targetPath));
	if (router.canHandle(normalized)) {
		return router.requireLocal(normalized, "write", sessionResolveContext(session, { signal }), { create: true });
	}
	return resolveToCwd(normalized, session.cwd);
}

/** Plan mode: only writes into the `local://` artifact sandbox pass; working-tree writes, renames and deletes throw. */
export async function enforcePlanModeWrite(
	session: ToolSession,
	targetPath: string,
	options?: { move?: string; op?: "create" | "update" | "delete"; signal?: AbortSignal },
): Promise<void> {
	if (!session.getPlanModeState?.()?.enabled) return;
	if (options?.move) throw new ToolError("Plan mode: renaming files is not allowed.");
	if (options?.op === "delete") throw new ToolError("Plan mode: deleting files is not allowed.");
	if (await targetsLocalSandbox(session, targetPath, options?.signal)) return;

	throw new ToolError(
		"Plan mode: the working tree is read-only. Write your plan to a local://<slug>-plan.md file instead.",
	);
}
