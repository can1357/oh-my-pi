import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { readWorkspacePatterns, workspaceMembers } from "../utils/workspace-packages";

interface WorkspacePackages {
	paths: Map<string, string>;
	bins: Map<string, string>;
	binOwners: Map<string, string>;
}

export interface BinInvocation {
	command?: string;
	args: string[];
}

const NATIVE_WINDOWS_EXTENSIONS = new Set([".exe", ".com", ".bat", ".cmd"]);

function enoentToUndefined(error: unknown): undefined {
	if (isEnoent(error)) return undefined;
	throw error;
}

function isSameOrInside(parent: string, child: string): boolean {
	const rel = path.relative(path.resolve(parent), path.resolve(child));
	return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function isPathInside(parent: string, child: string): boolean {
	const rel = path.relative(path.resolve(parent), path.resolve(child));
	return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function isValidPackageSegment(segment: string): boolean {
	return segment.length > 0 && !segment.startsWith(".") && segment !== ".." && segment.trim() === segment;
}

export function isValidPackageName(name: string): boolean {
	if (!name || name.trim() !== name || name.includes("\0") || name.includes("\\") || name.includes(":")) {
		return false;
	}
	const parts = name.split("/");
	if (name.startsWith("@")) {
		if (parts.length !== 2) return false;
		return isValidPackageSegment(parts[0].slice(1)) && isValidPackageSegment(parts[1]);
	}
	return parts.length === 1 && isValidPackageSegment(parts[0]);
}

export function isValidBinName(name: string): boolean {
	if (!name || name.trim() !== name || name === "." || name === "..") return false;
	if (name.includes("/") || name.includes("\\") || name.includes("\0") || name.includes(":")) return false;
	return true;
}

function packageBins(manifest: Record<string, unknown>, packageRoot: string): Map<string, string> {
	const result = new Map<string, string>();
	const bin = manifest.bin;
	if (typeof bin === "string") {
		const name = typeof manifest.name === "string" ? manifest.name.split("/").at(-1) : undefined;
		if (name && isValidBinName(name)) result.set(name, path.resolve(packageRoot, bin));
	} else if (bin && typeof bin === "object" && !Array.isArray(bin)) {
		for (const [name, target] of Object.entries(bin)) {
			if (typeof target === "string" && isValidBinName(name)) {
				result.set(name, path.resolve(packageRoot, target));
			}
		}
	}
	return result;
}

async function workspacePackages(root: string): Promise<WorkspacePackages> {
	const paths = new Map<string, string>();
	const bins = new Map<string, string>();
	const binOwners = new Map<string, string>();
	for await (const member of workspaceMembers(root, await readWorkspacePatterns(root))) {
		const name = member.manifest.name;
		if (typeof name !== "string" || !isValidPackageName(name)) continue;
		paths.set(name, member.root);
		for (const [binName, target] of packageBins(member.manifest, member.root)) {
			bins.set(binName, target);
			binOwners.set(binName, member.root);
		}
	}
	return { paths, bins, binOwners };
}

async function linkPath(target: string, destination: string): Promise<void> {
	const stat = await fs.stat(target).catch(enoentToUndefined);
	if (!stat) {
		// Keep a stale dependency symlink dangling instead of failing all worker startup.
		const linkTarget = await fs.readlink(target).catch(() => undefined);
		if (linkTarget !== undefined) await fs.symlink(path.resolve(path.dirname(target), linkTarget), destination);
		return;
	}
	if (stat.isDirectory()) {
		await fs.symlink(target, destination, process.platform === "win32" ? "junction" : "dir");
	} else if (process.platform === "win32") {
		await fs.copyFile(target, destination, fs.constants.COPYFILE_FICLONE);
	} else {
		await fs.symlink(target, destination, "file");
	}
}

/**
 * Mirror an entry from `borrowedRoot` into `stagingRoot` while preserving the
 * package manager's symlink topology. Internal links (e.g. pnpm's `.pnpm`
 * store aliases and private/peer `node_modules` siblings) are rebased into the
 * worker-local `finalNodeModules` directory rather than dereferenced, while
 * symlinks verified to target a borrowed workspace member are rebound to the
 * worker's own checkout.
 */
async function mirrorNodeModulesEntry(
	source: string,
	destination: string,
	finalDestination: string,
	borrowedRoot: string,
	finalNodeModules: string,
	rebindings: ReadonlyMap<string, string>,
): Promise<void> {
	const stat = await fs.lstat(source).catch(enoentToUndefined);
	if (!stat) return;
	if (stat.isSymbolicLink()) {
		const linkTarget = await fs.readlink(source);
		const resolvedTarget = path.resolve(path.dirname(source), linkTarget);
		const realTarget = await fs.realpath(source).catch(enoentToUndefined);
		if (realTarget) {
			const workspacePath = rebindings.get(realTarget);
			if (workspacePath) {
				await linkPath(workspacePath, destination);
				return;
			}
		}
		const internalTarget = isSameOrInside(borrowedRoot, resolvedTarget)
			? path.join(finalNodeModules, path.relative(borrowedRoot, resolvedTarget))
			: realTarget && isSameOrInside(borrowedRoot, realTarget)
				? path.join(finalNodeModules, path.relative(borrowedRoot, realTarget))
				: undefined;
		if (internalTarget) {
			const targetStat = await fs.stat(source).catch(enoentToUndefined);
			const linkDest =
				process.platform === "win32"
					? internalTarget
					: path.relative(path.dirname(finalDestination), internalTarget);
			if (!targetStat) {
				await fs.symlink(linkDest, destination);
				return;
			}
			if (targetStat.isDirectory()) {
				await fs.symlink(linkDest, destination, process.platform === "win32" ? "junction" : "dir");
			} else if (process.platform === "win32") {
				await fs.copyFile(realTarget ?? resolvedTarget, destination, fs.constants.COPYFILE_FICLONE);
			} else {
				await fs.symlink(linkDest, destination, "file");
			}
			return;
		}
		if (!realTarget) {
			await fs.symlink(resolvedTarget, destination);
			return;
		}
		await linkPath(realTarget, destination);
		return;
	}
	if (stat.isDirectory()) {
		await fs.mkdir(destination);
		for (const entry of await fs.readdir(source)) {
			await mirrorNodeModulesEntry(
				path.join(source, entry),
				path.join(destination, entry),
				path.join(finalDestination, entry),
				borrowedRoot,
				finalNodeModules,
				rebindings,
			);
		}
		return;
	}
	await fs.copyFile(source, destination, fs.constants.COPYFILE_FICLONE);
}

/**
 * Runtime that executes a Bun-targeted workspace package's bin script from a
 * generated launcher. A standalone compiled omp has `process.execPath ===
 * omp.exe`, which would treat the script path as its own argument, so only a
 * Bun executable is used directly; anything else resolves `bun` from PATH like
 * the package manager's own shims.
 */
export function workspaceBinRuntime(execPath: string = process.execPath): string {
	return /^bun(?:-[\w.-]+)?(?:\.exe)?$/iu.test(path.win32.basename(execPath.replaceAll("/", "\\"))) ? execPath : "bun";
}

export function parseShebang(header: string): { command: string; args: string[] } | undefined {
	const firstLine = header.split(/\r?\n/u, 1)[0];
	if (!firstLine?.startsWith("#!")) return undefined;
	const tokens = firstLine.slice(2).trim().split(/\s+/u).filter(Boolean);
	if (tokens.length === 0) return undefined;
	const first = tokens[0];
	if (first === "env" || first.endsWith("/env")) {
		let idx = 1;
		if (tokens[idx] === "-S" || tokens[idx] === "--split-string") idx += 1;
		if (idx >= tokens.length) return undefined;
		return { command: tokens[idx], args: tokens.slice(idx + 1) };
	}
	return { command: first, args: tokens.slice(1) };
}

function parseCmdShimInterpreter(cmdContent: string): string | undefined {
	for (const match of cmdContent.matchAll(/^\s*SET\s+"_prog=([^"]+)"/gimu)) {
		const value = match[1]?.trim();
		if (value && !value.includes("%")) return value;
	}
	const directMatch = cmdContent.match(/^@?"([^"]+)"\s+"%~dp0/imu);
	const direct = directMatch?.[1]?.trim();
	if (direct && !direct.includes("%")) return direct;
	return undefined;
}

