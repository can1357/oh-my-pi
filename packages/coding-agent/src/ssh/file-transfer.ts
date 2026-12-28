/**
 * Byte-preserving remote file I/O over the shared SSH ControlMaster connection.
 *
 * Unlike `executeSSH` (which truncates/sanitizes through an OutputSink) and
 * `runSshCaptureSync` (which `.trim()`s output), these helpers move raw bytes so
 * `ssh://` reads/writes round-trip exactly — leading/trailing whitespace, tabs,
 * and final newlines are preserved.
 */
import { type ShellFsDirEntry, ShellFsFileType } from "@oh-my-pi/pi-natives";
import { ConcatSink, ptree, untilAborted } from "@oh-my-pi/pi-utils";
import { buildRemoteCommand, ensureConnection, ensureHostInfo, type SSHConnectionTarget } from "./connection-manager";
import { quotePosixArgument } from "../utils/shell-quote";
import { wrapInPosixShell } from "./utils";

/** Per-operation timeout for remote transfers (matches the ssh tool's grep window). */
const DEFAULT_TIMEOUT_MS = 30_000;

/** Successful HOME lookups, separated by the full host/account connection identity. */
const remoteHomes = new Map<string, string>();

/** Refuse rather than silently truncate a directory's searchable scope. */
const DIRECTORY_MAX_BYTES = 1024 * 1024;
const REMOTE_FILE_TYPES = new Set<string>(Object.values(ShellFsFileType));

/**
 * Ensure the ControlMaster connection and pick the verified POSIX shell to
 * run transfer commands under. Returns the shell name so the caller can
 * wrap its snippet in `<shell> -c '…'`; OpenSSH otherwise hands the command
 * to the user's login shell, which on fish/csh/tcsh hosts can't parse our
 * `if [ … ]; then …` constructs (#3719).
 *
 * Windows hosts are refused up front — `ssh://` runs `head`/`cat`/`mv`/`test`
 * directly and cmd/powershell can't drive those. Everywhere else, we require
 * a non-empty `transferShell` (set by `probeHostInfo` after `sh -lc` /
 * `bash -lc` / `zsh -lc` round-trips a marker against the remote).
 */
async function ensurePosixRemote(target: SSHConnectionTarget): Promise<"sh" | "bash" | "zsh"> {
	await ensureConnection(target);
	const info = await ensureHostInfo(target);
	if (info.os === "windows") {
		throw new Error(
			`ssh://: ${target.name} is a Windows host; ssh:// supports POSIX remotes only (head/cat/mv) — use \`bash\` with a remote SSH command for Windows hosts`,
		);
	}
	if (!info.transferShell) {
		throw new Error(
			`ssh://: ${target.name} has no verified POSIX shell for ssh:// read/write — none of sh/bash/zsh round-tripped a capability probe (use \`bash\` with a remote SSH command for this host)`,
		);
	}
	return info.transferShell;
}

export interface RemoteFileReadOptions {
	/** Maximum bytes to materialize; the helper fetches one extra byte to detect truncation. */
	maxBytes: number;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface RemoteFileReadResult {
	/** Raw file bytes, capped at `maxBytes`. */
	bytes: Uint8Array;
	/** True when the remote file was larger than `maxBytes` (`bytes` is the prefix). */
	truncated: boolean;
}

export interface RemoteFileWriteOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
}

/**
 * Identity of the host account `target` connects to: the one key the HOME cache
 * and `ssh://` edit mirrors share. The alias name is a label, not part of the
 * identity, and the host is compared without case (DNS names are, and OpenSSH
 * lowercases the destination before matching `Host` patterns), so `ssh://Prod`
 * and `ssh://prod` share one key. The account name stays case-sensitive.
 */
export function sshTargetKey(target: SSHConnectionTarget): string {
	return JSON.stringify([target.host.toLowerCase(), target.username, target.port, target.keyPath]);
}

/**
 * Spawn `remoteCommand` on `target` over ssh, piping `stdin` when given, bounded by the caller's signal
 * and timeout (default {@link DEFAULT_TIMEOUT_MS}).
 */
