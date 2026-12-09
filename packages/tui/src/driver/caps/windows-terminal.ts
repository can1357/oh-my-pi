/**
 * Windows Terminal's displayed text-cell shape, from its settings and fonts.
 *
 * WT answers `CSI 16 t` / `CSI 14 t` with SIXEL's fixed virtual 10x20 cell and
 * its renderer stretches every 10x20 SIXEL cell into the font's real cell, so
 * images laid out in 10x20 cells display squashed whenever the real cell is
 * not 1:2. No VT query reports the real cell. It is rebuilt here the way WT's
 * Atlas renderer builds it: the profile's font (settings.json, its defaults
 * and JSON fragments), that font's metrics from the installed font file, the
 * `cellWidth` / `cellHeight` overrides, and on native Windows the DPI of the
 * window WT rounds the cell to device pixels at.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { isEnoent, logger } from "@oh-my-pi/pi-utils";
import type { Env } from "../mux/detect";
import { isWsl } from "./env";
import { type CellFontMetrics, type FontIo, findCellFontMetrics } from "./font-metrics";
import { consoleOwnerDpi, systemDpiViaInterop } from "./windows-dpi";

/** WT's default font face and size in points (`DEFAULT_FONT_FACE` / `DEFAULT_FONT_SIZE`). */
const DEFAULT_FONT_FACE = "Cascadia Mono";
const DEFAULT_FONT_SIZE_PT = 12;
/** The face WT falls back to when none of the configured ones is installed. */
const FALLBACK_FONT_FACE = "Consolas";
/** Estimated advance width of a monospace font in em, when its file is not found. */
const ADVANCE_EM = 0.6;
/** Estimated line height of a font in em, when its file is not found. */
const LINE_HEIGHT_EM = 1.2;
/** The DPI WT's sizes are relative to (DIP). */
const BASE_DPI = 96;
/** `RUNTIME_GENERATED_PROFILE_NAMESPACE_GUID`, in network byte order. */
const PROFILE_NAMESPACE = Uint8Array.from([
	0xf6, 0x5d, 0xdb, 0x7e, 0x70, 0x6b, 0x44, 0x99, 0x8a, 0x50, 0x40, 0x31, 0x3c, 0xaf, 0x51, 0x0a,
]);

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

/** WT's `Utils::CreateV5Uuid`: SHA-1 over the namespace and the UTF-16LE name. */
function v5Uuid(namespace: Uint8Array, name: string): Uint8Array {
	const hasher = new Bun.CryptoHasher("sha1");
	hasher.update(namespace);
	hasher.update(Buffer.from(name, "utf16le"));
	const bytes = hasher.digest().subarray(0, 16);
	bytes[6] = (bytes[6]! & 0x0f) | 0x50;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	return bytes;
}

function formatGuid(bytes: Uint8Array): string {
	const hex = Buffer.from(bytes).toString("hex");
	return `{${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}}`;
}

/** A fragment file's profiles, tagged with the fragment source (its folder name). */
export interface Fragment {
	readonly source: string;
	readonly settings: unknown;
}

/**
 * The GUID WT gives a fragment profile: its own `guid`, else one generated from
 * the fragment source and profile name (`Profile::_GenerateGuidForProfile`).
 */
function fragmentProfileGuid(profile: Json, source: string): string | undefined {
	if (typeof profile.guid === "string") return profile.guid;
	if (typeof profile.name !== "string") return undefined;
	return formatGuid(v5Uuid(v5Uuid(PROFILE_NAMESPACE, source), profile.name));
}

/**
 * The fragment layers under a profile, most important first. WT parents a
 * profile with `profiles.defaults` first, then fragments that `updates` it,
 * then the fragment that defines it (`SettingsLoader::FinalizeLayering`), so a
 * fragment's font only shows through keys the user's defaults leave unset.
 */
