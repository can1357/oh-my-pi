import * as path from "node:path";
import { relativePathWithinNormalizedRoot } from "@oh-my-pi/pi-utils";

export const SESSION_LEASES_KIND = "session-leases";

/** Only this module version can coordinate journal ownership and project moves. */
export const SESSION_LEASES_CAPABILITY = { kind: SESSION_LEASES_KIND, version: 1 };

/** Private to one offline claim. A delayed attempt must never displace a newer grant. */
export interface LeaseEnrollment {
	token: string;
	attempt: number;
}

export interface ProjectPathMove {
	from: string;
	to: string;
}

export type MoveControl =
	| { phase: "freeze"; token: string; ids: string[] }
	| { phase: "moved"; token: string; paths: ProjectPathMove[] }
	| { phase: "thaw"; token: string };

export interface SessionOwnerInfo {
	id: string;
	file: string;
	cwd?: string;
	directories?: readonly string[];
}

/** Apply one move only: an explicit journal or bucket mapping wins over its containing project. */
export function remapMovePath(value: string, paths: readonly ProjectPathMove[]): string {
	if (!path.isAbsolute(value)) return value;
	let best: ProjectPathMove | undefined;
	let suffix = "";
	for (const move of paths) {
		if (best && best.from.length >= move.from.length) continue;
		const relative = relativePathWithinNormalizedRoot(move.from, value);
		if (relative === null) continue;
		best = move;
		suffix = relative;
	}
	return best ? path.join(best.to, suffix) : value;
}
