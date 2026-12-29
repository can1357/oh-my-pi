import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FileType, glob } from "@oh-my-pi/pi-natives";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	getBaseConfigRoot,
	getConfigDirName,
	getPluginsDir,
	getProjectDir,
	isEnoent,
	isProjectTrusted,
	logger,
	normalizePathForComparison,
	parseFrontmatter,
	pathIsWithin,
	relativePathWithinNormalizedRoot,
	tryParseJson,
} from "@oh-my-pi/pi-utils";
import type { ContextFile } from "../capability/context-file";
import { invalidate as invalidateFsCache, readDirEntries, readFile } from "../capability/fs";
import {
	MAIN_AGENT_RULE_NAME,
	parseRuleAgents,
	parseRuleConditionAndScope,
	type Rule,
	type RuleFrontmatter,
	SUB_AGENT_RULE_NAME,
} from "../capability/rule";
import type { Skill, SkillFrontmatter } from "../capability/skill";
import type { CustomTool } from "../capability/tool";
import type { LoadContext, LoadResult, SourceMeta } from "../capability/types";
import type { MCPRequestIdFormat } from "../mcp/types";
import {
	currentSandboxCreated,
	type SandboxCreatedEntry,
	sandboxCreatedRevision,
	sandboxCreatedSkip,
} from "../sandbox/ledger";
import type { SandboxNetworkMode } from "../sandbox/types";
import { type ConfiguredThinkingLevel } from "../utils/render-utils";
import { parseConfiguredThinkingLevel } from "../thinking/levels";
import { normalizeToolNames } from "../tools/builtin-names";

import { realpathIfExists, resolveContainedPath } from "./contained-path";
import { buildPluginDirRoot } from "./plugin-dir-roots";

/**
 * Project config directory of each config source.
 */
export const SOURCE_PATHS = {
	native: { projectDir: CONFIG_DIR_NAME },
	claude: { projectDir: ".claude" },
	codex: { projectDir: ".codex" },
	opencode: { projectDir: ".opencode" },
} as const;

export type SourceId = keyof typeof SOURCE_PATHS;

/**
 * Get project-level path for a source (cwd only).
 */
export function getProjectPath(ctx: LoadContext, source: SourceId, subpath: string): string {
	return path.join(ctx.cwd, SOURCE_PATHS[source].projectDir, subpath);
}

/**
 * Create source metadata for an item.
 */
export function createSourceMeta(
	provider: string,
	filePath: string,
	level: "user" | "project",
	origin?: string,
	pluginName?: string,
): SourceMeta {
	return {
		provider,
		providerName: "", // Filled in by registry
		path: path.resolve(filePath),
		level,
		...(origin !== undefined && { origin }),
		...(pluginName !== undefined && { pluginName }),
	};
}

export function parseBoolean(value: unknown): boolean | undefined {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const normalized = value.trim().toLowerCase();
		if (normalized === "true") return true;
		if (normalized === "false") return false;
	}
	return undefined;
}

/**
 * Parse an MCP `requestIdFormat` value. Unrecognized values are dropped so a typo
 * degrades to the default integer ids rather than reaching a transport.
 */
export function parseRequestIdFormat(value: unknown): MCPRequestIdFormat | undefined {
	if (value === "string" || value === "number") return value;
	return undefined;
}

/** `process.platform` values an MCP server's `platforms` list may name. */
const MCP_PLATFORMS: Record<NodeJS.Platform, true> = {
	aix: true,
	android: true,
	cygwin: true,
	darwin: true,
	freebsd: true,
	haiku: true,
	linux: true,
	netbsd: true,
	openbsd: true,
	sunos: true,
	win32: true,
};

/**
 * Parse an MCP `platforms` list. Anything but an array of known `process.platform`
 * values is dropped, so a typo such as `"windows"` cannot hide the server everywhere.
 */
export function parseMcpPlatforms(value: unknown): NodeJS.Platform[] | undefined {
	if (
		!Array.isArray(value) ||
		!value.every(entry => typeof entry === "string" && Object.hasOwn(MCP_PLATFORMS, entry))
	) {
		return undefined;
	}
	return value as NodeJS.Platform[];
}

/**
 * Parse the MCP stdio sandbox opt-in (`sandbox`, `sandboxNetwork`). Invalid values are dropped
 * (the server then runs uncontained / with the `"allow"` default) and reported through `warn`.
 */
export function parseMCPSandboxOptions(
	raw: { sandbox?: unknown; sandboxNetwork?: unknown },
	warn: (field: "sandbox" | "sandboxNetwork", value: unknown) => void,
): { sandbox?: boolean; sandboxNetwork?: SandboxNetworkMode } {
	const result: { sandbox?: boolean; sandboxNetwork?: SandboxNetworkMode } = {};
	if (typeof raw.sandbox === "boolean") result.sandbox = raw.sandbox;
	else if (raw.sandbox != null) warn("sandbox", raw.sandbox);
	const network = raw.sandboxNetwork;
	if (network === "allowlist" || network === "deny" || network === "allow") result.sandboxNetwork = network;
	else if (network != null) warn("sandboxNetwork", network);
	return result;
}

/**
 * Parse a comma-separated string into an array of trimmed, non-empty strings.
 */
export function parseCSV(value: string): string[] {
	return value
		.split(",")
		.map(s => s.trim())
		.filter(Boolean);
}

/**
 * Parse a value that may be an array of strings or a comma-separated string.
 * Returns undefined if the result would be empty.
 */
export function parseArrayOrCSV(value: unknown): string[] | undefined {
	if (Array.isArray(value)) {
		const filtered = value.filter((item): item is string => typeof item === "string");
		return filtered.length > 0 ? filtered : undefined;
	}
	if (typeof value === "string") {
		const parsed = parseCSV(value);
		return parsed.length > 0 ? parsed : undefined;
	}
	return undefined;
}

interface RuleMarkdownOptions {
	ruleName?: string;
	stripNamePattern?: RegExp;
}

function buildRule(
	name: string,
	body: string,
	frontmatter: RuleFrontmatter,
	filePath: string,
	source: SourceMeta,
	options?: RuleMarkdownOptions,
): Rule {
	const { condition, astCondition, question, scope } = parseRuleConditionAndScope(frontmatter);

	let globs: string[] | undefined;
	if (Array.isArray(frontmatter.globs)) {
		globs = frontmatter.globs.filter((item): item is string => typeof item === "string");
	} else if (typeof frontmatter.globs === "string") {
		globs = [frontmatter.globs];
	}

	const resolvedName = options?.ruleName ?? name.replace(options?.stripNamePattern ?? /\.(md|mdc)$/, "");
	const rawMode = frontmatter.interruptMode;
	const interruptMode: Rule["interruptMode"] =
		rawMode === "never" || rawMode === "prose-only" || rawMode === "tool-only" || rawMode === "always"
			? rawMode
			: undefined;
	const rawRepeat = frontmatter.repeatMode;
	const repeatMode: Rule["repeatMode"] =
		rawRepeat === "once" || rawRepeat === "after-gap" || rawRepeat === "always" ? rawRepeat : undefined;
	return {
		name: resolvedName,
		path: filePath,
		content: body,
		globs,
		alwaysApply: frontmatter.alwaysApply === true,
		description: typeof frontmatter.description === "string" ? frontmatter.description : undefined,
		condition,
		astCondition,
		question,
		scope,
		agents: parseRuleAgents(frontmatter.agents),
		interruptMode,
		repeatMode,
		_source: source,
	};
}

/** Build a canonical rule from Markdown, including explicitly loaded disabled files. */
export function buildRuleFromMarkdown(
	name: string,
	content: string,
	filePath: string,
	source: SourceMeta,
	options?: RuleMarkdownOptions,
): Rule {
	const { frontmatter, body } = parseFrontmatter(content, { source: filePath });
	return buildRule(name, body, frontmatter as RuleFrontmatter, filePath, source, options);
}

