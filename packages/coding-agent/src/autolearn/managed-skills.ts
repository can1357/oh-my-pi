/**
 * Managed-skills primitives for the experimental auto-learn feature.
 *
 * Managed skills are auto-generated/enhanced `SKILL.md` files kept in isolated
 * omp-owned directories separate from user-authored skills
 * (`~/.omp/agent/skills`, `<repo>/.omp/skills`). Two scopes exist:
 * - global: `~/.omp/agent/managed-skills`, discovered in every session;
 * - project: `~/.omp/agent/project-managed-skills/<project-key>`, discovered
 *   only for sessions in that project. The store lives under the agent dir,
 *   never inside the repository.
 */
import { constants as fsConstants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { getAgentDir, isEnoent, parseFrontmatter } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { encodeManagedSkillsProjectKey, resolveManagedSkillsProjectRoot } from "./project-key";

/** Provider id stamped on discovered managed skills (distinguishes them from authored). */
export const MANAGED_SKILLS_PROVIDER_ID = "omp-managed";

/** Hard cap on a managed SKILL.md body to keep generated skills bounded. */
export const MAX_MANAGED_SKILL_BYTES = 64_000;

const SKILL_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Where a managed skill lives: every session (`global`) or one project's store (`project`). */
export type ManagedSkillScope = "global" | "project";

/** Omit scope to select the visible managed copy in cwd. Primitive calls without a location use global. */
export type ManagedSkillLocation =
	| { readonly scope: "global" }
	| { readonly scope: "project"; readonly cwd: string }
	| { readonly scope?: undefined; readonly cwd: string; getVisibleFile(name: string): Promise<string> };

const GLOBAL_MANAGED_SKILLS = { scope: "global" } as const;

/** Project discovery and unscoped mutations both require an addressable directory name. */
export async function readAddressableManagedSkill(root: string, name: string) {
	if (!isValidManagedSkillName(name)) return;
	const file = path.join(root, name, "SKILL.md");
	try {
		// Discovery can read a link, but a mutation must still pass the no-link write checks.
		if (!(await fs.stat(file)).isFile()) return;
		const { frontmatter, body } = parseFrontmatter(await Bun.file(file).text(), { source: file });
		if (frontmatter.enabled === false || !frontmatter.description) return;
		// Project-managed skills are addressed by directory name. An alias could redirect edits.
		if (frontmatter.name !== undefined && frontmatter.name !== name) return;
		return { name, path: file, content: body, frontmatter };
	} catch (err) {
		if (!isEnoent(err) && (err as NodeJS.ErrnoException).code !== "ENOTDIR") throw err;
	}
}

async function resolveMutationStore(
	action: "create" | "update" | "delete",
	name: string,
	location: ManagedSkillLocation,
) {
	let scope: ManagedSkillScope = location.scope ?? "global";
	let root = getManagedSkillsDir();
	if (location.scope === "project" || (!location.scope && action !== "create")) {
		const projectRoot = getProjectManagedSkillsDir(location.cwd);
		await assertProjectManagedRootSafe(projectRoot);
		if (location.scope === "project") return { scope: location.scope, root: projectRoot };
		// Windows directories can be case-sensitive even though path.relative folds case.
		const visible = path.resolve(await location.getVisibleFile(name));
		if (visible === path.resolve(projectRoot, name, "SKILL.md")) {
			scope = "project";
			root = projectRoot;
		} else if (visible !== path.resolve(root, name, "SKILL.md")) {
			throw new Error(`The visible skill "${name}" is not in this session's managed store under that name.`);
		}
		if (!(await readAddressableManagedSkill(root, name))) {
			throw new Error(`The visible managed skill "${name}" is no longer addressable in the ${scope} scope.`);
		}
	}
	if (scope === "global") await assertGlobalManagedRootSafe(root);
	return { scope, root };
}

/** Resolve the isolated global managed-skills directory (`~/.omp/agent/managed-skills`). */
export function getManagedSkillsDir(agentDir: string = getAgentDir()): string {
	return path.join(agentDir, "managed-skills");
}

/** Parent of every project store (`~/.omp/agent/project-managed-skills`). */
export function getProjectManagedSkillsBaseDir(agentDir: string = getAgentDir()): string {
	return path.join(agentDir, "project-managed-skills");
}

/** Project store for `cwd` (`~/.omp/agent/project-managed-skills/<project-key>`). */
export function getProjectManagedSkillsDir(cwd: string, agentDir: string = getAgentDir()): string {
	return path.join(
		getProjectManagedSkillsBaseDir(agentDir),
		encodeManagedSkillsProjectKey(resolveManagedSkillsProjectRoot(cwd)),
	);
}

/**
 * Validate + normalize a managed-skill name. Throws on anything outside the
 * strict allowlist so a bad name can never escape its managed root
 * (blocks `..`, slashes, empty, and uppercase).
 */
export function sanitizeSkillName(raw: string): string {
	const name = raw.trim().toLowerCase();
	if (!SKILL_NAME_PATTERN.test(name)) {
		throw new Error(
			`Invalid skill name "${raw}". Use lowercase letters, digits, and hyphens (1-64 chars, starting with a letter or digit).`,
		);
	}
	return name;
}

/**
 * Whether `name` is a safe managed-skill name (the exact post-sanitize shape).
 * Used to validate names read from disk at discovery time — a managed
 * `SKILL.md` whose `frontmatter.name` was not produced by `sanitizeSkillName`
 * (e.g. hand-placed) must not render unescaped into the system prompt.
 */
export function isValidManagedSkillName(name: string): boolean {
	return SKILL_NAME_PATTERN.test(name);
}

/**
 * Neutralize a machine-generated managed-skill description so it cannot break
 * out of the system prompt's `<skills>` listing. Managed descriptions are
 * generated from prior task content and persist across sessions, so this is a
 * trust boundary: strip control/format chars, angle brackets (`<system-directive>`
 * / `</skills>`), and Markdown fence delimiters (backticks, `~~~`), then collapse
 * to a single line. Applied on BOTH write and read so existing files are safe too.
 */
export function sanitizeManagedDescription(raw: string): string {
	return raw
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/[<>`]/g, "")
		.replace(/~{2,}/g, "~")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Frontmatter key holding a managed skill's provenance. Namespaced (`x-omp-`)
 * so it never collides with Agent Skills fields; read with `rawKeys` because the
 * default frontmatter parse camel-cases it to `xOmpProvenance`. Provenance is
 * never rendered into the system prompt — only `name`/`description` are.
 */
export const MANAGED_SKILL_PROVENANCE_KEY = "x-omp-provenance";

/** Most recent contributing sessions/projects kept per managed skill. */
export const MAX_PROVENANCE_ENTRIES = 20;

/** Tool that wrote a managed skill. */
export type ManagedSkillGenerator = "manage_skill" | "learn";

/**
 * Where a managed skill came from: the writing tool, when it was created and
 * last updated, and the sessions/projects whose work produced it (oldest
 * first, capped at {@link MAX_PROVENANCE_ENTRIES}). Session ids are the source
 * episodes a reviewer resumes to see why the skill exists; several projects
 * mark a procedure learned in more than one context.
 */
export interface ManagedSkillProvenance {
	generator: ManagedSkillGenerator;
	/** Absent when the skill predates provenance stamping. */
	created?: string;
	updated: string;
	sessions: string[];
	projects: string[];
}

/** Identity of one managed-skill write, merged into the stored provenance. */
export interface ManagedSkillOrigin {
	generator: ManagedSkillGenerator;
	sessionId?: string | null;
	project?: string;
}

function isGenerator(value: unknown): value is ManagedSkillGenerator {
	return value === "manage_skill" || value === "learn";
}

/** Single-line, control-free string from an on-disk provenance value; empty when not a string. */
function provenanceString(value: unknown): string {
	return typeof value === "string" ? value.replace(/[\p{Cc}\p{Cf}]/gu, "").trim() : "";
}

function provenanceList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return value.map(provenanceString).filter(entry => entry.length > 0);
}

/**
 * Parse the provenance block from raw-keyed frontmatter. Returns undefined when
 * absent or unusable (hand-placed or pre-provenance skills).
 */
export function readManagedSkillProvenance(frontmatter: Record<string, unknown>): ManagedSkillProvenance | undefined {
	const raw = frontmatter[MANAGED_SKILL_PROVENANCE_KEY];
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const record = raw as Record<string, unknown>;
	const updated = provenanceString(record.updated);
	if (!isGenerator(record.generator) || !updated) return undefined;
	const created = provenanceString(record.created);
	return {
		generator: record.generator,
		...(created ? { created } : {}),
		updated,
		sessions: provenanceList(record.sessions),
		projects: provenanceList(record.projects),
	};
}

function appendRecent(list: readonly string[], value: string | null | undefined): string[] {
	const next = list.filter(entry => entry !== value);
	if (value) next.push(value);
	return next.slice(-MAX_PROVENANCE_ENTRIES);
}

/**
 * Fold one write into the prior provenance: `created` survives updates, the
 * writer's session/project move to the most-recent end of their lists.
 */
function nextProvenance(
	action: WriteManagedSkillInput["action"],
	prior: ManagedSkillProvenance | undefined,
	origin: ManagedSkillOrigin,
	now: string,
): ManagedSkillProvenance {
	const created = action === "create" ? now : prior?.created;
	return {
		generator: origin.generator,
		...(created ? { created } : {}),
		updated: now,
		sessions: appendRecent(prior?.sessions ?? [], origin.sessionId),
		projects: appendRecent(prior?.projects ?? [], origin.project),
	};
}

/**
 * Serialize the `name`/`description` frontmatter block (plus provenance when
 * given) via the repo's YAML helper (round-trips through `parseFrontmatter`).
 */
export function toSkillFrontmatter(name: string, description: string, provenance?: ManagedSkillProvenance): string {
	const frontmatter = YAML.stringify(
		{
			name,
			description: sanitizeManagedDescription(description),
			...(provenance ? { [MANAGED_SKILL_PROVENANCE_KEY]: provenance } : {}),
		},
		null,
		2,
	).trimEnd();
	return `---\n${frontmatter}\n---\n`;
}

export interface WriteManagedSkillInput {
	action: "create" | "update";
	name: string;
	description: string;
	body: string;
	/** Who is writing; stamped into the skill's provenance. */
	origin: ManagedSkillOrigin;
}

/**
 * Serialize create/update/delete on the same skill. Both tools are
 * non-exclusive, so a parallel tool batch in one turn can run two mutations on
 * the same skill at once (e.g. an update observing the file mid-delete). This
 * per-name chain includes scope lookup: an unscoped operation can target either
 * store. Other names proceed independently. The queue is in-process only.
 */
const skillMutationChains = new Map<string, Promise<unknown>>();
function serializeSkillMutation<T>(name: string, op: () => Promise<T>): Promise<T> {
	const prev = skillMutationChains.get(name) ?? Promise.resolve();
	const run = prev.then(op, op);
	const guarded = run.catch(() => {});
	skillMutationChains.set(name, guarded);
	void guarded.finally(() => {
		if (skillMutationChains.get(name) === guarded) skillMutationChains.delete(name);
	});
	return run;
}

async function lstatIfPresent(file: string): Promise<Stats | null> {
	try {
		return await fs.lstat(file);
	} catch (err) {
		if (isEnoent(err)) return null;
		throw err;
	}
}

export async function assertProjectManagedRootSafe(root: string): Promise<void> {
	if ((await lstatIfPresent(path.dirname(root)))?.isSymbolicLink()) {
		throw new Error("The project-managed-skills parent is a symlink; refusing to use it.");
	}
	if ((await lstatIfPresent(root))?.isSymbolicLink()) {
		throw new Error("The project-managed-skills root is a symlink; refusing to use it.");
	}
}

async function assertGlobalManagedRootSafe(root: string): Promise<void> {
	if (!(await lstatIfPresent(root))?.isSymbolicLink()) return;
	// Operators may deliberately link only the global root to an existing directory.
	const targetStat = await fs.stat(root).catch(err => {
		if (isEnoent(err)) {
			throw new Error(`The managed-skills root ${root} is a broken symlink; refusing to write.`);
		}
		throw err;
	});
	if (!targetStat.isDirectory()) {
		throw new Error(`The managed-skills root ${root} links to a non-directory; refusing to write.`);
	}
}

const UPDATE_FILE_OPEN_FLAGS = fsConstants.O_RDWR | fsConstants.O_NOFOLLOW;

function assertManagedSkillFileSafeForUpdate(name: string, fileStat: Stats): void {
	if (!fileStat.isFile()) {
		throw new Error(`Managed skill "${name}" SKILL.md is not a regular file; refusing to overwrite it.`);
	}
	if (fileStat.nlink > 1) {
		throw new Error(
			`Managed skill "${name}" SKILL.md has ${fileStat.nlink} hard links; refusing to overwrite a file that may be user-authored elsewhere.`,
		);
	}
}

async function openManagedSkillFileForUpdate(name: string, file: string) {
	try {
		return await fs.open(file, UPDATE_FILE_OPEN_FLAGS);
	} catch (err) {
		if ((err as { code?: string }).code === "ELOOP") {
			throw new Error(`Managed skill "${name}" SKILL.md is a symlink; refusing to overwrite it.`);
		}
		throw err;
	}
}

interface ManagedSkillWriteResult {
	path: string;
	scope: ManagedSkillScope;
}

/** Create or update a managed skill and report the store that changed. */
export function writeManagedSkill(
	input: WriteManagedSkillInput,
	location?: ManagedSkillLocation,
): Promise<ManagedSkillWriteResult>;
/** Reserve the name now. A queued predicate can wait for lesson storage or decline the write. */
export function writeManagedSkill(
	input: WriteManagedSkillInput,
	location: ManagedSkillLocation,
	shouldWrite: (name: string) => Promise<boolean>,
): Promise<ManagedSkillWriteResult | null>;
export async function writeManagedSkill(
	input: WriteManagedSkillInput,
	location: ManagedSkillLocation = GLOBAL_MANAGED_SKILLS,
	shouldWrite?: (name: string) => Promise<boolean>,
): Promise<ManagedSkillWriteResult | null> {
	const name = sanitizeSkillName(input.name);
	return serializeSkillMutation(name, async () => {
		if (shouldWrite && !(await shouldWrite(name))) return null;
		const description = sanitizeManagedDescription(input.description);
		const body = input.body.trim();
		// Discovery drops skills without a description. Do not report a successful write.
		if (!description) {
			throw new Error(`Managed skill "${name}" needs a non-empty description.`);
		}
		if (!body) {
			throw new Error(`Managed skill "${name}" needs a non-empty body.`);
		}
		const render = (prior: ManagedSkillProvenance | undefined): Buffer => {
			const provenance = nextProvenance(input.action, prior, input.origin, new Date().toISOString());
			const content = Buffer.from(`${toSkillFrontmatter(name, description, provenance)}\n${body}\n`, "utf8");
			// Include frontmatter and provenance in the final UTF-8 size.
			if (content.byteLength > MAX_MANAGED_SKILL_BYTES) {
				throw new Error(
					`Managed skill is ${content.byteLength} bytes; the limit is ${MAX_MANAGED_SKILL_BYTES}. Trim the body or description.`,
				);
			}
			return content;
		};
		const { scope, root } = await resolveMutationStore(input.action, name, location);
		const dir = path.join(root, name);
		const file = path.join(dir, "SKILL.md");
		// Reject a symlinked skill directory: an intermediate symlink would let the
		// write escape the isolated managed root. lstat does not follow the final
		// component, so a symlinked `dir` is caught here.
		const dirStat = await lstatIfPresent(dir);
		if (dirStat?.isSymbolicLink()) {
			throw new Error(
				`Managed skill "${name}" resolves through a symlink; refusing to write outside the managed directory.`,
			);
		}
		if (input.action === "create") {
			const content = render(undefined);
			await fs.mkdir(dir, { recursive: true });
			// O_CREAT|O_EXCL ("wx"): atomic create that fails if the file already
			// exists (closing the check-then-write race) and refuses a symlinked SKILL.md.
			try {
				await fs.writeFile(file, content, { flag: "wx" });
			} catch (err) {
				if ((err as { code?: string }).code === "EEXIST") {
					throw new Error(
						`Managed skill "${name}" already exists in the ${scope} scope. Use action "update" to change it.`,
					);
				}
				throw err;
			}
			return { path: file, scope };
		}
		// update: the file must already exist, be a plain managed file, and must
		// not share an inode with a user-authored file via hard link. Open the
		// checked file handle before truncating so a path swap after lstat cannot
		// redirect the write into a symlink or newly hard-linked target.
		const fileStat = await lstatIfPresent(file);
		if (fileStat === null) {
			throw new Error(
				`Managed skill "${name}" does not exist in the ${scope} scope. Use action "create" to add it.`,
			);
		}
		if (fileStat.isSymbolicLink()) {
			throw new Error(`Managed skill "${name}" SKILL.md is a symlink; refusing to overwrite it.`);
		}
		assertManagedSkillFileSafeForUpdate(name, fileStat);
		const handle = await openManagedSkillFileForUpdate(name, file);
		try {
			const openStat = await handle.stat();
			assertManagedSkillFileSafeForUpdate(name, openStat);
			// Carry the stored provenance forward (created date, contributing sessions/projects).
			const { frontmatter } = parseFrontmatter(await handle.readFile({ encoding: "utf8" }), {
				source: file,
				rawKeys: true,
				level: "off",
			});
			const content = render(readManagedSkillProvenance(frontmatter));
			await handle.truncate(0);
			// Positional writes: the read above advanced the handle's file position.
			let offset = 0;
			while (offset < content.byteLength) {
				const { bytesWritten } = await handle.write(content, offset, content.byteLength - offset, offset);
				offset += bytesWritten;
			}
		} finally {
			await handle.close();
		}
		return { path: file, scope };
	});
}

/** A managed skill as stored on disk, for review listings. */
export interface ManagedSkillEntry {
	name: string;
	description: string;
	path: string;
	provenance?: ManagedSkillProvenance;
}

/**
 * List every managed skill on disk (including ones an authored skill shadows),
 * most recently updated first. Symlinked or invalidly named entries are skipped
 * — the same entries the write/delete primitives refuse to touch.
 */
export async function listManagedSkills(): Promise<ManagedSkillEntry[]> {
	const root = getManagedSkillsDir();
	const dirents = await fs.readdir(root, { withFileTypes: true }).catch(err => {
		if (isEnoent(err)) return [];
		throw err;
	});
	const entries = await Promise.all(
		dirents
			.filter(dirent => dirent.isDirectory() && isValidManagedSkillName(dirent.name))
			.map(async (dirent): Promise<ManagedSkillEntry | null> => {
				const file = path.join(root, dirent.name, "SKILL.md");
				const content = await fs.readFile(file, "utf8").catch(err => {
					if (isEnoent(err)) return null;
					throw err;
				});
				if (content === null) return null;
				const { frontmatter } = parseFrontmatter(content, { source: file, rawKeys: true, level: "off" });
				const provenance = readManagedSkillProvenance(frontmatter);
				return {
					name: dirent.name,
					description: sanitizeManagedDescription(provenanceString(frontmatter.description)),
					path: file,
					...(provenance ? { provenance } : {}),
				};
			}),
	);
	return entries
		.filter((entry): entry is ManagedSkillEntry => entry !== null)
		.sort(
			(a, b) =>
				(b.provenance?.updated ?? "").localeCompare(a.provenance?.updated ?? "") || a.name.localeCompare(b.name),
		);
}

/** Delete a managed skill directory from `location` (default: global). Throws when it does not exist. */
export async function deleteManagedSkill(
	name: string,
	location: ManagedSkillLocation = GLOBAL_MANAGED_SKILLS,
): Promise<ManagedSkillScope> {
	const safe = sanitizeSkillName(name);
	return serializeSkillMutation(safe, async () => {
		const { scope, root } = await resolveMutationStore("delete", safe, location);
		const dir = path.join(root, safe);
		const dirStat = await lstatIfPresent(dir);
		if (dirStat?.isSymbolicLink()) {
			throw new Error(`Managed skill "${safe}" is a symlink; refusing to delete outside the managed directory.`);
		}
		if ((await lstatIfPresent(path.join(dir, "SKILL.md")))?.isSymbolicLink()) {
			throw new Error(`Managed skill "${safe}" SKILL.md is a symlink; refusing to delete it.`);
		}
		try {
			await fs.rm(dir, { recursive: true });
		} catch (err) {
			if (isEnoent(err)) {
				throw new Error(`Managed skill "${safe}" does not exist in the ${scope} scope.`);
			}
			throw err;
		}
		return scope;
	});
}
