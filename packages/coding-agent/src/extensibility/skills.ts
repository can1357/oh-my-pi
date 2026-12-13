import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	getProjectDir,
	isEnoent,
	normalizePathForComparison,
	parseFrontmatter,
	prompt,
	relativePathWithinNormalizedRoot,
} from "@oh-my-pi/pi-utils";
import { flattenRichText, type RichText, type RichTextPart } from "@oh-my-pi/pi-wire";
import { richTextToPlainCopy } from "../atoms/format";
import {
	isValidManagedSkillName,
	MANAGED_SKILLS_PROVIDER_ID,
	sanitizeManagedDescription,
} from "../autolearn/managed-skills";
import { reset as resetCapabilities } from "../capability";
import { skillCapability } from "../capability/skill";
import type { EffectiveExtensionRoots, SourceMeta } from "../capability/types";
import type { Settings } from "../config/settings";
import { cfgDisabledExtensions, cfgSkills, type SkillsSettings } from "./settings";
import { type Skill as CapabilitySkill, loadCapability, type SkillFrontmatter } from "../discovery";
import {
	clearPluginRootsAndCaches,
	compareSkillOrder,
	isSupersededPluginPath,
	registeredPluginRootOf,
	scanSkillsFromDir,
} from "../discovery/helpers";
import { allowsSkillTokens, SKILL_TOKEN_RE } from "./skill-tokens";
import autoloadTemplate from "../prompts/skills/autoload.md" with { type: "text" };
import userInvocationTemplate from "../prompts/skills/user-invocation.md" with { type: "text" };
import { SKILLSHARE_PROVIDER_ID } from "../discovery/skillshare";
import { substitutePluginRoot } from "../discovery/substitute-plugin-root";
import type { SkillPromptDetails } from "../session/messages";
import { expandTilde } from "../tools/path-utils";

export { allowsSkillTokens, SKILL_TOKEN_RE };

/** Provider id for skills loaded from `skills.customDirectories` (see `loadSkills`). */
const CUSTOM_DIR_PROVIDER_ID = "custom";

export interface Skill {
	name: string;
	description: string;
	filePath: string;
	baseDir: string;
	source: string;
	/**
	 * When `true`, the skill is loaded and reachable via `skill://<name>` and
	 * (when enabled) `/skill:<name>`, but is excluded from the rendered system
	 * prompt's `<skills>` listing.
	 */
	hide?: boolean;
	/**
	 * Filesystem-resolved plugin root for Agent Plugin skills (spec §4.1):
	 * every `skill://` resource access must realpath-resolve within it.
	 */
	containRoot?: string;
	/**
	 * Plugin install path supplying this skill (Claude marketplace plugins).
	 * `${CLAUDE_PLUGIN_ROOT}` / `${OMP_PLUGIN_ROOT}` in the skill's Markdown
	 * body are substituted with it when the body is read (#20165).
	 */
	pluginRoot?: string;
	/** Source metadata for display */
	_source?: SourceMeta;
}

/**
 * Whether the `<skills>` listing and the skill notices show `skill`: not hidden by its frontmatter or
 * `skills.manualSkills` (`hide`), nor by name in `hidden` (the session's extension-hidden set).
 * Hidden skills stay reachable through `skill://<name>` and `/skill:<name>`.
 */
export function isSkillListed(skill: Skill, hidden: ReadonlySet<string> | undefined): boolean {
	return skill.hide !== true && hidden?.has(skill.name) !== true;
}

/**
 * Filters `skills` by an agent definition's `skills` allowlist. Undefined keeps every skill; otherwise a skill is
 * kept when its name matches any entry as a `Bun.Glob` pattern (the `skills.includeSkills` rule, so an exact name
 * matches itself). An empty allowlist keeps none.
 */
export function filterSkillsByAllowlist<T extends readonly Skill[]>(
	skills: T,
	allowlist: readonly string[] | undefined,
): T | Skill[] {
	if (allowlist === undefined) return skills;
	const patterns = allowlist.map(pattern => new Bun.Glob(pattern));
	return skills.filter(skill => patterns.some(pattern => pattern.match(skill.name)));
}

/**
 * A frozen copy of `skill`, its source metadata included, for extension contexts: an extension can read it
 * but never edit the records `skill://` and the provenance checks resolve.
 */
export function readonlySkillCopy(skill: Skill): Readonly<Skill> {
	const source = skill._source && Object.freeze({ ...skill._source });
	return Object.freeze({ ...skill, _source: source });
}

export interface SkillWarning {
	skillPath: string;
	message: string;
}

export interface LoadSkillsResult {
	skills: Skill[];
	warnings: SkillWarning[];
}

/**
 * Namespace a skill takes when its bare name is already claimed by a different
 * skill. Prefers the provider-supplied plugin identity (`_source.pluginName`,
 * set by every registry-backed provider) when present, since installed plugin
 * caches (`<marketplace>/<plugin>/<version>/skills/...`) put a version string,
 * not the plugin name, in the path segment owning `skills/` — path parsing
 * alone would namespace by version and change on every plugin update.
 * Otherwise derived from the path so every other provider gets one without
 * plumbing: the directory owning `skills/` (a plugin or package root), else
 * the directory holding the skill (a custom skills root), else the provider.
 * Dotted homes (`.claude/skills`, `~/.agents/skills`) are not meaningful names.
 */
function skillNamespace(skill: Pick<CapabilitySkill, "path" | "_source">): string {
	let root = skill._source.pluginName;
	if (root === undefined) {
		const segments = skill.path.split(/[\\/]/);
		const skillsIndex = segments.lastIndexOf("skills");
		// `<root>/skills/**/SKILL.md` → root; marketplace caches name the root
		// `<marketplace>___<plugin>___<version>` → plugin.
		// `<root>/<skill>/SKILL.md` (no `skills/` segment) → root.
		const pathRoot = skillsIndex > 0 ? segments[skillsIndex - 1] : segments[segments.length - 3];
		const cached = pathRoot?.split("___");
		root = cached?.length === 3 ? cached[1] : pathRoot;
	}
	if (!root || root.startsWith(".")) return skill._source.provider;
	// Namespaces are addressed through `/skill:<ns>/<name>` and `skill://<ns>/<name>`,
	// so they must be a single token: collapse runs of whitespace and other
	// non-name characters to `-` (a distinct root whose sanitized namespace
	// collides just resolves through the normal `~N` suffix path).
	const safe = root.replace(/[^\p{L}\p{N}_-]+/gu, "-").replace(/^-+|-+$/g, "");
	return safe || skill._source.provider;
}

