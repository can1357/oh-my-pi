/**
 * Windows Terminal's displayed text-cell shape, read from its settings file.
 *
 * WT answers `CSI 16 t` / `CSI 14 t` with SIXEL's fixed virtual 10x20 cell and
 * its renderer stretches every 10x20 SIXEL cell into the font's real cell. When
 * a profile reshapes the cell (`font.cellWidth` / `font.cellHeight`) images
 * laid out in 10x20 cells display squashed, and no VT query reports the font
 * cell. The settings file is the only source. WT rounds the cell to device
 * pixels at a DPI we cannot know, so the ratio returned here is an estimate.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { Env } from "../mux/detect";
import { isWsl } from "./env";

/** WT's default font size in points. */
const DEFAULT_FONT_SIZE_PT = 12;
/** Estimated advance width of a monospace font, in em. */
const ADVANCE_EM = 0.6;
/** Estimated line height of a font, in em. */
const LINE_HEIGHT_EM = 1.2;
/** DIP per point. */
const DIP_PER_PT = 4 / 3;

const PACKAGE_DIRS = [
	"Microsoft.WindowsTerminal_8wekyb3d8bbwe",
	"Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe",
	"Microsoft.WindowsTerminalCanary_8wekyb3d8bbwe",
];

type Json = Record<string, unknown>;

function asObject(value: unknown): Json | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : undefined;
}

function profileList(settings: Json): unknown[] {
	const profiles = settings.profiles;
	if (Array.isArray(profiles)) return profiles;
	const list = asObject(profiles)?.list;
	return Array.isArray(list) ? list : [];
}

function sameGuid(a: unknown, b: string): boolean {
	return typeof a === "string" && a.toLowerCase() === b.toLowerCase();
}

function findProfile(settings: Json, profileId: string | undefined): Json | undefined {
	const list = profileList(settings).map(asObject);
	if (profileId !== undefined) return list.find(p => p !== undefined && sameGuid(p.guid, profileId));
	const fallback = settings.defaultProfile;
	if (typeof fallback !== "string") return undefined;
	return (
		list.find(p => p !== undefined && sameGuid(p.guid, fallback)) ??
		list.find(p => p !== undefined && p.name === fallback)
	);
}

/**
 * Resolves a font property across profile then defaults. Mirrors WT's
 * `FontConfig::LayerJson`: a layer with a `font` object reads only
 * `font.<key>`; only a layer without one reads the legacy key.
 */
function fontProperty(layers: readonly (Json | undefined)[], key: string, legacyKey?: string): unknown {
	for (const layer of layers) {
		if (layer === undefined) continue;
		const font = asObject(layer.font);
		const value = font !== undefined ? font[key] : legacyKey !== undefined ? layer[legacyKey] : undefined;
		if (value !== undefined) return value;
	}
	return undefined;
}

const LENGTH_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)(.*)$/;

/** Mirrors WT's `CSSLengthPercentage::FromString`; returns DIP or undefined when unset. */
function resolveLength(value: unknown, em: number): number | undefined {
	let dip: number;
	if (typeof value === "number") {
		dip = value * em;
	} else if (typeof value === "string") {
		// `wcstof` skips leading whitespace only; any trailing text makes the suffix invalid.
		const match = LENGTH_RE.exec(value.trimStart());
		if (match === null) return undefined;
		const n = Number.parseFloat(match[1]);
		switch (match[2]) {
			case "":
				dip = n * em;
				break;
			case "%":
				dip = (n / 100) * em;
				break;
			case "px":
				dip = n;
				break;
			case "pt":
				dip = n * DIP_PER_PT;
				break;
			case "ch":
				dip = n * ADVANCE_EM * em;
				break;
			default:
				return undefined;
		}
	} else {
		return undefined;
	}
	return Number.isFinite(dip) && dip > 0 ? dip : undefined;
}

/**
 * Displayed width/height of a text cell for `profileId` (or the default
 * profile), or null when the profile does not reshape the cell.
 */
