/** Routes file writes through an ACP client's `fs.writeTextFile` so open editor buffers update; OMP artifacts stay on disk. */
import { InternalUrlRouter } from "../internal-urls";
import { notifyWorkspaceWatchedFiles } from "../lsp/client";
import { FileChangeType } from "../lsp/types";
import type { ToolSession } from ".";
import { resolvePlanPath, targetsLocalSandbox } from "./plan-mode-guard";
import { ToolError } from "./tool-errors";

/** Whether a bridge write fits this path: not an internal URL, sandbox artifact, or the active plan file. */
export async function shouldRouteWriteThroughBridge(
	session: ToolSession,
	requestedPath: string,
	absolutePath: string,
): Promise<boolean> {
	const router = InternalUrlRouter.instance();
	if (router.canHandle(requestedPath)) return false;
	// Tag-based path recovery can rebind `plan.md#tag` onto the sandbox, leaving only the absolute path.
	if (await targetsLocalSandbox(session, absolutePath)) return false;
	const state = session.getPlanModeState?.();
	if (
		state?.enabled &&
		router.canHandle(state.planFilePath) &&
		absolutePath === (await resolvePlanPath(session, state.planFilePath))
	) {
		return false;
	}
	return (await session.getClientBridge?.()?.sharesFilesystem?.()) ?? true;
}

/** A bridge write's content read back from disk: clients may reformat it, so derive tags from `text`. */
export interface BridgeWriteResult {
	/** Content actually present on disk immediately after the bridge write. */
	text: string;
	/** `true` when `text` differs from the content the tool asked to write. */
	driftedFromRequest: boolean;
}

/**
 * Route a file write through the ACP client bridge, then notify LSP watchers and bump the
 * session's mutation version. `undefined` when the bridge is unavailable or the path must not
 * use it: the caller falls back to writing directly.
 */
export async function routeWriteThroughBridge(
	session: ToolSession,
	requestedPath: string,
	absolutePath: string,
	content: string,
	signal?: AbortSignal,
): Promise<BridgeWriteResult | undefined> {
	const bridge = session.getClientBridge?.();
	if (!bridge?.capabilities.writeTextFile || !bridge.writeTextFile) return undefined;
	if (!(await shouldRouteWriteThroughBridge(session, requestedPath, absolutePath))) return undefined;

	// The pre-image tells a client that never persisted the write apart from a client-side reformat.
	const file = Bun.file(absolutePath);
	const existed = await file.exists();
	const preImage = existed ? await file.text().catch(() => undefined) : undefined;
	// ACP has no cancellation for fs writes: refuse to start after abort, never race a started one.
	signal?.throwIfAborted();
	try {
		await bridge.writeTextFile({ path: absolutePath, content });
	} catch (error) {
		throw new ToolError(error instanceof Error ? error.message : String(error));
	}
	if (session.enableLsp ?? true) {
		const type = existed ? FileChangeType.Changed : FileChangeType.Created;
		await notifyWorkspaceWatchedFiles(session.cwd, [{ filePath: absolutePath, type }], signal);
	}
	session.bumpFileMutationVersion?.(absolutePath);

	// Best effort: a client may ack before its async formatter settles, and an unreadable file
	// falls back to trusting `content` rather than failing a reported-successful write.
	const actualText = await Bun.file(absolutePath)
		.text()
		.catch(() => content);
	if (preImage !== undefined && actualText === preImage && actualText !== content) {
		throw new ToolError(
			`write through the editor appeared successful but file content did not change on disk: ${requestedPath}`,
		);
	}
	return { text: actualText, driftedFromRequest: actualText !== content };
}