interface AdmittedBody {
	/** Pre-collision frontmatter name. Kept explicitly because a legal raw
	 * name may itself end in `~N`, making a registered alias like
	 * `<ns>/foo~2` indistinguishable from a generated collision suffix. */
	rawName: string;
	body: string;
	/** Parsed frontmatter, compared alongside `body` for the identical-content
	 * collapse: two skills can share a body but differ in `description`,
	 * `allowed-tools`, or another field, and must not be silently merged. */
	frontmatter: SkillFrontmatter | undefined;
	namespace: string;
	filePath: string;
}

interface CollisionResolution {
	name: string;
	warning?: string;
	/** Registered names the candidate makes redundant: byte-identical content it
	 * now covers under the bare name. Removed without an alias or a warning. */
	dropped: string[];
	/** The current bare holder, moved to `newName` to make room for an outranking candidate. */
	displaced?: { newName: string; warning: string };
}

/**
 * Resolve a same-name skill against what is already loaded.
 * - Precedence, when raw names collide:
 *   1. An authored skill always outranks a registry-installed package
 *      (`omp skill install`, the `skillshare` provider) — installed steps
 *      aside regardless of admission order.
 *   2. A custom-directory skill always outranks a provider skill (#7190's
 *      override contract) — the provider skill steps aside even though it
 *      was admitted first (custom directories are merged after providers).
 *   3. Otherwise, whichever was admitted first — provider-priority order for
 *      providers, array order within `skills.customDirectories` for custom
 *      directories — keeps the bare name.
 * - A candidate that outranks the bare holder always takes the bare name (the
 *   override contract is about which FILE is authoritative, not which text
 *   renders the same). Registered copies with identical body AND frontmatter
 *   are dropped rather than kept as aliases; if the bare holder itself is
 *   identical it is dropped too, otherwise it is namespaced as
 *   `<namespace>/<name>` (a taken slot gets a numeric `~N` suffix).
 * - Any other candidate identical to a registered copy → silently dropped
 *   (`undefined`); a differing one is namespaced.
 */
function resolveCollision(
	skillMap: Map<string, Skill>,
	admitted: Map<string, AdmittedBody>,
	candidate: Skill,
	candidateBody: string,
	candidateFrontmatter: SkillFrontmatter | undefined,
	namespace: string,
): CollisionResolution | undefined {
	const existingEntries = [...admitted.entries()].filter(([_, e]) => e.rawName === candidate.name);
	if (existingEntries.length === 0) {
		return { name: candidate.name, dropped: [] };
	}

	const bareSkill = skillMap.get(candidate.name);
	const candidateInstalled = candidate._source?.provider === SKILLSHARE_PROVIDER_ID;
	const bareInstalled = bareSkill?._source?.provider === SKILLSHARE_PROVIDER_ID;
	const candidateCustom = candidate._source?.provider === CUSTOM_DIR_PROVIDER_ID;
	const bareCustom = bareSkill?._source?.provider === CUSTOM_DIR_PROVIDER_ID;
	const identical = existingEntries
		.filter(([_, e]) => e.body === candidateBody && Bun.deepEquals(e.frontmatter, candidateFrontmatter))
		.map(([name]) => name);

	if (bareSkill && ((bareInstalled && !candidateInstalled) || (candidateCustom && !bareCustom))) {
		if (identical.includes(candidate.name)) return { name: candidate.name, dropped: identical };
		const bareEntry = admitted.get(candidate.name)!;
		let namespacedBare = `${bareEntry.namespace}/${bareEntry.rawName}`;
		for (let n = 2; skillMap.has(namespacedBare) && !identical.includes(namespacedBare); n++)
			namespacedBare = `${bareEntry.namespace}/${bareEntry.rawName}~${n}`;
		return {
			name: candidate.name,
			dropped: identical,
			displaced: {
				newName: namespacedBare,
				warning: `name collision: ${bareInstalled ? "installed " : ""}"${bareEntry.rawName}" from ${bareSkill.filePath} is overridden by ${candidate.filePath}; available as "${namespacedBare}"`,
			},
		};
	}
	if (identical.length > 0) return undefined;

	// Otherwise the already-admitted skill keeps the bare name (first-admitted
	// wins, or the authored skill over an installed package); only the new
	// candidate is namespaced.
	let namespaced = `${namespace}/${candidate.name}`;
	for (let n = 2; skillMap.has(namespaced); n++) {
		namespaced = `${namespace}/${candidate.name}~${n}`;
	}
	if (bareSkill && !bareInstalled && candidateInstalled) {
		return {
			name: namespaced,
			dropped: [],
			warning: `name collision: installed "${candidate.name}" from ${candidate.filePath} is overridden by ${bareSkill.filePath}; available as "${namespaced}"`,
		};
	}
	const referencePath = existingEntries[0][1].filePath;
	return {
		name: namespaced,
		dropped: [],
		warning: `name collision: "${candidate.name}" from ${candidate.filePath} differs from ${referencePath}; available as "${namespaced}"`,
	};
}

let activeSkills: readonly Skill[] = [];

/**
 * Process-global snapshot of skills the active session loaded.
 * Read by internal URL protocol handlers (skill://).
 */
export function getActiveSkills(): readonly Skill[] {
	return activeSkills;
}

/** Replace the active skill snapshot. Called once per top-level session. */
export function setActiveSkills(value: readonly Skill[]): void {
	activeSkills = value;
}

/** Reset the active skill snapshot. Test-only. */
export function resetActiveSkillsForTests(): void {
	activeSkills = [];
}

/**
 * Whether `name` is already claimed by an active authored (non-managed) skill.
 *
 * Managed (auto-learn) skills resolve dead-last in discovery, so an authored
 * skill of the same name always wins (see `loadSkills`) and a managed skill
 * written under an authored name is silently dropped — it never surfaces.
 * `manage_skill` create consults this to refuse the write up front instead of
 * reporting a false "Created" for a skill that can never appear.
 */
export function isNameClaimedByAuthoredSkill(name: string): boolean {
	return getActiveSkills().some(
		skill => skill.name === name && skill._source?.provider !== MANAGED_SKILLS_PROVIDER_ID,
	);
}

/**
 * Loads the skill an explicit `--skill <path>` names: a skill directory holding `SKILL.md`,
 * a `SKILL.md` file (its directory is loaded), or a skills root, resolved against `cwd`.
 * A missing path is a warning.
 */
export async function loadSkillPath(skillPath: string, cwd: string): Promise<LoadSkillsResult> {
	const resolved = path.resolve(cwd, skillPath);
	const stat = await fs.stat(resolved).catch(() => undefined);
	if (!stat) return { skills: [], warnings: [{ skillPath: resolved, message: "Skill path does not exist" }] };
	if (!stat.isDirectory() && path.basename(resolved) !== "SKILL.md") {
		return { skills: [], warnings: [{ skillPath: resolved, message: "Skill file must be named SKILL.md" }] };
	}
	const dir = stat.isDirectory() ? resolved : path.dirname(resolved);
	return loadSkillsFromDir({ dir, source: "custom:user", includeSelf: true });
}

