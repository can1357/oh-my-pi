/**
 * Provider marks set in models.yml (`providerIcons.<id>`) for Tern's pickers:
 * an icon name the terminal draws (`cpu`, `provider:openai`), or a picture,
 * normalized to a square PNG and sent as a blob.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { providerLogo } from "@oh-my-pi/pi-catalog/compat/auth";
import { nativeTernVersion } from "@oh-my-pi/pi-tui";
import { signal } from "@oh-my-pi/pi-tui/reactive";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { compareVersions, expandTilde, isEnoent, logger } from "@oh-my-pi/pi-utils";
import { isMap, isScalar, parseDocument } from "yaml";
import { writeFileAtomically } from "../utils/atomic-file";
import { icoLargestImage } from "../utils/ico";
import { squareImagePng } from "../utils/image-resize";

/** Edge (px) of the square picture a configured image becomes. */
export const PROVIDER_ICON_SIDE = 64;

/** Directory, beside models.yml, that imported pictures are saved to. */
const IMPORTED_ICONS_DIR = "provider-icons";

/** File extensions an icon value names a picture by. */
const IMAGE_EXTENSIONS: Readonly<Record<string, true>> = {
	".png": true,
	".jpg": true,
	".jpeg": true,
	".gif": true,
	".webp": true,
	".bmp": true,
	".ico": true,
	".tif": true,
	".tiff": true,
	".avif": true,
	".heic": true,
};

/**
 * Brand logos Tern ships, by the id its `provider-<id>` icon takes (read from
 * its icon set; there is no query for it). A provider id outside this list has
 * no logo there and shows its initials.
 */
export const TERN_LOGOS: readonly string[] = [
	"openai",
	"openai-codex",
	"anthropic",
	"google",
	"gemini",
	"google-vertex",
	"google-antigravity",
	"xai",
	"meta",
	"mistral",
	"deepseek",
	"moonshot",
	"kimi-code",
	"zai",
	"zhipu-coding-plan",
	"minimax",
	"minimax-code",
	"qwen-portal",
	"alibaba-coding-plan",
	"qianfan",
	"stepfun",
	"xiaomi",
	"yandex",
	"gigachat",
	"sakana",
	"sarvam",
	"cohere",
	"perplexity",
	"poolside",
	"inception",
	"liquid",
	"nace",
	"typesafe",
	"nvidia",
	"amazon-bedrock",
	"azure",
	"snowflake",
	"apple-intelligence",
	"github-copilot",
	"gitlab-duo",
	"cursor",
	"devin",
	"kiro",
	"cline-pass",
	"commandcode",
	"charm-hyper",
	"kilo",
	"opencode",
	"opencode-zen",
	"openkodo",
	"stencil",
	"openrouter",
	"vercel-ai-gateway",
	"cloudflare-ai-gateway",
	"huggingface",
	"groq",
	"cerebras",
	"sambanova",
	"fireworks",
	"together",
	"deepinfra",
	"baseten",
	"friendli",
	"novita",
	"nanogpt",
	"siliconflow",
	"synthetic",
	"venice",
	"coreweave",
	"modal",
	"modular",
	"verda",
	"arkanecloud",
	"helmcode",
	"coralbricks",
	"chutes",
	"singularityapi-dev",
	"abliteration",
	"refuseless",
	"yolo-auto",
	"scaleway",
	"ovhai",
	"gmi-cloud",
	"aimlapi",
	"aiand",
	"zenmux",
	"umans",
	"wafer-serverless",
	"litellm",
	"bifrost",
	"otari",
	"ollama",
	"lm-studio",
	"llama-cpp",
	"vllm",
	"exa",
	"tavily",
	"kagi",
	"parallel",
];

/**
 * The first Tern release that ships a logo, by the id its `provider-<id>` icon
 * takes, for logos added after Tern began reporting its version in the TSP
 * `hello` reply. An older Tern draws initials for the icon, so offering the
 * logo there would also hide the provider's Set icon action while no logo
 * draws. Logos not listed here are in every Tern that has the rest.
 */
const TERN_LOGO_SINCE: Readonly<Record<string, string>> = {
	openkodo: "1.0.5",
};

/** Whether the Tern build in front of the program ships the logo `id`. */
function ternShipsLogo(id: string): boolean {
	const since = TERN_LOGO_SINCE[id];
	if (since === undefined) return true;
	const version = nativeTernVersion();
	return version !== undefined && compareVersions(version, since) >= 0;
}

