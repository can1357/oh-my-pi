/**
 * Types for the internal URL routing system.
 *
 * Every scheme is a {@link ProtocolHandler} registered with the router. Its
 * {@link SchemeSpec} declares how tools may consume it (backing, selectors,
 * write policy), so tools consult the router instead of branching on scheme
 * names, and the system prompt lists schemes from {@link ProtocolHandler.promptDoc}.
 */

import type {
	AgentToolContext,
	AgentToolUpdateCallback,
	ToolApprovalDecision,
	ToolTier,
} from "@oh-my-pi/pi-agent-core";
import type { UserContentBlock } from "@oh-my-pi/pi-ai";
import type { ShellFsDirEntry } from "@oh-my-pi/pi-natives";
import type { Settings } from "../config/settings";
import type { Rule } from "../capability/rule";
import type { Skill } from "../extensibility/skills";
import type { AgentRegistryApi } from "../registry/agent-registry";
import type { LocalProtocolOptions } from "./local-protocol";
import type { MCPElicitHandler } from "../mcp/types";
import type { SessionEntry } from "../session/session-entries";
import type { SessionStorage } from "../session/session-storage";
import type { ToolSession } from "../tools";
import type { ParsedSelector } from "../tools/read-selector";
import type { CoordinationDetails } from "../tools/details/wait";
import type { ProcReadDetails, ProcWriteDetails } from "../tools/details/proc-render";
import type { CfgReadDetails, CfgWriteDetails } from "../tools/details/cfg-render";
import type { SchemeWriteScope } from "./url-scheme";

/** Render state and prewalk facts a handler write attaches to the `write` tool result. */
export interface InternalWriteDetails {
	message?: CoordinationDetails;
	proc?: ProcWriteDetails;
	cfg?: CfgWriteDetails;
	/** Absolute file the write landed in, for the transcript card's file link (conflict://). */
	resolvedPath?: string;
	/**
	 * The write changed no files (process stdin, service mode), so the prewalk gate must not read
	 * it as implementation work. Unlike {@link SchemeWritePolicy.cancels}, the plan-mode
	 * gate still applies.
	 */
	touchesNoFiles?: true;
}

/**
 * Model-facing result of a handler-owned write. Replaces the `write` tool's
 * default "Successfully wrote N bytes" result verbatim.
 */
export interface InternalWriteResult {
	content: UserContentBlock[];
	details?: InternalWriteDetails;
	isError?: boolean;
	useless?: boolean;
}

/**
 * How a scheme's resources exist.
 * - `file`: resolved content is the byte-identical content of the file {@link ProtocolHandler.locate}
 *   returns; `read` routes located URLs through its filesystem pipeline (paging, images, sqlite, archives).
 * - `virtual`: content is rendered by the handler (it may still `locate` a backing file for search/bash).
 * - `remote`: content lives on another host or service; never locatable.
 * - `device`: session-bound control surface (processes, replies to the user).
 */
export type SchemeBacking = "file" | "virtual" | "remote" | "device";

/**
 * Read-selector grammar after the URL.
 * - `lines`: any trailing `:<selector>` chain is a read selector (`local://3.log:raw:1-50`).
 * - `none`: never peel; the URL is passed through as written.
 * - `opaque`: server-defined URIs that may legitimately end in selector-shaped tails (mcp://).
 */
export type SchemeSelectors = "lines" | "none" | "opaque";

