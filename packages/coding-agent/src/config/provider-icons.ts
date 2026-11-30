/**
 * Provider marks set in models.yml (`providers.<id>.icon`) for Tern's pickers:
 * an icon name the terminal draws (`cpu`, `provider:openai`), or a picture,
 * normalized to a square PNG and sent as a blob.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { signal } from "@oh-my-pi/pi-tui";
import { registerBlob } from "@oh-my-pi/pi-tui/native/blobs";
import { expandTilde, isEnoent, logger } from "@oh-my-pi/pi-utils";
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
	"nvidia",
	"amazon-bedrock",
	"azure",
	"apple-intelligence",
	"github-copilot",
	"gitlab-duo",
	"cursor",
	"devin",
	"kilo",
	"opencode",
	"opencode-zen",
	"openrouter",
	"vercel-ai-gateway",
	"cloudflare-ai-gateway",
	"huggingface",
	"groq",
	"cerebras",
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
	"scaleway",
	"ovhai",
	"gmi-cloud",
	"aimlapi",
	"aiand",
	"zenmux",
	"umans",
	"wafer-serverless",
	"litellm",
	"ollama",
	"lm-studio",
	"llama-cpp",
	"vllm",
	"exa",
	"tavily",
	"kagi",
	"parallel",
];

/** Tern's logo icon for `provider`, when it ships one (`llama.cpp` → `provider-llama-cpp`). */
export function ternLogo(provider: string): string | undefined {
	const id = provider.replace(/[^a-z0-9-]+/gi, "-").toLowerCase();
	return TERN_LOGOS.includes(id) ? `provider-${id}` : undefined;
}

/** The parts of a picker mark a configured icon supplies. */
export interface ProviderIconMark {
	icon?: string;
	blob?: string;
}

/** What the user picks for a provider. */
export type ProviderIconChoice = { kind: "default" } | { kind: "icon"; name: string } | { kind: "image"; path: string };

/** Configured values by provider id; picture paths absolute. */
let configured: ReadonlyMap<string, string> = new Map();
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

/** Publish models.yml's icons; relative picture paths resolve against `baseDir` (the file's directory). */
export function setConfiguredProviderIcons(
	providers: Readonly<Record<string, { icon?: string }>>,
	baseDir: string,
): void {
	const next = new Map<string, string>();
	for (const [provider, config] of Object.entries(providers)) {
		const value = config.icon?.trim();
		if (value) next.set(provider, isImagePath(value) ? resolveUserPath(value, baseDir) : value);
	}
	const current = configured;
	if (current.size === next.size && [...next].every(([provider, value]) => current.get(provider) === value)) return;
	configured = next;
	bump();
}

/** The configured value of `provider` (reactive): an icon name or an absolute picture path. */
export function configuredProviderIconValue(provider: string): string | undefined {
	revision();
	return configured.get(provider);
}

/** Whether `provider`'s configured picture could not be read (the default mark shows instead); reactive. */
export function providerIconPictureFailed(provider: string): boolean {
	revision();
	const value = configured.get(provider);
	return value !== undefined && failed.has(value);
}

/**
 * The configured mark of `provider` (reactive): its icon name, or its picture's
 * blob once loaded. `undefined` for none, or while the picture loads or when it
 * is unreadable (the default mark shows then).
 */
export function configuredProviderIcon(provider: string): ProviderIconMark | undefined {
	revision();
	const value = configured.get(provider);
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
 * Persist `choice` as `providers.<provider>.icon` in the models.yml at
 * `configPath`, keeping its comments and layout, and show it at once. A
 * picture is normalized and saved under `provider-icons/` beside the file,
 * which the value then names. `default` removes the key, and the provider's
 * entry when nothing else is left in it.
 *
 * @throws when the picture cannot be read or decoded, or the file is not valid YAML.
 */
export async function saveProviderIcon(
	configPath: string,
	provider: string,
	choice: ProviderIconChoice,
): Promise<void> {
	const baseDir = path.dirname(configPath);
	let value: string | undefined;
	let picture: { file: string; png: Uint8Array } | undefined;
	if (choice.kind === "icon") {
		value = choice.name;
	} else if (choice.kind === "image") {
		const png = await providerIconPng(await fs.readFile(choice.path));
		value = `${IMPORTED_ICONS_DIR}/${provider.replace(/[^\w.-]+/g, "_")}.png`;
		picture = { file: resolveUserPath(value, baseDir), png };
	}
	// The picture first: models.yml never names a file that failed to write.
	if (picture) await Bun.write(picture.file, picture.png);
	await writeProviderIconValue(configPath, provider, value);
	if (picture) {
		pictures.set(picture.file, registerBlob(picture.png, "image/png"));
		failed.delete(picture.file);
	}
	const next = new Map(configured);
	if (value === undefined) next.delete(provider);
	else next.set(provider, picture?.file ?? value);
	configured = next;
	bump();
}

/** Set (or with `undefined` remove) `providers.<provider>.icon` in the YAML file at `configPath`. */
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
		// A bare `providers:` or `<provider>:` holds null, which `setIn` cannot descend into.
		const isNull = (node: unknown): boolean => node === null || (isScalar(node) && node.value === null);
		if (doc.has("providers") && isNull(doc.get("providers", true))) doc.set("providers", doc.createNode({}));
		if (doc.hasIn(["providers", provider]) && isNull(doc.getIn(["providers", provider], true)))
			doc.setIn(["providers", provider], doc.createNode({}));
		doc.setIn(["providers", provider, "icon"], value);
	} else {
		if (!doc.hasIn(["providers", provider, "icon"])) return;
		doc.deleteIn(["providers", provider, "icon"]);
		const entry = doc.getIn(["providers", provider]);
		if (isMap(entry) && entry.items.length === 0) doc.deleteIn(["providers", provider]);
		const providers = doc.get("providers");
		if (isMap(providers) && providers.items.length === 0) doc.delete("providers");
	}
	await fs.mkdir(path.dirname(configPath), { recursive: true });
	await writeFileAtomically(configPath, doc.toString());
}