/** Build a discovered rule from Markdown, returning null when its frontmatter disables it. */
export function discoverRuleFromMarkdown(
	name: string,
	content: string,
	filePath: string,
	source: SourceMeta,
	options?: RuleMarkdownOptions,
): Rule | null {
	const { frontmatter, body } = parseFrontmatter(content, { source: filePath });
	if (frontmatter.enabled === false) return null;
	return buildRule(name, body, frontmatter as RuleFrontmatter, filePath, source, options);
}

/**
 * Parse model field into a prioritized list.
 */
export function parseModelList(value: unknown): string[] | undefined {
	const parsed = parseArrayOrCSV(value);
	if (!parsed) return undefined;
	const normalized = parsed.map(entry => entry.trim()).filter(Boolean);
	return normalized.length > 0 ? normalized : undefined;
}

/**
 * An agent's MCP server declaration, from frontmatter `mcp:` or `task.agentMcp`: absent, `*` or
 * `true` → every server (`undefined`); `none`, `false` or `[]` → none; else the named servers. Any
 * other value, YAML-null (an empty `mcp:` or a list commented out) and malformed values included,
 * grants no server rather than widening access.
 */
export function parseAgentMcp(raw: unknown): string[] | undefined {
	const flag = parseBoolean(raw);
	const keyword = typeof raw === "string" ? raw.trim() : undefined;
	if (raw === undefined || flag === true || keyword === "*") return undefined;
	if (flag === false || keyword === "none") return [];
	return (
		parseArrayOrCSV(raw)
			?.map(s => s.trim())
			.filter(Boolean) ?? []
	);
}

/** Parsed agent fields from frontmatter (excludes source/filePath/systemPrompt) */
export interface ParsedAgentFields {
	name: string;
	description: string;
	tools?: string[];
	spawns?: string[] | "*";
	/** MCP servers the agent's sessions see: absent = every server, empty = none. */
	mcp?: string[];
	model?: string[];
	output?: unknown;
	thinkingLevel?: ConfiguredThinkingLevel;
	autoloadSkills?: string[];
	skills?: string[];
	readSummarize?: boolean;
	memory?: boolean;
	blocking?: boolean;
	/** `true` = keep the output schema (and with it `yield`) when `task.structured` is off. */
	structured?: boolean;
	/** `true` = prewalk into the default target; string = prewalk into that model pattern. */
	prewalk?: boolean | string;
	/** `true` = advise with the default advisor-role model; string = advise with that model pattern. */
	advisor?: boolean | string;
}

/**
 * Parse agent fields from frontmatter.
 * Returns null if required fields (name, description) are missing.
 */
export function parseAgentFields(frontmatter: Record<string, unknown>): ParsedAgentFields | null {
	const name = typeof frontmatter.name === "string" ? frontmatter.name : undefined;
	const description = typeof frontmatter.description === "string" ? frontmatter.description : undefined;

	if (!name || !description) {
		return null;
	}
	// "main" is the sentinel `agentName` for the top-level session (see
	// MAIN_AGENT_RULE_NAME); "sub" is the fallback `agentName` for a subagent
	// session with no explicit name (see SUB_AGENT_RULE_NAME / sdk.ts). A
	// custom agent definition sharing either name would resolve to the same
	// sentinel value, letting it load rules scoped `agents: [main]` or
	// `agents: [sub]` that are documented to target only that session kind.
	const normalizedName = name.trim().toLowerCase();
	if (normalizedName === MAIN_AGENT_RULE_NAME || normalizedName === SUB_AGENT_RULE_NAME) {
		return null;
	}

	// Only absent or null tools select defaults; malformed restrictions must not widen access.
	const rawTools = frontmatter.tools;
	let tools = rawTools == null ? undefined : (parseArrayOrCSV(rawTools) ?? []);
	if (tools?.length === 0 && !(Array.isArray(rawTools) && rawTools.length === 0)) {
		const valueType = Array.isArray(rawTools) ? "array" : typeof rawTools;
		logger.warn("Agent tools declaration names no tools; using an empty built-in allowlist", {
			agent: name,
			valueType,
		});
	}
	if (tools) tools = normalizeToolNames(tools);

	// Parse spawns field (array, "*", or CSV)
	let spawns: string[] | "*" | undefined;
	if (frontmatter.spawns === "*") {
		spawns = "*";
	} else if (typeof frontmatter.spawns === "string") {
		const trimmed = frontmatter.spawns.trim();
		if (trimmed === "*") {
			spawns = "*";
		} else {
			spawns = parseArrayOrCSV(trimmed);
		}
	} else {
		spawns = parseArrayOrCSV(frontmatter.spawns);
	}

	// Backward compat: infer spawns: "*" when tools includes "task"
	if (spawns === undefined && tools?.includes("task")) {
		spawns = "*";
	}

	const output = frontmatter.output !== undefined ? frontmatter.output : undefined;
	const rawThinkingLevel =
		typeof frontmatter.thinkingLevel === "string"
			? frontmatter.thinkingLevel
			: typeof frontmatter.thinking === "string"
				? frontmatter.thinking
				: undefined;

	const thinkingLevel = parseConfiguredThinkingLevel(rawThinkingLevel);
	const model = parseModelList(frontmatter.model);
	const blocking = parseBoolean(frontmatter.blocking);
	const structured = parseBoolean(frontmatter.structured);
	const readSummarize = parseBoolean(frontmatter.readSummarize);
	const memory = parseBoolean(frontmatter.memory);
	// prewalk: true → hand off to the default prewalk target; "<pattern>" → custom target.
	let prewalk: boolean | string | undefined = parseBoolean(frontmatter.prewalk);
	if (prewalk === undefined && typeof frontmatter.prewalk === "string") {
		const trimmed = frontmatter.prewalk.trim();
		if (trimmed) prewalk = trimmed;
	}
	// advisor: true → advise with the default advisor-role model; "<pattern>" → custom advisor model.
	let advisor: boolean | string | undefined = parseBoolean(frontmatter.advisor);
	if (advisor === undefined && typeof frontmatter.advisor === "string") {
		const trimmed = frontmatter.advisor.trim();
		if (trimmed) advisor = trimmed;
	}
	const mcp = parseAgentMcp(frontmatter.mcp);
	const autoloadSkills = parseArrayOrCSV(frontmatter.autoloadSkills)
		?.map(s => s.trim())
		.filter(Boolean);
	// Only an absent or null field inherits the parent's skills; any other declaration, empty or malformed
	// included, is an allowlist and never widens to every skill.
	const skills =
		frontmatter.skills == null
			? undefined
			: (parseArrayOrCSV(frontmatter.skills)
					?.map(s => s.trim())
					.filter(Boolean) ?? []);
	return {
		name,
		description,
		tools,
		spawns,
		mcp,
		model,
		output,
		thinkingLevel,
		blocking,
		structured,
		autoloadSkills,
		skills,
		readSummarize,
		memory,
		prewalk,
		advisor,
	};
}

async function globIf(
	dir: string,
	pattern: string,
	fileType: FileType,
	recursive: boolean = true,
): Promise<Array<{ path: string }>> {
	try {
		const result = await glob({ pattern, path: dir, gitignore: true, hidden: false, fileType, recursive });
		return result.matches;
	} catch {
		return [];
	}
}

export interface ScanSkillsFromDirOptions {
	dir: string;
	providerId: string;
	level: "user" | "project";
	requireDescription?: boolean;
	/**
	 * When true, treat a `SKILL.md` sitting directly under `dir` as a single skill in addition to
	 * scanning `<dir>/<name>/SKILL.md` children. Matches the Claude plugin manifest convention
	 * that lets a skill path point at a directory containing `SKILL.md` directly (e.g.
	 * `"skills": ["./"]`), where the frontmatter `name` determines the invocation name and the
	 * directory basename is the fallback. Default `false` preserves the strict child-scan
	 * semantic every non-Claude provider relies on.
	 */
	includeSelf?: boolean;
	/**
	 * Registry/CLI origin of the plugin root supplying these skills (`omp`, `plugin-dir`),
	 * forwarded to {@link SourceMeta.origin}.
	 */
	origin?: string;
	/**
	 * Plugin name supplying these skills, forwarded to {@link SourceMeta.pluginName}
	 * so `skillNamespace` in `extensibility/skills.ts` can namespace by plugin
	 * identity instead of parsing a path segment that may only hold a version
	 * (Claude Code's own plugin cache layout).
	 */
	pluginName?: string;
}