/** Write policy for a writable scheme. Absent on read-only schemes. */
export interface SchemeWritePolicy {
	/**
	 * Who performs the write.
	 * - `file`: tools (`write`, `edit`, `ast_edit`) write the file {@link ProtocolHandler.locate}
	 *   returns with `{ create: true }`; the handler has no `write` hook.
	 * - `handler`: {@link ProtocolHandler.write} performs it (messages, stdin, settings, remote
	 *   hosts) for `write` and for bash redirects, which deliver a handle's bytes as one
	 *   write on close; file-editing tools refuse the URL even when it locates a backing file.
	 */
	via: "file" | "handler";
	/**
	 * `text`: model-authored text; `write` strips copied hashline display prefixes and, unless the
	 * scheme is a `device`, rejects content that ends with a read-truncation notice.
	 * `verbatim`: raw payload (messages, stdin, setting values); neither transform applies.
	 */
	payload: "text" | "verbatim";
	/** Mutation class; see {@link SchemeWriteScope}. */
	scope: SchemeWriteScope;
	/** Approval tier for `write`/`edit`/`ast_edit` targeting this URL. `session` is absent when approval is evaluated outside a tool session. */
	tier(url: InternalUrl, content: string | undefined, session: ToolSession | undefined): ToolApprovalDecision;
	/**
	 * File-editing tools may patch this remote text through a local mirror, updating
	 * existing files in place only: `edit` refuses creating, deleting, or moving such a
	 * URL before its preview. Requires `via: "handler"`, `payload: "text"`, `backing:
	 * "remote"`, and the handler's {@link ProtocolHandler.edit} hooks.
	 */
	edits?: "update";
	/**
	 * True when this URL's write only cancels background work (`proc://<id>/kill`), so it
	 * passes the plan-mode gate like a `coordination`-scoped write. Approval
	 * still follows {@link SchemeWritePolicy.tier}.
	 */
	cancels?(url: InternalUrl): boolean;
	/**
	 * The local file a handler write of this URL rewrites (`conflict://3` splices the file block 3 lives in), so
	 * `read` and `write` order batch calls on this URL with other calls on that file instead of running them side
	 * by side and losing rewrites or reading stale blocks. `undefined` when the file is not known: the call then
	 * waits for every earlier conflicting call of the batch.
	 */
	rewrites?(url: InternalUrl, session: Pick<ToolSession, "state"> | undefined): string | undefined;
	/**
	 * The local files a handler write of `content` to this URL would change now, `conflict://*` included. A rule gate
	 * judges the write on them and hands them over as `toolCall.context.judgedTargets`; the handler then changes no
	 * other file.
	 */
	changes?(url: InternalUrl, content: string, session: ToolSession): Promise<readonly string[]>;
}

/**
 * Declared facts about a scheme. Consumed by tools (routing, approval, gates),
 * the TUI (selector peeling, transcript cards), and renderers (hyperlinks).
 */
export interface SchemeSpec {
	backing: SchemeBacking;
	selectors: SchemeSelectors;
	/** A trailing `:N` with no path after the authority is a port, not a selector (ssh://host:2222). */
	portAuthority?: boolean;
	/** The authority is the first path segment under one root (local://a/b), so a glob may start there; other schemes' authority is an id. */
	pathAuthority?: true;
	/** Default immutability of resolved resources; a resource may override it per URL. */
	immutable: boolean;
	/**
	 * Located read pages get the full line-scaled byte budget and never spill: the file is already
	 * session storage (`local://N.log` spills) that selectors re-read, so a spill would only copy it.
	 */
	unspilledPages?: true;
	/** Approval tier for reading/searching this scheme. Default `read`; ssh:// is `exec`. */
	readTier?: ToolTier;
	/** Read output bypasses result truncation limits (skill:// instructions). */
	unbounded?: boolean;
	/** Renderers may call `locate` to hyperlink these URLs: locate is local, cheap, never spawns or fetches. */
	linkable?: boolean;
	/** Transcript read cards collapse like plain files instead of expanding (help://). */
	compactTranscript?: boolean;
	/** `read` peels a trailing `?q=<question>` as an image question (local://, attachment://); other schemes own their query. */
	imageQuestion?: true;
	/** Mistyped spellings are aliases of `scheme://x`: single-slash `scheme:/x` and a path-prefixed `/cwd/scheme://x` (local://). */
	singleSlashAlias?: true;
	write?: SchemeWritePolicy;
}

/** Options for {@link ProtocolHandler.locate}. */
export interface LocateOptions {
	/** Locate the containing directory form where a scheme distinguishes it (skill://<name> → skill base dir, not SKILL.md). */
	directory?: boolean;
	/** Return the path even when the entry does not exist yet (write/bash targets). Never creates anything. */
	create?: boolean;
	/** The caller needs a local file (`%load`, plan-mode write checks): report a miss now instead of deferring it to a remote resolve. */
	localOnly?: boolean;
}

/**
 * Session facts that decide which schemes the system prompt advertises.
 * Built once per prompt build; handlers read only these fields plus cheap
 * process facts (binary presence) in {@link ProtocolHandler.promptDoc}.
 */
