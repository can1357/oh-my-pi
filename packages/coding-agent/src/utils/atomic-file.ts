import * as fs from "node:fs";
import { hasFsCode, isEexist, isEnoent, logger, toError } from "@oh-my-pi/pi-utils";

function closeReader(fd: number): void {
	try {
		fs.closeSync(fd);
	} catch (error) {
		logger.warn("Failed to close read-only file", { error: toError(error).message });
	}
}

/** Windows FSLogix can report different dev/ino by name and through a handle. Compare handles to handles. */
export function statPathByHandle(filePath: string): fs.BigIntStats | undefined {
	let fd: number;
	try {
		fd = fs.openSync(filePath, "r");
	} catch (err) {
		if (isEnoent(err)) return undefined;
		throw err;
	}
	try {
		return fs.fstatSync(fd, { bigint: true });
	} finally {
		closeReader(fd);
	}
}

function copyToReservedFile(from: string, fd: number): void {
	const source = fs.openSync(from, "r");
	try {
		const buffer = Buffer.allocUnsafe(Math.min(fs.fstatSync(source).size, 64 * 1024));
		for (;;) {
			const n = fs.readSync(source, buffer);
			if (!n) return;
			fs.writeFileSync(fd, buffer.subarray(0, n));
		}
	} finally {
		closeReader(source);
	}
}

export function publishStagedFileSync(from: string, to: string): boolean {
	try {
		fs.linkSync(from, to);
		return true;
	} catch (error) {
		if (isEexist(error)) return false;
	}
	let fd: number;
	try {
		fd = fs.openSync(to, "wx", 0o600);
	} catch (error) {
		if (isEexist(error)) return false;
		throw error;
	}
	let reserved: fs.BigIntStats | undefined;
	try {
		try {
			reserved = fs.fstatSync(fd, { bigint: true });
			copyToReservedFile(from, fd);
		} finally {
			fs.closeSync(fd);
		}
		return true;
	} catch (error) {
		if (reserved) discardReservedFile(to, reserved);
		throw error;
	}
}

function stillReserved(file: string, reserved: fs.BigIntStats): boolean {
	if (!fs.lstatSync(file, { throwIfNoEntry: false })?.isFile()) return false;
	const current = statPathByHandle(file);
	return current?.ino === reserved.ino && current.dev === reserved.dev && current.birthtimeNs === reserved.birthtimeNs;
}

function discardReservedFile(file: string, reserved: fs.BigIntStats): void {
	for (let attempt = 0; ; attempt++) {
		try {
			if (stillReserved(file, reserved)) fs.unlinkSync(file);
			return;
		} catch (error) {
			if (isEnoent(error)) return;
			if (attempt === 0 && hasFsCode(error, "EBUSY")) continue;
			logger.warn("Failed to remove unpublished copy", { file, error: toError(error).message });
			return;
		}
	}
}

const RENAME_RETRY_BUDGET_MS = 2_000;
const RENAME_RETRY_INITIAL_MS = 5;
const RENAME_RETRY_MAX_MS = 100;

/**
 * Publish a staged sibling file atomically, preserving an existing destination
 * across Windows `EPERM`/`EEXIST` replacement failures and retrying Windows
 * `EBUSY` share locks within the rename budget.
 */
export async function replaceFileAtomically(tempPath: string, targetPath: string): Promise<void> {
	const deadline = Date.now() + RENAME_RETRY_BUDGET_MS;
	for (let failures = 0; ; failures++) {
		try {
			await fs.promises.rename(tempPath, targetPath);
			return;
		} catch (error) {
			// A rename over a file held open without share-delete reports EBUSY
			// until the last holder closes, and moving the held destination aside
			// cannot succeed either, so retry in place like other transient
			// Windows denials.
			if (process.platform !== "win32" || !hasFsCode(error, "EBUSY")) {
				if (!hasFsCode(error, "EPERM") && !isEexist(error)) throw error;
				await replaceAfterWindowsRenameFailure(tempPath, targetPath, error);
				return;
			}
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw error;
			await Bun.sleep(Math.min(remaining, RENAME_RETRY_MAX_MS, RENAME_RETRY_INITIAL_MS * 2 ** failures));
		}
	}
}

async function replaceAfterWindowsRenameFailure(
	tempPath: string,
	targetPath: string,
	renameError: unknown,
): Promise<void> {
	const backupPath = `${targetPath}.${process.pid}.${crypto.randomUUID()}.bak`;
	try {
		await fs.promises.rename(targetPath, backupPath);
	} catch (error) {
		if (isEnoent(error)) {
			await fs.promises.rename(tempPath, targetPath);
			return;
		}
		throw renameError;
	}

	try {
		await fs.promises.rename(tempPath, targetPath);
	} catch (replaceError) {
		try {
			await fs.promises.rename(backupPath, targetPath);
		} catch (rollbackError) {
			throw new Error(
				`Failed to replace file after ${toError(renameError).message} (retry: ${
					toError(replaceError).message
				}; rollback: ${toError(rollbackError).message})`,
				{ cause: toError(renameError) },
			);
		}
		throw replaceError;
	}

	try {
		await fs.promises.rm(backupPath);
	} catch (error) {
		if (!isEnoent(error)) {
			logger.warn("Failed to remove atomic replacement backup", {
				path: targetPath,
				backupPath,
				error: toError(error).message,
			});
		}
	}
}

