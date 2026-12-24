/**
 * Protocol handler for `ssh://host/path` URLs.
 *
 * Resolves a remote text file or directory listing on a pre-configured SSH host — or any
 * destination OpenSSH can resolve itself (e.g. a `~/.ssh/config` alias) — for
 * the read, search, and write tools, reusing the shared ControlMaster
 * connection in `../ssh/connection-manager`.
 *
 * A remote path resolves to a UTF-8 text file (≤ 1 MiB) or, when it is a
 * directory, a one-level listing. Binary/non-UTF-8 or oversized files are
 * rejected with an explicit error. This handler exposes no `sourcePath`;
 * structured directory entries let the URL filesystem traverse remote
 * contents without ever searching the rendered listing text.
 *
 * `loadCapability` is imported from `../capability` (not the `../discovery`
 * barrel) on purpose — pulling the barrel here would route
 * `path-utils -> internal-urls -> ssh-protocol -> discovery -> path-utils` and
 * eager-load every provider on any `path-utils` import. Runtime bootstraps the
 * SSH provider via `import "./discovery"` (sdk.ts) / `initializeWithSettings`
 * (main.ts) before any tool resolves.
 */
import { type ShellFsDirEntry, ShellFsFileType } from "@oh-my-pi/pi-natives";
import { $which } from "@oh-my-pi/pi-utils";
import * as capability from "../capability";
import { type SSHHost, sshCapability } from "../capability/ssh";
import type { ScopeLike } from "../config/registry";
import type { SSHConnectionTarget } from "../ssh/connection-manager";
import { cfgSshMultiplexing } from "../ssh/settings";
import {
	listRemoteDir,
	peekRemoteHomeDirectory,
	RemoteEditPathError,
	type RemoteFileReadResult,
	type RemotePathKind,
	readRemoteFile,
	readRemoteFileForEdit,
	RemoteFileChangedError,
	remoteHomeDirectory,
	sshTargetKey,
	statRemotePath,
	updateRemoteFileIfUnchanged,
	writeRemoteFile,
} from "../ssh/file-transfer";
import sshDoc from "../prompts/internal-urls/ssh.md" with { type: "text" };
import sshReferenceDoc from "../prompts/internal-urls/ssh-reference.md" with { type: "text" };
import { decodeUtf8Text } from "../tools/read-format";
import { contentTypeForPath, formatDirectoryListing } from "./filesystem-resource";
import { posixCksum, RemoteEditConflictError, RemoteEditMissingError } from "./remote-edit";
import type {
	InternalResource,
	InternalUrl,
	ProtocolHandler,
	RemoteEditHooks,
	RemoteEditLocation,
	ResolveContext,
	SchemeSpec,
	UrlCompletion,
	WriteContext,
} from "./types";

/** Largest remote text file `ssh://` will materialize (mirrors the local:// cap). */
const SSH_TEXT_MAX_BYTES = 1024 * 1024;

/**
 * Remote absolute path from the URL. Uses `rawPathname` (pre-normalization) so
 * `..`/`//` and percent-escapes survive verbatim to the remote shell; the
 * authority (host/user/port) stays on the WHATWG fields, which preserve case for
 * the non-special `ssh` scheme.
 */
function parseRemotePath(url: InternalUrl): { homeRelative: boolean; decoded: string } {
	// `?`/`#` are URL delimiters, so parseInternalUrl strips them from the path
	// (`ssh://h/tmp/a?draft` → `/tmp/a`). Reject the unsupported suffix instead of
	// silently operating on the truncated path; a literal `?`/`#` in a filename
	// must be percent-encoded (`%3F`/`%23`).
	if (url.search) {
		throw new Error(
			`ssh:// does not support URL query strings; percent-encode a literal '?' as %3F in the path: ${url.href}`,
		);
	}
	if (url.hash) {
		throw new Error(
			`ssh:// does not support URL fragments; percent-encode a literal '#' as %23 in the path: ${url.href}`,
		);
	}
	const raw = url.rawPathname ?? url.pathname;
	// Only a literal URI /~ or /~/ opts into HOME resolution. Decoding first
	// would accidentally expand an absolute literal /%7E/ path too.
	const homeRelative = raw === "/~" || raw.startsWith("/~/");
	let decoded: string;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		throw new Error(`Invalid URL encoding in ssh:// path: ${url.href}`);
	}
	if (!decoded) {
		throw new Error(
			"ssh:// requires an absolute path, e.g. ssh://host/etc/hosts or ssh://host/ for the root directory",
		);
	}
	if (!homeRelative && raw.startsWith("/~") && !decoded.startsWith("/~/")) {
		throw new Error("ssh://: named-user /~user paths are unsupported; use /~/ for the connected account's HOME");
	}
	return { homeRelative, decoded };
}