export interface SchemeHost {
	/** Loaded skills are readable through an active tool. */
	skillUriAccess: boolean;
	/** Number of rulebook rules addressable through rule://. */
	ruleCount: number;
	/** Active `memory.backend` id; undefined when memory is off. */
	memoryBackend?: string;
	securityEnabled: boolean;
	/** The user approves `cfg://` writes for this session (top-level TUI session). */
	settingsApproval: boolean;
	/** Advertise PID-qualified agent URLs and same-folder peer discovery. */
	crossInstanceAgents?: boolean;
	/** The session is a subagent: `agent://all` broadcasts are refused, so they go unadvertised. */
	subagent: boolean;
	/** `agent://` writes (messages) reach other agents; false hides the messaging guidance. Default: true. */
	agentMessaging?: boolean;
	/** The session may read MCP resources; false (an agent with `mcp: none`) hides `mcp://`. Default: true. */
	mcpUriAccess?: boolean;
}

/**
 * Raw resource payload returned by protocol handlers. The router defaults
 * `immutable` from {@link SchemeSpec.immutable}, so handlers set it only to
 * override the scheme default for a specific URL.
 *
 * `Content` is text for most handlers; a handler that can serve binary
 * (`mcp://` blobs) resolves `InternalResource<string | Buffer>`, which is also
 * what {@link ProtocolHandler.resolve} and the router return.
 */
export interface InternalResource<Content extends string | Buffer = string> {
	/** Canonical URL that was resolved */
	url: string;
	/**
	 * Resolved text, or the raw bytes of a binary resource. `read` treats bytes
	 * like a file of the same name and type (image, document, binary notice);
	 * byte-oriented consumers (the bash URL filesystem) take them verbatim.
	 */
	content: Content;
	/**
	 * MIME type: text/markdown, application/json, or text/plain for text; the
	 * reported type of byte `content` (`application/pdf`), when known.
	 */
	contentType: string;
	/** Content size in bytes */
	size?: number;
	/** Underlying filesystem path (for debugging, not exposed to agent) */
	sourcePath?: string;
	/** First source-file line of an excerpt; selectors remain relative to `content`. */
	sourceStartLine?: number;
	/** A handler applied the requested selector to a live, absolute line address space. */
	linePage?: { totalLines: number };
	/** Additional notes about resolution */
	notes?: string[];
	/** Structured snapshots used only for transcript rendering. */
	details?: {
		proc?: ProcReadDetails;
		cfg?: CfgReadDetails;
	};
	/**
	 * `value` marks a discrete extracted value (agent://<id>/<json-path>) that
	 * `read` returns as-is: no line selectors, no paging.
	 * Default `document`.
	 */
	shape?: "document" | "value";
	/**
	 * The JSON path named no stored value (`agent://id/missing`). `content` stays
	 * the read sentinel `"null"`, and readers still see that sentinel. Only the
	 * search-list split probe treats this as not found, so a `;` list is not
	 * kept whole on it.
	 */
	absent?: boolean;
	/**
	 * True when the resolved content cannot be edited by the agent (e.g. sealed
	 * artifacts, harness docs, machine-generated memory summaries). Hashline
	 * anchors and similar edit affordances are suppressed for immutable
	 * resources. Mutable resources (e.g. local://) behave like editable files.
	 */
	immutable?: boolean;
	/** Overrides {@link SchemeSpec.unbounded} for this resource (an MCP resource read through `skill://`). */
	unbounded?: boolean;
	/**
	 * True when the resource is a directory listing rather than file content.
	 * Traversal needs a `sourcePath`, enumerated leaves, or the handler's
	 * `readDirectory` hook; the rendered listing is never searched as file text.
	 */
	isDirectory?: boolean;
}

/**
 * A single autocomplete candidate for the host/path portion of a `scheme://`
 * URL, produced by {@link ProtocolHandler.complete}.
 */
export interface UrlCompletion {
	/**
	 * The text that follows `scheme://` for this candidate (e.g. `humanizer`,
	 * `subdir/data.json`, `root`). The caller renders it as `scheme://<value>`.
	 */
	value: string;
	/** Human-facing label for the dropdown. Defaults to {@link value}. */
	label?: string;
	/** Optional one-line description shown beside the candidate. */
	description?: string;
}

/**
 * Parsed internal URL with preserved host casing.
 */
export interface InternalUrl extends URL {
	/**
	 * Raw host segment extracted from input, preserving case.
	 */
	rawHost: string;
	/**
	 * Raw pathname extracted from input, preserving traversal markers before URL normalization.
	 */
	rawPathname?: string;
	/**
	 * Exact input string this URL was parsed from, before any normalization.
	 * Set by `parseInternalUrl`; used where byte-exact URI matching matters
	 * (e.g. MCP resource URIs compared by string equality).
	 */
	rawHref?: string;
}