/** The `TERN_LOGOS` the running Tern build draws. */
export function availableTernLogos(): readonly string[] {
	return TERN_LOGOS.filter(ternShipsLogo);
}

/**
 * The id of the logo `provider` shows, as Tern spells it: the provider its auth
 * rules borrow a logo from, else itself (`kimi-code-global` → `kimi-code`,
 * `llama.cpp` → `llama-cpp`).
 */
function logoId(provider: string): string {
	return (providerLogo(provider) ?? provider).replace(/[^a-z0-9-]+/gi, "-").toLowerCase();
}

/** The icon naming `provider`'s logo (`provider:<id>`); Tern draws initials for one it lacks. */
export function logoIcon(provider: string): string {
	return `provider:${logoId(provider)}`;
}

/** Tern's logo icon for `provider`, when this Tern build ships one (`llama.cpp` → `provider:llama-cpp`). */
export function ternLogo(provider: string): string | undefined {
	const id = logoId(provider);
	return TERN_LOGOS.includes(id) && ternShipsLogo(id) ? `provider:${id}` : undefined;
}

/** The parts of a picker mark a configured icon supplies. */
export interface ProviderIconMark {
	icon?: string;
	blob?: string;
}

/** What the user picks for a provider. */
export type ProviderIconChoice = { kind: "default" } | { kind: "icon"; name: string } | { kind: "image"; path: string };

const NONE: ReadonlyMap<string, string> = new Map();
/** Configured values by models.yml (absolute path), then provider id; picture paths absolute. */
const configuredByFile = new Map<string, ReadonlyMap<string, string>>();
/**
 * The models.yml whose icons the marks show: the interactive session's. Other
 * registries in the process (an SDK caller's, a test's) publish under their own
 * file and leave the shown icons alone.
 */
let shownFile: string | undefined;
/** The icons the marks show now. */
const configured = (): ReadonlyMap<string, string> =>
	(shownFile === undefined ? undefined : configuredByFile.get(shownFile)) ?? NONE;
/** Pictures by absolute path: a blob id, `null` while loading or once unreadable. */
const pictures = new Map<string, string | null>();
/** Pictures that could not be read, by absolute path. */
const failed = new Set<string>();
/** Bumped whenever a mark {@link configuredProviderIcon} returns may have changed (config or a picture load). */
const revision = signal(0);
const bump = (): void => revision.update(value => value + 1);

/**
 * Changes whenever any provider's configured mark may have (reactive): a
 * cache of rows holding marks keys on it.
 */
export function providerIconsRevision(): number {
	return revision();
}

/** Whether `value` names a picture file (by its extension). */
export function isImagePath(value: string): boolean {
	return IMAGE_EXTENSIONS[path.extname(value).toLowerCase()] === true;
}

/** `value` as an absolute path: `~` expands to the home directory, a relative path resolves against `base`. */
export function resolveUserPath(value: string, base: string): string {
	return path.resolve(base, expandTilde(value));
}

/** Show the icons of the models.yml at `configPath` (the interactive session's registry file). */
export function showProviderIconsFrom(configPath: string): void {
	const file = path.resolve(configPath);
	if (shownFile === file) return;
	shownFile = file;
	bump();
}

/** Publish the icons of the models.yml at `configPath`; relative picture paths resolve against its directory. */
export function setConfiguredProviderIcons(configPath: string, icons: Readonly<Record<string, string>>): void {
	const file = path.resolve(configPath);
	const next = new Map<string, string>();
	for (const [provider, icon] of Object.entries(icons)) {
		const value = icon.trim();
		if (value) next.set(provider, isImagePath(value) ? resolveUserPath(value, path.dirname(file)) : value);
	}
	const current = configuredByFile.get(file) ?? NONE;
	if (current.size === next.size && [...next].every(([provider, value]) => current.get(provider) === value)) return;
	if (next.size === 0) configuredByFile.delete(file);
	else configuredByFile.set(file, next);
	if (file === shownFile) bump();
}

/** The configured value of `provider` (reactive): an icon name or an absolute picture path. */
export function configuredProviderIconValue(provider: string): string | undefined {
	revision();
	return configured().get(provider);
}

/** Whether `provider`'s configured picture could not be read (the default mark shows instead); reactive. */
export function providerIconPictureFailed(provider: string): boolean {
	revision();
	const value = configured().get(provider);
	return value !== undefined && failed.has(value);
}