async function readFilePrefix(filePath: string, maxBytes: number): Promise<string | undefined> {
	let handle: fs.FileHandle | undefined;
	try {
		handle = await fs.open(filePath, "r");
		const buffer = Buffer.alloc(maxBytes);
		const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
		return buffer.subarray(0, bytesRead).toString("utf8");
	} catch {
		return undefined;
	} finally {
		await handle?.close();
	}
}

function isBunCommand(command: string): boolean {
	return (
		path.win32
			.basename(command.replaceAll("/", "\\"))
			.toLowerCase()
			.replace(/\.exe$/u, "") === "bun"
	);
}

export async function resolveWorkspaceBinInvocation(
	target: string,
	execPath: string = process.execPath,
	borrowedCmdPath?: string,
): Promise<BinInvocation> {
	const ext = path.extname(target).toLowerCase();
	if (NATIVE_WINDOWS_EXTENSIONS.has(ext)) {
		return { args: [] };
	}
	const header = await readFilePrefix(target, 512);
	const shebang = header ? parseShebang(header) : undefined;
	if (shebang) {
		return {
			command: isBunCommand(shebang.command) ? workspaceBinRuntime(execPath) : shebang.command,
			args: shebang.args,
		};
	}
	if (borrowedCmdPath) {
		const cmdText = await Bun.file(borrowedCmdPath).text().catch(enoentToUndefined);
		const shimRuntime = cmdText ? parseCmdShimInterpreter(cmdText) : undefined;
		if (shimRuntime) {
			return {
				command: isBunCommand(shimRuntime) ? workspaceBinRuntime(execPath) : shimRuntime,
				args: [],
			};
		}
	}
	return { command: workspaceBinRuntime(execPath), args: [] };
}