/**
 * Caller-supplied context that the router threads into protocol handlers.
 *
 * Read tool calls `InternalUrlRouter.resolve(url, { cwd, settings, signal })`
 * so handlers can resolve relative defaults (e.g. `issue://N` → which repo?)
 * against the actual session that initiated the read, not whichever session
 * happens to be registered first in the global `AgentRegistry`.
 */
export interface ResolveContext {
	/** A line-indexed device can page at the source instead of materializing its entire contents. */
	linePage?: { selector: ParsedSelector; maxLines: number; numbered: boolean };
	/** Working directory of the calling session. */
	cwd?: string;
	/** Session-selected child checkout for implicit repository URLs; absence means use `cwd`. */
	activeRepoRoot?: string;
	/**
	 * Calling session's session file. Handlers that resolve agent ids which may
	 * be parked (`history://<id>`, `agent://<id>`) refresh the caller's
	 * persisted roster against this root before registry lookup, so a
	 * same-named id restored by another root's scan never shadows this
	 * caller's own transcript or output. Absent when the caller has no session
	 * file: those handlers keep their existing in-memory behavior.
	 */
	sessionFile?: string;
	/** Backend of the caller's session transcript and its task transcripts. */
	sessionStorage?: SessionStorage;
	/**
	 * Calling session's stable session-manager id. Sessions that have no
	 * session file yet (SDK, embedded, `-p`) are only addressable by this id,
	 * so handlers that must bind a URL to its caller (`memory://`) accept it
	 * as a second exact identity alongside {@link sessionFile}.
	 */
	sessionId?: string;
	/** Registry that owns the calling session; defaults to the process-wide registry. */
	agentRegistry?: AgentRegistryApi;
	/** The calling agent's id in {@link agentRegistry}, for the names that depend on the caller (`agent://parent`). */
	agentId?: string;
	/** Settings of the calling session (used by `issue://`/`pr://` for cache TTLs). */
	settings?: Settings;
	/** Caller's abort signal. */
	signal?: AbortSignal;
	/**
	 * Puts an MCP server's elicitation to the user while `mcp://` reads the
	 * resource. Only a caller that can show the user a form sets it; without it
	 * the read declares no elicitation.
	 */
	elicit?: MCPElicitHandler;
	/**
	 * Whether experimental context-management resources are enabled for this
	 * caller. This is passed explicitly so resource resolution cannot infer a
	 * feature gate from process-global settings.
	 */
	experimentalContextManagement?: boolean;
	/**
	 * Current live branch owned by the caller's session. `history://current/full`
	 * uses only this callback; it never falls back to a registry entry, session
	 * file, or on-disk transcript.
	 */
	getSessionBranch?: () => readonly SessionEntry[];
	/**
	 * Calling session's `local://` root mapping. When present, the local-protocol
	 * handler resolves the URL against THIS session's artifacts dir instead of
	 * picking the first `main`-kind session from the global `AgentRegistry`.
	 *
	 * Required for correctness in multi-session hosts (cmux/ACP, embedded SDK
	 * consumers) where multiple sessions are registered as `main` and the
	 * "first one wins" lookup picks the wrong artifacts directory — see
	 * [#1608](https://github.com/can1357/oh-my-pi/issues/1608).
	 */
	localProtocolOptions?: LocalProtocolOptions;
	/** Calling session's loaded skills. Prefer this over process-global skill state. */
	skills?: readonly Skill[];
	/** Search walks may follow skill links only within the plugin root (or the local skill root). */
	containSkillPaths?: boolean;
	/**
	 * Calling session's agent-scoped applicable rule set (rulebook + always-apply
	 * + triggered TTSR rules, already bucketed by `agents` frontmatter). Prefer
	 * this over the process-global snapshot — the global one reflects only the
	 * top-level session, so a subagent-only rule is unresolvable through it
	 * even though the subagent's own system prompt tells it to read
	 * `rule://<name>`.
	 */
	rules?: readonly Rule[];
	/**
	 * Calling tool session. Session-bound schemes (`proc://`) require it
	 * and throw when it is absent.
	 */
	session?: ToolSession;
	/**
	 * When set, handlers that would otherwise materialize an expensive directory
	 * listing instead return the directory shape (`isDirectory: true`) with empty
	 * content. Filesystem consumers list through `readDirectory` when needed.
	 */
	skipDirectoryListing?: boolean;
}