/** `skills` plus the explicit `--skill` ones, which replace a discovered skill of the same name. */
export function withExplicitSkills(skills: Skill[], explicit: readonly Skill[]): Skill[] {
	if (explicit.length === 0) return skills;
	const names = new Set(explicit.map(skill => skill.name));
	return [...skills.filter(skill => !names.has(skill.name)), ...explicit];
}

export interface LoadSkillsFromDirOptions {
	/** Directory to scan for skills */
	dir: string;
	/** Source identifier for these skills */
	source: string;
	/** Also load `<dir>/SKILL.md` when `dir` is itself a skill directory. */
	includeSelf?: boolean;
}

export async function loadSkillsFromDir(options: LoadSkillsFromDirOptions): Promise<LoadSkillsResult> {
	const [rawProviderId, rawLevel] = options.source.split(":", 2);
	const providerId = rawProviderId || CUSTOM_DIR_PROVIDER_ID;
	const level: "user" | "project" = rawLevel === "project" ? "project" : "user";
	const result = await scanSkillsFromDir(
		{ cwd: getProjectDir(), home: os.homedir(), repoRoot: null },
		{
			dir: options.dir,
			providerId,
			level,
			requireDescription: true,
			includeSelf: options.includeSelf,
		},
	);

	return {
		skills: result.items.map(capSkill => ({
			name: capSkill.name,
			description: typeof capSkill.frontmatter?.description === "string" ? capSkill.frontmatter.description : "",
			filePath: capSkill.path,
			baseDir: capSkill.path.replace(/[\\/]SKILL\.md$/, ""),
			source: options.source,
			...(capSkill.containRoot !== undefined && { containRoot: capSkill.containRoot }),
			...(capSkill._source?.pluginRoot !== undefined && { pluginRoot: capSkill._source.pluginRoot }),
			hide: capSkill.frontmatter?.hide === true || capSkill.frontmatter?.disableModelInvocation === true,
			_source: capSkill._source,
		})),
		warnings: (result.warnings ?? []).map(message => ({ skillPath: options.dir, message })),
	};
}

export interface LoadSkillsOptions extends SkillsSettings {
	/** Working directory for project-local skills. Default: getProjectDir() */
	cwd?: string;
	/** Disabled extension ids (`disabledExtensions`); `skill:<name>` entries hide those skills. */
	disabledExtensions?: string[];
	/**
	 * Session-local extension roots. Post-startup reloads pass their live
	 * session value so explicit roots, discovery mode, and configured
	 * extensions all survive outside the construction-time invocation scope.
	 */
	extensionRoots?: EffectiveExtensionRoots;
}

/**
 * Load skills from all configured locations.
 * Returns skills and any validation warnings.
 */
