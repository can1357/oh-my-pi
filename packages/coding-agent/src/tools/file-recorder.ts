import * as path from "node:path";
import { extractUriScheme } from "../internal-urls/parse";
import { InternalUrlRouter } from "../internal-urls/router";
import type { ResolveContext } from "../internal-urls/types";
import { formatPathRelativeToCwd, resolveSearchResultPath } from "./path-utils";

/** A deduplicating recorder of relative file paths; `list` keeps first-insertion order. */
export function createFileRecorder(): { record: (relativePath: string) => void; list: string[] } {
	const seen = new Set<string>();
	const list: string[] = [];
	const record = (relativePath: string): void => {
		if (seen.has(relativePath)) return;
		seen.add(relativePath);
		list.push(relativePath);
	};
	return { record, list };
}

/**
 * Display path of a native search result: URL results as-is, else its virtual-root prefix stripped and joined
 * onto `basePath` (a host directory or URL), relative to cwd when inside it.
 */
export function formatResultPath(filePath: string, isDirectory: boolean, basePath: string, cwd: string): string {
	if (InternalUrlRouter.instance().canHandle(filePath)) return filePath;
	if (!isDirectory) return formatPathRelativeToCwd(basePath, cwd);
	const cleanPath = filePath.startsWith("/") ? filePath.slice(1) : filePath;
	return formatPathRelativeToCwd(resolveSearchResultPath(basePath, cleanPath), cwd);
}

/**
 * Host file a hashline snapshot for the displayed `resultPath` binds to: cwd-resolved host paths and the
 * backing file of a mutable file-backed URL (`local://`); undefined for URLs whose results must not mint anchors.
 */
export async function resultSnapshotPath(
	resultPath: string,
	cwd: string,
	context: ResolveContext,
): Promise<string | undefined> {
	const router = InternalUrlRouter.instance();
	if (!router.canHandle(resultPath)) return path.resolve(cwd, resultPath);
	const scheme = extractUriScheme(resultPath);
	if (scheme === undefined || router.spec(scheme)?.immutable) return undefined;
	return (await router.locate(resultPath, context)) ?? undefined;
}