/**
 * Caller context for write operations dispatched to host-owned URI handlers.
 * Mirrors {@link ResolveContext} so handlers that share read/write state can
 * accept the same shape.
 */
export interface WriteContext {
	/** Working directory of the calling session. */
	cwd?: string;
	/** Caller's abort signal. */
	signal?: AbortSignal;
	/** Calling session's `local://` root mapping — see {@link ResolveContext.localProtocolOptions}. */
	localProtocolOptions?: LocalProtocolOptions;
	/**
	 * Calling tool session. Session-bound writes (`agent://` messages,
	 * `proc://` stdin/stop/mode) require it and throw when it is absent.
	 */
	session?: ToolSession;
	/** The tool call dispatching this write (`write`, or a bash command redirecting into the URL). */
	toolCall?: {
		id: string;
		onUpdate?: AgentToolUpdateCallback;
		context?: AgentToolContext;
	};
}

/**
 * Where a remote file an edit targets lives: the destination its URL resolved
 * to and the absolute path there (together the mirror's key), plus the canonical
 * URL `read` shows in its tag and `edit` writes back through.
 */
export interface RemoteEditLocation {
	/** `scheme://authority/<absolute path>`, the authority as written. */
	url: string;
	/**
	 * Identity of the resolved destination (host, account, port, key), so one
	 * URL that resolves to different hosts (per-project aliases) never shares a mirror,
	 * and spellings that resolve to one destination (`Prod`, `prod`) always do.
	 */
	target: string;
	/** Absolute path of the file on {@link target}. */
	path: string;
}

/** Remote text fetched for an edit. */
export interface RemoteEditSource extends RemoteEditLocation {
	content: string;
	/** Checksum of exactly the fetched bytes; {@link RemoteEditHooks.update} writes only while the file still matches it. */
	checksum: string;
}

/**
 * Hooks for remote text that `edit` patches through a local mirror
 * (`spec.write.edits`). The mirror is keyed by the {@link RemoteEditLocation},
 * so every spelling of one remote file shares its mirror and snapshot tag.
 */
export interface RemoteEditHooks {
	/**
	 * The file's {@link RemoteEditLocation}. With `localOnly`, never touches the
	 * remote host and returns `undefined` when the answer would need it (a
	 * home-relative path whose HOME is not cached yet).
	 */
	locate(
		url: InternalUrl,
		context?: ResolveContext,
		options?: { localOnly?: boolean },
	): Promise<RemoteEditLocation | undefined>;
	/**
	 * Fetch an existing regular file's text for an edit. Refuses a symbolic link
	 * (naming it), a directory, a special file, binary content, and a missing
	 * path (`RemoteEditMissingError`).
	 */
	fetch(url: InternalUrl, context?: ResolveContext): Promise<RemoteEditSource>;
	/**
	 * Replace the file's text in one remote operation, only while its bytes still
	 * match `checksum` (`RemoteEditConflictError` otherwise; nothing is written).
	 */
	update(url: InternalUrl, content: string, checksum: string, context?: WriteContext): Promise<void>;
}

/**
 * Handler for a specific internal URL scheme (e.g., agent://, memory://, skill://).
 */
