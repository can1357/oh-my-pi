import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, isFsError, isRecord, pathIsWithinLexical, WhichCachePolicy } from "@oh-my-pi/pi-utils";
import { DEFAULT_LSP_SOURCE_POLICY, type LspSourcePolicy, resolveCommand } from "../config";
import type { ServerConfig } from "../types";
import { BIOME_ROOT_MARKERS } from "./biome-client";

export interface BiomeProject {
	cwd: string;
	config: ServerConfig;
}

/** Resolve before acquisition without trusting binaries in an external project. */
export async function resolveBiomeProject(
	config: ServerConfig,
	filePath: string,
	sessionCwd: string,
	policy: LspSourcePolicy = DEFAULT_LSP_SOURCE_POLICY,
): Promise<BiomeProject> {
	const target = await fs.realpath(filePath);
	if (!(await fs.stat(target)).isFile()) throw new Error("Biome target is not a regular file");
	const sessionRoot = await fs.realpath(sessionCwd);
	const localBinaries = policy.localBinaries && pathIsWithinLexical(sessionRoot, target);
	const command = config.command;
	const explicitPath = path.isAbsolute(command) || command.includes("/") || command.includes("\\");
	const roots: string[] = [];
	let foundConfiguration = false;
	let dir = path.dirname(target);
	let projectRoot: string | undefined;
	while (true) {
		// Never search an external project's local installs, nor escape the trusted session root.
		if (localBinaries && pathIsWithinLexical(sessionRoot, dir)) roots.push(dir);
		if (!projectRoot) {
			for (const name of BIOME_ROOT_MARKERS) {
				const candidate = path.join(dir, name);
				let text: string;
				try {
					text = await Bun.file(candidate).text();
				} catch (error) {
					if (isEnoent(error)) continue;
					if (isFsError(error) && error.code === "EISDIR") {
						throw new Error(`Biome configuration is not a regular file: ${candidate}`);
					}
					throw error;
				}
				const parsed: unknown = Bun.JSON5.parse(text);
				if (!isRecord(parsed)) throw new Error(`Invalid Biome configuration: ${candidate}`);
				foundConfiguration = true;
				// Let the native CLI resolve extends, plugins and nested rules; do not flatten them.
				if (parsed.root !== false) projectRoot = dir;
				break;
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir || (projectRoot && (explicitPath || !localBinaries))) break;
		dir = parent;
	}
	if (!projectRoot) {
		throw new Error(
			foundConfiguration
				? "No enclosing root configuration for Biome root:false target"
				: "No applicable Biome project (no ancestor biome.json or biome.jsonc)",
		);
	}
	const resolvedCommand = explicitPath
		? path.resolve(sessionCwd, command)
		: resolveCommand(command, projectRoot, { localRoots: roots, cache: WhichCachePolicy.Bypass });
	if (!resolvedCommand) throw new Error(`Biome executable not found for ${projectRoot}: ${command}`);
	const args = (config.args ?? []).filter(arg => arg !== "lsp-proxy");
	for (let i = 0; i < args.length; i++) {
		if (args[i] === "--config-path" && args[i + 1]) {
			args[i + 1] = path.resolve(sessionCwd, args[i + 1]!);
			i++;
		} else if (args[i]!.startsWith("--config-path=")) {
			args[i] = `--config-path=${path.resolve(sessionCwd, args[i]!.slice("--config-path=".length))}`;
		}
	}
	return { cwd: projectRoot, config: { ...config, resolvedCommand, args } };
}