async function spawnSshCommand(
	target: SSHConnectionTarget,
	remoteCommand: string,
	opts: { signal?: AbortSignal; timeoutMs?: number },
	stdin?: Uint8Array,
): Promise<ptree.ChildProcess> {
	const args = await buildRemoteCommand(target, remoteCommand, stdin ? { allowStdin: true } : undefined);
	return ptree.spawn(["ssh", ...args], {
		...(stdin ? { stdin } : {}),
		signal: ptree.combineSignals(opts.signal, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
	});
}

/** Everything `child` prints until it exits cleanly; throws `tooLarge` past `maxBytes`. */
async function readOutput(child: ptree.ChildProcess, maxBytes: number, tooLarge: string): Promise<Uint8Array> {
	const buffer = new ConcatSink();
	let size = 0;
	for await (const chunk of child.proc.stdout) {
		size += chunk.length;
		if (size > maxBytes) throw new Error(tooLarge);
		buffer.append(chunk);
	}
	await child.exitedCleanly;
	return buffer.flush() ?? new Uint8Array();
}

/**
 * Output of the POSIX shell `script` on `target`. The caller quotes every value it puts into the script.
 * It goes over stdin, as a login shell like fish reads the nested quotes of a `-c` argument differently;
 * the commands in it get an empty stdin.
 * Throws `ptree.NonZeroExitError` with the script's status, and an error past `maxBytes` of output.
 */
export async function runRemoteCommand(
	target: SSHConnectionTarget,
	script: string,
	opts: RemoteFileReadOptions,
): Promise<Uint8Array> {
	const shell = await untilAborted(opts.signal, () => ensurePosixRemote(target));
	const input = new TextEncoder().encode(`{ ${script}\n} </dev/null\n`);
	using child = await spawnSshCommand(target, `${shell} -s`, opts, input);
	return await readOutput(child, opts.maxBytes, `ssh://: the output of ${target.name} is too large`);
}

/** Resolve the remote account's HOME without shell-expanding any caller-supplied path. */
export async function remoteHomeDirectory(
	target: SSHConnectionTarget,
	opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<string> {
	opts.signal?.throwIfAborted();
	const key = sshTargetKey(target);
	const cached = remoteHomes.get(key);
	if (cached !== undefined) return cached;
	const shell = await ensurePosixRemote(target);
	using child = await spawnSshCommand(target, wrapInPosixShell(shell, `printf '%s' "$HOME"`), opts);
	const home = new TextDecoder("utf-8", { fatal: true }).decode(await child.bytes());
	await child.exitedCleanly;
	if (!home.startsWith("/") || home.includes("\0")) {
		throw new Error(`ssh://: ${target.name} did not return an absolute remote HOME`);
	}
	remoteHomes.set(key, home);
	return home;
}

/** The cached HOME of `target`'s account, without contacting the host; `undefined` before the first lookup. */
export function peekRemoteHomeDirectory(target: SSHConnectionTarget): string | undefined {
	return remoteHomes.get(sshTargetKey(target));
}

/** Remote exit status `readRemoteFile` reserves for "nothing at the path" (sysexits `EX_NOINPUT`). */
const REMOTE_MISSING_EXIT = 66;
/** Edit transfers: the file's checksum no longer matches the fetched bytes (sysexits `EX_DATAERR`). */
const REMOTE_CHANGED_EXIT = 65;
/** Edit transfers: the path is a symbolic link; stdout carries its target (80s: no sysexits meaning). */
const REMOTE_SYMLINK_EXIT = 81;
/** Edit transfers: the path is a directory. */
const REMOTE_DIRECTORY_EXIT = 82;
/** Edit transfers: the path is a special file (FIFO, socket, device). */
const REMOTE_SPECIAL_EXIT = 83;

/** Why an edit transfer refused its path. `linkTarget` is set for `symlink` when the host reported it. */
export class RemoteEditPathError extends Error {
	constructor(
		readonly kind: "missing" | "symlink" | "directory" | "special",
		readonly linkTarget?: string,
	) {
		super(`remote edit refused: ${kind}`);
		this.name = "RemoteEditPathError";
	}
}

/** A guarded update found the file's checksum no longer matches the expected one; nothing was written. */
export class RemoteFileChangedError extends Error {
	constructor(readonly remotePath: string) {
		super(`${remotePath} changed on the remote host; nothing was written`);
		this.name = "RemoteFileChangedError";
	}
}

/**
 * Shell prelude for edit transfers on `$p`: exit with a reserved status unless
 * it names an existing regular file that is not a symbolic link (a link prints
 * its target first).
 */
const EDIT_REGULAR_FILE_GUARD =
	`if [ -L "$p" ]; then readlink -- "$p" 2>/dev/null; exit ${REMOTE_SYMLINK_EXIT}; fi; ` +
	`[ -e "$p" ] || exit ${REMOTE_MISSING_EXIT}; ` +
	`if [ -d "$p" ]; then exit ${REMOTE_DIRECTORY_EXIT}; fi; ` +
	`[ -f "$p" ] || exit ${REMOTE_SPECIAL_EXIT}; `;

/**
 * Map an edit transfer's reserved exit status to a {@link RemoteEditPathError} or,
 * for a checksum mismatch, a {@link RemoteFileChangedError}; other failures pass through.
 */
async function awaitEditTransfer(
	child: { exitedCleanly: Promise<unknown> },
	stdout: Uint8Array,
	remotePath: string,
): Promise<void> {
	try {
		await child.exitedCleanly;
	} catch (error) {
		if (!(error instanceof ptree.NonZeroExitError)) throw error;
		switch (error.exitCode) {
			case REMOTE_MISSING_EXIT:
				throw new RemoteEditPathError("missing");
			case REMOTE_SYMLINK_EXIT: {
				const target = new TextDecoder().decode(stdout).replace(/\n$/, "");
				throw new RemoteEditPathError("symlink", target || undefined);
			}
			case REMOTE_DIRECTORY_EXIT:
				throw new RemoteEditPathError("directory");
			case REMOTE_SPECIAL_EXIT:
				throw new RemoteEditPathError("special");
			case REMOTE_CHANGED_EXIT:
				throw new RemoteFileChangedError(remotePath);
		}
		throw error;
	}
}

/**
 * Fetch an existing regular file's bytes for an edit, refusing symbolic links,
 * directories, and special files ({@link RemoteEditPathError}) in the same
 * remote command that reads it. Fetches `maxBytes + 1` to detect truncation.
 */
export async function readRemoteFileForEdit(
	target: SSHConnectionTarget,
	remotePath: string,
	opts: RemoteFileReadOptions,
): Promise<RemoteFileReadResult> {
	const shell = await ensurePosixRemote(target);
	const command = `p=${quotePosixArgument(remotePath)}; ${EDIT_REGULAR_FILE_GUARD}exec head -c ${opts.maxBytes + 1} "$p"`;
	using child = await spawnSshCommand(target, wrapInPosixShell(shell, command), opts);
	const raw = await child.bytes();
	await awaitEditTransfer(child, raw, remotePath);
	const truncated = raw.length > opts.maxBytes;
	return { bytes: truncated ? raw.subarray(0, opts.maxBytes) : raw, truncated };
}

/**
 * Rewrite an existing regular file in place with `content`, only while its POSIX
 * `cksum` still equals `checksum`, in one remote command: stdin is staged into a
 * temp beside the file first, then the guard, the checksum comparison, and the
 * in-place copy run together. A mismatch ({@link RemoteFileChangedError}), a
 * symbolic link, or a non-regular path ({@link RemoteEditPathError}) leaves the
 * file untouched. The temp is created under `umask 077`, so the new contents of a
 * private file are never readable by other users while staged; the in-place copy
 * keeps the file's own mode.
 */
export async function updateRemoteFileIfUnchanged(
	target: SSHConnectionTarget,
	remotePath: string,
	content: Uint8Array,
	checksum: string,
	opts: RemoteFileWriteOptions,
): Promise<void> {
	const shell = await ensurePosixRemote(target);
	const tmp = quotePosixArgument(`${remotePath}.omp-tmp.${crypto.randomUUID()}`);
	const command =
		`p=${quotePosixArgument(remotePath)}; t=${tmp}; trap 'rm -f -- "$t"' 0; ` +
		`umask 077; cat > "$t" || exit 1; ` +
		EDIT_REGULAR_FILE_GUARD +
		// `read` splits the fields in every shell; `set -- $c` would not under zsh.
		`c=$(cksum < "$p" | { read -r crc size && printf '%s %s' "$crc" "$size"; }) || exit 1; ` +
		`[ "$c" = ${quotePosixArgument(checksum)} ] || exit ${REMOTE_CHANGED_EXIT}; ` +
		`cat "$t" > "$p"`;
	using child = await spawnSshCommand(target, wrapInPosixShell(shell, command), opts, content);
	const out = await child.bytes();
	await awaitEditTransfer(child, out, remotePath);
}

/**
 * Read a remote file's raw bytes. Fetches `maxBytes + 1` so the caller can
 * distinguish an exactly-`maxBytes` file from a larger (truncated) one.
 *
 * Throws an `ENOENT`-coded error when nothing exists at the path (the exit status
 * says so, which login-shell stdout noise cannot fake), and `ptree.NonZeroExitError`
 * (carrying the remote stderr tail) when the file is unreadable or the host is unreachable.
 */
export async function readRemoteFile(
	target: SSHConnectionTarget,
	remotePath: string,
	opts: RemoteFileReadOptions,
): Promise<RemoteFileReadResult> {
	const shell = await ensurePosixRemote(target);
	const p = quotePosixArgument(remotePath);
	// On a failed read, nothing at the path (not even a dangling symlink) exits with the reserved status;
	// `head`'s own stderr stays the message either way.
	const command =
		`head -c ${opts.maxBytes + 1} ${p} || { s=$?; ` +
		`if [ ! -e ${p} ] && [ ! -L ${p} ]; then exit ${REMOTE_MISSING_EXIT}; fi; exit $s; }`;
	using child = await spawnSshCommand(target, wrapInPosixShell(shell, command), opts);
	// Drain stdout before awaiting exit so a full pipe can't deadlock the child.
	const raw = await child.bytes();
	try {
		await child.exitedCleanly;
	} catch (error) {
		if (error instanceof ptree.NonZeroExitError && error.exitCode === REMOTE_MISSING_EXIT) {
			throw Object.assign(new Error(error.message, { cause: error }), { code: "ENOENT" });
		}
		throw error;
	}
	const truncated = raw.length > opts.maxBytes;
	return { bytes: truncated ? raw.subarray(0, opts.maxBytes) : raw, truncated };
}

/**
 * Write `content` to a remote file byte-exact. Stdin is always staged first into
 * a uniquely named temp in the destination directory (so the remote never blocks
 * on an unread pipe and a dropped connection lands in the temp, never the
 * destination). The destination then dictates the commit:
 *  - a directory — or a symlink to one, since the `-d` test follows links — is
 *    refused (a plain `mv tmp dir` would move the temp INTO it).
 *  - an existing non-symlink regular file is rewritten IN PLACE from the staged
 *    temp, preserving its inode and therefore its ordinary permission bits (a
 *    `0600` secret stays `0600` on overwrite), ACLs, xattrs, and hardlinks. The
 *    setuid/setgid bits may be cleared by the write (per POSIX). This commit is
 *    not fully atomic — a remote-side failure during the local temp->dest copy
 *    (e.g. the disk filling) can truncate the destination — but the slow network
 *    transfer has already landed in the temp, and the temp is removed on failure.
 *    It also needs write permission on the file itself (a read-only file is
 *    refused, not silently replaced).
 *  - an existing special file (FIFO/socket/device) is refused, not replaced.
 *  - anything else (a new path, a symlink to a non-directory, a dangling symlink)
 *    is committed with an atomic rename, which REPLACES a symlink with a regular
 *    file rather than writing through it (resolving the link target is not
 *    portable across the macOS/Linux hosts this stack supports).
 * Throws `ptree.NonZeroExitError` when the remote path is unwritable or the host
 * is unreachable.
 */
export async function writeRemoteFile(
	target: SSHConnectionTarget,
	remotePath: string,
	content: Uint8Array,
	opts: RemoteFileWriteOptions,
): Promise<void> {
	const shell = await ensurePosixRemote(target);
	if (remotePath.endsWith("/")) {
		throw new Error("ssh://: destination is a directory path (trailing '/'); ssh:// write requires a file path");
	}
	const dest = quotePosixArgument(remotePath);
	const tmp = quotePosixArgument(`${remotePath}.omp-tmp.${crypto.randomUUID()}`);
	// Stage stdin into the temp first (so the remote never blocks on an unread
	// pipe and a dropped connection lands in the temp, never the destination).
	// An EXIT trap removes the staged temp on every exit path (staging failure,
	// in-place success, refuse branches, or a failed rename). Commit by
	// destination kind: a directory (or symlink to one; `-d` follows links) is
	// refused; an existing non-symlink regular file is rewritten IN PLACE
	// (preserving inode, permission bits, ACLs, xattrs, hardlinks; setuid/setgid
	// may clear); an existing special file (FIFO/socket/device) is refused;
	// anything else (a new path or a symlink to a non-directory) uses temp+rename,
	// replacing such a symlink rather than writing through it.
	const command =
		`t=${tmp}; trap 'rm -f -- "$t"' 0; ` +
		`mkdir -p -- "$(dirname "$t")" && ` +
		`cat > "$t" && { ` +
		`if [ -d ${dest} ]; then echo 'ssh://: destination is a directory' >&2; exit 1; ` +
		`elif [ -f ${dest} ] && [ ! -L ${dest} ]; then cat "$t" > ${dest} || exit 1; ` +
		`elif [ -e ${dest} ] && [ ! -L ${dest} ]; then echo 'ssh://: destination is a special file (not a regular file)' >&2; exit 1; ` +
		`else mv "$t" ${dest}; fi; ` +
		`}`;
	using child = await spawnSshCommand(target, wrapInPosixShell(shell, command), opts, content);
	await child.exitedCleanly;
}

/** Classification of a remote path, used by the read handler's directory dispatch. */
export type RemotePathKind = "file" | "directory" | "other" | "missing";

/**
 * Classify a remote path with POSIX `test` (portable across Linux/BSD/macOS):
 * `directory`, regular `file`, `other` (special file), or `missing`.
 */
export async function statRemotePath(
	target: SSHConnectionTarget,
	remotePath: string,
	opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<RemotePathKind> {
	const shell = await ensurePosixRemote(target);
	const p = quotePosixArgument(remotePath);
	const command = `if [ -d ${p} ]; then echo directory; elif [ -f ${p} ]; then echo file; elif [ -e ${p} ]; then echo other; else echo missing; fi`;
	using child = await spawnSshCommand(target, wrapInPosixShell(shell, command), opts);
	const out = new TextDecoder().decode(await child.bytes()).trim();
	await child.exitedCleanly;
	return out === "directory" || out === "file" || out === "other" ? out : "missing";
}

/**
 * List immediate children as NUL-delimited type/name pairs, including dotfiles
 * and preserving whitespace/newlines in names. POSIX find's prune expression
 * limits traversal to one level; -exec passes names as argv, never shell text.
 * Read at most 1 MiB and refuse oversized listings instead of searching only
 * part of a directory. A find/cd failure propagates, not an empty listing.
 */
export async function listRemoteDir(
	target: SSHConnectionTarget,
	remotePath: string,
	opts: { signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<ShellFsDirEntry[]> {
	const shell = await ensurePosixRemote(target);
	const classify =
		`for p do ` +
		`if [ -L "$p" ]; then t=symlink; elif [ -d "$p" ]; then t=dir; ` +
		`elif [ -f "$p" ]; then t=file; elif [ -p "$p" ]; then t=fifo; ` +
		`elif [ -S "$p" ]; then t=socket; elif [ -c "$p" ]; then t=char; ` +
		`elif [ -b "$p" ]; then t=block; else continue; fi; ` +
		`printf '%s\\000%s\\000' "$t" "\${p#./}"; done`;
	const script =
		`cd ${quotePosixArgument(remotePath)} && ` +
		`LC_ALL=C find . ! -name . -prune -exec ${shell} -c ${quotePosixArgument(classify)} ${shell} {} +\n`;
	// The script goes over stdin: as a `-c` argument its nested quoting passes through the login shell first, which
	// fish and csh parse differently from POSIX shells.
	using child = await spawnSshCommand(target, `${shell} -s`, opts, new TextEncoder().encode(script));
	const listing = await readOutput(
		child,
		DIRECTORY_MAX_BYTES,
		"ssh://: directory listing exceeds the 1 MiB limit; use a narrower directory scope",
	);
	const fields = new TextDecoder("utf-8", { fatal: true }).decode(listing).split("\0");
	if (fields.pop() !== "" || fields.length % 2 !== 0) {
		throw new Error("ssh://: malformed directory listing (expected NUL-delimited type/name pairs)");
	}
	const entries: ShellFsDirEntry[] = [];
	for (let index = 0; index < fields.length; index += 2) {
		const fileType = fields[index];
		const name = fields[index + 1];
		if (!REMOTE_FILE_TYPES.has(fileType) || !name || name.includes("/") || name === "." || name === "..") {
			throw new Error("ssh://: invalid directory entry");
		}
		entries.push({ name, fileType: fileType as ShellFsFileType });
	}
	// JS sort is the order contract (mirrors buildDirectoryResource): dirs first, then by name.
	entries.sort(
		(a, b) =>
			Number(b.fileType === ShellFsFileType.Dir) - Number(a.fileType === ShellFsFileType.Dir) ||
			a.name.localeCompare(b.name),
	);
	return entries;
}