export interface ProtocolHandler {
	/** The scheme this handler processes (without trailing ://) */
	readonly scheme: string;
	/** Declared consumption contract; see {@link SchemeSpec}. */
	readonly spec: SchemeSpec;
	/**
	 * Resolve an internal URL to its content. The router defaults
	 * {@link InternalResource.immutable} from {@link SchemeSpec.immutable}.
	 *
	 * @param url Parsed URL object
	 * @param context Optional caller context. Handlers that depend on caller
	 *   identity (working directory, settings) **MUST** consume this in
	 *   preference to global state.
	 * @throws Error with user-friendly message if resolution fails
	 */
	resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource<string | Buffer>>;
	/**
	 * Handler-owned write hook: present exactly when `spec.write.via` is
	 * `"handler"` (the router enforces this at registration). The write tool
	 * dispatches `write(url, content)` here instead of writing a filesystem
	 * path; the handler owns persistence and validation.
	 *
	 * A returned result replaces the write tool's default "Successfully wrote
	 * N bytes" result and may carry transcript-only display details.
	 */
	write?(url: InternalUrl, content: string, context?: WriteContext): Promise<InternalWriteResult | void>;
	/**
	 * The file `url` opens, as rules name it: parsed by the function {@link locate}, {@link resolve} or {@link write}
	 * parses it with, every spelling of one file (percent-encoding, `//`, `/./`, a default file left out) reduced to
	 * the same names. `context` holds what the names depend on (skills, agents, settings), when the caller has it.
	 * Throws where the handler would refuse the URL. `null` states that rules match the scheme's URLs as they are
	 * written. Every handler must say one or the other: the router refuses a built-in one that does not, and matches
	 * the URLs of any other as they are written.
	 */
	openedNames?: ((url: InternalUrl, context?: ResolveContext) => string[]) | null;
	/**
	 * Further names of the file `url` opens that take a lookup, such as those of other roots holding it; undefined when
	 * the lookup fails. Only a `gate: before` rule that names the scheme asks for them.
	 */
	otherNames?(url: InternalUrl, context?: ResolveContext): Promise<string[] | undefined>;
	/** The last segment that every name {@link otherNames} finds for `url` has; undefined when it can differ. */
	otherNamesEnd?(url: InternalUrl): string | undefined;
	/** All names {@link otherNames} can find for `url`, when they are known without the lookup; it tells which are true. */
	possibleNames?(url: InternalUrl): string[] | undefined;
	/** Mirror-edit hooks: present exactly when `spec.write.edits` is set (the router enforces this at registration). */
	readonly edit?: RemoteEditHooks;
	/**
	 * Optional autocomplete hook. Returns candidate completions for the
	 * host/path portion of a `scheme://` URL while the user composes a prompt.
	 *
	 * Implementations **MUST** be fast and local — this runs on every keystroke.
	 * Schemes backed by network or external CLIs (issue://, pr://, vault://,
	 * mcp://) omit it. The caller fuzzy-filters the returned set against the
	 * partially typed `query`, so handlers return their full (bounded) candidate
	 * list; `query` is provided only so handlers can scope expensive enumeration.
	 * `context.cwd`/`context.localProtocolOptions` carry the caller's working dir
	 * and session, for handlers whose candidates are project- or session-scoped
	 * (e.g. ssh:// hosts from a project `ssh.json`, local:// roots per session).
	 */
	complete?(query?: string, context?: ResolveContext): Promise<UrlCompletion[]>;
	/**
	 * Absolute path of the local file or directory backing `url`, without
	 * materializing content. Returns `null` when the URL has no local backing
	 * (virtual/remote target, extraction URL, or a missing entry without
	 * {@link LocateOptions.create}). Throws on malformed URLs and containment
	 * violations with the same messages `resolve` uses. Never touches the
	 * network; may run a local discovery CLI once (vault:// root lookup), so
	 * renderers only locate {@link SchemeSpec.linkable} schemes.
	 */
	locate?(url: InternalUrl, context?: ResolveContext, options?: LocateOptions): Promise<string | null>;
	/**
	 * Synchronous {@link locate} for renderers that cannot await (OSC 8 links
	 * while a tool call streams). Returns `undefined` when not resolvable
	 * synchronously; never throws.
	 */
	locateSync?(url: InternalUrl, context?: ResolveContext): string | undefined;
	/**
	 * Expand a virtual container URL (e.g. `omp://`) into its searchable
	 * leaf documents for `grep`/`find`. Leaf `url`s must round-trip through `resolve`.
	 */
	enumerate?(url: InternalUrl, context?: ResolveContext): Promise<Array<{ url: string; content: string }>>;
	/**
	 * Immediate structured children of a remote/virtual directory, without
	 * rendering listing text or materializing a local directory. Entry names
	 * are raw basenames; the URL filesystem encodes them when traversing.
	 */
	readDirectory?(url: InternalUrl, context?: ResolveContext): Promise<ShellFsDirEntry[]>;
	/**
	 * One-line system-prompt entry (rendered from `prompts/internal-urls/<scheme>.md`)
	 * when the scheme is usable in the session described by `host`; `undefined`
	 * omits the scheme. Schemes documented only by the tool that emits their URLs
	 * (conflict://, attachment://) omit this method.
	 */
	promptDoc?(host: SchemeHost): string | undefined;
	/**
	 * Sub-path, query and limit grammar the {@link promptDoc} line leaves out
	 * (rendered from `prompts/internal-urls/<scheme>-reference.md`), served on demand
	 * at `help://read/urls`. Reads cheap process facts only; `undefined` omits the scheme.
	 */
	promptReference?(): string | undefined;
}