export async function loadSkills(options: LoadSkillsOptions = {}): Promise<LoadSkillsResult> {
	const {
		cwd = getProjectDir(),
		enabled = true,
		enableClaudeProject = true,
		enablePiUser = true,
		enablePiProject = true,
		enableAgentsUser = true,
		enableAgentsProject = true,
		customDirectories = [],
		ignoredSkills = [],
		manualSkills = [],
		includeSkills = [],
		disabledExtensions = [],
		extensionRoots,
	} = options;

	// Early return if skills are disabled
	if (!enabled) {
		return { skills: [], warnings: [] };
	}
	function isSourceEnabled(source: SourceMeta): boolean {
		const { provider, level } = source;
		// Managed skills (auto-learn) are OMP-native and discovered unconditionally
		// — third-party CLI toggles must never silently hide them (cf. #2401). The
		// master `enabled` flag above still gates them.
		if (provider === MANAGED_SKILLS_PROVIDER_ID) return true;
		if (provider === "claude" && level === "project") return enableClaudeProject;
		if (provider === "native" && level === "user") return enablePiUser;
		if (provider === "native" && level === "project") return enablePiProject;
		if (provider === "agents" && level === "user") return enableAgentsUser;
		if (provider === "agents" && level === "project") return enableAgentsProject;
		return true;
	}

	// Use capability API to load all skills
	const result = await loadCapability<CapabilitySkill>(skillCapability.id, {
		cwd,
		disabledExtensions,
		extensionRoots,
	});

	const skillMap = new Map<string, Skill>();
	const realPathSet = new Set<string>();
	/** Admission per registered skill name; identical raw name + body collapses silently. */
	const admitted = new Map<string, AdmittedBody>();
	const collisionWarnings: SkillWarning[] = [];

	// Check if skill name matches any of the include patterns
	function matchesIncludePatterns(name: string): boolean {
		if (includeSkills.length === 0) return true;
		return includeSkills.some(pattern => new Bun.Glob(pattern).match(name));
	}

	// Check if skill name matches any of the ignore patterns
	function matchesIgnorePatterns(name: string): boolean {
		if (ignoredSkills.length === 0) return false;
		return ignoredSkills.some(pattern => new Bun.Glob(pattern).match(name));
	}

	const disabledSkillNames = new Set(
		(disabledExtensions ?? []).filter(id => id.startsWith("skill:")).map(id => id.slice(6)),
	);
	// Select authored skills from the pre-dedup superset. `loadCapability`
	// dedupes before source toggles, so a disabled high-priority provider must
	// not hide an enabled lower-priority provider with the same skill name.
	// Same-name candidates survive here; `admit` below resolves them by content
	// (identical → dropped) or namespace (different → `<ns>/<name>`). Exclusions
	// apply to the raw name so a namespaced alias cannot bypass them; include
	// patterns are matched against the final name the user actually sees.
	const filteredSkills = result.all.filter(capSkill => {
		if (capSkill._source.provider === MANAGED_SKILLS_PROVIDER_ID) return false;
		if (disabledSkillNames.has(capSkill.name)) return false;
		if (!isSourceEnabled(capSkill._source)) return false;
		return !matchesIgnorePatterns(capSkill.name);
	});

	/**
	 * Resolve the skill's final name, apply the exclusion filters to it, and
	 * store it. Returns the stored name, or undefined when the skill was a
	 * duplicate, excluded, or rejected. Include patterns run once every name is
	 * final (see the end of this function): filtering here would drop the bare
	 * skill and leave a namespaced candidate with nothing to collide against.
	 *
	 * Every authored skill — any provider, any custom directory — is admitted
	 * here, which makes this the one place to reserve `/` and `\`: they belong
	 * to the `<namespace>/<name>` form and `skill://<name>/<path>` resolution,
	 * so a raw name (frontmatter is untrusted for registry installs) must never
	 * claim a namespaced address.
	 */
	function admit(
		skill: Skill,
		body: string,
		frontmatter: SkillFrontmatter | undefined,
		namespace: string,
	): string | undefined {
		if (/[\\/]/.test(skill.name)) {
			collisionWarnings.push({
				skillPath: skill.filePath,
				message: `Skill name "${skill.name}" contains a path separator, skipping: ${skill.filePath}`,
			});
			return undefined;
		}
		const resolved = resolveCollision(skillMap, admitted, skill, body, frontmatter, namespace);
		if (!resolved) return undefined;
		const { name, warning, dropped, displaced } = resolved;
		if (disabledSkillNames.has(name) || matchesIgnorePatterns(name)) return undefined;

		for (const droppedName of dropped) {
			skillMap.delete(droppedName);
			admitted.delete(droppedName);
			// The alias no longer exists: retract the warning that advertised it.
			const stale = collisionWarnings.findIndex(w => w.message.endsWith(`available as "${droppedName}"`));
			if (stale !== -1) collisionWarnings.splice(stale, 1);
		}
		if (displaced) {
			// The bare holder; `name` is overwritten by the candidate below.
			const displacedSkill = skillMap.get(name)!;
			const displacedEntry = admitted.get(name)!;
			displacedSkill.name = displaced.newName;
			if (!disabledSkillNames.has(displaced.newName) && !matchesIgnorePatterns(displaced.newName)) {
				skillMap.set(displaced.newName, displacedSkill);
				admitted.set(displaced.newName, displacedEntry);
			}
			collisionWarnings.push({ skillPath: displacedSkill.filePath, message: displaced.warning });
		}

		if (warning) collisionWarnings.push({ skillPath: skill.filePath, message: warning });
		const rawName = skill.name;
		skill.name = name;
		skillMap.set(name, skill);
		admitted.set(name, { rawName, body, frontmatter, namespace, filePath: skill.filePath });
		return name;
	}

	// Batch resolve all real paths in parallel
	const realPaths = await Promise.all(
		filteredSkills.map(async capSkill => {
			try {
				return await fs.realpath(capSkill.path);
			} catch {
				return capSkill.path;
			}
		}),
	);

	// Process skills with resolved paths
	for (let i = 0; i < filteredSkills.length; i++) {
		const capSkill = filteredSkills[i];
		const resolvedPath = realPaths[i];

		// Skip silently if we've already loaded this exact file (via symlink)
		if (realPathSet.has(resolvedPath)) {
			continue;
		}

		const skill: Skill = {
			name: capSkill.name,
			description: typeof capSkill.frontmatter?.description === "string" ? capSkill.frontmatter.description : "",
			filePath: capSkill.path,
			baseDir: capSkill.path.replace(/[\\/]SKILL\.md$/, ""),
			source: `${capSkill._source.provider}:${capSkill.level}`,
			...(capSkill.containRoot !== undefined && { containRoot: capSkill.containRoot }),
			...(capSkill._source?.pluginRoot !== undefined && { pluginRoot: capSkill._source.pluginRoot }),
			hide: capSkill.frontmatter?.hide === true || capSkill.frontmatter?.disableModelInvocation === true,
			_source: capSkill._source,
		};
		if (admit(skill, capSkill.content, capSkill.frontmatter, skillNamespace(capSkill)) !== undefined)
			realPathSet.add(resolvedPath);
	}

	const customDirectoryResults = await Promise.all(
		customDirectories.map(async dir => {
			const expandedDir = expandTilde(dir);
			const scanResult = await scanSkillsFromDir(
				{ cwd, home: os.homedir(), repoRoot: null },
				{
					dir: expandedDir,
					providerId: CUSTOM_DIR_PROVIDER_ID,
					level: "user",
					requireDescription: true,
				},
			);
			return { expandedDir, scanResult };
		}),
	);

	const allCustomSkills: Array<{
		skill: Skill;
		path: string;
		body: string;
		frontmatter: SkillFrontmatter | undefined;
		namespace: string;
	}> = [];
	for (const { expandedDir, scanResult } of customDirectoryResults) {
		for (const capSkill of scanResult.items) {
			if (disabledSkillNames.has(capSkill.name)) continue;
			if (matchesIgnorePatterns(capSkill.name)) continue;
			allCustomSkills.push({
				skill: {
					name: capSkill.name,
					description:
						typeof capSkill.frontmatter?.description === "string" ? capSkill.frontmatter.description : "",
					filePath: capSkill.path,
					baseDir: capSkill.path.replace(/[\\/]SKILL\.md$/, ""),
					source: "custom:user",
					...(capSkill.containRoot !== undefined && { containRoot: capSkill.containRoot }),
					...(capSkill._source?.pluginRoot !== undefined && { pluginRoot: capSkill._source.pluginRoot }),
					hide: capSkill.frontmatter?.hide === true || capSkill.frontmatter?.disableModelInvocation === true,
					_source: { ...capSkill._source, providerName: "Custom" },
				},
				path: capSkill.path,
				body: capSkill.content,
				frontmatter: capSkill.frontmatter,
				namespace: skillNamespace(capSkill),
			});
		}
		collisionWarnings.push(...(scanResult.warnings ?? []).map(message => ({ skillPath: expandedDir, message })));
	}

	const customRealPaths = await Promise.all(
		allCustomSkills.map(async ({ path }) => {
			try {
				return await fs.realpath(path);
			} catch {
				return path;
			}
		}),
	);

	for (let i = 0; i < allCustomSkills.length; i++) {
		const { skill, body, frontmatter, namespace } = allCustomSkills[i];
		const resolvedPath = customRealPaths[i];
		if (realPathSet.has(resolvedPath)) continue;
		if (admit(skill, body, frontmatter, namespace) !== undefined) realPathSet.add(resolvedPath);
	}

	// Managed (auto-learn) skills resolve dead-last with first-wins. Source from
	// result.all (pre-dedup): capability-level dedup runs BEFORE isSourceEnabled,
	// so a managed skill can be shadowed by a higher-priority authored skill that
	// is itself disabled here — managed must stay visible regardless of toggles.
	// Validate the on-disk name (a hand-placed managed file could carry an unsafe
	// frontmatter name) and re-sanitize the description on read. Descriptions and
	// names both render unescaped into the system prompt.
	const managedCandidates = result.all.filter(
		capSkill =>
			capSkill._source.provider === MANAGED_SKILLS_PROVIDER_ID &&
			isValidManagedSkillName(capSkill.name) &&
			!disabledSkillNames.has(capSkill.name) &&
			!matchesIgnorePatterns(capSkill.name) &&
			matchesIncludePatterns(capSkill.name),
	);
	// Names claimed by any ENABLED authored skill (from the pre-dedup superset).
	// Managed defers to these even when capability dedup hid an enabled authored
	// skill behind a disabled higher-priority one, so managed never masks it.
	const enabledAuthoredNames = new Set(
		result.all
			.filter(
				capSkill => capSkill._source.provider !== MANAGED_SKILLS_PROVIDER_ID && isSourceEnabled(capSkill._source),
			)
			.map(capSkill => capSkill.name),
	);
	const managedRealPaths = await Promise.all(
		managedCandidates.map(async capSkill => {
			try {
				return await fs.realpath(capSkill.path);
			} catch {
				return capSkill.path;
			}
		}),
	);
	for (let i = 0; i < managedCandidates.length; i++) {
		const capSkill = managedCandidates[i];
		const resolvedPath = managedRealPaths[i];
		if (realPathSet.has(resolvedPath)) continue;
		if (enabledAuthoredNames.has(capSkill.name)) continue; // an enabled authored skill owns this name
		// Already claimed — e.g. by a custom-directory skill. LOAD-BEARING: custom
		// dirs never enter `result.all`, so they are absent from `enabledAuthoredNames`
		// above; this map check is the ONLY veto that lets a custom-dir authored skill
		// win over a same-named managed one. The custom-dir loop (which populates
		// skillMap, ~30 lines up) MUST run before this block — do not reorder.
		if (skillMap.has(capSkill.name)) continue;
		const rawDescription =
			typeof capSkill.frontmatter?.description === "string" ? capSkill.frontmatter.description : "";
		skillMap.set(capSkill.name, {
			name: capSkill.name,
			description: sanitizeManagedDescription(rawDescription),
			filePath: capSkill.path,
			baseDir: capSkill.path.replace(/[\\/]SKILL\.md$/, ""),
			source: `${capSkill._source.provider}:${capSkill.level}`,
			...(capSkill.containRoot !== undefined && { containRoot: capSkill.containRoot }),
			...(capSkill._source?.pluginRoot !== undefined && { pluginRoot: capSkill._source.pluginRoot }),
			hide: capSkill.frontmatter?.hide === true || capSkill.frontmatter?.disableModelInvocation === true,
			_source: capSkill._source,
		});
		realPathSet.add(resolvedPath);
	}

	const skills = Array.from(skillMap.values()).filter(skill => matchesIncludePatterns(skill.name));
	if (manualSkills.length > 0) {
		const manualGlobs = manualSkills.map(pattern => new Bun.Glob(pattern));
		for (const skill of skills) {
			const rawName = admitted.get(skill.name)?.rawName ?? skill.name;
			if (manualGlobs.some(glob => glob.match(rawName) || glob.match(skill.name))) {
				skill.hide = true;
			}
		}
	}
	// Deterministic ordering for prompt stability (case-insensitive, then exact name, then path).
	skills.sort((a, b) => compareSkillOrder(a.name, a.filePath, b.name, b.filePath));
	return {
		skills,
		warnings: [...(result.warnings ?? []).map(w => ({ skillPath: "", message: w })), ...collisionWarnings],
	};
}

