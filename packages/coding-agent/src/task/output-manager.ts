/**
 * Session-scoped manager for agent output IDs.
 *
 * Keeps every subagent output id unique within a session without polluting the
 * common case with bookkeeping. A requested name is cleaned to `A-Za-z0-9_-`.
 * With cross-instance messaging enabled, digit-only names get an `Agent` prefix to
 * distinguish them from PIDs. Repeated names, found without regard to letter case,
 * get a numeric suffix (e.g. "Anna", "anna-2", "Anna-3"). With a parent prefix, ids
 * are nested under it (e.g. "Anna.Bob") so hierarchical outputs stay grouped.
 *
 * This enables reliable agent:// URL resolution and prevents artifact
 * collisions across repeated or nested task invocations.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isWindowsReservedBasename } from "@oh-my-pi/pi-utils";
import { ADVISOR_TRANSCRIPT_STEM, JSONL_SUFFIX } from "../advisor/transcript-names";
import type { Settings } from "../config/settings";
import { RESERVED_AGENT_IDS } from "../session/artifacts-dir-entries";
import { customSessionStorage, type SessionStorage } from "../session/session-storage";
import { generateTaskName, sanitizeAgentId } from "./name-generator";
import { cfgTaskCrossInstance } from "./settings";

/**
 * Manages agent output ID allocation to ensure uniqueness.
 *
 * Repeated allocations of a name, found without regard to letter case, get a
 * `-2`, `-3`, … suffix. The fixed entries of the session folder and the Windows
 * device names (`CON`, `NUL`, …) are taken for an id without a parent prefix. On
 * resume, scans local output and saved child transcripts (in the parent's
 * folder for nested managers) so prior state is never overwritten.
 */
export class AgentOutputManager {
	#initialized = false;
	#initializing: Promise<void> | undefined;
	/**
	 * Final ids already handed out, relative to this manager's scope, in lower case: on a
	 * case-insensitive volume two ids that differ only in letter case name one transcript
	 * and one folder, so ids compare without regard to case.
	 */
	readonly #taken = new Set<string>();
	readonly #getArtifactsDir: () => string | null;
	readonly #getSessionFile: (() => string | undefined) | undefined;
	readonly #sessionStorage: SessionStorage | undefined;
	readonly #parentPrefix: string | undefined;
	readonly #settings: Settings | undefined;

	/**
	 * @param getArtifactsDir The session folder, scanned on the first allocation.
	 * @param options.parentPrefix The id of the agent whose children this manager names.
	 * @param options.getSessionFile That agent's session file. Its children's transcripts are
	 *   written in the file's path without `.jsonl`, so a nested manager scans that folder.
	 * @param options.sessionStorage The backend holding child transcripts if they aren't local files.
	 */
	constructor(
		getArtifactsDir: () => string | null,
		options?: {
			parentPrefix?: string;
			getSessionFile?: () => string | undefined;
			sessionStorage?: SessionStorage;
			settings?: Settings;
		},
	) {
		this.#getArtifactsDir = getArtifactsDir;
		this.#getSessionFile = options?.getSessionFile;
		this.#sessionStorage = customSessionStorage(options?.sessionStorage);
		this.#parentPrefix = options?.parentPrefix;
		this.#settings = options?.settings;
		// Reserve the advisor transcript stem: a subagent allocated this id would
		// write `<id>.jsonl`, clobbering the advisor's `__advisor.jsonl` in the same
		// artifacts dir. Reserving bumps such a request to `__advisor-2`.
		this.#taken.add(ADVISOR_TRANSCRIPT_STEM.toLowerCase());
		// Reserve each fixed entry of the session folder: an id equal to one would
		// write into it or take it as its own folder, and a `/tan` clone that fails
		// to start removes its folder. A prefixed id `<parent>.<name>` always holds a
		// dot and is written in its parent's folder, so it cannot name such an entry.
		if (!this.#parentPrefix) for (const id of RESERVED_AGENT_IDS) this.#taken.add(id.toLowerCase());
	}

	/**
	 * Seed the taken-id set from existing artifacts and transcripts so a resumed
	 * session never reuses a name that would clobber a prior subagent's output.
	 */
	async #ensureInitialized(): Promise<void> {
		if (this.#initialized) return;
		this.#initializing ??= this.#seedFromArtifacts();
		await this.#initializing;
		this.#initialized = true;
	}

	/** The folder that holds the transcripts of the ids this manager hands out. */
	#scanDir(): string | null {
		const sessionFile = this.#parentPrefix ? this.#getSessionFile?.() : undefined;
		if (sessionFile?.endsWith(JSONL_SUFFIX)) return sessionFile.slice(0, -JSONL_SUFFIX.length);
		return this.#getArtifactsDir();
	}

