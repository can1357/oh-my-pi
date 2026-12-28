/**
 * Protocol handler for `conflict://` URLs: git merge-conflict blocks that
 * `read` registered in the calling session.
 *
 * - `conflict://<N>` / `conflict://<N>/<ours|theirs|base>`: read the block (or one side)
 * - `write conflict://<N>` / `write conflict://*`: splice replacement content over registered blocks
 */
import type { ToolSession } from "../tools";
import { parseConflictUri } from "../tools/conflict-detect";
import { conflictWriteFiles, readConflictUri, writeConflictUri } from "../tools/conflict-uri";
import type {
	InternalResource,
	InternalUrl,
	InternalWriteResult,
	ProtocolHandler,
	ResolveContext,
	SchemeSpec,
	WriteContext,
} from "./types";

function callerSession(context: ResolveContext | WriteContext | undefined): ToolSession {
	const session = context?.session;
	if (!session) throw new Error("conflict:// requires a calling session.");
	return session;
}

/** The file `conflict://<N>` splices; undefined for `conflict://*` (every registered file) and unknown ids. */
function conflictFile(url: InternalUrl, session: Pick<ToolSession, "state"> | undefined): string | undefined {
	let id: number | "*" | undefined;
	try {
		id = parseConflictUri(url.rawHref ?? url.href)?.id;
	} catch {
		return undefined;
	}
	if (typeof id !== "number") return undefined;
	return session?.state?.conflictHistory?.get(id)?.absolutePath;
}

/** Session-scoped merge-conflict blocks registered by `read`; writable to resolve them. */
export class ConflictProtocolHandler implements ProtocolHandler {
	readonly scheme = "conflict";
	readonly spec: SchemeSpec = {
		backing: "virtual",
		selectors: "lines",
		immutable: false,
		// Verbatim: `conflict://*` per-id directives must be parsed before hashline
		// stripping, so the handler strips copied prefixes itself.
		write: {
			via: "handler",
			payload: "verbatim",
			scope: "workspace",
			tier: () => "write",
			rewrites: (url, session) => conflictFile(url, session),
			changes: (url, content, session) => conflictWriteFiles(session, url.rawHref ?? url.href, content),
		},
	};

	/** The file is a local one: `write.rewrites` and `write.changes` name it. */
	readonly openedNames = null;

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		const region = await readConflictUri(callerSession(context), url.rawHref ?? url.href);
		return {
			url: url.href,
			content: region.text,
			contentType: "text/plain",
			size: Buffer.byteLength(region.text, "utf-8"),
			sourcePath: region.absolutePath,
			sourceStartLine: region.startLine,
		};
	}

	async write(url: InternalUrl, content: string, context?: WriteContext): Promise<InternalWriteResult> {
		return writeConflictUri(callerSession(context), url.rawHref ?? url.href, content, context);
	}
}