export function cellAspectFromSettings(settings: unknown, profileId: string | undefined): number | null {
	const root = asObject(settings);
	if (root === undefined) return null;
	const defaults = Array.isArray(root.profiles) ? undefined : asObject(asObject(root.profiles)?.defaults);
	const layers = [findProfile(root, profileId), defaults];
	const size = fontProperty(layers, "size", "fontSize");
	const sizePt = typeof size === "number" && Number.isFinite(size) && size > 0 ? size : DEFAULT_FONT_SIZE_PT;
	const em = sizePt * DIP_PER_PT;
	const width = resolveLength(fontProperty(layers, "cellWidth"), em);
	const height = resolveLength(fontProperty(layers, "cellHeight"), em);
	if (width === undefined && height === undefined) return null;
	return (width ?? ADVANCE_EM * em) / (height ?? LINE_HEIGHT_EM * em);
}

/** Filesystem access used to locate settings; injectable for tests. */
export interface WtSettingsIo {
	/** Reads a UTF-8 file; rejects with ENOENT when missing. */
	readText(file: string): Promise<string>;
	/** Lists directory entry names. */
	readDir(dir: string): Promise<string[]>;
	/** Modification time in ms. */
	mtimeMs(file: string): Promise<number>;
}

const realIo: WtSettingsIo = {
	readText: file => Bun.file(file).text(),
	readDir: dir => fs.readdir(dir),
	mtimeMs: async file => (await fs.stat(file)).mtimeMs,
};

function decodeMountField(field: string): string {
	return field.replace(/\\([0-7]{3})/g, (_, oct: string) => String.fromCharCode(Number.parseInt(oct, 8)));
}

/** Mount point of Windows drive `drive` (e.g. "C") inside WSL. */
async function driveMount(drive: string, io: WtSettingsIo): Promise<string> {
	const upper = drive.toUpperCase();
	try {
		const mounts = await io.readText("/proc/mounts");
		for (const line of mounts.split("\n")) {
			const [source, target, type, options] = line.split(" ").map(decodeMountField);
			if (target === undefined || (type !== "9p" && type !== "drvfs")) continue;
			const opts = (options ?? "").toUpperCase();
			const src = (source ?? "").toUpperCase();
			if (opts.includes(`PATH=${upper}:\\`) || src === `${upper}:\\` || src === `${upper}:`) return target;
		}
	} catch (error) {
		if (!isEnoent(error)) logger.debug("pi-tui: reading /proc/mounts failed", { error: String(error) });
	}
	return `/mnt/${drive.toLowerCase()}`;
}

/** Entries under `C:\Users` that are not user accounts. */
const NON_ACCOUNT_DIRS: Record<string, true> = {
	"all users": true,
	default: true,
	"default user": true,
	public: true,
	"desktop.ini": true,
};

/** A Windows `%LOCALAPPDATA%` as WSL's interop appends it to PATH (e.g. its `Microsoft\WindowsApps`). */
const PATH_LOCAL_APPDATA_RE = /^(\/.+\/Users\/[^/]+\/AppData\/Local)(?:\/|$)/i;

interface LocalAppDataDirs {
	dirs: string[];
	/** True when `dirs` are every account on the machine rather than ours. */
	guessed: boolean;
}