/** Decode a URL user or host as the connection does; one with a malformed escape stays as written. */
function decodeAuthorityPart(part: string): string {
	try {
		return decodeURIComponent(part);
	} catch {
		return part;
	}
}

/**
 * The names of the remote file `url` opens on `host` as `user`, both decoded. Its `..` segments stay, since the remote
 * resolves them after symlinks. As in {@link canonicalSshUrl}, only a literal `/~` is HOME; an `@` or `:` within the
 * user or host stays encoded too, as a literal one splits off a user or port.
 */
function remoteNames(url: InternalUrl, user: string, host: string): string[] {
	const { homeRelative, decoded } = parseRemotePath(url);
	let path = decoded.replace(/\/(?:\.?\/)+/g, "/").replace(/\/\.?$/, "");
	if (!homeRelative && path.startsWith("/~")) path = `/%7E${path.slice(2)}`;
	// Only the remote knows whether this is a directory, which has the same names with and without its final slash.
	const paths = path ? [path, `${path}/`] : ["/"];
	const encoded = (part: string) =>
		part.startsWith("[") ? part : part.replace(/[@:/%]/g, char => encodeURIComponent(char));
	const login = user && `${encoded(user)}@`;
	// Without a port SSH uses 22, unless its configuration names another; the gate then judges a call too many.
	const ports = !url.port || url.port === "22" ? ["", ":22"] : [`:${url.port}`];
	const hosts = new Set([encoded(host), encoded(host.toLowerCase())]);
	return paths.flatMap(file => [...hosts].flatMap(name => ports.map(port => `ssh://${login}${name}${port}${file}`)));
}

/** The HOME-relative `decoded` path (`/~/x`) below `home`. */
function joinRemoteHome(home: string, decoded: string): string {
	// Concatenate rather than normalize: remote .. and symlink semantics
	// belong to the remote filesystem, not the local path library.
	return `${home.replace(/\/+$/, "")}${decoded.slice(2)}` || "/";
}

/**
 * Remote absolute path from the URL. Uses `rawPathname` (pre-normalization) so
 * `..`/`//` and percent-escapes survive verbatim to the remote shell; the
 * authority (host/user/port) stays on the WHATWG fields, which preserve case for
 * the non-special `ssh` scheme.
 */
async function remotePathFromUrl(url: InternalUrl, target: SSHConnectionTarget, signal?: AbortSignal): Promise<string> {
	const { homeRelative, decoded } = parseRemotePath(url);
	return homeRelative ? joinRemoteHome(await remoteHomeDirectory(target, { signal }), decoded) : decoded;
}

/**
 * `ssh://<authority as written>/<absolute path>`, each path segment
 * percent-encoded, so every path spelling of one remote file (`/~/x`,
 * `/home/u/x`, `/home/u/%78`) reads back under one URL. A literal leading `~`
 * segment stays encoded (`/%7E`): `/~` spells HOME. The authority keeps its
 * case, so writes go back through the alias as written; mirrors are keyed by
 * {@link sshEditLocation} instead.
 */
