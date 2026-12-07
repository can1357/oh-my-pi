/**
 * Owner provenance for published agent outputs. A retired external handle
 * still leaves its `<id>.md` artifact on disk; the registry cannot answer who
 * may read it. The spawning root session is stored beside the artifact so the
 * provenance survives ref retirement and is visible to worker readers too.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";

export const AGENT_ARTIFACTS_OWNER_FILE = ".omp-output-owner";
const OWNER_FILE = AGENT_ARTIFACTS_OWNER_FILE;

export interface AgentArtifactsOwner {
	readonly rootSessionKey?: string;
	/** The marker exists but cannot be trusted; readers must fail closed. */
	readonly invalid?: boolean;
}

/** Remember the root session that owns outputs under `artifactsDir`, atomically. */
export async function writeAgentArtifactsOwner(
	artifactsDir: string,
	rootSessionKey: string | undefined,
): Promise<void> {
	if (!rootSessionKey) return;
	await fs.mkdir(artifactsDir, { recursive: true });
	const target = path.join(artifactsDir, OWNER_FILE);
	const temporary = `${target}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await fs.writeFile(temporary, `${rootSessionKey}\n`, "utf8");
		await fs.rename(temporary, target);
	} catch (error) {
		await fs.rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
}

/** Root session recorded beside `artifactsDir`'s outputs. */
export async function readAgentArtifactsOwner(artifactsDir: string): Promise<AgentArtifactsOwner> {
	const target = path.join(artifactsDir, OWNER_FILE);
	try {
		const marker = await fs.lstat(target);
		if (!marker.isFile()) return { invalid: true };
	} catch (error) {
		if (typeof error === "object" && error !== null && Reflect.get(error, "code") === "ENOENT") return {};
		return { invalid: true };
	}
	try {
		const value = (await fs.readFile(target, "utf8")).trim();
		return value ? { rootSessionKey: value } : { invalid: true };
	} catch {
		return { invalid: true };
	}
}