async function wslLocalAppDataDirs(env: Env, io: WtSettingsIo): Promise<LocalAppDataDirs> {
	const local = env.LOCALAPPDATA;
	if (local !== undefined && local.startsWith("/")) return { dirs: [local], guessed: false };
	const drivePath = local === undefined ? null : /^([A-Za-z]):[\\/](.*)$/.exec(local);
	if (drivePath !== null) {
		const mount = await driveMount(drivePath[1], io);
		return {
			dirs: [path.posix.join(mount, ...drivePath[2].split(/[\\/]+/).filter(Boolean))],
			guessed: false,
		};
	}
	// WSL appends the Windows user's PATH, which names their own profile: the
	// reliable account when the Linux and Windows user names differ.
	const fromPath = new Set<string>();
	for (const entry of (env.PATH ?? "").split(":")) {
		const match = PATH_LOCAL_APPDATA_RE.exec(entry);
		if (match !== null) fromPath.add(match[1]);
	}
	if (fromPath.size > 0) return { dirs: [...fromPath], guessed: false };
	const users = path.posix.join(await driveMount("C", io), "Users");
	let names: string[];
	try {
		names = (await io.readDir(users)).filter(name => NON_ACCOUNT_DIRS[name.toLowerCase()] !== true);
	} catch (error) {
		if (!isEnoent(error)) logger.debug("pi-tui: listing Windows users failed", { error: String(error) });
		return { dirs: [], guessed: false };
	}
	// Built-in profile GUIDs are identical across accounts, so the
	// WT_PROFILE_ID/mtime pick cannot tell users apart: use the account named
	// like ours. The Linux name often differs from the Windows one; then every
	// account is a guess, trusted only when exactly one has WT settings.
	const own = new Set(
		[env.USER, env.USERNAME, env.LOGNAME].filter((n): n is string => n !== undefined).map(n => n.toLowerCase()),
	);
	const mine = names.filter(name => own.has(name.toLowerCase()));
	const guessed = mine.length === 0;
	return {
		dirs: (guessed ? names : mine).map(name => path.posix.join(users, name, "AppData", "Local")),
		guessed,
	};
}

function candidateFiles(local: string, join: (...parts: string[]) => string): string[] {
	return [
		...PACKAGE_DIRS.map(dir => join(local, "Packages", dir, "LocalState", "settings.json")),
		join(local, "Microsoft", "Windows Terminal", "settings.json"),
	];
}

interface ParsedSettings {
	settings: Json;
	mtimeMs: number;
}

interface Candidate {
	file: string;
	/** LocalAppData directory the file belongs to. */
	local: string;
}

async function readSettings(file: string, io: WtSettingsIo): Promise<ParsedSettings | null> {
	try {
		const settings = asObject(Bun.JSON5.parse(await io.readText(file)));
		if (settings === undefined) return null;
		return { settings, mtimeMs: await io.mtimeMs(file) };
	} catch (error) {
		if (!isEnoent(error))
			logger.debug("pi-tui: reading Windows Terminal settings failed", { file, error: String(error) });
		return null;
	}
}

/**
 * Displayed cell width/height of the running Windows Terminal profile, read
 * from WT's settings.json. Null when unknown or the cell is not reshaped.
 */
export async function windowsTerminalCellAspect(
	env: Env,
	platform: NodeJS.Platform,
	io: WtSettingsIo = realIo,
): Promise<number | null> {
	try {
		let candidates: Candidate[];
		let guessed = false;
		if (platform === "win32") {
			const local = env.LOCALAPPDATA;
			if (local === undefined) return null;
			candidates = candidateFiles(local, path.win32.join).map(file => ({ file, local }));
		} else if (isWsl(env, platform)) {
			const found = await wslLocalAppDataDirs(env, io);
			guessed = found.guessed;
			candidates = found.dirs.flatMap(local =>
				candidateFiles(local, path.posix.join).map(file => ({ file, local })),
			);
		} else {
			return null;
		}
		const read = await Promise.all(
			candidates.map(async candidate => ({
				local: candidate.local,
				parsed: await readSettings(candidate.file, io),
			})),
		);
		const parsed: ParsedSettings[] = [];
		const accounts = new Set<string>();
		for (const entry of read) {
			if (entry.parsed === null) continue;
			parsed.push(entry.parsed);
			accounts.add(entry.local);
		}
		if (parsed.length === 0) return null;
		if (guessed && accounts.size > 1) {
			logger.debug("pi-tui: Windows Terminal settings found under several Windows accounts; ignoring them", {
				accounts: [...accounts],
			});
			return null;
		}
		const profileId = env.WT_PROFILE_ID;
		const matching =
			profileId === undefined
				? []
				: parsed.filter(entry => profileList(entry.settings).some(p => sameGuid(asObject(p)?.guid, profileId)));
		const pool = matching.length > 0 ? matching : parsed;
		const chosen = pool.reduce((best, entry) => (entry.mtimeMs > best.mtimeMs ? entry : best));
		return cellAspectFromSettings(chosen.settings, profileId);
	} catch (error) {
		logger.debug("pi-tui: resolving Windows Terminal cell aspect failed", { error: String(error) });
		return null;
	}
}
