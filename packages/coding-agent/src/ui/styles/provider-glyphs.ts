/**
 * Provider glyphs for the terminal model screens: one icon per known provider
 * in the nerd preset (Nerd Font codepoints) and a one-cell Unicode stand-in in
 * the unicode preset. The ascii preset, and providers without an entry, draw
 * nothing: the row's `provider/` text already names them. A Bifrost row takes
 * its upstream's glyph (`openrouter/…` → OpenRouter's), else Bifrost's own.
 *
 * Nerd glyphs tagged `brand` are the provider's (or its parent company's) own
 * logo as Nerd Fonts 3.5 ships it; the rest are the closest symbol, as Nerd
 * Fonts has no logo for them.
 */
import type { SymbolSet } from "@oh-my-pi/pi-tui/theme/contract";

/** A provider's glyph per preset (ascii draws none). */
interface ProviderGlyph {
	readonly nerd: string;
	readonly unicode: string;
}

const ANTHROPIC: ProviderGlyph = { nerd: "\uec82", unicode: "✻" }; // cod-claude (brand: Claude)
const OPENAI: ProviderGlyph = { nerd: "\uec81", unicode: "⌬" }; // cod-openai (brand)
const GOOGLE: ProviderGlyph = { nerd: "\u{f02ad}", unicode: "✦" }; // md-google (brand: Google "G")
const XAI: ProviderGlyph = { nerd: "\u{f0b1f}", unicode: "𝕏" }; // md-alpha_x_box
const KIMI: ProviderGlyph = { nerd: "\u{f0f65}", unicode: "☾" }; // md-moon_waning_crescent
const OPENCODE: ProviderGlyph = { nerd: "\u{f07b7}", unicode: "⊡" }; // md-console_line
const LOCAL: ProviderGlyph = { nerd: "\u{f0322}", unicode: "⌂" }; // md-laptop
const AWS: ProviderGlyph = { nerd: "\u{f0e0f}", unicode: "⌣" }; // md-aws (brand)
const GITLAB: ProviderGlyph = { nerd: "\u{f0ba0}", unicode: "▽" }; // md-gitlab (brand)

/** Glyphs by lowercased provider id. */
const GLYPHS: Readonly<Record<string, ProviderGlyph>> = {
	anthropic: ANTHROPIC,
	openai: OPENAI,
	"openai-codex": OPENAI,
	google: GOOGLE,
	gemini: GOOGLE,
	"google-antigravity": GOOGLE,
	"google-vertex": GOOGLE,
	xai: XAI,
	"xai-grok-build": XAI,
	devin: { nerd: "\u{f0d70}", unicode: "◉" }, // md-face_agent
	bifrost: { nerd: "\u{f0618}", unicode: "⋈" }, // md-bridge
	"factory-droid": { nerd: "\u{f0b46}", unicode: "⊞" }, // md-robot_industrial
	opencode: OPENCODE,
	"opencode-zen": OPENCODE,
	openrouter: { nerd: "\u{f1087}", unicode: "⇄" }, // md-router_network
	zai: { nerd: "\u{f0b21}", unicode: "ℤ" }, // md-alpha_z_box
	deepseek: { nerd: "\u{f18b4}", unicode: "∿" }, // md-dolphin
	kimi: KIMI,
	"kimi-code": KIMI,
	moonshot: KIMI,
	cursor: { nerd: "\uec5c", unicode: "›" }, // cod-cursor (a pointer, not Cursor's cube)
	"github-copilot": { nerd: "\uec1e", unicode: "⊛" }, // cod-copilot (brand)
	kilo: { nerd: "\u{f05a2}", unicode: "ƙ" }, // md-weight_kilogram
	huggingface: { nerd: "\u{f01f5}", unicode: "◡" }, // md-emoticon_happy_outline
	mistral: { nerd: "\u{f059d}", unicode: "≋" }, // md-weather_windy
	local: LOCAL,
	ollama: LOCAL,
	"lm-studio": LOCAL,
	"llama.cpp": LOCAL,
	apple: { nerd: "\u{f0035}", unicode: "⌂" }, // md-apple (brand)
	"amazon-bedrock": AWS,
	"bedrock-mantle": AWS,
	azure: { nerd: "\u{f0805}", unicode: "◮" }, // md-microsoft_azure (brand)
	"gitlab-duo": GITLAB,
	"gitlab-duo-agent": GITLAB,
	"vercel-ai-gateway": { nerd: "\ue8d3", unicode: "▲" }, // dev-vercel (brand)
	"cloudflare-ai-gateway": { nerd: "\ue792", unicode: "☁" }, // dev-cloudflare (brand)
	meta: { nerd: "\u{f06e4}", unicode: "∞" }, // md-infinity (Meta's mark is an infinity loop)
};

/** `provider`'s glyph in the symbol preset of `symbols`; "" for the ascii preset and unknown providers. */
export function providerGlyph(symbols: SymbolSet, provider: string, modelId?: string): string {
	if (symbols.preset === "ascii") return "";
	const id = provider.toLowerCase();
	const upstream = id === "bifrost" && modelId ? bifrostUpstream(modelId) : undefined;
	const glyph = (upstream && GLYPHS[upstream]) || GLYPHS[id];
	return glyph?.[symbols.preset] ?? "";
}

/** The upstream provider of a Bifrost model id: its first segment. */
function bifrostUpstream(modelId: string): string | undefined {
	const slash = modelId.indexOf("/");
	return slash > 0 ? modelId.slice(0, slash).toLowerCase() : undefined;
}