// Stable ordering used for skill lists in prompts: name (case-insensitive), then name, then path.
export function compareSkillOrder(aName: string, aPath: string, bName: string, bPath: string): number {
	const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
	const lowerCompare = cmp(aName.toLowerCase(), bName.toLowerCase());
	if (lowerCompare !== 0) return lowerCompare;
	const nameCompare = cmp(aName, bName);
	if (nameCompare !== 0) return nameCompare;
	return cmp(aPath, bPath);
}

export async function scanSkillsFromDir(
	_ctx: LoadContext,
	options: ScanSkillsFromDirOptions,
): Promise<LoadResult<Skill>> {
	const items: Skill[] = [];
	const warnings: string[] = [];
	const { dir, level, providerId, requireDescription = false } = options;

	let entries: fs.Dirent[];
	try {
		entries = await fs.promises.readdir(dir, { withFileTypes: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			warnings.push(`Failed to read skills directory: ${dir} (${String(error)})`);
		}
		return { items, warnings };
	}
	const loadSkill = async (skillPath: string) => {
		try {
			const content = await readFile(skillPath);
			if (!content) return;
			const { frontmatter, body } = parseFrontmatter(content, { source: skillPath });
			if (frontmatter.enabled === false) {
				return;
			}
			if (requireDescription && !frontmatter.description) {
				return;
			}
			const skillDirName = path.basename(path.dirname(skillPath));
			const rawName = frontmatter.name;
			const name = typeof rawName === "string" ? rawName.trim() || skillDirName : skillDirName;
			// `/` is reserved for collision namespaces (`<namespace>/<name>`) and
			// path resolution in skill:// URLs; a raw name must never claim one.
			if (/[\\/]/.test(name)) {
				warnings.push(`Skill name "${name}" contains a path separator, skipping: ${skillPath}`);
				return;
			}
			items.push({
				name,
				path: skillPath,
				content: body,
				frontmatter: frontmatter as SkillFrontmatter,
				level,
				_source: createSourceMeta(providerId, skillPath, level, options.origin, options.pluginName),
			});
		} catch {
			warnings.push(`Failed to read skill file: ${skillPath}`);
		}
	};

	const work: Promise<void>[] = [];
	if (options.includeSelf) {
		const selfSkillPath = path.join(dir, "SKILL.md");
		if (fs.existsSync(selfSkillPath)) {
			work.push(loadSkill(selfSkillPath));
		}
	}
	for (const entry of entries) {
		if (entry.name.startsWith(".")) continue;
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
		const skillPath = path.join(dir, entry.name, "SKILL.md");
		if (fs.existsSync(skillPath)) {
			work.push(loadSkill(skillPath));
		}
	}
	await Promise.all(work);

	// Deterministic ordering: async file reads complete nondeterministically, so sort after loading.
	items.sort((a, b) => compareSkillOrder(a.name, a.path, b.name, b.path));

	return { items, warnings };
}

/**
 * Resolve a placeholder name against `extraEnv`, then the ambient environment.
 *
 * Inherited members of either map (`__proto__`, `constructor`, `toString`, …)
 * are never substitutable: `extraEnv` is consulted by own property only, and
 * `Bun.env`'s getter falls through to `Object.prototype`, so `${constructor}`
 * would otherwise stringify into the value as `function Object() { [native
 * code] }`. Every real variable is a string, so a non-string ambient hit means
 * the name resolved to a prototype member and counts as unset.
 */
function lookupEnvValue(varName: string, extraEnv?: Record<string, string>): string | undefined {
	if (extraEnv !== undefined && Object.hasOwn(extraEnv, varName)) return extraEnv[varName];
	const ambient = Bun.env[varName];
	return typeof ambient === "string" ? ambient : undefined;
}

/**
 * Expand environment variables in a string.
 * Supports ${VAR} and ${VAR:-default} syntax.
 */
function expandEnvVars(value: string, extraEnv?: Record<string, string>): string {
	return value.replace(/\$\{([^}:]+)(?::-([^}]*))?\}/g, (_, varName: string, defaultValue?: string) => {
		const envValue = lookupEnvValue(varName, extraEnv);
		// `${VAR:-default}` follows POSIX `:-`: the default applies when the
		// variable is unset OR empty. Plain `${VAR}` keeps the value verbatim
		// (even an empty one) and stays literal when unset.
		if (envValue !== undefined && (defaultValue === undefined || envValue !== "")) return envValue;
		if (defaultValue !== undefined) return defaultValue;
		return `\${${varName}}`;
	});
}

/**
 * Recursively expand environment variables in an object.
 */
export function expandEnvVarsDeep<T>(obj: T, extraEnv?: Record<string, string>): T {
	if (typeof obj === "string") {
		return expandEnvVars(obj, extraEnv) as T;
	}
	if (Array.isArray(obj)) {
		return obj.map(item => expandEnvVarsDeep(item, extraEnv)) as T;
	}
	if (obj !== null && typeof obj === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(obj)) {
			result[key] = expandEnvVarsDeep(value, extraEnv);
		}
		return result as T;
	}
	return obj;
}

/** File extensions a `tools/` directory may hold: metadata (`.json`, `.md`) or executables. */
export const CUSTOM_TOOL_EXTENSIONS = ["json", "md", "ts", "js", "sh", "bash", "py"];

/**
 * Custom tool for one file of a `tools/` directory: `.json`/`.md` files supply name and
 * description metadata; executables are named after the file. Shared by the native and plugin loaders.
 */
export function customToolFromFile(
	name: string,
	content: string,
	filePath: string,
	source: SourceMeta,
	level: "user" | "project",
): CustomTool {
	if (name.endsWith(".json")) {
		const data = tryParseJson<{ name?: string; description?: string }>(content);
		const toolName = data?.name || name.replace(/\.json$/, "");
		const description =
			typeof data?.description === "string" && data.description.trim()
				? data.description
				: `${toolName} custom tool`;
		return { name: toolName, path: filePath, description, level, _source: source };
	}
	if (name.endsWith(".md")) {
		const { frontmatter } = parseFrontmatter(content, { source: filePath });
		const toolName = (frontmatter.name as string) || name.replace(/\.md$/, "");
		const description =
			typeof frontmatter.description === "string" && frontmatter.description.trim()
				? String(frontmatter.description)
				: `${toolName} custom tool`;
		return { name: toolName, path: filePath, description, level, _source: source };
	}
	// Executable tool files (.ts, .js, .sh, .bash, .py)
	const toolName = name.replace(/\.(ts|js|sh|bash|py)$/, "");
	return { name: toolName, path: filePath, description: `${toolName} custom tool`, level, _source: source };
}

/** Concatenate per-root load results in order; warnings are always an array. */
export function mergeLoadResults<T>(results: readonly LoadResult<T>[]): LoadResult<T> {
	return {
		items: results.flatMap(r => r.items),
		warnings: results.flatMap(r => r.warnings ?? []),
	};
}

/**
 * Load files from a directory matching extensions.
 * Uses native glob for fast filesystem scanning with gitignore support.
 */