	async #seedFromArtifacts(): Promise<void> {
		const dir = this.#scanDir();
		if (!dir) return;

		// Opt-in scoped metadata loads while the local directory is read; a failed load still rejects below.
		const preparing = this.#sessionStorage?.prepare?.({ type: "directory", path: dir });
		void preparing?.catch(() => {});
		let files: string[];
		try {
			files = await fs.readdir(dir);
		} catch {
			files = []; // The local artifact directory may not exist on this host yet.
		}
		if (preparing) await preparing;
		const transcripts = this.#sessionStorage?.listFilesSync(dir, "*.jsonl");
		if (transcripts) for (const transcript of transcripts) files.push(path.basename(transcript));

		const prefix = this.#parentPrefix ? `${this.#parentPrefix}.` : "";
		for (const file of files) {
			const extension = file.endsWith(".jsonl") ? ".jsonl" : file.endsWith(".md") ? ".md" : undefined;
			if (!extension) continue;
			let rest = file.slice(0, -extension.length);
			if (prefix) {
				// The parent may be spelled in another letter case on disk (see `#taken`).
				if (rest.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) continue;
				rest = rest.slice(prefix.length);
			}
			// Requested ids never contain "."; a dot marks a nested child, so this
			// manager only owns the first segment of whatever remains.
			const dot = rest.indexOf(".");
			const segment = dot === -1 ? rest : rest.slice(0, dot);
			if (segment) this.#taken.add(segment.toLowerCase());
		}
	}

	/**
	 * Pick the first free name (base, then `base-2`, `base-3`, …) and reserve it. The
	 * result keeps the request's letter case.
	 */
	#allocateUnique(id: string): string {
		let candidate = id;
		// Windows cannot create `CON.jsonl` or `CON/`; a prefixed id `<parent>.<name>` is never a device name.
		for (
			let n = 2;
			this.#taken.has(candidate.toLowerCase()) || (!this.#parentPrefix && isWindowsReservedBasename(candidate));
			n++
		) {
			candidate = `${id}-${n}`;
		}
		this.#taken.add(candidate.toLowerCase());
		return this.#parentPrefix ? `${this.#parentPrefix}.${candidate}` : candidate;
	}

	/** Reserve final IDs discovered outside the output directory scan. */
	async reserve(ids: Iterable<string>): Promise<void> {
		await this.#ensureInitialized();
		const prefix = this.#parentPrefix ? `${this.#parentPrefix}.` : "";
		for (const id of ids) {
			let rest = id;
			if (prefix) {
				if (rest.slice(0, prefix.length).toLowerCase() !== prefix.toLowerCase()) continue;
				rest = rest.slice(prefix.length);
			}
			const dot = rest.indexOf(".");
			const segment = dot === -1 ? rest : rest.slice(0, dot);
			if (segment) this.#taken.add(segment.toLowerCase());
		}
	}

	/**
	 * Allocate a unique ID.
	 *
	 * The name is first cleaned to `A-Za-z0-9_-` (a path part such as `./` would let it
	 * name an entry of the session folder, or a path outside it); a missing name, or one
	 * that cleans to nothing, gets a generated one.
	 *
	 * @param id Requested ID (e.g., "Anna")
	 * @returns Unique ID ("Anna" first, then "Anna-2", "Anna-3", …)
	 */
	async allocate(id: string | undefined): Promise<string> {
		await this.#ensureInitialized();
		const name = sanitizeAgentId(id) ?? generateTaskName();
		const usePrefix = /^\d+$/.test(name) && this.#settings && cfgTaskCrossInstance.get(this.#settings);
		return this.#allocateUnique(usePrefix ? `Agent${name}` : name);
	}
}