/** What {@link rediscoverSkills} needs from whoever holds a skill list. */
export interface SkillRediscoveryHost {
	/** The holder's current skills. */
	skills: readonly Skill[];
	/** Rediscovers the holder's own skills in place and returns them; absent when the list is fixed. */
	refreshSkills?: () => Promise<readonly Skill[]>;
	/** Stores a re-pointed fixed list, so later reads and subagents spawned from the holder use it. */
	replaceSkills?: (skills: readonly Skill[]) => Promise<void>;
	/** Runs `rediscover`, or joins the holder's pass already in flight, so concurrent misses share one. */
	shareRediscovery?: (rediscover: () => Promise<readonly Skill[]>) => Promise<readonly Skill[]>;
	/**
	 * Rediscovers the holder's own skills for a `skill://` name its list lacks (a skill created or
	 * installed since), rate-limited by the holder; undefined when it skips the pass. Absent for a
	 * fixed list, which gains no new skills.
	 */
	rediscoverForUnknownName?: () => Promise<readonly Skill[]> | undefined;
	/** Settings for a one-off discovery; without them a fixed list cannot be re-pointed. */
	settings?: Settings;
	cwd?: string;
	extensionRoots?: EffectiveExtensionRoots;
}

/**
 * A session that can describe itself as a {@link SkillRediscoveryHost}, asked when one of its skills
 * is read. A caller that cannot describe one (an embedder's partial session) reads the path it holds.
 */
export interface SkillRediscoverySource {
	skillRediscoveryHost?(): SkillRediscoveryHost;
}

/**
 * Skills to use again after one of them went stale: its instruction file is gone (`omp plugin
 * upgrade` installed the new version in a new cache directory and deleted the old one), or the
 * registries now install its plugin elsewhere ({@link isSkillSuperseded}). The plugin-root cache
 * and the discovery file cache still name the old directory, so both are dropped first. A holder
 * that rediscovers its own skills refreshes in place, so its list, its prompt and the process
 * snapshot follow. A fixed list (a subagent given its parent's) keeps every entry whose file still
 * exists; an entry whose file is gone is re-pointed, under the name and listing it already has, at a
 * fresh discovery's same skill of the same plugin ({@link findStaleSkillStandIn}), or dropped when
 * there is none. The holder stores the result, so the next lookup needs no new pass.
 */
export function rediscoverSkills(host: SkillRediscoveryHost): Promise<readonly Skill[]> {
	const rediscover = () => rediscoverHostSkills(host);
	return host.shareRediscovery ? host.shareRediscovery(rediscover) : rediscover();
}

/** Whether `filePath` is gone. Only ENOENT says so: a file that cannot be checked (EACCES, EIO) may still be there. */
async function isMissingFile(filePath: string): Promise<boolean> {
	try {
		await fs.stat(filePath);
		return false;
	} catch (error) {
		return isEnoent(error);
	}
}

