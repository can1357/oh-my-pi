/**
 * Session-owning profile resolution at CLI bootstrap.
 *
 * Resuming a session by path (`--resume <file>`, `--restore <file>`, `--session <file>`,
 * `-r <file>`) must
 * activate the profile that owns the session file: its model registry, API keys and
 * settings live under that profile's config root. Profile selection happens before any
 * module reads `getAgentDir()`, so this runs inside the bootstrap window between
 * `extractProfileFlags` and the first profile-dependent import — the same constraint
 * `profile-bootstrap.ts` documents for `--profile`.
 *
 * The mapping itself lives in `resolveProfileForSessionPath` (dirs.ts): a resume value
 * only maps when it is an existing path inside a named profile's session store, so
 * session IDs, stdin markers and messages are never mistaken for profile selectors.
 */

import { resolveProfileForSessionPath } from "@oh-my-pi/pi-utils/dirs";
import { SESSION_RESUME_FLAGS } from "./flag-tables";

export interface SessionProfileMatch {
	/** The profile whose session store contains the resume target. */
	profile: string;
	/** The flag the resume target came from. */
	flag: string;
	/** The resume value as written on the command line. */
	value: string;
}

/**
 * Find the first session-resume value in the residual argv (after global
 * `--profile`/`--alias` stripping) that maps to a named profile's session store.
 *
 * Mirrors `parseArgs`' optional-value consumption: the flag takes the next token only
 * when it doesn't look like another flag, and `--flag=value` binds inline. Scanning
 * stops at `--`, after which every token is a positional. Unknown long options are
 * skipped without consuming a successor — an extension string flag's value is data, not
 * a resume target; the containment check in the path mapping makes false positives
 * harmless either way.
 */
export function findSessionProfileMatch(argv: readonly string[]): SessionProfileMatch | undefined {
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--") break;
		let flag: string | undefined;
		let value: string | undefined;
		if (arg.startsWith("--") && arg.includes("=")) {
			const eq = arg.indexOf("=");
			const name = arg.slice(0, eq);
			if (SESSION_RESUME_FLAGS.has(name)) {
				flag = name;
				value = arg.slice(eq + 1);
			}
		} else if (SESSION_RESUME_FLAGS.has(arg)) {
			const next = argv[i + 1];
			if (next !== undefined && !next.startsWith("-")) {
				flag = arg;
				value = next;
				i++;
			}
		}
		if (flag === undefined || value === undefined) continue;
		const profile = resolveProfileForSessionPath(value);
		if (profile) {
			return { profile, flag, value };
		}
	}
	return undefined;
}
