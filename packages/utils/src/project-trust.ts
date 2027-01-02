import { getAgentDir } from "./dirs";

/** Inherited by child processes, so a nested omp or a worker cannot regain trust. */
const UNTRUSTED_PROJECT_ENV = "OMP_UNTRUSTED_PROJECT";

/**
 * Whether files in the project may configure omp. When false, every reader of project-level
 * settings, prompts, extensions, tools and server definitions MUST act as if they do not exist.
 */
export function isProjectTrusted(): boolean {
	return process.env[UNTRUSTED_PROJECT_ENV] !== "1";
}

/**
 * What relative paths in user-level configuration resolve against: `cwd`, or the agent
 * directory in an untrusted project, whose files such a path would otherwise name.
 */
export function configBaseDir(cwd: string): string {
	return isProjectTrusted() ? cwd : getAgentDir();
}

/** Withdraw trust for this process and its children; nothing grants it back. */
export function distrustProject(): void {
	process.env[UNTRUSTED_PROJECT_ENV] = "1";
}
