import { InternalUrlRouter } from "../internal-urls/router";
import { recoverConflictUriPrefix } from "./conflict-detect";
import { unwrapHashlineHeaderPath } from "./hashline-header-path";

/** Normalize a write target in the same order used by execution. */
export function normalizeWriteTarget(rawPath: string): { path: string; note?: string } {
	const router = InternalUrlRouter.instance();
	return recoverConflictUriPrefix(router.peelWriteSelector(unwrapHashlineHeaderPath(rawPath), "write"));
}