async function rediscoverHostSkills(host: SkillRediscoveryHost): Promise<readonly Skill[]> {
	clearPluginRootsAndCaches();
	resetCapabilities();
	if (host.refreshSkills) return host.refreshSkills();
	if (!host.settings) return host.skills;
	const discovered = await loadSkills({
		...cfgSkills.get(host.settings),
		cwd: host.cwd,
		disabledExtensions: cfgDisabledExtensions.get(host.settings),
		extensionRoots: host.extensionRoots,
	});
	const repointed: Skill[] = [];
	for (const skill of host.skills) {
		if (!(await isMissingFile(skill.filePath))) {
			repointed.push(skill);
			continue;
		}
		const fresh = findStaleSkillStandIn(skill, discovered.skills);
		// Under the name and listing this list (and the prompt built from it) already give it: a collision can rename
		// the skill, and the list's creator can hide a skill discovery lists (a skill its parent hid, an autoloaded
		// skill an agent's `skills` allowlist leaves out).
		if (fresh) {
			repointed.push(
				fresh.name === skill.name && fresh.hide === skill.hide
					? fresh
					: { ...fresh, name: skill.name, hide: skill.hide },
			);
		}
	}
	await host.replaceSkills?.(repointed);
	return repointed;
}

/**
 * The skill in `skills`, found by a rediscovery, that stands in for `stale`: one from the same
 * registered plugin that is the same skill there, by name or else by its file's path inside the
 * plugin (a collision can list a plugin's skill under another name: the upgrade that rewrites the
 * registry moves the plugin after one with a same-named skill, which then keeps the bare name).
 * A skill outside any plugin stands in only for a same-named one outside any plugin. A same-named
 * skill from elsewhere has other instructions: another plugin's colliding skill takes the bare name
 * when an upgrade drops it, and a worktree subagent's discovery, which runs in its own cwd, finds
 * that project's skills.
 */
export function findStaleSkillStandIn(
	stale: Pick<Skill, "name" | "filePath">,
	skills: readonly Skill[],
): Skill | undefined {
	const staleRoot = registeredPluginRootOf(stale.filePath);
	const staleRelativePath = staleRoot && pathInsidePluginRoot(staleRoot.root, stale.filePath);
	let samePath: Skill | undefined;
	for (const candidate of skills) {
		const candidateRoot = registeredPluginRootOf(candidate.filePath);
		if (candidateRoot?.pluginId !== staleRoot?.pluginId) continue;
		if (candidate.name === stale.name) return candidate;
		if (
			candidateRoot &&
			typeof staleRelativePath === "string" &&
			staleRelativePath === pathInsidePluginRoot(candidateRoot.root, candidate.filePath)
		) {
			samePath ??= candidate;
		}
	}
	return samePath;
}

/**
 * `filePath` relative to the registered plugin `root` holding it. A root is registered under its
 * path and its real path, and either can match a file named through the other (`/var` vs
 * `/private/var` on macOS), so both sides are compared in normalized form.
 */
function pathInsidePluginRoot(root: string, filePath: string): string | null {
	return relativePathWithinNormalizedRoot(normalizePathForComparison(root), normalizePathForComparison(filePath));
}

/**
 * Whether `holder` must rediscover before it reads `skill` although the skill's file is still there:
 * the plugin registries now install the skill's plugin elsewhere (an upgrade that kept the old
 * version's directory, a project-scope install shadowing a user-scope one). Only a holder that
 * rediscovers its own skills asks: its list follows the registries for its cwd, while a fixed list
 * keeps what its creator gave it for as long as those files exist.
 */
export async function isSkillSuperseded(
	skill: Pick<Skill, "filePath">,
	holder: SkillRediscoveryHost,
): Promise<boolean> {
	return (
		holder.refreshSkills !== undefined && (await isSupersededPluginPath(skill.filePath, os.homedir(), holder.cwd))
	);
}

/**
 * The skill to read instead of `skill`, which went stale ({@link findStaleSkillStandIn}): the holder's
 * own entry when an earlier rediscovery already moved it and that entry is current, otherwise one
 * from a new {@link rediscoverSkills} pass (the holder's entry can be stale too, after a second
 * upgrade). The pass's entry can name `skill`'s own file, when discovery still finds the skill there.
 */
async function findRediscoveredSkill(
	skill: Pick<Skill, "name" | "filePath">,
	host: SkillRediscoveryHost,
): Promise<Skill | undefined> {
	const held = findStaleSkillStandIn(skill, host.skills);
	if (
		held &&
		held.filePath !== skill.filePath &&
		!(await isMissingFile(held.filePath)) &&
		!(await isSkillSuperseded(held, host))
	) {
		return held;
	}
	return findStaleSkillStandIn(skill, await rediscoverSkills(host));
}

export interface BuiltSkillPromptMessage {
	message: string;
	details: SkillPromptDetails;
}

export function getSkillSlashCommandName(skill: Pick<Skill, "name">): string {
	return `skill:${skill.name}`;
}

/**
 * Parsed `/skill:<name>` invocation: either at the start of the draft (the
 * traditional slash-command position) or as a `/skill:<name>` token embedded
 * mid-prompt. For the mid-prompt form the surrounding prose is threaded
 * through as `args` so the skill sees the full user request.
 */
export interface ParsedSkillInvocation {
	/** Bare skill name without the leading `skill:` prefix. */
	name: string;
	/** User-supplied arguments (everything outside the `/skill:<name>` token). */
	args: string;
	/** The draft as submitted (trimmed), token in place — drives the transcript layout. */
	prompt: string;
}

interface SkillToken {
	name: string;
	from: number;
	to: number;
}

function locateSkillToken(text: string): SkillToken | undefined {
	const trimmedStart = text.trimStart();
	if (trimmedStart.startsWith("/skill:")) {
		const spaceIndex = trimmedStart.search(/\s/);
		const end = spaceIndex === -1 ? trimmedStart.length : spaceIndex;
		const name = trimmedStart.slice("/skill:".length, end);
		if (!name) return undefined;
		const from = text.length - trimmedStart.length;
		return { name, from, to: from + end };
	}
	if (!allowsSkillTokens(trimmedStart)) return undefined;
	SKILL_TOKEN_RE.lastIndex = 0;
	const match = SKILL_TOKEN_RE.exec(text);
	if (!match) return undefined;
	return { name: match[2]!, from: match.index + match[1]!.length, to: match.index + match[0].length };
}

/** Route on explicit draft text and skill atoms, never the contents of other atoms. */
function skillRoutingPart(part: RichTextPart): string {
	if (typeof part === "string") return part;
	return part.type === "skill" ? ` /skill:${part.name} ` : " \ufffc ";
}

function trimSkillParts(parts: RichTextPart[]): void {
	const first = parts[0];
	if (typeof first === "string") {
		parts[0] = first.trimStart();
		if (!parts[0]) parts.shift();
	}
	const last = parts.at(-1);
	if (typeof last === "string") {
		parts[parts.length - 1] = last.trimEnd();
		if (!parts.at(-1)) parts.pop();
	}
}

