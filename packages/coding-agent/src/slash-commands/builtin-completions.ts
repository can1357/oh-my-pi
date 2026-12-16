import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AutocompleteItem } from "../autocomplete/autocomplete";
import { getMCPConfigPath, getProjectDir, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import { formatModelRoleAlias, getKnownRoleIds } from "../config/model-roles";
import { cfgCycleOrder } from "../config/model-settings";
import { readMCPConfigFile } from "../mcp/config-writer";
import { collectMcpServerNames } from "../modes/controllers/mcp-command-controller";
import { InternalUrlRouter } from "../internal-urls";
import { holdLabel } from "../coord/format";
import { type CoordLink, coordLink } from "../coord/link";
import type { CoordMotion, CoordState } from "../coord/protocol";
import { hiddenMotions, shownMotions } from "../coord/widget";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import { reloadTargetHoldsChange } from "./helpers/reload-state";
import { TRUNCATE_LENGTHS } from "../utils/render-utils";
import { replaceTabs, truncateToWidth } from "../utils/text-width";
import { sessionLocalProtocolOptions } from "../internal-urls/context";
import { encodeLocalPath } from "../modes/local-file-editor";
import { getConfiguredThinkingLevelMetadata } from "../thinking/levels";
import { expandTilde } from "../tools/path-utils";
import type { SubcommandDef, TuiSlashCommandRuntime } from "./types";

/** Options shared by the declarative subcommand completers. */
interface SubcommandCompletionOptions {
	/** Mirrors `BuiltinSlashCommand.subcommandOptional`. */
	optional?: boolean;
}

/** Ghost text completing `prefix` to `sub`: its remaining name characters, then its usage. */
function subcommandRemainderHint(sub: SubcommandDef, prefix: string): string | undefined {
	const hint = sub.name.slice(prefix.length) + (sub.usage ? ` ${sub.usage}` : "");
	return hint || undefined;
}

/**
 * Build getArgumentCompletions from declarative subcommand definitions; each item's hint is the
 * ghost text shown while it is selected. An optional subcommand offers nothing until a prefix is typed.
 */
export function buildArgumentCompletions(
	subcommands: SubcommandDef[],
	options: SubcommandCompletionOptions = {},
): (prefix: string) => AutocompleteItem[] | null {
	return (argumentPrefix: string) => {
		if (argumentPrefix.includes(" ")) return null; // past the subcommand
		if (options.optional && argumentPrefix.length === 0) return null;
		const lower = argumentPrefix.toLowerCase();
		const matches = subcommands
			.filter(s => s.name.startsWith(lower))
			.map(s => ({
				value: `${s.name} `,
				label: s.name,
				description: s.description,
				hint: subcommandRemainderHint(s, lower),
			}));
		return matches.length > 0 ? matches : null;
	};
}

/**
 * getArgumentCompletions for `/effort <level>`: only the tiers the viewed session's model exposes
 * (the static `subcommands` list is the full ACP vocabulary), so a completion is never rejected.
 */
export function buildEffortArgumentCompletions(
	runtime: TuiSlashCommandRuntime,
): (argumentPrefix: string) => AutocompleteItem[] | null {
	return (argumentPrefix: string) => {
		if (argumentPrefix.includes(" ")) return null;
		const lower = argumentPrefix.toLowerCase();
		const session = runtime.ctx.viewSession;
		const current = session.configuredThinkingLevel();
		const matches = session
			.getAvailableEffortSelectors()
			.filter(level => level.startsWith(lower))
			.map(level => {
				const { description } = getConfiguredThinkingLevelMetadata(level);
				return {
					value: `${level} `,
					label: level,
					description: level === current ? `${description} (current)` : description,
				};
			});
		return matches.length > 0 ? matches : null;
	};
}

/** getInlineHint for `/effort <level>` from the same live list as the dropdown. */
export function buildEffortInlineHint(runtime: TuiSlashCommandRuntime): (argumentText: string) => string | null {
	return argumentText =>
		buildSubcommandInlineHint(
			runtime.ctx.viewSession.getAvailableEffortSelectors().map(name => ({ name, description: "" })),
		)(argumentText);
}

/** `/compact` modes to offer: `spotlight` only once Spotlight is known to serve the session's Stencil account. */
function offeredCompactModes(modes: SubcommandDef[], runtime: TuiSlashCommandRuntime): SubcommandDef[] {
	return runtime.ctx.session.offersSpotlightCompaction() ? modes : modes.filter(mode => mode.name !== "spotlight");
}

/** getArgumentCompletions for `/compact <mode>`: the {@link offeredCompactModes}. */
export function buildCompactArgumentCompletions(
	modes: SubcommandDef[],
	runtime: TuiSlashCommandRuntime,
): (argumentPrefix: string) => AutocompleteItem[] | null {
	return argumentPrefix => buildArgumentCompletions(offeredCompactModes(modes, runtime))(argumentPrefix);
}

/** getInlineHint for `/compact <mode>` from the same modes as the dropdown. */
export function buildCompactInlineHint(
	modes: SubcommandDef[],
	runtime: TuiSlashCommandRuntime,
): (argumentText: string) => string | null {
	return argumentText => buildSubcommandInlineHint(offeredCompactModes(modes, runtime))(argumentText);
}

/**
 * getArgumentCompletions for `/reload` options, each noting whether context changes are held for the
 * warm prompt cache, so the dropdown shows whether a plain `/reload` would fold anything now.
 */
export function buildReloadArgumentCompletions(
	options: SubcommandDef[],
	runtime: TuiSlashCommandRuntime,
): (argumentPrefix: string) => AutocompleteItem[] | null {
	return argumentPrefix => {
		const note = reloadTargetHoldsChange(runtime) ? "changes held to fold" : "nothing held to fold";
		return buildArgumentCompletions(
			options.map(option => ({ ...option, description: `${option.description} (${note})` })),
		)(argumentPrefix);
	};
}

/**
 * /mcp subcommands whose argument is a server name, and which disabled servers they accept:
 * `disabledOnly` names found only in `userConfig.disabledServers`, `disabledConfig` configured
 * servers whose `enabled` flag is false (`unauth` clears credentials without connecting; test,
 * reconnect, and reauth require an enabled server).
 */
const MCP_SERVER_NAME_SUBCOMMANDS: Readonly<Record<string, { disabledOnly: boolean; disabledConfig: boolean }>> = {
	enable: { disabledOnly: true, disabledConfig: true },
	disable: { disabledOnly: true, disabledConfig: true },
	unauth: { disabledOnly: false, disabledConfig: true },
	test: { disabledOnly: false, disabledConfig: false },
	remove: { disabledOnly: false, disabledConfig: false },
	reconnect: { disabledOnly: false, disabledConfig: false },
	reauth: { disabledOnly: false, disabledConfig: false },
};

/**
 * Build getArgumentCompletions for /mcp: subcommand names while the first word is typed, then
 * server names (from {@link collectMcpServerNames}) after a server-name subcommand and a space.
 * `remove` completes config-file entries only (see {@link buildMcpRemoveCompletions}).
 */
export function buildMcpArgumentCompletions(
	subcommands: SubcommandDef[],
	runtime: TuiSlashCommandRuntime,
): (argumentPrefix: string) => Promise<AutocompleteItem[] | null> {
	const genericCompletions = buildArgumentCompletions(subcommands);
	return async (argumentPrefix: string) => {
		const spaceIndex = argumentPrefix.indexOf(" ");
		if (spaceIndex === -1) return genericCompletions(argumentPrefix);

		const rawSubcommand = argumentPrefix.slice(0, spaceIndex);
		const lowerSubcommand = rawSubcommand.toLowerCase();
		if (!Object.hasOwn(MCP_SERVER_NAME_SUBCOMMANDS, lowerSubcommand)) return null;
		const { disabledOnly, disabledConfig } = MCP_SERVER_NAME_SUBCOMMANDS[lowerSubcommand]!;
		const namePrefix = argumentPrefix.slice(spaceIndex + 1).toLowerCase();
		if (lowerSubcommand === "remove") return await buildMcpRemoveCompletions(rawSubcommand, namePrefix);

		let serverNames: string[];
		try {
			serverNames = await collectMcpServerNames(runtime.ctx, undefined, disabledOnly, disabledConfig);
		} catch (error) {
			logger.warn("MCP server-name autocomplete failed to read config", { error });
			return null;
		}
		const matches: AutocompleteItem[] = serverNames
			.filter(name => name.toLowerCase().startsWith(namePrefix))
			.map(name => ({ value: `${rawSubcommand} ${name} `, label: name }));
		return matches.length > 0 ? matches : null;
	};
}

/**
 * Build `/mcp remove <name>` completions. Removal only succeeds against a config-file entry in the
 * target scope (project by default), so only config-file names complete; a user-only name gets
 * `--scope user` appended so the inserted command runs as-is.
 */
async function buildMcpRemoveCompletions(
	rawSubcommand: string,
	namePrefix: string,
): Promise<AutocompleteItem[] | null> {
	const cwd = getProjectDir();
	let projectNames: string[];
	let userNames: string[];
	try {
		const [projectConfig, userConfig] = await Promise.all([
			readMCPConfigFile(getMCPConfigPath("project", cwd)),
			readMCPConfigFile(getMCPConfigPath("user", cwd)),
		]);
		projectNames = Object.keys(projectConfig.mcpServers ?? {});
		userNames = Object.keys(userConfig.mcpServers ?? {});
	} catch (error) {
		logger.warn("MCP remove autocomplete failed to read config", { error });
		return null;
	}

	const projectNameSet = new Set(projectNames);
	const allNames = new Set([...projectNames, ...userNames]);
	const matches: AutocompleteItem[] = [...allNames]
		.filter(name => name.toLowerCase().startsWith(namePrefix))
		.map(name =>
			projectNameSet.has(name)
				? { value: `${rawSubcommand} ${name} `, label: name }
				: { value: `${rawSubcommand} ${name} --scope user `, label: `${name} (user)` },
		)
		.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
	return matches.length > 0 ? matches : null;
}

/** `/motion` subcommands that take a motion id, and the motions of `state` each one can act on. */
const MOTION_ID_SUBCOMMANDS: Readonly<Record<string, (state: CoordState, selfPid: number) => CoordMotion[]>> = {
	aye: (state, selfPid) => state.motions.filter(m => m.outcome === undefined && m.voters.includes(selfPid)),
	hold: (state, selfPid) => state.motions.filter(m => m.outcome === undefined && m.voters.includes(selfPid)),
	nay: (state, selfPid) => state.motions.filter(m => m.outcome === undefined && m.voters.includes(selfPid)),
	force: state => state.motions.filter(m => m.outcome === undefined),
	withdraw: (state, selfPid) => state.motions.filter(m => m.outcome === undefined && m.pid === selfPid),
	hide: state => hiddenMotions.visible(shownMotions(state)),
};

/** What a completion row says about a stranger's text: one line, cut to a preview's width. */
function previewText(text: string): string {
	return truncateToWidth(sanitizeText(text).replace(/\s+/g, " ").trim(), TRUNCATE_LENGTHS.CONTENT);
}

/**
 * getArgumentCompletions for `/motion`: the subcommands, then, after one that takes a motion id, the
 * motions it can act on as `#N` with the motion's text. `#N` is offered as the whole argument
 * (`aye #2 `), so a fully typed `aye #2` is its own completion and Enter submits it as typed
 * instead of falling to the GitHub reference menu `#2` would open.
 */
export function buildMotionArgumentCompletions(
	subcommands: SubcommandDef[],
	options: SubcommandCompletionOptions = {},
	link: () => CoordLink = coordLink,
): (argumentPrefix: string) => AutocompleteItem[] | null {
	const complete = buildArgumentCompletions(subcommands, options);
	return argumentPrefix => {
		const spaceIndex = argumentPrefix.indexOf(" ");
		if (spaceIndex === -1) return complete(argumentPrefix);
		const verb = argumentPrefix.slice(0, spaceIndex);
		const motions = Object.hasOwn(MOTION_ID_SUBCOMMANDS, verb.toLowerCase())
			? MOTION_ID_SUBCOMMANDS[verb.toLowerCase()]
			: undefined;
		// After the verb only an id is completed; a reason or anything else is typed free.
		const rest = argumentPrefix.slice(spaceIndex + 1).trimStart();
		const typed = rest === "" ? ["", ""] : /^#(\d*)$/.exec(rest);
		const { state, pid } = link();
		if (!motions || !typed || !state) return null;
		const digits = typed[1]!;
		const matches = motions(state, pid)
			.filter(motion => motion.id.startsWith(digits))
			// The id typed in full comes first: Enter must not pick `#20` for `#2`.
			.sort((a, b) => Number(b.id === digits) - Number(a.id === digits))
			.map(motion => ({
				value: `${verb} #${motion.id} `,
				label: `#${motion.id}`,
				description: previewText(motion.text),
			}));
		return matches.length > 0 ? matches : null;
	};
}

/** getArgumentCompletions for `/mutex`: `release`, then the names of the held mutexes with their holders. */
export function buildMutexArgumentCompletions(
	subcommands: SubcommandDef[],
	options: SubcommandCompletionOptions = {},
	link: () => CoordLink = coordLink,
): (argumentPrefix: string) => AutocompleteItem[] | null {
	const complete = buildArgumentCompletions(subcommands, options);
	return argumentPrefix => {
		const spaceIndex = argumentPrefix.indexOf(" ");
		if (spaceIndex === -1) return complete(argumentPrefix);
		const verb = argumentPrefix.slice(0, spaceIndex);
		const namePrefix = argumentPrefix
			.slice(spaceIndex + 1)
			.trimStart()
			.toLowerCase();
		const { state, pid } = link();
		if (verb.toLowerCase() !== "release" || !state || /\s/.test(namePrefix)) return null;
		const matches = state.mutexes
			.filter(mutex => mutex.name.toLowerCase().startsWith(namePrefix))
			.sort((a, b) => Number(b.name.toLowerCase() === namePrefix) - Number(a.name.toLowerCase() === namePrefix))
			.map(mutex => ({
				value: `${verb} ${mutex.name} `,
				label: mutex.name,
				description: previewText(`held by ${holdLabel(state, mutex.holder, { pid, agent: MAIN_AGENT_ID })}`),
			}));
		return matches.length > 0 ? matches : null;
	};
}

/**
 * Build getInlineHint from declarative subcommand definitions: the remaining name and usage as
 * ghost text; an optional subcommand lists its choices before anything is typed.
 */
export function buildSubcommandInlineHint(
	subcommands: SubcommandDef[],
	options: SubcommandCompletionOptions = {},
): (argumentText: string) => string | null {
	return (argumentText: string) => {
		const trimmed = argumentText.trimStart();
		const spaceIndex = trimmed.indexOf(" ");

		if (spaceIndex === -1) {
			const prefix = trimmed.toLowerCase();
			if (prefix.length === 0) {
				return options.optional ? `[${subcommands.map(s => s.name).join("|")}]` : null;
			}
			const match = subcommands.find(s => s.name.startsWith(prefix));
			return match ? (subcommandRemainderHint(match, prefix) ?? null) : null;
		}

		const subName = trimmed.slice(0, spaceIndex).toLowerCase();
		const afterSub = trimmed.slice(spaceIndex + 1);
		const sub = subcommands.find(s => s.name === subName);
		if (!sub?.usage) return null;

		if (afterSub.length === 0) return sub.usage;
		const remaining = sub.usage.split(" ").slice(afterSub.trim().split(/\s+/).length);
		return remaining.length > 0 ? remaining.join(" ") : null;
	};
}

/** getInlineHint for a static hint string, shown only until arguments are typed. */
export function buildStaticInlineHint(hint: string): (argumentText: string) => string | null {
	return (argumentText: string) => (argumentText.trim().length === 0 ? hint : null);
}

/**
 * getArgumentCompletions for a model-selector argument (`/model`, `/switch`) that starts with `@`:
 * configured role aliases, ctrl+p cycle roles first in cycle order, keeping any typed `:suffix`.
 * Other arguments are completed by the model mention palette; listing roles here also keeps `@smol`
 * from falling through to `@`-file mention completion.
 */
export function buildModelRoleCompletions(
	runtime: TuiSlashCommandRuntime,
): (argumentPrefix: string) => AutocompleteItem[] | null {
	return (argumentPrefix: string) => {
		if (!argumentPrefix.startsWith("@") || argumentPrefix.includes(" ")) return null;
		const suffixIndex = argumentPrefix.indexOf(":");
		const suffix = suffixIndex === -1 ? "" : argumentPrefix.slice(suffixIndex);
		const lower = (suffixIndex === -1 ? argumentPrefix : argumentPrefix.slice(0, suffixIndex)).toLowerCase();
		const { settings } = runtime.ctx;
		const matches: AutocompleteItem[] = [];
		for (const role of new Set([...cfgCycleOrder.get(settings), ...getKnownRoleIds(settings)])) {
			const configured = settings.getModelRole(role);
			if (!configured) continue;
			const alias = formatModelRoleAlias(role);
			if (!alias.toLowerCase().includes(lower)) continue;
			matches.push({ value: `${alias}${suffix} `, label: alias, description: configured });
		}
		return matches.length > 0 ? matches : null;
	};
}

/** Trailing path separator: `/` everywhere, `\` too on Windows. */
const TRAILING_SEPARATOR = process.platform === "win32" ? /[\\/]$/ : /\/$/;
/** A path whose last segment is `.` or `..` (or a bare `~`) names a directory without listing it. */
const UNTERMINATED_DIRECTORY = process.platform === "win32" ? /(?:^|[\\/])\.{1,2}$|^~$/ : /(?:^|\/)\.{1,2}$|^~$/;

/**
 * getArgumentCompletions suggesting directories relative to the project directory (`/move`).
 * Tab accepts the highlighted suggestion, so only a prefix ending in a separator lists children;
 * `..`, `~`, `foo/.` complete the separator first instead of jumping into the first child.
 */
export function buildDirectoryArgumentCompletions(): (prefix: string) => Promise<AutocompleteItem[] | null> {
	return async (argumentPrefix: string) => {
		const prefix = argumentPrefix.trim();
		if (UNTERMINATED_DIRECTORY.test(prefix)) return [{ value: `${prefix}/`, label: `${prefix}/` }];

		const cwd = getProjectDir();
		const expandedPrefix = expandTilde(prefix);
		const isAbsolute = path.isAbsolute(expandedPrefix);
		const resolvedPrefix = isAbsolute ? expandedPrefix : path.join(cwd, expandedPrefix);

		const listsChildren = prefix === "" || TRAILING_SEPARATOR.test(prefix);
		const searchDir = listsChildren ? resolvedPrefix : path.dirname(resolvedPrefix);
		const searchPrefix = listsChildren ? "" : path.basename(resolvedPrefix).toLowerCase();

		try {
			const entries = await fs.readdir(searchDir, { withFileTypes: true });
			const suggestions: AutocompleteItem[] = [];
			for (const entry of entries) {
				if (!entry.name.toLowerCase().startsWith(searchPrefix) || entry.name === ".git") continue;

				let isDirectory = entry.isDirectory();
				if (!isDirectory && entry.isSymbolicLink()) {
					try {
						isDirectory = (await fs.stat(path.join(searchDir, entry.name))).isDirectory();
					} catch {
						continue;
					}
				}
				if (!isDirectory) continue;

				const value = directoryCompletionValue(prefix, isAbsolute, path.join(searchDir, entry.name), cwd);
				suggestions.push({ value, label: `${entry.name}/` });
			}
			suggestions.sort((a, b) => a.label.localeCompare(b.label));
			return suggestions.length > 0 ? suggestions : null;
		} catch {
			return null;
		}
	};
}

/** `/local` argument: session local:// file names (accepts a `local://` / `local:/` prefix). */
export function buildLocalFileArgumentCompletions(
	runtime: TuiSlashCommandRuntime,
): (argumentPrefix: string) => Promise<AutocompleteItem[] | null> {
	return async (argumentPrefix: string) => {
		const query = argumentPrefix
			.trim()
			.replace(/^local:\/{0,2}/i, "")
			.toLowerCase();
		try {
			const files = await InternalUrlRouter.instance().complete("local", query, {
				localProtocolOptions: sessionLocalProtocolOptions(runtime.ctx.sessionManager),
			});
			const matches = (files ?? [])
				.filter(file => file.value.toLowerCase().startsWith(query))
				// `value` is the inserted argument: encode it as a `local://` URL so names
				// with whitespace or URL metacharacters survive `parseSlashCommand`
				// trimming unchanged. `label` is display-only; sanitize it so artifact
				// names with ANSI/C0 bytes cannot escape into the completion popup.
				.map(file => ({
					value: `local://${encodeLocalPath(file.value)}`,
					label: replaceTabs(sanitizeText(file.value)),
				}));
			return matches.length > 0 ? matches : null;
		} catch {
			return null;
		}
	};
}

/** The user's prefix style (`~/`, absolute, `./`, relative), always resolvable by /move without escaping. */
function directoryCompletionValue(prefix: string, isAbsolute: boolean, absoluteValue: string, cwd: string): string {
	const normalized = path.normalize(absoluteValue);
	if (prefix === "~" || prefix.startsWith("~/")) {
		return `~/${path.relative(os.homedir(), normalized).replaceAll("\\", "/")}/`;
	}
	// Absolute stays absolute, including Windows drive paths (`C:/…`, `C:\…`).
	if (isAbsolute) return `${normalized.replaceAll("\\", "/")}/`;
	const relative = path.relative(cwd, normalized).replaceAll("\\", "/");
	// The project directory itself: `""` would render as `/`, the filesystem root.
	if (relative === "") return "./";
	return prefix.startsWith("./") ? `./${relative}/` : `${relative}/`;
}