export async function loadFilesFromDir<T>(
	_ctx: LoadContext,
	dir: string,
	provider: string,
	level: "user" | "project",
	options: {
		/** File extensions to match (without dot) */
		extensions?: string[];
		/** Transform file to item (return null to skip) */
		transform: (name: string, content: string, path: string, source: SourceMeta) => T | null;
		/** Whether to recurse into subdirectories (default: false) */
		recursive?: boolean;
		/** Registry/CLI origin forwarded to {@link SourceMeta.origin} (see {@link createSourceMeta}). */
		origin?: string;
	},
): Promise<LoadResult<T>> {
	const items: T[] = [];
	const warnings: string[] = [];
	// Build glob pattern based on extensions and recursion
	const { extensions, recursive = false } = options;

	let pattern: string;
	if (extensions && extensions.length > 0) {
		const extPattern = extensions.length === 1 ? extensions[0] : `{${extensions.join(",")}}`;
		pattern = recursive ? `**/*.${extPattern}` : `*.${extPattern}`;
	} else {
		pattern = recursive ? "**/*" : "*";
	}

	// Use native glob for fast scanning with gitignore support
	let matches: Array<{ path: string }>;
	try {
		const result = await glob({
			pattern,
			path: dir,
			gitignore: true,
			hidden: false,
			fileType: FileType.File,
			// Thread the caller's non-recursive intent explicitly: the native glob
			// defaults `recursive` to true and rewrites `*.{ts,js}` -> `**/*.{ts,js}`,
			// which would walk the entire subtree (e.g. a venv's site-packages under
			// a tools dir) and import arbitrary frontend assets as tools (#8552).
			recursive,
		});
		matches = result.matches;
	} catch {
		// Directory doesn't exist or isn't readable
		return { items, warnings };
	}

	// Read all matching files in parallel
	const fileResults = await Promise.all(
		matches.map(async match => {
			const filePath = path.join(dir, match.path);
			const content = await readFile(filePath);
			return { filePath, content };
		}),
	);

	for (const { filePath, content } of fileResults) {
		if (content === null) {
			warnings.push(`Failed to read file: ${filePath}`);
			continue;
		}

		const name = path.basename(filePath);
		const source = createSourceMeta(provider, filePath, level, options.origin);

		try {
			const item = options.transform(name, content, filePath, source);
			if (item !== null) {
				items.push(item);
			}
		} catch (err) {
			warnings.push(`Failed to parse ${filePath}: ${err}`);
		}
	}
	return { items, warnings };
}

/**
 * Calculate depth of target directory relative to current working directory.
 * Depth is the number of directory levels from cwd to target.
 * - Positive depth: target is above cwd (parent/ancestor)
 * - Zero depth: target is cwd
 * - This uses path splitting to count directory levels
 */
export function calculateDepth(cwd: string, targetDir: string, separator: string): number {
	return cwd.split(separator).length - targetDir.split(separator).length;
}
// =============================================================================
// Standalone context-file walker (AGENTS.md, CLAUDE.md, …)
// =============================================================================

/**
 * Compare paths while tolerating Windows drive casing.
 */
function samePath(left: string, right: string): boolean {
	const normalizedLeft = path.resolve(left);
	const normalizedRight = path.resolve(right);
	return process.platform === "win32"
		? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
		: normalizedLeft === normalizedRight;
}

/**
 * Return whether `child` is at or below `parent`.
 */
function isWithin(parent: string, child: string): boolean {
	const normalizedParent = path.resolve(parent);
	const normalizedChild = path.resolve(child);
	return (
		relativePathWithinNormalizedRoot(
			process.platform === "win32" ? normalizedParent.toLowerCase() : normalizedParent,
			process.platform === "win32" ? normalizedChild.toLowerCase() : normalizedChild,
		) !== null
	);
}

/**
 * Load standalone context files (e.g. AGENTS.md, CLAUDE.md) by walking up from
 * cwd. Shared across providers whose files live in project root rather than
 * config directories (which their own providers handle).
 *
 * When a repository is nested below the user's home directory, continue past
 * the Git root to discover workspace-level files, but stop before loading the
 * home directory's own copy as project context. A repository rooted at the
 * home directory itself is not "nested below" it, so the home-level file
 * remains project context.
 *
 * Files in a directory whose name starts with `.` are skipped: those are
 * config directories (`repo/.agents/`, `~/.codex/`) owned by other providers.
 * The project root itself (the repository root, or cwd without one) is exempt,
 * so a repository cloned to `~/.dotfiles` still loads its own files.
 */
export async function loadStandaloneContextFiles(
	ctx: LoadContext,
	providerId: string,
	fileName: string,
): Promise<LoadResult<ContextFile>> {
	const items: ContextFile[] = [];
	const warnings: string[] = [];
	const home = path.resolve(ctx.home);
	const cwd = path.resolve(ctx.cwd);
	const repoRoot = ctx.repoRoot ? path.resolve(ctx.repoRoot) : null;
	const filesystemRoot = path.parse(cwd).root;
	const cwdIsUnderHome = isWithin(home, cwd);
	const repoIsHome = repoRoot !== null && samePath(home, repoRoot);
	const repoIsUnderHome = repoRoot !== null && isWithin(home, repoRoot) && !repoIsHome;
	const scanToHome = repoRoot !== null && cwdIsUnderHome && repoIsUnderHome;
	const boundary = scanToHome ? home : (repoRoot ?? (cwdIsUnderHome ? home : filesystemRoot));
	const includeBoundary = repoRoot === null ? cwdIsUnderHome : !samePath(boundary, home) || repoIsHome;
	const excludeHome = scanToHome;
	const projectRoot = repoRoot ?? cwd;

	let current = cwd;
	while (true) {
		const atBoundary = samePath(current, boundary);
		const atHome = excludeHome && samePath(current, home);
		const isConfigDir = path.basename(current).startsWith(".") && !samePath(current, projectRoot);
		if (!(atHome || isConfigDir || (atBoundary && !includeBoundary))) {
			const candidate = path.join(current, fileName);
			const content = await readFile(candidate);

			// Empty files contribute nothing and must not claim the depth scope:
			// at a priority tie, an empty first-registered file would shadow a
			// non-empty sibling (e.g. an empty AGENTS.md shadowing CLAUDE.md).
			if (content !== null && content !== "") {
				items.push({
					path: candidate,
					content,
					level: "project",
					depth: calculateDepth(cwd, current, path.sep),
					_source: createSourceMeta(providerId, candidate, "project"),
				});
			}
		}
		if (atBoundary) break;

		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}

	return { items, warnings };
}

interface ExtensionModuleManifest {
	extensions?: string[];
}

async function discoverLinkedExtensionModuleFiles(dir: string): Promise<{
	indexFiles: Array<{ path: string }>;
	packageJsonFiles: Array<{ path: string }>;
}> {
	const entries = await readDirEntries(dir);
	const indexFiles: Array<{ path: string }> = [];
	const packageJsonFiles: Array<{ path: string }> = [];

	await Promise.all(
		entries.map(async entry => {
			if (entry.name.startsWith(".") || entry.isDirectory()) return;

			const entryPath = path.join(dir, entry.name);
			const stat = await fs.promises.stat(entryPath).catch(() => null);
			if (!stat?.isDirectory()) return;

			const [packageJsonContent, indexTsContent, indexJsContent] = await Promise.all([
				readFile(path.join(entryPath, "package.json")),
				readFile(path.join(entryPath, "index.ts")),
				readFile(path.join(entryPath, "index.js")),
			]);

			if (packageJsonContent !== null) {
				packageJsonFiles.push({ path: `${entry.name}/package.json` });
			}
			if (indexTsContent !== null) {
				indexFiles.push({ path: `${entry.name}/index.ts` });
			} else if (indexJsContent !== null) {
				indexFiles.push({ path: `${entry.name}/index.js` });
			}
		}),
	);

	return { indexFiles, packageJsonFiles };
}

async function readExtensionModuleManifest(
	_ctx: LoadContext,
	packageJsonPath: string,
): Promise<ExtensionModuleManifest | null> {
	const content = await readFile(packageJsonPath);
	if (!content) return null;

	const pkg = tryParseJson<{ omp?: ExtensionModuleManifest; pi?: ExtensionModuleManifest }>(content);
	const manifest = pkg?.omp ?? pkg?.pi;
	if (manifest && typeof manifest === "object") {
		return manifest;
	}
	return null;
}