/** Separate the selected token from the user arguments without expanding atoms. */
export function splitSkillDraft(
	draft: RichText,
	name?: string,
	path?: string,
): { name: string; richText: readonly RichTextPart[]; argsRichText: readonly RichTextPart[] } | undefined {
	const parts = flattenRichText(draft);
	const index =
		name === undefined
			? -1
			: parts.findIndex(part => typeof part !== "string" && part.type === "skill" && part.name === name);
	let before: RichTextPart[];
	let after: RichTextPart[];
	if (index >= 0) {
		const selected = parts[index]!;
		if (typeof selected !== "string" && selected.type === "skill") path ??= selected.path;
		before = parts.slice(0, index);
		after = parts.slice(index + 1);
	} else {
		const token = locateSkillToken(parts.map(skillRoutingPart).join(""));
		if (!token || (name !== undefined && token.name !== name)) return undefined;
		name = token.name;
		before = [];
		after = [];
		let offset = 0;
		for (const part of parts) {
			const end = offset + skillRoutingPart(part).length;
			if (end <= token.from) before.push(part);
			else if (offset >= token.to) after.push(part);
			else if (typeof part === "string") {
				if (offset < token.from) before.push(part.slice(0, token.from - offset));
				if (end > token.to) after.push(part.slice(token.to - offset));
			} else if (part.type === "skill" && part.name === name) {
				path ??= part.path;
			} else {
				return undefined;
			}
			offset = end;
		}
	}
	const skillName = name!;
	const richText: RichTextPart[] = [...before, { type: "skill", name: skillName, path }, ...after];
	trimSkillParts(before);
	trimSkillParts(after);
	const argsRichText =
		before.length && after.length ? flattenRichText([before, " ", after]) : before.length ? before : after;
	return { name: skillName, richText, argsRichText };
}

/**
 * Detect a `/skill:<name>` invocation in a user draft.
 *
 * Returns `undefined` when the text contains no skill token. Otherwise:
 *   - Leading form (`/skill:foo bar baz`): name=`foo`, args=`bar baz`.
 *   - Mid-prompt form (`fix the bug /skill:foo focus on auth`): name=`foo`,
 *     args=`fix the bug focus on auth` — the surrounding prose collapsed
 *     into a single args string.
 *
 * Mid-prompt detection is gated by {@link allowsSkillTokens}.
 */
export function parseSkillInvocation(
	text: string,
	richText?: readonly RichTextPart[],
): (ParsedSkillInvocation & Pick<SkillPromptInput, "richText" | "argsRichText">) | undefined {
	if (richText !== undefined) {
		const split = splitSkillDraft(richText);
		return (
			split && {
				...split,
				args: richTextToPlainCopy(split.argsRichText).trim(),
				prompt: richTextToPlainCopy(split.richText).trim(),
			}
		);
	}
	const token = locateSkillToken(text);
	if (!token) return undefined;
	const before = text.slice(0, token.from).trim();
	const after = text.slice(token.to).trim();
	return { name: token.name, args: before && after ? `${before} ${after}` : before || after, prompt: text.trim() };
}

export type SkillInvocationKind = "user" | "autoload";

/** The draft drives the transcript; only its arguments feed the model template. */
export type SkillPromptInput = Pick<ParsedSkillInvocation, "args"> &
	Partial<Pick<ParsedSkillInvocation, "prompt">> & {
		richText?: readonly RichTextPart[];
		argsRichText?: readonly RichTextPart[];
	};

type SkillPromptContent = Pick<LoadedSkillPrompt, "body" | "shell" | "powerShellSource">;

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function shellString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const shell = value.trim();
	return shell ? shell : undefined;
}

function stripYamlComment(value: string): string {
	let quote: '"' | "'" | undefined;
	for (let index = 0; index < value.length; index += 1) {
		const character = value[index];
		if (quote === "'") {
			if (character === "'") {
				if (value[index + 1] === "'") index += 1;
				else quote = undefined;
			}
			continue;
		}
		if (quote === '"') {
			if (character === "\\") index += 1;
			else if (character === '"') quote = undefined;
			continue;
		}
		if (character === '"' || character === "'") quote = character;
		else if (character === "#" && (index === 0 || /\s/.test(value[index - 1] ?? ""))) return value.slice(0, index);
	}
	return value;
}