/**
 * The configured mark of `provider` (reactive): its icon name, or its picture's
 * blob once loaded. `undefined` for none, or while the picture loads or when it
 * is unreadable (the default mark shows then).
 */
export function configuredProviderIcon(provider: string): ProviderIconMark | undefined {
	revision();
	const value = configured().get(provider);
	if (value === undefined) return undefined;
	if (!isImagePath(value)) return { icon: value };
	const blob = pictures.get(value);
	if (blob === undefined) void loadPicture(value);
	return blob ? { blob } : undefined;
}

async function loadPicture(file: string): Promise<void> {
	pictures.set(file, null);
	try {
		pictures.set(file, registerBlob(await providerIconPng(await fs.readFile(file)), "image/png"));
		failed.delete(file);
	} catch (error) {
		failed.add(file);
		logger.warn("Provider icon picture unreadable", { file, error: String(error) });
	}
	bump();
}

/** Picture `bytes` (anything `Bun.Image` decodes, or an `.ico`) as the square PNG a picker mark draws. */
export async function providerIconPng(bytes: Uint8Array): Promise<Uint8Array> {
	return squareImagePng(icoLargestImage(bytes) ?? bytes, PROVIDER_ICON_SIDE);
}

/**
 * Persist `choice` as `providerIcons.<provider>` in the models.yml at
 * `configPath`, keeping its comments and layout, and show it at once. A
 * picture is normalized and saved under `provider-icons/` beside the file as
 * `<provider>-<content hash>.png`, which the value then names: a new picture
 * is a new value, so other running sessions pick it up on their next reload.
 * `default` removes the key, and `providerIcons` once empty.
 *
 * @throws when the picture cannot be read or decoded, or the file is not valid YAML.
 */
export async function saveProviderIcon(
	configPath: string,
	provider: string,
	choice: ProviderIconChoice,
): Promise<void> {
	const file = path.resolve(configPath);
	let value: string | undefined;
	let picture: { file: string; png: Uint8Array } | undefined;
	if (choice.kind === "icon") {
		value = choice.name;
	} else if (choice.kind === "image") {
		const png = await providerIconPng(await fs.readFile(choice.path));
		// The hash keeps two ids that sanitize alike (`a/b`, `a_b`) from sharing a file unless the pictures match.
		const hash = new Bun.CryptoHasher("sha256").update(png).digest("hex").slice(0, 8);
		value = `${IMPORTED_ICONS_DIR}/${provider.replace(/[^\w.-]+/g, "_")}-${hash}.png`;
		picture = { file: resolveUserPath(value, path.dirname(file)), png };
	}
	// The picture first: models.yml never names a file that failed to write.
	if (picture) await Bun.write(picture.file, picture.png);
	await writeProviderIconValue(file, provider, value);
	if (picture) {
		pictures.set(picture.file, registerBlob(picture.png, "image/png"));
		failed.delete(picture.file);
	}
	const next = new Map(configuredByFile.get(file) ?? NONE);
	if (value === undefined) next.delete(provider);
	else next.set(provider, picture?.file ?? value);
	configuredByFile.set(file, next);
	if (file === shownFile) bump();
}

/** Set (or with `undefined` remove) `providerIcons.<provider>` in the YAML file at `configPath`. */
export async function writeProviderIconValue(
	configPath: string,
	provider: string,
	value: string | undefined,
): Promise<void> {
	let source = "";
	try {
		source = await Bun.file(configPath).text();
	} catch (error) {
		if (!isEnoent(error)) throw error;
	}
	const doc = parseDocument(source);
	const [parseError] = doc.errors;
	if (parseError) throw new Error(`${configPath}: ${parseError.message}`);
	if (value !== undefined) {
		// A bare `providerIcons:` holds null, which `setIn` cannot descend into.
		const icons = doc.get("providerIcons", true);
		if (doc.has("providerIcons") && (icons === null || (isScalar(icons) && icons.value === null)))
			doc.set("providerIcons", doc.createNode({}));
		doc.setIn(["providerIcons", provider], value);
	} else {
		if (!doc.hasIn(["providerIcons", provider])) return;
		doc.deleteIn(["providerIcons", provider]);
		const icons = doc.get("providerIcons");
		if (isMap(icons) && icons.items.length === 0) doc.delete("providerIcons");
	}
	await fs.mkdir(path.dirname(configPath), { recursive: true });
	await writeFileAtomically(configPath, doc.toString());
}