function formatCmdArg(value: string): string {
	return `"${value.replaceAll('"', '""')}"`;
}

function formatPs1Literal(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

function formatShLiteral(value: string): string {
	return `'${value.replaceAll("'", "'\\''")}'`;
}

function windowsCommandName(command: string): string {
	return command.startsWith("/") ? path.posix.basename(command) : command;
}

function formatCmdShim(invocation: BinInvocation, windowsTarget: string): string {
	if (!invocation.command) {
		return `@"%~dp0${windowsTarget}" %*\r\n`;
	}
	const parts = [
		formatCmdArg(windowsCommandName(invocation.command)),
		...invocation.args.map(formatCmdArg),
		`"%~dp0${windowsTarget}"`,
	];
	return `@${parts.join(" ")} %*\r\n`;
}

function formatPs1Shim(invocation: BinInvocation, relativeTarget: string): string {
	if (!invocation.command) {
		return `& "$PSScriptRoot\\${relativeTarget}" @args\nexit $LASTEXITCODE\n`;
	}
	const parts = [
		formatPs1Literal(windowsCommandName(invocation.command)),
		...invocation.args.map(formatPs1Literal),
		`"$PSScriptRoot\\${relativeTarget}"`,
	];
	return `& ${parts.join(" ")} @args\nexit $LASTEXITCODE\n`;
}

function formatShShim(invocation: BinInvocation, shellTarget: string): string {
	if (!invocation.command) {
		return `#!/bin/sh\nbasedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec "$basedir/"${formatShLiteral(shellTarget)} "$@"\n`;
	}
	const parts = [
		formatShLiteral(invocation.command.replaceAll("\\", "/")),
		...invocation.args.map(formatShLiteral),
		`"$basedir/"${formatShLiteral(shellTarget)}`,
	];
	return `#!/bin/sh\nbasedir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\nexec ${parts.join(" ")} "$@"\n`;
}

async function rebindWorkspaceBins(
	borrowedRoot: string,
	stagingRoot: string,
	finalNodeModules: string,
	borrowedPackages: WorkspacePackages,
	workerPackages: WorkspacePackages,
	rebindings: ReadonlyMap<string, string>,
): Promise<void> {
	const source = path.join(borrowedRoot, ".bin");
	const destination = path.join(stagingRoot, ".bin");
	const finalBinDir = path.join(finalNodeModules, ".bin");
	await fs.mkdir(destination);
	const entries = await fs.readdir(source).catch(error => {
		if (isEnoent(error)) return [];
		throw error;
	});
	const preservedBinNames = new Set<string>();
	const realOwnerCache = new Map<string, string | undefined>();
	const resolveOwnerReal = async (owner: string): Promise<string | undefined> => {
		if (!realOwnerCache.has(owner)) {
			realOwnerCache.set(owner, await fs.realpath(owner).catch(enoentToUndefined));
		}
		return realOwnerCache.get(owner);
	};

	for (const entry of entries) {
		const name = entry.replace(/\.(cmd|ps1)$/iu, "");
		const sourceEntry = path.join(source, entry);
		const entryStat = await fs.lstat(sourceEntry).catch(enoentToUndefined);
		if (!entryStat) continue;

		const expectedOwner = borrowedPackages.binOwners.get(name);
		const expectedOwnerReal = expectedOwner ? await resolveOwnerReal(expectedOwner) : undefined;
		let ownedByRebound = false;
		if (workerPackages.bins.has(name) && expectedOwnerReal && rebindings.has(expectedOwnerReal)) {
			if (entryStat.isSymbolicLink()) {
				const realTarget = await fs.realpath(sourceEntry).catch(enoentToUndefined);
				ownedByRebound = realTarget !== undefined && isSameOrInside(expectedOwnerReal, realTarget);
			} else {
				ownedByRebound = true;
			}
		}
		if (ownedByRebound) continue;

		preservedBinNames.add(name);
		const destEntry = path.join(destination, entry);
		if (!isPathInside(destination, destEntry)) continue;
		await mirrorNodeModulesEntry(
			sourceEntry,
			destEntry,
			path.join(finalBinDir, entry),
			borrowedRoot,
			finalNodeModules,
			rebindings,
		);
	}

	for (const [name, target] of workerPackages.bins) {
		if (!isValidBinName(name) || preservedBinNames.has(name)) continue;
		const launcher = path.join(destination, name);
		if (!isPathInside(destination, launcher)) continue;
		if (process.platform === "win32") {
			const borrowedCmdPath = path.join(source, `${name}.cmd`);
			const invocation = await resolveWorkspaceBinInvocation(target, process.execPath, borrowedCmdPath);
			const relativeTarget = path.relative(finalBinDir, target).split(path.sep).join("\\");
			const windowsTarget = relativeTarget.startsWith(".") ? relativeTarget : `.\\${relativeTarget}`;
			await Bun.write(`${launcher}.cmd`, formatCmdShim(invocation, windowsTarget));
			await Bun.write(`${launcher}.ps1`, formatPs1Shim(invocation, relativeTarget));
			await fs.writeFile(launcher, formatShShim(invocation, relativeTarget.replaceAll("\\", "/")), { mode: 0o755 });
			continue;
		}
		const targetStat = await fs.stat(target).catch(enoentToUndefined);
		if (targetStat?.isFile() && (targetStat.mode & 0o111) === 0) {
			const invocation = await resolveWorkspaceBinInvocation(target);
			const shellTarget = path.relative(finalBinDir, target).split(path.sep).join("/");
			await fs.writeFile(launcher, formatShShim(invocation, shellTarget), { mode: 0o755 });
			continue;
		}
		await linkPath(target, launcher);
	}
}

/**
 * Rebind workspace package links when an isolated checkout inherited a
 * symlink to another checkout's node_modules. The borrowed dependency tree's
 * symlink topology is preserved inside a worker-local node_modules directory
 * (reflink-copying regular files where supported), and only links verified to
 * target the borrowed checkout's workspace members are rebound to the worker.
 */
export async function repairBorrowedWorkspaceNodeModules(workerRoot: string): Promise<void> {
	const nodeModules = path.join(workerRoot, "node_modules");
	const nodeModulesStat = await fs.lstat(nodeModules).catch(enoentToUndefined);
	if (!nodeModulesStat?.isSymbolicLink()) return;

	let borrowedRoot: string;
	try {
		borrowedRoot = await fs.realpath(nodeModules);
	} catch {
		return;
	}
	if (isSameOrInside(path.resolve(workerRoot), borrowedRoot)) {
		return;
	}

	const workerPackages = await workspacePackages(workerRoot);
	if (workerPackages.paths.size === 0) return;

	const borrowedCheckout = path.dirname(borrowedRoot);
	const borrowedPackages = await workspacePackages(borrowedCheckout);
	const rebindings = new Map<string, string>();
	for (const [name, workerPackage] of workerPackages.paths) {
		const expectedBorrowed = borrowedPackages.paths.get(name);
		if (!expectedBorrowed) continue;
		const expectedReal = await fs.realpath(expectedBorrowed).catch(enoentToUndefined);
		if (!expectedReal) continue;
		const borrowedEntry = path.join(borrowedRoot, ...name.split("/"));
		const entryStat = await fs.lstat(borrowedEntry).catch(enoentToUndefined);
		if (!entryStat) {
			rebindings.set(expectedReal, workerPackage);
			continue;
		}
		if (!entryStat.isSymbolicLink()) continue;
		const realEntry = await fs.realpath(borrowedEntry).catch(enoentToUndefined);
		if (realEntry === expectedReal) {
			rebindings.set(realEntry, workerPackage);
		}
	}

	const entries = await fs.readdir(borrowedRoot);
	const stagingRoot = await fs.mkdtemp(path.join(workerRoot, ".omp-node_modules-"));
	try {
		for (const entry of entries) {
			if (entry === ".bin") continue;
			await mirrorNodeModulesEntry(
				path.join(borrowedRoot, entry),
				path.join(stagingRoot, entry),
				path.join(nodeModules, entry),
				borrowedRoot,
				nodeModules,
				rebindings,
			);
		}

		for (const [name, packageRoot] of workerPackages.paths) {
			if (!isValidPackageName(name)) continue;
			const destination = path.join(stagingRoot, ...name.split("/"));
			if (!isPathInside(stagingRoot, destination)) continue;
			const existing = await fs.lstat(destination).catch(enoentToUndefined);
			if (existing) continue;
			await fs.mkdir(path.dirname(destination), { recursive: true });
			await linkPath(packageRoot, destination);
		}
		await rebindWorkspaceBins(borrowedRoot, stagingRoot, nodeModules, borrowedPackages, workerPackages, rebindings);
		await fs.rm(nodeModules);
		await fs.rename(stagingRoot, nodeModules);
	} catch (error) {
		await fs.rm(stagingRoot, { recursive: true, force: true });
		throw error;
	}
}