function fragmentLayers(fragments: readonly Fragment[], profileId: string, existing: ReadonlySet<string>): Json[] {
	// WT merges fragments in load order and attaches an `updates` entry only to a
	// profile that exists by then (`SettingsLoader::_parseFragment`): one from
	// settings.json, a generator, or an earlier fragment. The running profile
	// exists, so unless a fragment defines it, it came before every fragment.
	const target = profileId.toLowerCase();
	const definedByFragment = fragments.some(fragment =>
		profileList(asObject(fragment.settings) ?? {}).some(entry => {
			const profile = asObject(entry);
			return (
				profile !== undefined &&
				profile.updates === undefined &&
				fragmentProfileGuid(profile, fragment.source)?.toLowerCase() === target
			);
		}),
	);
	const known = new Set(existing);
	if (!definedByFragment) known.add(target);
	const updates: Json[] = [];
	const defines: Json[] = [];
	for (const fragment of fragments) {
		for (const entry of profileList(asObject(fragment.settings) ?? {})) {
			const profile = asObject(entry);
			if (profile === undefined) continue;
			if (typeof profile.updates === "string") {
				const updated = profile.updates.toLowerCase();
				if (updated === target && known.has(updated)) updates.push(profile);
				continue;
			}
			const guid = fragmentProfileGuid(profile, fragment.source)?.toLowerCase();
			if (guid === undefined) continue;
			known.add(guid);
			if (guid === target) defines.push(profile);
		}
	}
	// Each update becomes the profile's most important fragment parent, so the last loaded wins.
	return [...updates.reverse(), ...defines];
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

/**
 * Mirrors WT's `CSSLengthPercentage` (`FromString` + `Resolve`): a length in
 * device pixels, or undefined when unset or invalid.
 */
function resolveLength(value: unknown, fontPx: number, advancePx: number, dpi: number): number | undefined {
	let px: number;
	if (typeof value === "number") {
		px = value * fontPx;
	} else if (typeof value === "string") {
		// `wcstof` skips leading whitespace only; any trailing text makes the suffix invalid.
		const match = LENGTH_RE.exec(value.trimStart());
		if (match === null) return undefined;
		const n = Number.parseFloat(match[1]);
		switch (match[2]) {
			case "":
				px = n * fontPx;
				break;
			case "%":
				px = (n / 100) * fontPx;
				break;
			case "px":
				px = (n / BASE_DPI) * dpi;
				break;
			case "pt":
				px = (n / 72) * dpi;
				break;
			case "ch":
				px = n * advancePx;
				break;
			default:
				return undefined;
		}
	} else {
		return undefined;
	}
	return Number.isFinite(px) && px > 0 ? px : undefined;
}

/**
 * WT renders with Consolas when no configured face is installed
 * (`AtlasEngine::_resolveFontMetrics`), except Cascadia Mono / Code, which WT
 * ships with itself and so always finds even where Windows lacks them: faces
 * listed after one of those are never used.
 */
function withFallbackFace(faces: readonly string[]): readonly string[] {
	const bundled = faces.findIndex(face => BUNDLED_FACE_RE.test(face));
	return bundled >= 0 ? faces.slice(0, bundled + 1) : [...faces, FALLBACK_FONT_FACE];
}

/** WT's `font.weight` names (`TerminalSettingsSerializationHelpers.h`). */
const FONT_WEIGHTS: Record<string, number> = {
	thin: 100,
	"extra-light": 200,
	light: 300,
	"semi-light": 350,
	normal: 400,
	medium: 500,
	"semi-bold": 600,
	bold: 700,
	"extra-bold": 800,
	black: 900,
	"extra-black": 950,
};

/** A `font.weight` value: one of WT's names or a number in 1..999. */
function parseFontWeight(value: unknown): number {
	if (typeof value === "number") return Number.isInteger(value) && value >= 1 && value <= 999 ? value : 400;
	return typeof value === "string" ? (FONT_WEIGHTS[value] ?? 400) : 400;
}

/**
 * Metrics of the Cascadia Mono / Code WT ships in its package and renders with
 * when Windows has no copy (`Feature_NearbyFontLoading`): unitsPerEm 2048,
 * typo metrics 1900/-480/0 with USE_TYPO_METRICS, every advance 1200. Same in
 * the WT 1.25 and Preview 1.26 packages, every weight and italics.
 */
const BUNDLED_CASCADIA: CellFontMetrics = { lineHeight: 2380 / 2048, zeroAdvance: 1200 / 2048 };
const BUNDLED_FACE_RE = /^cascadia (?:mono|code)$/i;

/** The font settings WT renders a profile's cells with. */
export interface FontConfig {
	/** `font.face` split at commas: WT uses the first installed family. */
	readonly faces: readonly string[];
	readonly sizePt: number;
	/** `font.weight` as an OpenType weight class (400 when unset or invalid). */
	readonly weight: number;
	readonly cellWidth: unknown;
	readonly cellHeight: unknown;
}

/**
 * The font config of `profileId` (or the default profile), layered as WT does:
 * the profile, `profiles.defaults`, then the fragments that update or define it.
 */
export function fontConfigFromSettings(
	settings: unknown,
	profileId: string | undefined,
	fragments: readonly Fragment[] = [],
): FontConfig {
	const root = asObject(settings) ?? {};
	const defaults = Array.isArray(root.profiles) ? undefined : asObject(asObject(root.profiles)?.defaults);
	const profile = findProfile(root, profileId);
	const id = profileId ?? (typeof profile?.guid === "string" ? profile.guid : undefined);
	// WT skips fragments from sources the user disabled (`disabledProfileSources`).
	const disabled = Array.isArray(root.disabledProfileSources) ? root.disabledProfileSources : [];
	const enabled = fragments.filter(fragment => !disabled.includes(fragment.source));
	const existing = new Set(
		profileList(root).flatMap(entry => {
			const guid = asObject(entry)?.guid;
			return typeof guid === "string" ? [guid.toLowerCase()] : [];
		}),
	);
	const layers = [profile, defaults, ...(id === undefined ? [] : fragmentLayers(enabled, id, existing))];
	const face = fontProperty(layers, "face", "fontFace");
	const faces = (typeof face === "string" ? face : "")
		.split(",")
		.map(f => f.trim())
		.filter(Boolean);
	const weight = fontProperty(layers, "weight", "fontWeight");
	const size = fontProperty(layers, "size", "fontSize");
	const sizePt =
		typeof size === "number" && Number.isFinite(size) && size > 0
			? Math.min(100, Math.max(1, size))
			: DEFAULT_FONT_SIZE_PT;
	return {
		faces: withFallbackFace(faces.length > 0 ? faces : [DEFAULT_FONT_FACE]),
		sizePt,
		weight: parseFontWeight(weight),
		cellWidth: fontProperty(layers, "cellWidth"),
		cellHeight: fontProperty(layers, "cellHeight"),
	};
}

/**
 * Displayed cell width/height the way WT's Atlas renderer sizes it
 * (`AtlasEngine::_resolveFontMetrics`). With `dpi` both sides round to device
 * pixels as WT's do; without it the unrounded ratio is the best estimate.
 * Null when neither the font's metrics nor a cell override is known.
 */
export function cellAspectFromFont(
	config: FontConfig,
	metrics: CellFontMetrics | null,
	dpi: number | null,
): number | null {
	const fontPx = (config.sizePt * (dpi ?? BASE_DPI)) / 72;
	const advancePx = (metrics?.zeroAdvance ?? ADVANCE_EM) * fontPx;
	const lineHeightPx = (metrics?.lineHeight ?? LINE_HEIGHT_EM) * fontPx;
	const width = resolveLength(config.cellWidth, fontPx, advancePx, dpi ?? BASE_DPI);
	const height = resolveLength(config.cellHeight, fontPx, advancePx, dpi ?? BASE_DPI);
	if (metrics === null && width === undefined && height === undefined) return null;
	if (dpi === null) return (width ?? advancePx) / (height ?? lineHeightPx);
	return Math.max(1, Math.round(width ?? advancePx)) / Math.max(1, Math.round(height ?? lineHeightPx));
}

/** Filesystem and window access used to locate settings and fonts; injectable for tests. */
export interface WtSettingsIo extends FontIo {
	/** Reads a UTF-8 file; rejects with ENOENT when missing. */
	readText(file: string): Promise<string>;
	/** Modification time in ms. */
	mtimeMs(file: string): Promise<number>;
	/**
	 * DPI WT renders this console at: the hosting window's on native Windows
	 * (`windowsDir` unused), the system DPI through `<windowsDir>\System32\reg.exe`
	 * under WSL. Null when unknown.
	 */
	windowDpi(native: boolean, windowsDir: string): Promise<number | null>;
}

const realIo: WtSettingsIo = {
	readText: file => Bun.file(file).text(),
	readDir: dir => fs.readdir(dir),
	readBytes: async (file, offset, length) =>
		new Uint8Array(
			await Bun.file(file)
				.slice(offset, offset + length)
				.arrayBuffer(),
		),
	mtimeMs: async file => (await fs.stat(file)).mtimeMs,
	windowDpi: async (native, windowsDir) =>
		native ? consoleOwnerDpi() : systemDpiViaInterop(path.posix.join(windowsDir, "System32", "reg.exe")),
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

/** Reads every fragment under the `Fragments` roots: `<root>/<source>/*.json`, as WT loads them. */
async function readFragments(
	roots: readonly string[],
	io: WtSettingsIo,
	join: (...parts: string[]) => string,
): Promise<Fragment[]> {
	const listDir = async (dir: string): Promise<string[]> => {
		try {
			return await io.readDir(dir);
		} catch (error) {
			// A missing folder, or a plain file where WT expects a source folder.
			const code = (error as { code?: unknown } | null)?.code;
			if (!isEnoent(error) && code !== "ENOTDIR")
				logger.debug("pi-tui: listing Windows Terminal fragments failed", { dir, error: String(error) });
			return [];
		}
	};
	const fragments: Fragment[] = [];
	for (const root of roots) {
		for (const source of await listDir(root)) {
			const dir = join(root, source);
			for (const name of await listDir(dir)) {
				if (!name.toLowerCase().endsWith(".json")) continue;
				try {
					fragments.push({ source, settings: Bun.JSON5.parse(await io.readText(join(dir, name))) });
				} catch (error) {
					logger.debug("pi-tui: reading a Windows Terminal fragment failed", { dir, name, error: String(error) });
				}
			}
		}
	}
	return fragments;
}

/** Font lookups per io (per process in production): settings re-reads after resizes reuse them. */
const fontMetricsCache = new WeakMap<FontIo, Map<string, Promise<CellFontMetrics | null>>>();

function cachedFontMetrics(
	faces: readonly string[],
	weight: number,
	dirs: readonly string[],
	io: FontIo,
	join: (...parts: string[]) => string,
): Promise<CellFontMetrics | null> {
	let cache = fontMetricsCache.get(io);
	if (cache === undefined) {
		cache = new Map();
		fontMetricsCache.set(io, cache);
	}
	const key = `${faces.join(",")}\0${weight}\0${dirs.join("\0")}`;
	let lookup = cache.get(key);
	if (lookup === undefined) {
		lookup = findCellFontMetrics(faces, weight, dirs, io, join);
		cache.set(key, lookup);
	}
	return lookup;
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
 * Displayed cell width/height of the running Windows Terminal profile, from
 * WT's settings, fragments and the profile's installed font. Null when no
 * settings are found, or neither the font nor a cell override is known.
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
		const parsed: (ParsedSettings & { local: string })[] = [];
		const accounts = new Set<string>();
		for (const entry of read) {
			if (entry.parsed === null) continue;
			parsed.push({ ...entry.parsed, local: entry.local });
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
		const native = platform === "win32";
		const join = native ? path.win32.join : path.posix.join;
		const drive = native ? "" : await driveMount("C", io);
		const windowsDir = native ? (env.WINDIR ?? env.SystemRoot ?? "C:\\Windows") : join(drive, "Windows");
		const programData = native
			? (env.ProgramData ?? env.PROGRAMDATA ?? "C:\\ProgramData")
			: join(drive, "ProgramData");
		const fragments = await readFragments(
			[
				join(chosen.local, "Microsoft", "Windows Terminal", "Fragments"),
				join(programData, "Microsoft", "Windows Terminal", "Fragments"),
			],
			io,
			join,
		);
		const config = fontConfigFromSettings(chosen.settings, profileId, fragments);
		const installed = await cachedFontMetrics(
			config.faces,
			config.weight,
			[join(windowsDir, "Fonts"), join(chosen.local, "Microsoft", "Windows", "Fonts")],
			io,
			join,
		);
		// A face list ending in Cascadia (see `withFallbackFace`) renders with WT's own copy when Windows has none.
		const metrics = installed ?? (BUNDLED_FACE_RE.test(config.faces.at(-1) ?? "") ? BUNDLED_CASCADIA : null);
		return cellAspectFromFont(config, metrics, await io.windowDpi(native, windowsDir));
	} catch (error) {
		logger.debug("pi-tui: resolving Windows Terminal cell aspect failed", { error: String(error) });
		return null;
	}
}
