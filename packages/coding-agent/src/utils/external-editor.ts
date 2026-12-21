/**
 * Utilities for launching an external text editor ($VISUAL / $EDITOR).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { $env, $which, errorMessage, isEnoent, logger, Snowflake } from "@oh-my-pi/pi-utils";

/**
 * Returns the user's preferred editor command, or a platform default.
 *
 * Resolution order:
 *   1. `$VISUAL`
 *   2. `$EDITOR`
 *   3. `notepad` on Windows (always present in `%SystemRoot%\System32`)
 *
 * POSIX returns `undefined` when neither variable is set so the caller can
 * surface a warning that nudges the user to configure one.
 */
export function getEditorCommand(): string | undefined {
	const configured = $env.VISUAL?.trim() || $env.EDITOR?.trim();
	if (configured) return configured;
	if (process.platform === "win32") return "notepad";
	return undefined;
}

/**
 * The editor command that opens a file in a Tern file block beside this pane and returns once that block
 * closes (`tern open --wait`, exiting 0 when saved or clean); undefined outside Tern (`TERN_EXE` unset).
 */
export function getTernEditorCommand(platform: NodeJS.Platform = process.platform): string | undefined {
	const tern = $env.TERN_EXE?.trim();
	if (!tern) return undefined;
	// `sh -c` expands `$`, backticks and `"` inside double quotes; single quotes keep the path literal.
	const quoted = platform === "win32" ? `"${tern}"` : `'${tern.replaceAll("'", `'\\''`)}'`;
	return `${quoted} open --wait --split right`;
}

/** Quiet time after a change to a live-edited file before it is read: an in-place save truncates, then writes. */
const LIVE_EDIT_SETTLE_MS = 50;

export interface OpenInEditorOptions {
	/** File extension for the temp file (default: ".md"). */
	extension?: string;
	/** Keep the file's trailing newline instead of trimming it from the returned text. */
	trimTrailingNewline?: boolean;
}

/** Subprocess argv and Windows quoting mode used to launch an external editor. */
export interface EditorSpawnCommand {
	cmd: string[];
	windowsVerbatimArguments: boolean;
}

/** Resolves shell argv without letting the host runtime re-quote the editor command. */
export function resolveEditorSpawnCommand(
	editorCmd: string,
	tmpFile: string,
	platform: NodeJS.Platform = process.platform,
): EditorSpawnCommand {
	const windows = platform === "win32";
	// cmd.exe strips the outer /s /c quote pair; Bun must pass the embedded
	// editor/path quotes verbatim instead of applying argv escaping to them.
	const cmd = windows
		? ["cmd.exe", "/d", "/s", "/c", `"${editorCmd} "${tmpFile}""`]
		: [$which("sh") ?? "sh", "-c", `${editorCmd} "$1"`, "sh", tmpFile];
	return { cmd, windowsVerbatimArguments: windows };
}

/**
 * Opens `content` in the user's external editor and returns the edited text.
 * Returns `null` if the editor exits with a non-zero code.
 *
 * The caller is responsible for stopping/starting the TUI around this call.
 */
export async function openInEditor(
	editorCmd: string,
	content: string,
	options?: OpenInEditorOptions,
): Promise<string | null> {
	const ext = options?.extension ?? ".md";
	const tmpFile = path.join(os.tmpdir(), `omp-editor-${Snowflake.next()}${ext}`);

	try {
		await Bun.write(tmpFile, content);
		const exitCode = await openEditorOnPath(editorCmd, tmpFile);
		if (exitCode === 0) {
			const text = await Bun.file(tmpFile).text();
			if (options?.trimTrailingNewline === false) {
				return text;
			}
			return text.replace(/\n$/, "");
		}
		return null;
	} finally {
		try {
			await fs.promises.rm(tmpFile, { force: true });
		} catch {
			// Ignore cleanup errors
		}
	}
}

/**
 * Opens `content` in `editorCmd` (one that runs beside omp, like {@link getTernEditorCommand}'s) and hands
 * `onSave` the text each time the file is saved while the editor is open, and once more as it exits when that
 * text is new; resolves when the editor exits. A trailing newline the editor adds is trimmed. The editor
 * shares no stdio with omp (the TUI stays up); a failed one is logged with what it printed.
 */
export async function editInEditorLive(
	editorCmd: string,
	content: string,
	onSave: (text: string) => void,
	options?: Pick<OpenInEditorOptions, "extension">,
): Promise<void> {
	// A directory of its own: editors that save by replacing the file still land in what is watched.
	const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "omp-editor-"));
	const name = `edit${options?.extension ?? ".md"}`;
	const file = path.join(dir, name);
	// Compared as the reads are: an untouched paste ending in a newline is no edit.
	let last = content.replace(/\n$/, "");
	const read = async () => {
		let text: string;
		try {
			text = (await Bun.file(file).text()).replace(/\n$/, "");
		} catch (error) {
			// Mid-replace: the next event reads the new file.
			if (isEnoent(error)) return;
			throw error;
		}
		if (text === last) return;
		last = text;
		onSave(text);
	};
	// One read at a time, in order; a change during a read reads again after it.
	let reading: Promise<void> | undefined;
	let dirty = false;
	const sync = (): Promise<void> => {
		if (reading) {
			dirty = true;
			return reading;
		}
		reading = (async () => {
			do {
				dirty = false;
				await read();
			} while (dirty);
		})().finally(() => {
			reading = undefined;
		});
		return reading;
	};
	let settle: NodeJS.Timeout | undefined;
	try {
		await Bun.write(file, content);
		const watcher = fs.watch(dir, { persistent: false }, (_event, changed) => {
			if (changed !== name) return;
			clearTimeout(settle);
			settle = setTimeout(() => {
				sync().catch(error => logger.warn("Reading an edited file failed", { file, error: errorMessage(error) }));
			}, LIVE_EDIT_SETTLE_MS);
		});
		watcher.on("error", error => logger.warn("Watching an edited file failed", { file, error: errorMessage(error) }));
		try {
			const spawnCommand = resolveEditorSpawnCommand(editorCmd, file);
			const child = Bun.spawn(spawnCommand.cmd, {
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
				windowsVerbatimArguments: spawnCommand.windowsVerbatimArguments,
			});
			const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
			if (code !== 0) logger.warn("Live editor exited with an error", { editorCmd, code, stderr: stderr.trim() });
		} finally {
			clearTimeout(settle);
			watcher.close();
		}
		await sync();
	} finally {
		await fs.promises.rm(dir, { recursive: true, force: true });
	}
}

/**
 * Opens an existing file in the user's editor, which writes it in place, and
 * returns the editor's exit code. The file may have been saved even when the
 * code is non-zero, so callers that care re-read it.
 *
 * The caller is responsible for stopping/starting the TUI around this call.
 */
export async function openEditorOnPath(editorCmd: string, filePath: string): Promise<number> {
	const spawnCommand = resolveEditorSpawnCommand(editorCmd, filePath);
	// Inherit the real pane pty so terminal editors (including emacsclient,
	// which resolves the device via ttyname) render into the visible pane.
	const child = Bun.spawn(spawnCommand.cmd, {
		stdin: "inherit",
		stdout: "inherit",
		stderr: "inherit",
		windowsVerbatimArguments: spawnCommand.windowsVerbatimArguments,
	});
	return child.exited;
}
