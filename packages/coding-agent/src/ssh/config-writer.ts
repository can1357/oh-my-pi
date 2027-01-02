/**
 * SSH Configuration File Writer
 *
 * Utilities for reading/writing ssh.json files at user or project level.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";
import { writeFileAtomically } from "../utils/atomic-file";

export interface SSHHostConfig {
	host: string;
	username?: string;
	port?: number;
	keyPath?: string;
	description?: string;
	compat?: boolean;
}

export interface SSHConfigFile {
	hosts?: Record<string, SSHHostConfig>;
}

/**
 * Read an SSH config file.
 * Returns empty config if file doesn't exist.
 */
export async function readSSHConfigFile(filePath: string): Promise<SSHConfigFile> {
	try {
		const content = await fs.promises.readFile(filePath, "utf-8");
		const parsed = JSON.parse(content) as SSHConfigFile;
		return parsed;
	} catch (error) {
		if (isEnoent(error)) {
			// File doesn't exist, return empty config
			return { hosts: {} };
		}
		if (error instanceof SyntaxError) {
			throw new Error(`Failed to parse SSH config file ${filePath}: ${error.message}`);
		}
		throw error;
	}
}

/**
 * Write an SSH config file atomically.
 * Creates parent directories if they don't exist.
 */
export async function writeSSHConfigFile(filePath: string, config: SSHConfigFile): Promise<void> {
	await ensureConfigDir(filePath);
	await writeFileAtomically(filePath, JSON.stringify(config, null, 2));
}

async function ensureConfigDir(filePath: string): Promise<void> {
	await fs.promises.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
}

/**
 * Read, change and write back an SSH config file under its cross-process lock,
 * so concurrent changes cannot overwrite each other. Nothing is written when
 * `change` throws.
 */
async function updateSSHConfigFile(
	filePath: string,
	change: (existing: SSHConfigFile) => SSHConfigFile,
): Promise<void> {
	// The lock file sits beside the config, so its directory must exist first.
	await ensureConfigDir(filePath);
	await withFileLock(filePath, async () => {
		await writeSSHConfigFile(filePath, change(await readSSHConfigFile(filePath)));
	});
}

/**
 * Validate host name.
 * @returns Error message if invalid, undefined if valid
 */
export function validateHostName(name: string): string | undefined {
	if (!name) {
		return "Host name cannot be empty";
	}
	if (name.length > 100) {
		return "Host name is too long (max 100 characters)";
	}
	// Check for invalid characters (only allow alphanumeric, dash, underscore, dot)
	if (!/^[a-zA-Z0-9_.-]+$/.test(name)) {
		return "Host name can only contain letters, numbers, dash, underscore, and dot";
	}
	return undefined;
}

/**
 * Add an SSH host to a config file.
 *
 * @throws Error if host name already exists or validation fails
 */
export async function addSSHHost(filePath: string, name: string, hostConfig: SSHHostConfig): Promise<void> {
	// Validate host name
	const nameError = validateHostName(name);
	if (nameError) {
		throw new Error(nameError);
	}

	// Validate host field
	if (!hostConfig.host) {
		throw new Error("Host address cannot be empty");
	}

	await updateSSHConfigFile(filePath, existing => {
		if (existing.hosts?.[name]) {
			throw new Error(`Host "${name}" already exists in ${filePath}`);
		}
		return { ...existing, hosts: { ...existing.hosts, [name]: hostConfig } };
	});
}

/**
 * Remove an SSH host from a config file.
 *
 * @throws Error if host doesn't exist
 */
export async function removeSSHHost(filePath: string, name: string): Promise<void> {
	await updateSSHConfigFile(filePath, existing => {
		if (!existing.hosts?.[name]) {
			throw new Error(`Host "${name}" not found in ${filePath}`);
		}
		const { [name]: _removed, ...remaining } = existing.hosts;
		return { ...existing, hosts: remaining };
	});
}