/**
 * Discover extension module entry points in a directory.
 *
 * Discovery rules:
 * 1. Direct files: `extensions/*.ts` or `*.js` → load
 * 2. Subdirectory with index: `extensions/<ext>/index.ts` or `index.js` → load
 * 3. Subdirectory with package.json: `extensions/<ext>/package.json` with "omp"/"pi" field → load declared paths
 *
 * No recursion beyond one level. Complex packages must use package.json manifest.
 * Uses native glob for fast filesystem scanning with gitignore support.
 */
export async function discoverExtensionModulePaths(_ctx: LoadContext, dir: string): Promise<string[]> {
	const discovered = new Set<string>();
	// Find all candidate files in parallel using glob
	const [directFiles, globIndexFiles, globPackageJsonFiles, linkedFiles] = await Promise.all([
		// 1. Direct *.ts or *.js files
		globIf(dir, "*.{ts,js}", FileType.File, false),
		// 2. Subdirectory index files
		globIf(dir, "*/index.{ts,js}", FileType.File, false),
		// 3. Subdirectory package.json files
		globIf(dir, "*/package.json", FileType.File, false),
		// Native glob does not follow linked extension directories.
		discoverLinkedExtensionModuleFiles(dir),
	]);
	const indexFiles = [...globIndexFiles, ...linkedFiles.indexFiles];
	const packageJsonFiles = [...globPackageJsonFiles, ...linkedFiles.packageJsonFiles];

	// The native glob walker runs with follow_links=false, so a symlinked extension
	// directory is yielded as a Symlink entry but never descended into: its inner
	// index.{ts,js}/package.json are invisible to the `*/...` patterns above.
	// Detect top-level symlinked directories and synthesize the equivalent subdir
	// matches so the resolution below treats them like real directories. Symlinked
	// *files* already match, because the native file-type filter resolves a
	// symlink's target type for File filters.
	const topLevelEntries = await readDirEntries(dir);
	for (const entry of topLevelEntries) {
		if (!entry.isSymbolicLink()) continue;
		// readDirEntries follows the symlink: a link to a file/dangling link yields [].
		const subEntries = await readDirEntries(path.join(dir, entry.name));
		const hasEntry = (name: string): boolean =>
			subEntries.some(e => e.name === name && (e.isFile() || e.isSymbolicLink()));
		if (hasEntry("package.json")) packageJsonFiles.push({ path: `${entry.name}/package.json` });
		if (hasEntry("index.ts")) indexFiles.push({ path: `${entry.name}/index.ts` });
		else if (hasEntry("index.js")) indexFiles.push({ path: `${entry.name}/index.js` });
	}

	// Process direct files
	for (const match of directFiles) {
		if (match.path.includes("/")) continue;
		discovered.add(path.join(dir, match.path));
	}
	// Track which subdirectories have package.json manifests with declared extensions
	const subdirsWithDeclaredExtensions = new Set<string>();
	for (const match of packageJsonFiles) {
		const subdir = path.dirname(match.path); // e.g., "my-extension"
		const packageJsonPath = path.join(dir, match.path);
		const manifest = await readExtensionModuleManifest(_ctx, packageJsonPath);
		const declaredExtensions =
			manifest?.extensions?.filter((extPath): extPath is string => typeof extPath === "string") ?? [];
		if (declaredExtensions.length === 0) continue;
		subdirsWithDeclaredExtensions.add(subdir);
		const subdirPath = path.join(dir, subdir);
		for (const extPath of declaredExtensions) {
			let resolvedExtPath = path.resolve(subdirPath, extPath);
			const entries = await readDirEntries(resolvedExtPath);
			if (entries.length !== 0) {
				const pluginFilePath = entries.find(
					e => e.isFile() && (e.name === "index.ts" || e.name === "index.js"),
				)?.name;
				resolvedExtPath = pluginFilePath ? path.join(resolvedExtPath, pluginFilePath) : resolvedExtPath;
			}
			const content = await readFile(resolvedExtPath);
			if (content !== null) {
				discovered.add(resolvedExtPath);
			}
		}
	}
	const preferredIndexBySubdir = new Map<string, string>();
	for (const match of indexFiles) {
		if (match.path.split("/").length !== 2) continue;
		const subdir = path.dirname(match.path);
		if (subdirsWithDeclaredExtensions.has(subdir)) continue;
		const existing = preferredIndexBySubdir.get(subdir);
		if (!existing || (existing.endsWith("index.js") && match.path.endsWith("index.ts"))) {
			preferredIndexBySubdir.set(subdir, match.path);
		}
	}
	for (const preferredPath of preferredIndexBySubdir.values()) {
		discovered.add(path.join(dir, preferredPath));
	}
	return [...discovered];
}

/**
 * Derive a stable extension name from a path.
 */
export function getExtensionNameFromPath(extensionPath: string): string {
	const base = extensionPath.replace(/\\/g, "/").split("/").pop() ?? extensionPath;

	if (base === "index.ts" || base === "index.js") {
		const parts = extensionPath.replace(/\\/g, "/").split("/");
		const parent = parts[parts.length - 2];
		return parent ?? base;
	}

	const dot = base.lastIndexOf(".");
	if (dot > 0) {
		return base.slice(0, dot);
	}

	return base;
}

// =============================================================================
// Plugin Registry Helpers
// =============================================================================

/**
 * Entry for an installed plugin (Claude Code `installed_plugins.json` format).
 */
export interface ClaudePluginEntry {
	scope?: "user" | "project";
	installPath: string;
	version: string;
	installedAt: string;
	lastUpdated: string;
	gitCommitSha?: string;
	enabled?: boolean;
}

/**
 * Plugin registry format (Claude Code `installed_plugins.json` shape, used by OMP's registries).
 */
export interface ClaudePluginsRegistry {
	version: number;
	plugins: Record<string, ClaudePluginEntry[]>;
}

/**
 * Resolved plugin root for loading.
 */
export interface ClaudePluginRoot {
	/** Plugin ID (e.g., "simpleclaude-core@simpleclaude") */
	id: string;
	/** Marketplace name */
	marketplace: string;
	/** Plugin name */
	plugin: string;
	/** Version string */
	version: string;
	/** Absolute path to plugin root */
	path: string;
	/** Whether this is a user or project scope plugin */
	scope: "user" | "project";
	/** Registry or explicit CLI source that supplied this root. */
	origin: "omp" | "plugin-dir";
}

/**
 * Parse `installed_plugins.json` registry content.
 */
export function parseClaudePluginsRegistry(content: string): ClaudePluginsRegistry | null {
	const data = tryParseJson<ClaudePluginsRegistry>(content);
	if (!data || typeof data !== "object") return null;
	if (
		typeof data.version !== "number" ||
		!data.plugins ||
		typeof data.plugins !== "object" ||
		Array.isArray(data.plugins)
	)
		return null;
	return data;
}

const projectWalkCache = new WeakMap<
	LoadContext,
	{ cwd: string; home: string; repoRoot: string | null; dirs: readonly string[] }
>();
/**
 * Project walk for third-party config dirs (`.agent[s]/`, `.claude/`): `ctx.cwd` and its
 * ancestors, closest first, through `ctx.repoRoot` (or `ctx.home` without a repo).
 *
 * Home itself is skipped: its config dirs are user-level. Comparisons are canonical, so a
 * `$HOME` reached through a symlink (`/home -> /var/home`) still matches a realpath cwd
 * (issues #1116, #23128).
 */