function parseShellScalar(value: string): string | undefined {
	const scalar = stripYamlComment(value).trim();
	if (!scalar) return undefined;
	if (scalar.length >= 2 && scalar.startsWith("'") && scalar.endsWith("'")) {
		return scalar.slice(1, -1).replaceAll("''", "'");
	}
	if (scalar.length >= 2 && scalar.startsWith('"') && scalar.endsWith('"')) {
		try {
			const parsed: unknown = JSON.parse(scalar);
			return typeof parsed === "string" ? parsed : undefined;
		} catch {
			return undefined;
		}
	}
	if (/^(?:true|false|null|~)$/i.test(scalar)) return undefined;
	if (/^[-+]?(?:\d+|\d*\.\d+)(?:e[-+]?\d+)?$/i.test(scalar)) return undefined;
	if (/^[[{}|>&*!]/.test(scalar)) return undefined;
	return scalar;
}

function shellFromYamlLines(lines: readonly string[]): string | undefined {
	for (const line of lines) {
		if (/^\s/.test(line)) continue;
		const match = /^shell\s*:\s*(.*)$/.exec(line);
		if (match) return parseShellScalar(match[1] ?? "");
	}
	return undefined;
}

function shellFromMarkdownFrontmatter(content: string): string | undefined {
	const lines = content.split(/\r?\n/);
	if (!/^---\s*$/.test((lines[0] ?? "").replace(/^\uFEFF/, ""))) return undefined;
	for (let index = 1; index < lines.length; index += 1) {
		if (/^(?:---|\.\.\.)\s*$/.test(lines[index] ?? "")) return shellFromYamlLines(lines.slice(1, index));
	}
	return undefined;
}

function shellFromParsedFrontmatter(parsed: unknown): string | undefined {
	const root = asRecord(parsed);
	if (!root) return undefined;
	const direct = shellString(root.shell);
	if (direct) return direct;
	for (const key of ["data", "attributes", "metadata", "frontmatter"] as const) {
		const nested = asRecord(root[key]);
		const shell = shellString(nested?.shell);
		if (shell) return shell;
	}
	return undefined;
}

async function readSkillPromptContent(skill: Pick<Skill, "filePath" | "pluginRoot">): Promise<SkillPromptContent> {
	const content = await Bun.file(skill.filePath).text();
	// Only the body is used: keep HTML comments (`repair: false`) and leave YAML
	// diagnostics to the loader, which already parsed this frontmatter.
	const parsed = parseFrontmatter(content, { source: skill.filePath, repair: false, level: "off" });
	const sourceBody = parsed.body.trim();
	// Claude Code parity (#20165): plugin skills resolve ${CLAUDE_PLUGIN_ROOT} /
	// ${OMP_PLUGIN_ROOT} in the Markdown body when the content is loaded.
	const body = skill.pluginRoot === undefined ? sourceBody : substitutePluginRoot(sourceBody, skill.pluginRoot);
	const shell = shellFromParsedFrontmatter(parsed) ?? shellFromMarkdownFrontmatter(content);
	return {
		body,
		...(shell === undefined ? {} : { shell }),
		...(shell === "powershell" ? { powerShellSource: { body: sourceBody, pluginRoot: skill.pluginRoot } } : {}),
	};
}

/** Read a skill's instruction body before rendering user-provided arguments. */
export async function loadSkillPromptBody(skill: Pick<Skill, "filePath" | "pluginRoot">): Promise<string> {
	return (await readSkillPromptContent(skill)).body;
}

/** A skill's instruction body and the skill it was read from. */
export interface LoadedSkillPrompt {
	skill: Pick<Skill, "name" | "filePath" | "baseDir">;
	body: string;
	shell?: string;
	powerShellSource?: { body: string; pluginRoot?: string };
}

function loadedSkillPrompt(
	skill: Pick<Skill, "name" | "filePath" | "baseDir">,
	content: SkillPromptContent,
): LoadedSkillPrompt {
	return { skill, ...content };
}

/**
 * Reads a skill's instruction body. With `source`, a stale skill (its instruction file is gone, or
 * for a session that rediscovers its own skills, its plugin install was replaced; see
 * {@link rediscoverSkills}) is replaced by the same skill of the same plugin from a rediscovery
 * ({@link findStaleSkillStandIn}); the returned `skill` names the file actually read, so render
 * with it.
 */
export async function loadSkillPrompt(
	skill: Pick<Skill, "name" | "filePath" | "baseDir">,
	source?: SkillRediscoverySource,
): Promise<LoadedSkillPrompt> {
	const host = source?.skillRediscoveryHost?.();
	if (host && (await isSkillSuperseded(skill, host))) {
		// The registries install the skill's plugin elsewhere: read what they expose for it now. A
		// new version that dropped the skill, or renamed it and moved its file, leaves nothing to read,
		// even when another plugin's same-named skill took the bare name.
		const current = await findRediscoveredSkill(skill, host);
		if (!current) throw new Error(`Unknown skill: ${skill.name}`);
		skill = current;
	}
	try {
		return loadedSkillPrompt(skill, await readSkillPromptContent(skill));
	} catch (error) {
		if (!host || !isEnoent(error)) throw error;
		const fresh = await findRediscoveredSkill(skill, host);
		if (!fresh || fresh.filePath === skill.filePath) throw error;
		return loadedSkillPrompt(fresh, await readSkillPromptContent(fresh));
	}
}

/** Render a loaded skill with user arguments substituted by its static template. */
export function renderSkillPromptMessage(
	skill: Pick<Skill, "name" | "filePath" | "baseDir">,
	input: SkillPromptInput,
	body: string,
	invocation: SkillInvocationKind = "user",
	options?: { maskRichText?: (rich: RichText) => readonly RichTextPart[] },
): BuiltSkillPromptMessage {
	const trimmedArgs = input.args.trim();
	const mask = options?.maskRichText;
	const details: SkillPromptDetails = {
		name: skill.name,
		path: skill.filePath,
		lineCount: body ? body.split("\n").length : 0,
	};
	if (invocation === "autoload") {
		// Hidden context must not claim that the user invoked this skill.
		const message = prompt
			.render(autoloadTemplate, {
				body,
				filePath: skill.filePath,
				userArgs: trimmedArgs || undefined,
			})
			.trim();
		return { message, details: { ...details, args: trimmedArgs || undefined, prompt: input.prompt } };
	}

	const draft =
		input.richText ?? input.prompt ?? (trimmedArgs ? `/skill:${skill.name} ${trimmedArgs}` : `/skill:${skill.name}`);
	const split = splitSkillDraft(draft, skill.name, skill.filePath);
	const draftSource = split?.richText ?? draft;
	details.richText = mask?.(draftSource) ?? split?.richText ?? flattenRichText(draft);
	if (input.richText !== undefined || input.prompt !== undefined) {
		details.prompt = richTextToPlainCopy(details.richText).trim();
	}
	if (mask) {
		details.name = richTextToPlainCopy(mask(skill.name));
		// A masked path is no longer a valid navigation target.
		if (richTextToPlainCopy(mask(skill.filePath)) !== skill.filePath) details.path = "";
	}
	const authoredArgs = input.argsRichText ?? (input.richText === undefined ? undefined : split?.argsRichText);
	const args = mask?.(authoredArgs ?? trimmedArgs) ?? authoredArgs;
	const plainArgs = args ? richTextToPlainCopy(args).trim() : trimmedArgs;
	details.args = plainArgs || undefined;
	const structuredArgs = args?.some(part => typeof part !== "string") === true;
	const hasArgs = structuredArgs || plainArgs.length > 0;
	// The argument slot is the last text in the template. Render the prefix once
	// with that branch enabled, then discard the sentinel, not the slot's space.
	const slot = "\u0000";
	const rendered = prompt
		.render(userInvocationTemplate, {
			name: skill.name,
			body,
			baseDir: skill.baseDir,
			userArgs: hasArgs ? slot : undefined,
		})
		.trim();
	const prefix = hasArgs ? rendered.slice(0, -slot.length) : rendered;
	const safePrefix = mask?.(prefix);
	const structuredBody = safePrefix?.some(part => typeof part !== "string") === true;
	if (structuredBody) details.bodyRichText = safePrefix;
	if (structuredArgs || (structuredBody && hasArgs)) details.argsRichText = args ?? [plainArgs];
	const text = structuredBody ? "" : (safePrefix?.join("") ?? prefix);
	return { message: details.argsRichText === undefined ? text + plainArgs : text, details };
}

/**
 * Load and render a skill prompt without authorizing session-specific model mentions. With
 * `source`, a stale skill is read from its rediscovered replacement ({@link loadSkillPrompt});
 * `details.path` names the file actually read.
 */
export async function buildSkillPromptMessage(
	skill: Pick<Skill, "name" | "filePath" | "baseDir">,
	input: SkillPromptInput,
	invocation: SkillInvocationKind = "user",
	source?: SkillRediscoverySource,
): Promise<BuiltSkillPromptMessage> {
	const loaded = await loadSkillPrompt(skill, source);
	return renderSkillPromptMessage(loaded.skill, input, loaded.body, invocation);
}