function canonicalSshUrl(url: InternalUrl, absolute: string): string {
	const authority = /^ssh:\/\/([^/?#]*)/i.exec(url.rawHref ?? url.href)?.[1] ?? url.host;
	let path = absolute.split("/").map(encodeURIComponent).join("/");
	if (path.startsWith("/~")) path = `/%7E${path.slice(2)}`;
	return `ssh://${authority}${path}`;
}

/**
 * The edit location of `absolute` on the destination `url` resolved to: keyed by
 * that destination and the absolute path, so authorities that differ only in case
 * (`ssh://Prod/x`, `ssh://prod/x`) share one mirror and one tag.
 */
function sshEditLocation(url: InternalUrl, target: SSHConnectionTarget, absolute: string): RemoteEditLocation {
	return { url: canonicalSshUrl(url, absolute), target: sshTargetKey(target), path: absolute };
}

/** UTF-8 text of `bytes` with any BOM kept, so a mirror edit writes it back; `null` for binary/non-UTF-8 bytes. */
function decodeEditableText(bytes: Uint8Array): string | null {
	if (bytes.indexOf(0) !== -1) return null;
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		return null;
	}
}

/** Model-facing refusal for an edit transfer on `url`. */
function editTransferError(error: unknown, url: string): unknown {
	if (error instanceof RemoteFileChangedError) return new RemoteEditConflictError(url);
	if (!(error instanceof RemoteEditPathError)) return error;
	switch (error.kind) {
		case "missing":
			return new RemoteEditMissingError(url);
		case "symlink":
			return new Error(
				`${url} is a symbolic link${error.linkTarget ? ` to ${error.linkTarget}` : ""}; edit does not write through symbolic links. Edit the link's target instead.`,
			);
		case "directory":
			return new Error(`${url} is a directory`);
		case "special":
			return new Error(`${url} is not a regular file (FIFO, socket, or device)`);
	}
}

/** Load the configured SSH hosts from the `ssh` capability (`ssh.json` files and `~/.ssh/config` aliases). */
export async function loadConfiguredHosts(cwd?: string): Promise<SSHHost[]> {
	const { items } = await capability.loadCapability<SSHHost>(sshCapability.id, cwd ? { cwd } : {});
	return items;
}

/** One-line address for a host, e.g. `deploy@10.0.0.1:2222`. */
export function hostAddress(host: SSHHost): string {
	return `${host.username ? `${host.username}@` : ""}${host.host}${host.port ? `:${host.port}` : ""}`;
}

/** Render the configured-host index for a bare `ssh://` read (markdown with per-host links). */
function formatHostIndex(hosts: readonly SSHHost[]): string {
	if (hosts.length === 0) {
		return "# SSH hosts\n\nNo SSH hosts are configured. Add hosts to an `ssh.json` capability file or as `Host` entries in `~/.ssh/config`, or read `ssh://<host>/<path>` with any destination OpenSSH can resolve.\n";
	}
	const lines = hosts.map(host => {
		const addr = hostAddress(host);
		const suffix = addr === host.name ? "" : ` — \`${addr}\``;
		const desc = host.description ? ` (${host.description})` : "";
		return `- [${host.name}](ssh://${encodeURIComponent(host.name)}/)${suffix}${desc}`;
	});
	return `# SSH hosts\n\n${hosts.length} configured host${hosts.length === 1 ? "" : "s"}:\n\n${lines.join("\n")}\n`;
}

/**
 * Resolve the URL authority to an SSH connection target. With no explicit
 * user/port, the full DECODED authority (`url.rawHost`) is matched against a
 * configured host name, so percent-encoded reserved-char aliases (e.g.
 * `alice%40prod` → `alice@prod`) resolve correctly. A literal `user@`/`:port`
 * in the URL is an override: it is rejected on a configured name that pins its
 * own destination (the ControlMaster/host-info caches key on `name` alone) and
 * otherwise treated as an opaque OpenSSH destination, so `~/.ssh/config`
 * aliases take overrides the way `ssh -p 2222 root@alias` does.
 */
async function resolveDestination(url: InternalUrl, cwd?: string): Promise<SSHConnectionTarget> {
	// `parseInternalUrl` falls back to a lenient regex parse when WHATWG `new URL`
	// rejects the input. For ssh:// that only happens on a malformed authority — an
	// invalid or out-of-range port (`prod:abc`, `host:65536`) or a bad IPv6 literal —
	// which would otherwise be mis-read as an opaque host and silently connect to the
	// default port. Reject it before resolving.
	if (!URL.canParse(url.href)) {
		throw new Error(`ssh://: invalid host or port in "${url.href}"; use ssh://host[:1-65535]/<absolute-path>`);
	}
	// WHATWG `hostname` is bracketed only for a *valid* IPv6 literal, so a bracketed
	// host is unambiguously IPv6 — hand OpenSSH the bare address. Percent-encoded
	// bracketed aliases (e.g. `%5Bprod%3A2222%5D`) keep their literal brackets in the
	// decoded `rawHost`, so they are matched and forwarded verbatim, never stripped.
	const bareHost = url.hostname;
	const rawAuthority = url.rawHost || bareHost;
	if (!bareHost && !rawAuthority) {
		throw new Error("ssh:// requires a host: ssh://<host>/<absolute-path>");
	}
	// `decodeOr` fails open, so a malformed percent-escape (`%ZZ`) in the authority
	// would otherwise pass the canonical check below and reach OpenSSH literally.
	// Reject it up front — the path decoder fails closed for the same bad escapes.
	for (const part of [url.username, bareHost]) {
		if (part.includes("%")) {
			try {
				decodeURIComponent(part);
			} catch {
				throw new Error(`ssh://: invalid percent-escape in authority "${url.href}"`);
			}
		}
	}
	if (url.password) {
		throw new Error(
			"ssh://: password authentication is not supported; ssh:// uses key/agent auth — drop the ':<password>' from the URL",
		);
	}
	const isIpv6Literal = bareHost.startsWith("[") && bareHost.endsWith("]");
	const sshHost = isIpv6Literal ? bareHost.slice(1, -1) : bareHost;
	const username = url.username || undefined;
	const port = url.port ? Number(url.port) : undefined;
	if (port === 0) {
		throw new Error("ssh://: port 0 is not a valid SSH port; use ssh://host:<1-65535>/<path> or omit the port");
	}
	// An empty port (`ssh://prod:/path`, `ssh://user@host:/path`, including
	// percent-encoded authority parts) parses cleanly with `url.port === ""`, so it
	// slips past the malformed-authority guard and would be read as "no port" —
	// silently using the default/configured target. `url.rawHost` is the decoded
	// authority and uniquely retains the trailing `:`; comparing it to the decoded
	// host (+ user) catches the empty port, while a percent-encoded alias like
	// `prod%3A` (whose decoded host already ends in `:`) reconstructs to `prod::`
	// and is left alone.
	const decodeOr = (s: string): string => {
		try {
			return decodeURIComponent(s);
		} catch {
			return s;
		}
	};
	if (port === undefined && url.rawHost === `${username ? `${decodeOr(username)}@` : ""}${decodeOr(bareHost)}:`) {
		throw new Error(`ssh://: empty port in "${url.href}"; use ssh://host:<1-65535>/<path> or drop the colon`);
	}
	// A literal but empty userinfo (`ssh://@host`) sets username to "" — WHATWG drops
	// the `@` from hostname, but rawHost keeps the leading `@`. A percent-encoded
	// alias like `%40prod` decodes to `@prod` in rawHost too, but its hostname keeps
	// `%40`, so the reconstruction is `@@prod` and is left alone.
	if (username === undefined && url.rawHost === `@${decodeOr(bareHost)}${port !== undefined ? `:${port}` : ""}`) {
		throw new Error(`ssh://: empty username in "${url.href}"; drop the leading '@' or provide a username before it`);
	}
	// Backstop for any remaining stray/empty authority marker the explicit checks
	// above do not name — notably an empty password (`ssh://user:@host`, `ssh://:@host`,
	// where `url.password === ""`). `rawHost` keeps the literal marker, so it differs
	// from the canonical decoded `[user@]host[:port]` WHATWG actually parsed. Every
	// valid authority — including percent-encoded reserved-char aliases — reconstructs
	// to exactly `rawHost`, so only malformed userinfo trips this.
	const canonicalAuthority = `${url.username ? `${decodeOr(url.username)}@` : ""}${decodeOr(bareHost)}${port !== undefined ? `:${port}` : ""}`;
	if (url.rawHost !== canonicalAuthority) {
		throw new Error(
			`ssh://: unsupported or malformed authority in "${url.href}"; use ssh://[user@]host[:1-65535]/<absolute-path>`,
		);
	}
	const items = await loadConfiguredHosts(cwd);

	// A literal user/port in the URL is an authority override. A configured alias
	// that pins its destination is addressed only by its (percent-encoded) name —
	// an override would be ambiguous, so reject it. An entry that only names an
	// OpenSSH destination (a `~/.ssh/config` alias: host === name, nothing pinned)
	// means the same thing as the opaque target, so the override goes to OpenSSH.
	if (username || port !== undefined) {
		const decodedBareHost = decodeOr(bareHost);
		const pinned = items.some(
			entry =>
				(entry.name === bareHost || entry.name === decodedBareHost) &&
				!(
					entry.host === entry.name &&
					entry.username === undefined &&
					entry.port === undefined &&
					entry.keyPath === undefined &&
					entry.compat === undefined
				),
		);
		if (pinned) {
			throw new Error(
				`ssh://: user/port overrides are not allowed for the configured host "${decodedBareHost}"; use ssh://${bareHost}/<path> or an unconfigured hostname`,
			);
		}
		const sshUser = username ? decodeOr(username) : undefined;
		const sshTargetHost = decodeOr(sshHost);
		const name = `${sshUser ? `${sshUser}@` : ""}${sshTargetHost}${port !== undefined ? `:${port}` : ""}`;
		return { name, host: sshTargetHost, username: sshUser, port };
	}

	// No explicit user/port: match the full decoded authority against a
	// configured name (so an encoded reserved-char alias resolves correctly).
	const match = items.find(entry => entry.name === rawAuthority) ?? items.find(entry => entry.name === bareHost);
	if (match) {
		return {
			name: match.name,
			host: match.host,
			username: match.username,
			port: match.port,
			keyPath: match.keyPath,
			compat: match.compat,
		};
	}
	// Opaque OpenSSH destination (plain ~/.ssh/config alias, or any resolvable host).
	return { name: rawAuthority, host: isIpv6Literal ? sshHost : rawAuthority };
}

/** {@link resolveDestination} plus the caller's `ssh.multiplexing` opt-out (#17532). */
async function resolveTarget(
	url: InternalUrl,
	cwd: string | undefined,
	scope: ScopeLike | undefined,
): Promise<SSHConnectionTarget> {
	const target = await resolveDestination(url, cwd);
	// Without a caller scope only the env var can opt out.
	const multiplexing = scope ? cfgSshMultiplexing.get(scope) : cfgSshMultiplexing.envValue() !== false;
	return multiplexing ? target : { ...target, multiplexing: false };
}

export class SshProtocolHandler implements ProtocolHandler {
	readonly scheme = "ssh";
	readonly spec: SchemeSpec = {
		backing: "remote",
		selectors: "lines",
		portAuthority: true,
		immutable: false,
		readTier: "exec",
		write: { via: "handler", payload: "text", scope: "workspace", tier: () => "exec", edits: "update" },
	};

	/**
	 * `edit` patches a local mirror keyed by the resolved destination and the
	 * absolute path: it fetches the file and its checksum only once the edit runs,
	 * and writes back in place only while the remote bytes still match what it fetched.
	 */
	readonly edit: RemoteEditHooks = {
		locate: async (url, context, options) => {
			const target = await resolveTarget(url, context?.cwd, context?.settings);
			const { homeRelative, decoded } = parseRemotePath(url);
			if (!homeRelative) return sshEditLocation(url, target, decoded);
			const home = options?.localOnly
				? peekRemoteHomeDirectory(target)
				: await remoteHomeDirectory(target, { signal: context?.signal });
			if (home === undefined) return undefined;
			return sshEditLocation(url, target, joinRemoteHome(home, decoded));
		},
		fetch: async (url, context) => {
			const target = await resolveTarget(url, context?.cwd, context?.settings);
			const remotePath = await remotePathFromUrl(url, target, context?.signal);
			const location = sshEditLocation(url, target, remotePath);
			const canonical = location.url;
			let file: RemoteFileReadResult;
			try {
				file = await readRemoteFileForEdit(target, remotePath, {
					maxBytes: SSH_TEXT_MAX_BYTES,
					signal: context?.signal,
				});
			} catch (error) {
				throw editTransferError(error, canonical);
			}
			if (file.truncated) {
				throw new Error(
					`${canonical} exceeds the 1 MiB limit; ssh:// edits text files up to 1 MiB — use an sshfs mount for larger files`,
				);
			}
			const content = decodeEditableText(file.bytes);
			if (content === null)
				throw new Error(`${canonical} is a binary or non-UTF-8 file; ssh:// edits UTF-8 text only`);
			return { ...location, content, checksum: posixCksum(file.bytes) };
		},
		update: async (url, content, checksum, context) => {
			const target = await resolveTarget(url, context?.cwd, context?.session);
			const remotePath = await remotePathFromUrl(url, target, context?.signal);
			try {
				await updateRemoteFileIfUnchanged(target, remotePath, new TextEncoder().encode(content), checksum, {
					signal: context?.signal,
				});
			} catch (error) {
				throw editTransferError(error, canonicalSshUrl(url, remotePath));
			}
		},
	};

	openedNames(url: InternalUrl): string[] {
		return remoteNames(url, decodeAuthorityPart(url.username), decodeAuthorityPart(url.hostname));
	}

	/** `ssh://root%40host` connects as `ssh://root@host` does, unless a configured host has that name. */
	async otherNames(url: InternalUrl, context?: ResolveContext): Promise<string[]> {
		const user = decodeAuthorityPart(url.username);
		const host = decodeAuthorityPart(url.hostname);
		const destination = user ? `${user}@${host}` : host;
		const at = destination.lastIndexOf("@");
		if (at <= 0) return [];
		if ((await loadConfiguredHosts(context?.cwd)).some(entry => entry.name === destination)) return [];
		return user
			? remoteNames(url, "", destination)
			: remoteNames(url, destination.slice(0, at), destination.slice(at + 1));
	}

	/** Advertised only when an `ssh` client is on PATH. */
	promptDoc(): string | undefined {
		return $which("ssh") ? sshDoc.trim() : undefined;
	}

	promptReference(): string | undefined {
		return $which("ssh") ? sshReferenceDoc.trim() : undefined;
	}

	async resolve(url: InternalUrl, context?: ResolveContext): Promise<InternalResource> {
		// Bare `ssh://` (or `ssh:///`) with no host lists the configured hosts. A
		// host-less URL that still carries a path (`ssh:///etc/hosts`) is malformed —
		// reject it instead of silently dropping the path and listing hosts.
		if (!(url.rawHost || url.hostname)) {
			const rawPath = url.rawPathname ?? url.pathname;
			if (rawPath && rawPath !== "/") {
				throw new Error(
					`ssh:// requires a host before the path: ssh://<host>${rawPath} (host-less ssh://${rawPath} is not valid)`,
				);
			}
			return this.#resolveHostIndex(url, context?.cwd);
		}
		const target = await resolveTarget(url, context?.cwd, context?.settings);
		const remotePath = await remotePathFromUrl(url, target, context?.signal);
		// Classify before reading. A FIFO with no writer would block `head` until the
		// timeout, and a device (e.g. /dev/zero) would stream the whole probe, so a
		// special file must fail fast. Only a regular file is read; a directory lists.
		// `missing`/stat-failure falls through to the read so its original remote stderr
		// (e.g. "No such file or directory") still surfaces.
		let kind: RemotePathKind | undefined;
		try {
			kind = await statRemotePath(target, remotePath, { signal: context?.signal });
		} catch {
			// stat failed (host/connection issue) — fall through; the read gives a clearer error.
		}
		if (kind === "directory") {
			return this.#resolveDirectory(target, remotePath, url, context?.signal, context?.skipDirectoryListing);
		}
		if (kind === "other") {
			throw new Error(
				`ssh://: ${remotePath} is not a regular file (FIFO, socket, or device); ssh:// reads UTF-8 text files only — use \`bash\` with a remote SSH command for special files`,
			);
		}
		const fileResult = await readRemoteFile(target, remotePath, {
			maxBytes: SSH_TEXT_MAX_BYTES,
			signal: context?.signal,
		});
		if (fileResult.truncated) {
			throw new Error(
				`ssh://: ${remotePath} exceeds the 1 MiB limit; ssh:// supports text files up to 1 MiB — use an sshfs mount for larger files`,
			);
		}
		const content = decodeUtf8Text(fileResult.bytes);
		if (content === null) {
			throw new Error(
				`ssh://: ${remotePath} is a binary or non-UTF-8 file; ssh:// supports UTF-8 text only — use \`bash\` with a remote SSH command or an \`sshfs\` mount`,
			);
		}
		// No `sourcePath`: keeps search on the virtual-resource path so the
		// displayed/searched resource stays `ssh://…` instead of a temp path.
		return {
			url: url.href,
			content,
			contentType: contentTypeForPath(remotePath),
			size: fileResult.bytes.length,
		};
	}

	/** Resolve a remote directory to a rendered one-level listing for read. */
	async #resolveDirectory(
		target: SSHConnectionTarget,
		remotePath: string,
		url: InternalUrl,
		signal?: AbortSignal,
		skipListing?: boolean,
	): Promise<InternalResource> {
		// Metadata consumers need only the directory shape, not its rendered text.
		const entries = skipListing ? undefined : await listRemoteDir(target, remotePath, { signal });
		const content = entries
			? formatDirectoryListing(
					entries.map(entry => ({
						name: entry.name,
						isDirectory: entry.fileType === ShellFsFileType.Dir,
					})),
				)
			: "";
		return {
			url: url.href,
			content,
			contentType: "text/plain",
			size: Buffer.byteLength(content, "utf-8"),
			immutable: true,
			isDirectory: true,
		};
	}

	/** Immediate remote entries for native traversal; paths and results remain ssh:// URLs. */
	async readDirectory(url: InternalUrl, context?: ResolveContext): Promise<ShellFsDirEntry[]> {
		const target = await resolveTarget(url, context?.cwd, context?.settings);
		const remotePath = await remotePathFromUrl(url, target, context?.signal);
		return listRemoteDir(target, remotePath, { signal: context?.signal });
	}

	/** Resolve a bare `ssh://` to a listing of configured hosts (immutable; plain virtual text, so `search` can still grep host names). */
	async #resolveHostIndex(url: InternalUrl, cwd?: string): Promise<InternalResource> {
		const content = formatHostIndex(await loadConfiguredHosts(cwd));
		return {
			url: url.href,
			content,
			contentType: "text/markdown",
			size: Buffer.byteLength(content, "utf-8"),
			immutable: true,
		};
	}

	/** Autocomplete the host segment of `ssh://` with the configured SSH hosts. */
	async complete(_query?: string, context?: ResolveContext): Promise<UrlCompletion[]> {
		const hosts = await loadConfiguredHosts(context?.cwd);
		return hosts.map(host => ({
			value: encodeURIComponent(host.name),
			label: host.name,
			description: host.description ?? hostAddress(host),
		}));
	}

	async write(url: InternalUrl, content: string, context?: WriteContext): Promise<void> {
		const target = await resolveTarget(url, context?.cwd, context?.session);
		const remotePath = await remotePathFromUrl(url, target, context?.signal);
		await writeRemoteFile(target, remotePath, new TextEncoder().encode(content), { signal: context?.signal });
	}
}