export function getProjectWalkDirs(ctx: LoadContext): readonly string[] {
	// Every provider and capability walks the same ancestors; each step realpaths, so walk once per context.
	const cached = projectWalkCache.get(ctx);
	if (cached && cached.cwd === ctx.cwd && cached.home === ctx.home && cached.repoRoot === ctx.repoRoot) {
		return cached.dirs;
	}
	const home = normalizePathForComparison(ctx.home);
	const stop = normalizePathForComparison(ctx.repoRoot ?? ctx.home);
	const dirs: string[] = [];
	let current = ctx.cwd;
	while (true) {
		const here = normalizePathForComparison(current);
		if (here !== home) dirs.push(current);
		if (here === stop) break;
		const parent = path.dirname(current);
		if (parent === current) break;
		current = parent;
	}
	projectWalkCache.set(ctx, { cwd: ctx.cwd, home: ctx.home, repoRoot: ctx.repoRoot, dirs });
	return dirs;
}

/** Project discovery never examines home or shared temporary roots, or their ancestors. */
export function getProjectDiscoveryCeilings(): ReadonlySet<string> {
	const ceilings = new Set<string>();
	ceilings.add(normalizePathForComparison(os.homedir()));
	ceilings.add(normalizePathForComparison(os.tmpdir()));
	if (process.platform !== "win32") {
		ceilings.add(normalizePathForComparison("/tmp"));
		ceilings.add(normalizePathForComparison("/var/tmp"));
	}
	return ceilings;
}

/** The current user's config roots are never project anchors. */
export function isUserConfigRoot(root: string): boolean {
	const configDir = normalizePathForComparison(path.join(root, SOURCE_PATHS.native.projectDir));
	return (
		configDir === normalizePathForComparison(getBaseConfigRoot()) ||
		configDir === normalizePathForComparison(path.dirname(getPluginsDir()))
	);
}

/**
 * An inactive default user layout (`<configDirName>/agent/`) is not a project anchor above a git
 * root or without a repo. `configDirName` is the project config dir the caller would load from.
 */
export async function isForeignUserConfigRoot(root: string, configDirName: string): Promise<boolean> {
	try {
		const agentDir = path.join(root, configDirName, "agent");
		const stat = await fs.promises.stat(agentDir);
		return stat.isDirectory() && normalizePathForComparison(agentDir) !== normalizePathForComparison(getAgentDir());
	} catch {
		return false;
	}
}

/**
 * Resolve the active project registry path by walking up from `cwd`.
 *
 * Walk order:
 * 1. Walk up from `cwd` looking for the nearest directory containing `.omp/`.
 *    The first match returns `<dir>/.omp/plugins/installed_plugins.json`.
 * 2. If no `.omp/` is found, rescan from `cwd` upward looking for `.git`.
 *    The git root is used as an anchor: `<gitRoot>/.omp/plugins/installed_plugins.json`.
 * 3. Stop before home or a temporary root in either pass. If neither anchor is
 *    found below that ceiling, return `null` — no project context is active.
 * Inactive `.omp/agent/` layouts are skipped only above the nearest git root,
 * or throughout an unanchored walk, so repo-local agent directories stay project scope.
 *
 * This is the single source of truth for "active project root" used by install,
 * uninstall, list, upgrade, discovery, and doctor. Deterministic for a given `cwd`.
 */
export async function resolveActiveProjectRegistryPath(cwd: string): Promise<string | null> {
	if (!isProjectTrusted()) return null;
	return resolveProjectRegistryPath(cwd, getProjectDiscoveryCeilings());
}

async function resolveProjectRegistryPath(cwd: string, ceilings: ReadonlySet<string>): Promise<string | null> {
	// Find the nearest git root once, retaining the existing user-root exclusion for fallback.
	let nearestGitRoot: string | null = null;
	let gitAnchor: string | null = null;
	let dir = path.resolve(cwd);
	while (!ceilings.has(normalizePathForComparison(dir))) {
		try {
			await fs.promises.stat(path.join(dir, ".git"));
			nearestGitRoot ??= dir;
			if (!isUserConfigRoot(dir)) {
				gitAnchor = dir;
				break;
			}
		} catch {
			// not found at this level — continue up
		}
		const parent = path.dirname(dir);
		if (parent === dir) break; // filesystem root
		dir = parent;
	}

	// Existing .omp/ directories still win, even above the git root, except foreign user roots.
	const configDirName = SOURCE_PATHS.native.projectDir;
	let aboveGitRoot = nearestGitRoot === null;
	dir = path.resolve(cwd);
	while (!ceilings.has(normalizePathForComparison(dir))) {
		try {
			const stat = await fs.promises.stat(path.join(dir, configDirName));
			if (
				stat.isDirectory() &&
				!isUserConfigRoot(dir) &&
				(!aboveGitRoot || !(await isForeignUserConfigRoot(dir, configDirName)))
			) {
				return projectRegistryIn(await projectConfigDir(dir));
			}
		} catch {
			// not found at this level — continue up
		}
		const legacy = await legacyProjectConfigDir(dir);
		if (legacy && !isUserConfigRoot(dir)) return projectRegistryIn(legacy);
		if (dir === nearestGitRoot) aboveGitRoot = true;
		const parent = path.dirname(dir);
		if (parent === dir) break; // filesystem root
		dir = parent;
	}

	return gitAnchor ? projectRegistryIn(await projectConfigDir(gitAnchor)) : null;
}

function projectRegistryIn(configDir: string): string {
	return path.join(configDir, "plugins", "installed_plugins.json");
}

/** `<root>/.omp`, unless only a pre-relocation project config dir holds install state (see {@link legacyProjectConfigDir}). */
async function projectConfigDir(root: string): Promise<string> {
	const current = path.join(root, SOURCE_PATHS.native.projectDir);
	if (await hasProjectInstallState(current)) return current;
	return (await legacyProjectConfigDir(root)) ?? current;
}

/**
 * Builds that joined `PI_CONFIG_DIR` onto the project root wrote project plugin
 * registries and skill manifests to `<root>/<PI_CONFIG_DIR>` instead of
 * `<root>/.omp`. Keep reading that directory while it is the only one with
 * install state, so those installs do not vanish. Only a directory inside
 * `root` that is not the user config root qualifies.
 */
async function legacyProjectConfigDir(root: string): Promise<string | undefined> {
	const name = getConfigDirName();
	if (name === SOURCE_PATHS.native.projectDir) return undefined;
	const dir = path.join(root, name);
	const relative = path.relative(root, dir);
	if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
	if (normalizePathForComparison(dir) === normalizePathForComparison(getBaseConfigRoot())) return undefined;
	return (await hasProjectInstallState(dir)) ? dir : undefined;
}

/** Whether `configDir` holds a project plugin registry or skill manifest (`SKILLS_MANIFEST_FILE`). */
async function hasProjectInstallState(configDir: string): Promise<boolean> {
	for (const file of [projectRegistryIn(configDir), path.join(configDir, "skills.json")]) {
		if (await fs.promises.exists(file)) return true;
	}
	return false;
}

/**
 * Like resolveActiveProjectRegistryPath, but falls back to `<cwd>/.omp/plugins/installed_plugins.json`
 * when no project anchor (.omp/ or .git/) is found.
 *
 * Use this when the caller accepts an explicit --scope project so that installing into a freshly
 * bootstrapped directory (no .omp/ or .git/ yet) works: writeInstalledPluginsRegistry auto-creates
 * the directory tree on first write.
 *
 * Returns undefined when cwd is a discovery ceiling or user config root, so the
 * fallback never creates a shared temporary registry or aliases the user registry.
 */
export async function resolveOrDefaultProjectRegistryPath(cwd: string): Promise<string | undefined> {
	const ceilings = getProjectDiscoveryCeilings();
	const resolved = await resolveProjectRegistryPath(cwd, ceilings);
	if (resolved) return resolved;
	const configDirName = SOURCE_PATHS.native.projectDir;
	// A cwd containing .omp/ at or below a git root already resolved above.
	if (
		ceilings.has(normalizePathForComparison(cwd)) ||
		isUserConfigRoot(cwd) ||
		(await isForeignUserConfigRoot(cwd, configDirName))
	)
		return undefined;
	return projectRegistryIn(await projectConfigDir(cwd));
}