/**
 * Write a file through a private temp sibling and publish it with a single
 * rename, so a reader never observes a half-written file and a failed write
 * leaves the destination untouched.
 *
 * The staged file is created with `mode` (0600 by default) and published with
 * that mode, so the destination stays readable only by its owner even when it
 * carries a secret.
 */
export async function writeFileAtomically(filePath: string, content: string, mode: number = 0o600): Promise<void> {
	const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
	let removeTemp = false;
	try {
		const handle = await fs.promises.open(tempPath, "wx", mode);
		removeTemp = true;
		try {
			await handle.writeFile(content, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}
		// The umask narrows the mode passed to open(); restore it explicitly.
		await fs.promises.chmod(tempPath, mode);
		await replaceFileAtomically(tempPath, filePath);
		removeTemp = false;
	} finally {
		if (removeTemp) {
			await fs.promises.rm(tempPath, { force: true }).catch(() => {});
		}
	}
}

/**
 * Synchronous sibling of {@link writeFileAtomically} for callers that cannot
 * await, such as the boot-time config migration.
 */
export function writeFileAtomicallySync(filePath: string, content: string, mode: number = 0o600): void {
	const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
	let fd: number | undefined;
	try {
		fd = fs.openSync(tempPath, "wx", mode);
		fs.writeFileSync(fd, content, "utf8");
		fs.fsyncSync(fd);
		fs.closeSync(fd);
		fd = undefined;
		// The umask narrows the mode passed to open(); restore it explicitly.
		fs.chmodSync(tempPath, mode);
		fs.renameSync(tempPath, filePath);
	} catch (error) {
		if (fd !== undefined) {
			try {
				fs.closeSync(fd);
			} catch {
				// The descriptor is already gone.
			}
		}
		fs.rmSync(tempPath, { force: true });
		throw error;
	}
}

/**
 * Move a live file across devices without exposing a partial destination.
 * The source remains authoritative while the copy is staged. Publication and
 * source removal are synchronous so in-process writers cannot land between them.
 */
export async function moveFileAcrossDevices(
	source: string,
	destination: string,
	shouldPublish?: () => boolean,
	onPublished?: () => void,
): Promise<void> {
	const staging = `${destination}.${process.pid}.${crypto.randomUUID()}.move`;
	try {
		for (;;) {
			const before = fs.statSync(source, { bigint: true });
			await fs.promises.copyFile(source, staging);
			const after = fs.statSync(source, { bigint: true });
			if (before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs) continue;
			// Flush the completed copy before making it discoverable. Neither the
			// temporary copy nor an existing destination is ever a live write target.
			const fd = fs.openSync(staging, "r+");
			try {
				fs.fsyncSync(fd);
			} finally {
				fs.closeSync(fd);
			}
			// Checked in the same turn as the publish/remove pair below, so the
			// caller can fence the move against ownership lost during the copy.
			if (shouldPublish && !shouldPublish()) {
				throw new Error("Cross-device move aborted: ownership was lost during the copy");
			}
			fs.linkSync(staging, destination);
			try {
				fs.unlinkSync(source);
			} catch (error) {
				fs.unlinkSync(destination);
				throw error;
			}
			onPublished?.();
			return;
		}
	} finally {
		await fs.promises.unlink(staging).catch(error => {
			if (!isEnoent(error))
				logger.warn("Failed to remove staged move copy", { staging, error: toError(error).message });
		});
	}
}

/**
 * Move a finished file across devices, replacing a same-named destination. The copy is staged beside the destination
 * and published in one rename, so a failure before publication leaves the destination as it was. Once published, a
 * source that cannot be removed is logged rather than failing the move.
 */
export async function replaceFileAcrossDevices(source: string, destination: string): Promise<void> {
	const staging = `${destination}.${process.pid}.${crypto.randomUUID()}.move`;
	try {
		await fs.promises.copyFile(source, staging);
		const fd = fs.openSync(staging, "r+");
		try {
			fs.fsyncSync(fd);
		} finally {
			fs.closeSync(fd);
		}
		await replaceFileAtomically(staging, destination);
	} catch (error) {
		await fs.promises.rm(staging, { force: true });
		throw error;
	}
	await fs.promises.unlink(source).catch(error => {
		logger.warn("Failed to remove moved file's source", { source, error: toError(error).message });
	});
}
