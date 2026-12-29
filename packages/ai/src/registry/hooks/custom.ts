/**
 * Whole-flow hooks: `login "custom" hook=…`, `refresh hook=…` and
 * `sign-out hook=…` for providers whose flow is not expressible in the
 * declarative grammar.
 */
import { loginMistralVibeSignIn } from "../oauth/mistral-vibe";
import type { Lazy, LoginHook, RefreshHook, SignOutHook } from "./types";

export const CUSTOM_LOGIN_HOOKS: Record<string, Lazy<LoginHook>> = {
	"github-copilot": () => import("../oauth/github-copilot").then(module => module.loginGitHubCopilotHook),
	cursor: () => import("../oauth/cursor").then(module => module.loginCursorHook),
	perplexity: () => import("../oauth/perplexity").then(module => module.loginPerplexity),
	snowflake: () => import("../oauth/snowflake").then(module => module.loginSnowflake),
	"mistral-vibe-sign-in": async () => loginMistralVibeSignIn,
	"devin-cli": () => import("../oauth/devin-cli").then(module => module.loginDevinCliHook),
	"devin-windsurf": () => import("../oauth/devin-windsurf").then(module => module.loginDevinWindsurfHook),
	"antigravity-cli": () => import("../oauth/antigravity-cli").then(module => module.loginAntigravityCli),
	"vibe-cli": () => import("../oauth/vibe-cli").then(module => module.loginVibeCli),
	"google-ai-ultra": () => import("../oauth/google-ai-ultra").then(module => module.loginGoogleAiUltra),
	"kiro-login": () => import("../oauth/kiro").then(module => module.loginKiroHook),
};
export const CUSTOM_REFRESH_HOOKS: Record<string, Lazy<RefreshHook>> = {
	"github-copilot": () => import("../oauth/github-copilot").then(module => module.refreshGitHubCopilotHook),
	cursor: () => import("../oauth/cursor").then(module => module.refreshCursorHook),
	snowflake: () => import("../oauth/snowflake").then(module => module.refreshSnowflakeToken),
	"antigravity-cli": () => import("../oauth/antigravity-cli").then(module => module.refreshAntigravityCli),
	"vibe-cli": () => import("../oauth/vibe-cli").then(module => module.refreshVibeCli),
	"google-ai-ultra": () => import("../oauth/google-ai-ultra").then(module => module.refreshGoogleAiUltra),
	"kiro-refresh": () => import("../oauth/kiro").then(module => module.refreshKiroHook),
	"zai-project-token": () => import("../oauth/zai").then(module => module.refreshZaiProjectTokenHook),
};
export const CUSTOM_SIGN_OUT_HOOKS: Record<string, Lazy<SignOutHook>> = {
	"google-ai-ultra": () => import("../oauth/google-ai-ultra").then(module => module.signOutGoogleAiUltra),
};