type PluginRootsResult = { roots: ClaudePluginRoot[]; warnings: string[] };

/** A cached {@link listClaudePluginRoots} result and the registry files it was read from. */
interface PluginRootsCacheEntry {
	files: readonly string[];
	/** Each file's {@link registrySignature}, taken just before the files were read. */
	signatures: Promise<readonly string[]>;
	result: Promise<PluginRootsResult>;
}

const pluginRootsCache = new Map<string, PluginRootsCacheEntry>();

/**
 * Plugin id of every plugin root a registry has named in this process, keyed by the root's path and
 * by its real path (Agent Plugin skills record real paths). See {@link isSupersededPluginPath}.
 */
const registeredPluginRootIds = new Map<string, string>();

const pluginCacheInvalidators = new Set<() => void>();

/** Register a process-global plugin cache invalidator called whenever plugin roots are cleared. */
export function registerPluginCacheInvalidator(invalidator: () => void): void {
	pluginCacheInvalidators.add(invalidator);
}

/** The registry files {@link listClaudePluginRoots} reads for `home` and `cwd`. */
async function resolvePluginRegistryFiles(home: string, cwd: string | undefined) {
	const ompRegistryPath = path.join(getPluginsDir(home), "installed_plugins.json");
	const projectPath = cwd ? await resolveActiveProjectRegistryPath(cwd) : null;
	const resolvedProjectPath =
		projectPath && normalizePathForComparison(projectPath) !== normalizePathForComparison(ompRegistryPath)
			? projectPath
			: null;
	const files = [ompRegistryPath];
	if (resolvedProjectPath) files.push(resolvedProjectPath);
	return { ompRegistryPath, resolvedProjectPath, files };
}

/**
 * Identity, size and modification time of a registry file; `missing`, or the error code of a path
 * that cannot be checked (the registry read treats both as absent). Any write changes it.
 */
async function registrySignature(filePath: string): Promise<string> {
	try {
		const stats = await fs.promises.stat(filePath);
		return `${stats.ino}:${stats.size}:${stats.mtimeMs}`;
	} catch (error) {
		if (isEnoent(error)) return "missing";
		return `unreadable:${(error as NodeJS.ErrnoException).code ?? "unknown"}`;
	}
}

/** Whether a registry file changed on disk since `entry` was read from it. */
async function isStaleRootsEntry(entry: PluginRootsCacheEntry): Promise<boolean> {
	const [recorded, current] = await Promise.all([entry.signatures, Promise.all(entry.files.map(registrySignature))]);
	return recorded.some((signature, index) => signature !== current[index]);
}

async function recordRegisteredPluginRoots(roots: readonly ClaudePluginRoot[]): Promise<void> {
	await Promise.all(
		roots.map(async root => {
			registeredPluginRootIds.set(root.path, root.id);
			const realPath = await realpathIfExists(root.path);
			if (realPath) registeredPluginRootIds.set(realPath, root.id);
		}),
	);
}

/** A registered plugin root (see {@link isSupersededPluginPath}) and the id of its plugin. */
export interface RegisteredPluginRoot {
	root: string;
	pluginId: string;
}

/** The registered plugin root that holds `filePath`, if any. */
export function registeredPluginRootOf(filePath: string): RegisteredPluginRoot | undefined {
	let found: [string, string] | undefined;
	for (const entry of registeredPluginRootIds) {
		if (pathIsWithin(entry[0], filePath)) found = entry;
	}
	return found && { root: found[0], pluginId: found[1] };
}

/**
 * Whether `filePath` lies in a plugin install that the registries, as read for `cwd`, have replaced
 * with another install of the same plugin: an upgrade that kept the old version's directory, or a
 * project-scope install that now shadows a user-scope one. The cached roots for `cwd` are read again
 * first when a registry file changed on disk since they were read. A path in no registered plugin
 * root, or in a plugin the registries no longer install at all, is not superseded.
 */
export async function isSupersededPluginPath(filePath: string, home: string, cwd?: string): Promise<boolean> {
	const pluginId = registeredPluginRootOf(filePath)?.pluginId;
	if (pluginId === undefined) return false;
	const installs = (await readPluginRoots(home, cwd, true)).roots.filter(root => root.id === pluginId);
	if (installs.length === 0) return false;
	for (const install of installs) {
		if (pathIsWithin(install.path, filePath)) return false;
		const realPath = await realpathIfExists(install.path);
		if (realPath && pathIsWithin(realPath, filePath)) return false;
	}
	return true;
}

/**
 * List installed plugin roots from ~/.omp/plugins/installed_plugins.json, the nearest project
 * registry when present, and --plugin-dir roots.
 *
 * Results are cached per OMP registry and project registry.
 */
export function listClaudePluginRoots(
	home: string,
	cwd?: string,
): Promise<{ roots: ClaudePluginRoot[]; warnings: string[] }> {
	return readPluginRoots(home, cwd, false);
}

/** {@link listClaudePluginRoots}; with `revalidate`, a cached result whose registry files changed is read again. */
async function readPluginRoots(home: string, cwd: string | undefined, revalidate: boolean): Promise<PluginRootsResult> {
	const { ompRegistryPath, resolvedProjectPath, files } = await resolvePluginRegistryFiles(home, cwd);
	// One ledger read per enumeration; its revision, taken with it before any await, keys the cache so a
	// path ledgered later (even while this enumeration reads the registries) is not served from it.
	const ledger = currentSandboxCreated();
	const ledgerRevision = sandboxCreatedRevision();
	const cacheKey = `${ompRegistryPath}:${resolvedProjectPath ?? ""}:${ledgerRevision}`;
	const cached = pluginRootsCache.get(cacheKey);
	if (cached) {
		if (!revalidate || !(await isStaleRootsEntry(cached))) return cached.result;
		if (pluginRootsCache.get(cacheKey) === cached) pluginRootsCache.delete(cacheKey);
		// A concurrent caller that found the same stale entry may already have replaced it.
		const current = pluginRootsCache.get(cacheKey);
		if (current) return current.result;
	}

	// A fresh read takes the registries from disk, not from a content cache an earlier read filled.
	for (const file of files) invalidateFsCache(file);
	const signatures = Promise.all(files.map(registrySignature));
	// Cache the in-flight promise so concurrent callers share one computation.
	const result = (async () => {
		await signatures;
		const loaded = await loadClaudePluginRoots(ompRegistryPath, resolvedProjectPath, cwd, ledger);
		await recordRegisteredPluginRoots(loaded.roots);
		return loaded;
	})();
	const entry: PluginRootsCacheEntry = { files, signatures, result };
	pluginRootsCache.set(cacheKey, entry);
	try {
		return await result;
	} catch (error) {
		if (pluginRootsCache.get(cacheKey) === entry) pluginRootsCache.delete(cacheKey);
		throw error;
	}
}

/**
 * Append a registry's enabled installs to `into` as OMP plugin roots, warning on malformed IDs and
 * entries. `scope` pins every root's scope (else each entry's own, default user);
 * `dedupeInstallPaths` skips an installPath already listed under the same ID; `skip` drops an
 * installPath outright.
 */
function pushRegistryRoots(
	registry: ClaudePluginsRegistry,
	into: ClaudePluginRoot[],
	warnings: string[],
	options: { scope?: "project"; dedupeInstallPaths: boolean; skip?: (installPath: string) => boolean },
): void {
	for (const [pluginId, entries] of Object.entries(registry.plugins)) {
		if (!Array.isArray(entries) || entries.length === 0) continue;
		const atIndex = pluginId.lastIndexOf("@");
		if (atIndex === -1) {
			warnings.push(`Invalid plugin ID format (missing @marketplace): ${pluginId}`);
			continue;
		}
		const pluginName = pluginId.slice(0, atIndex);
		const marketplace = pluginId.slice(atIndex + 1);
		for (const entry of entries) {
			if (!entry.installPath || typeof entry.installPath !== "string") {
				warnings.push(`Plugin ${pluginId} entry has no installPath`);
				continue;
			}
			if (entry.enabled === false) continue;
			if (options.skip?.(entry.installPath)) continue;
			if (options.dedupeInstallPaths && into.some(r => r.id === pluginId && r.path === entry.installPath)) continue;
			into.push({
				id: pluginId,
				marketplace,
				plugin: pluginName,
				version: entry.version || "unknown",
				path: entry.installPath,
				scope: options.scope ?? entry.scope ?? "user",
				origin: "omp",
			});
		}
	}
}

