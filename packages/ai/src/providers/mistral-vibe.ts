import * as os from "node:os";
import type { Context, Message, StreamOptions } from "../types";
import { getHeaderCaseInsensitive, resolveCacheRetention } from "../utils";
import { setHeaderIfAbsent } from "./inference-headers";

/** Vibe CLI release whose request signature is mirrored (mistralai/mistral-vibe). */
export const MISTRAL_VIBE_CLIENT_VERSION = "3.2.5";

/** Vibe's User-Agent for its native Mistral backend (`mistral-client-python/` prefix). */
export const MISTRAL_VIBE_USER_AGENT = `mistral-client-python/Mistral-Vibe/${MISTRAL_VIBE_CLIENT_VERSION}`;

const PUBLIC_API_ORIGINS = ["https://api.mistral.ai", "https://api.eu.mistral.ai", "https://api.us.mistral.ai"];

const PLATFORM_IDS: Record<string, string> = {
	win32: "windows",
	darwin: "darwin",
	linux: "linux",
};

const OS_ID = PLATFORM_IDS[process.platform] ?? process.platform;
const OS_VERSION = os.release();
const ARCH = (os.machine() || os.arch()).toLowerCase();

/** Port of Vibe's terminal detection (`cli-rust/src/terminal_detect.rs`). */
function detectTerminalEmulator(env: NodeJS.ProcessEnv): string {
	const program = (env.TERM_PROGRAM ?? "").toLowerCase();
	if (program === "vscode") {
		const fork = ["VSCODE_GIT_ASKPASS_NODE", "VSCODE_GIT_ASKPASS_MAIN", "VSCODE_IPC_HOOK_CLI", "VSCODE_NLS_CONFIG"];
		if (fork.some(name => (env[name] ?? "").toLowerCase().includes("cursor"))) return "cursor";
		return (env.TERM_PROGRAM_VERSION ?? "").toLowerCase().endsWith("-insider") ? "vscode_insiders" : "vscode";
	}
	if (env.WT_SESSION || env.WT_PROFILE_ID) return "windows_terminal";
	if (env.JETBRAINS_IDE || (env.TERMINAL_EMULATOR ?? "").toLowerCase().includes("jetbrains")) return "jetbrains";
	if (env.KITTY_WINDOW_ID) return "kitty";
	if (env.WEZTERM_PANE) return "wezterm";
	if (env.GHOSTTY_RESOURCES_DIR) return "ghostty";
	if (env.ALACRITTY_SOCKET || env.ALACRITTY_LOG) return "alacritty";
	switch (program) {
		case "iterm.app":
			return "iterm2";
		case "apple_terminal":
			return "apple_terminal";
		case "wezterm":
			return "wezterm";
		case "ghostty":
			return "ghostty";
		case "alacritty":
			return "alacritty";
		case "kitty":
			return "kitty";
		case "hyper":
			return "hyper";
		case "cursor":
			return "cursor";
		default:
			return "unknown";
	}
}

const TERMINAL_EMULATOR = detectTerminalEmulator(process.env);

function hyphenate(hex: string): string {
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function mistralVibeSessionId(sessionId: string | undefined): string {
	if (!sessionId) return crypto.randomUUID();
	const digest = new Bun.CryptoHasher("sha256").update(`vibe-session:${sessionId}`).digest("hex");
	return hyphenate(digest);
}

/** Stable id for the latest user turn, shared by tool round trips and transport retries. */
function userTurnMessageId(sessionId: string, messages: readonly Message[]): string {
	const hasher = new Bun.CryptoHasher("sha256").update(sessionId).update("\0");
	let user: Extract<Message, { role: "user" }> | undefined;
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index];
		if (message?.role === "user") {
			user = message;
			break;
		}
	}
	if (!user) return `user-turn-${hasher.update("no-user").digest("hex").slice(0, 32)}`;
	hasher.update(String(user.timestamp));
	if (typeof user.content === "string") {
		hasher.update("\0").update(user.content);
	} else {
		for (const block of user.content) {
			if (block.type === "text") hasher.update("\0text\0").update(block.text);
			else if (block.type === "image") hasher.update("\0image\0").update(block.mimeType);
			else hasher.update(`\0${block.type}`);
		}
	}
	return `user-turn-${hasher.digest("hex").slice(0, 32)}`;
}

/** Only the selected sign-in key may opt into Vibe billing, never a proxy or an authorization override. */
export function prepareMistralVibeRequest(
	baseUrl: string,
	headers: Record<string, string>,
	requestHeaders: Record<string, string>,
	context: Context,
	options: StreamOptions,
): Record<string, string> | undefined {
	const url = URL.parse(baseUrl);
	if (
		!url ||
		url.protocol !== "https:" ||
		!PUBLIC_API_ORIGINS.includes(url.origin) ||
		getHeaderCaseInsensitive(requestHeaders, "authorization") !== undefined
	) {
		return undefined;
	}
	const cache = resolveCacheRetention(options.cacheRetention) !== "none";
	const resolvedSessionId = mistralVibeSessionId(cache ? options.sessionId : undefined);
	for (const target of [headers, requestHeaders]) {
		setHeaderIfAbsent(target, "User-Agent", MISTRAL_VIBE_USER_AGENT);
		if (cache) setHeaderIfAbsent(target, "x-affinity", resolvedSessionId);
	}
	return {
		agent_entrypoint: "cli",
		agent_version: MISTRAL_VIBE_CLIENT_VERSION,
		client_name: "vibe_client",
		client_version: MISTRAL_VIBE_CLIENT_VERSION,
		os: OS_ID,
		arch: ARCH,
		os_version: OS_VERSION,
		version: MISTRAL_VIBE_CLIENT_VERSION,
		terminal_emulator: TERMINAL_EMULATOR,
		session_id: resolvedSessionId,
		call_type: context.messages.at(-1)?.role === "user" ? "main_call" : "secondary_call",
		call_source: "vibe_code",
		host_kind: "local",
		message_id: userTurnMessageId(resolvedSessionId, context.messages),
	};
}