async function loadClaudePluginRoots(
	ompRegistryPath: string,
	resolvedProjectPath: string | null,
	cwd: string | undefined,
	ledger: readonly SandboxCreatedEntry[],
): Promise<PluginRootsResult> {
	const roots: ClaudePluginRoot[] = [];
	const warnings: string[] = [];
	const projectRoots: ClaudePluginRoot[] = [];

	// ── OMP installed plugins registry ───────────────────────────────────────
	// In production `home` is `os.homedir()`, so `getPluginsDir(home)` resolves to the
	// same XDG-aware path the marketplace writer uses (reads and writes always agree).
	// Tests pass a temp dir, which short-circuits the resolver for deterministic isolation.
	// Computed before the cache lookup because isolated SDK homes select distinct OMP registries.
	const ompContent = await readFile(ompRegistryPath);
	if (ompContent) {
		const ompRegistry = parseClaudePluginsRegistry(ompContent);
		if (ompRegistry) {
			pushRegistryRoots(ompRegistry, roots, warnings, { dedupeInstallPaths: true });
		} else {
			warnings.push(`Failed to parse OMP plugin registry: ${ompRegistryPath}`);
		}
	}

	// ── Project-scoped OMP registry ────────────────────────────────────────
	// Loaded from the nearest .omp/plugins/installed_plugins.json relative to cwd.
	// Project entries take precedence over user entries for the same plugin ID.
	// A registry a sandboxed command created or replaced is ignored until trusted.
	if (resolvedProjectPath && !sandboxCreatedSkip(resolvedProjectPath, cwd ?? resolvedProjectPath, ledger)) {
		const projectContent = await readFile(resolvedProjectPath);
		if (projectContent) {
			const projectRegistry = parseClaudePluginsRegistry(projectContent);
			if (projectRegistry) {
				pushRegistryRoots(projectRegistry, projectRoots, warnings, {
					scope: "project",
					dedupeInstallPaths: false,
					// A plugin installed under a ledgered path is as untrusted as the registry naming it.
					skip: installPath => sandboxCreatedSkip(installPath, cwd ?? resolvedProjectPath, ledger) !== undefined,
				});
			} else {
				warnings.push(`Failed to parse project plugin registry: ${resolvedProjectPath}`);
			}
		}
	}

	// Project entries shadow user entries for the same plugin ID.
	if (projectRoots.length > 0) {
		const projectIds = new Set(projectRoots.map(r => r.id));
		const deduped = roots.filter(r => !projectIds.has(r.id));
		roots.length = 0;
		roots.push(...projectRoots, ...deduped);
	}

	// Merge --plugin-dir roots (highest precedence) on every fresh load
	if (injectedPluginDirRoots.length > 0) {
		const injectedIds = new Set(injectedPluginDirRoots.map(r => r.id));
		const filtered = roots.filter(r => !injectedIds.has(r.id));
		roots.length = 0;
		roots.push(...injectedPluginDirRoots, ...filtered);
	}

	// Runs once per cached promise, so each warning is logged once per computation.
	for (const warning of warnings) logger.warn(warning);
	return { roots, warnings };
}

/**
 * Clear the plugin roots cache (useful for testing or when plugins change).
 */
export function clearClaudePluginRootsCache(): void {
	pluginRootsCache.clear();
	for (const invalidate of pluginCacheInvalidators) invalidate();
	preloadedPluginRoots = [...injectedPluginDirRoots];
	// Re-warm preloaded roots asynchronously so sync LSP config reads stay valid
	if (lastPreloadHome) {
		void preloadPluginRoots(lastPreloadHome, getProjectDir());
	}
}

/**
 * Invalidate fs caches for installed-plugin registry files and reset the
 * in-memory plugin roots cache. Used by MarketplaceManager clients after
 * installing/uninstalling/enabling/disabling plugins.
 */
export function clearPluginRootsAndCaches(extraPaths?: readonly string[]): void {
	invalidateFsCache(path.join(getPluginsDir(), "installed_plugins.json"));
	for (const p of extraPaths ?? []) invalidateFsCache(p);
	clearClaudePluginRootsCache();
}

// ── Preloaded plugin roots (for sync consumers like LSP config) ─────────────
// Populated at startup by preloadPluginRoots(). Read synchronously by
// getPreloadedPluginRoots(). Safe degradation: empty array if not warmed.

let preloadedPluginRoots: ClaudePluginRoot[] = [];
let injectedPluginDirRoots: ClaudePluginRoot[] = [];
let lastPreloadHome: string | undefined;

/**
 * Populate the module-level plugin roots cache for sync consumers.
 * Call during session initialization, after dir resolution completes
 * but before any LSP config is read.
 */
export async function preloadPluginRoots(home: string, cwd?: string): Promise<void> {
	lastPreloadHome = home;
	const { roots } = await listClaudePluginRoots(home, cwd);
	preloadedPluginRoots = roots;
}

/**
 * Get pre-loaded plugin roots synchronously.
 * Returns empty array if preloadPluginRoots() hasn't been called.
 */
export function getPreloadedPluginRoots(): readonly ClaudePluginRoot[] {
	return preloadedPluginRoots;
}

// ── --plugin-dir injection ──────────────────────────────────────────────────

/**
 * Inject synthetic plugin roots from --plugin-dir paths.
 * These are prepended to the cache with highest precedence (before registry entries).
 * Must be called before any listClaudePluginRoots() access.
 */
export async function injectPluginDirRoots(home: string, dirs: string[], cwd?: string): Promise<void> {
	const injected: ClaudePluginRoot[] = [];
	for (const dir of dirs) {
		const resolved = path.resolve(dir);
		// Read plugin name from manifest: Claude marketplace layout first, then
		// the Agent Plugins standard root manifest (agent-plugins.org). Each
		// manifest is resolved and proven inside the plugin directory BEFORE the
		// read (Agent Plugins §4.1) — an escaping symlink falls back to the
		// directory basename without consuming outside content.
		let pluginName = path.basename(resolved);
		const realRoot = await realpathIfExists(resolved);
		if (realRoot !== null) {
			for (const manifestPath of [
				path.join(realRoot, ".claude-plugin", "plugin.json"),
				path.join(realRoot, "plugin.json"),
			]) {
				const contained = await resolveContainedPath(realRoot, manifestPath);
				if (contained.status !== "ok") continue;
				try {
					const manifest = await Bun.file(contained.realPath).json();
					if (typeof manifest?.name === "string" && manifest.name) {
						pluginName = manifest.name;
						break;
					}
				} catch {
					// Invalid manifest — try next, fall back to directory name
				}
			}
		}

		injected.push(buildPluginDirRoot(resolved, pluginName));
	}

	// Set injected roots BEFORE populating cache so listClaudePluginRoots merges them.
	injectedPluginDirRoots = injected;
	lastPreloadHome = home; // ensure cache-clear re-warm fires even when injectPluginDirRoots was the startup path
	// Clear any stale cache entries (populated before injected roots were set).
	pluginRootsCache.clear();
	// Rebuild — cache miss triggers fresh load that includes both user+project registries
	// and prepends injectedPluginDirRoots at highest precedence.
	const { roots } = await listClaudePluginRoots(home, cwd);
	preloadedPluginRoots = roots;
}
