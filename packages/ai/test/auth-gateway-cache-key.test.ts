import { describe, expect, it } from "bun:test";
import { resolvePromptCacheKey } from "@oh-my-pi/pi-ai/auth-gateway/http";

const claudeCodeUserId = JSON.stringify({ device_id: "device", account_uuid: "account", session_id: "cc-session" });

describe("resolvePromptCacheKey", () => {
	it.each([
		[
			"prefers body.prompt_cache_key over everything else",
			{ prompt_cache_key: "from-body", metadata: { session_id: "from-metadata" } },
			{ "x-prompt-cache-key": "from-header" },
			"from-body",
		],
		[
			"prefers metadata.prompt_cache_key over session/conversation ids",
			{ metadata: { prompt_cache_key: "meta-pck", session_id: "sid", conversation_id: "cid" } },
			undefined,
			"meta-pck",
		],
		["falls back to metadata.session_id", { metadata: { session_id: "from-metadata" } }, undefined, "from-metadata"],
		["falls back to metadata.conversation_id", { metadata: { conversation_id: "conv-1" } }, undefined, "conv-1"],
		[
			"reads the session inside Claude Code's metadata.user_id",
			{ metadata: { user_id: claudeCodeUserId } },
			undefined,
			"cc-session",
		],
		[
			"does not key on an opaque metadata.user_id shared by a user's conversations",
			{ metadata: { user_id: "user-123" } },
			{},
			undefined,
		],
		["falls back to x-prompt-cache-key", {}, { "x-prompt-cache-key": "hdr-pck" }, "hdr-pck"],
		["falls back to the Claude Code session header", {}, { "x-claude-code-session-id": "cc-sid" }, "cc-sid"],
		["falls back to the OpenCode session header", {}, { "x-session-affinity": "oc-sid" }, "oc-sid"],
		["falls back to the codex session-id header", {}, { "session-id": "codex-sid" }, "codex-sid"],
		["falls back to the codex thread-id header", {}, { "thread-id": "codex-tid" }, "codex-tid"],
		["falls back to the legacy session_id header", {}, { session_id: "legacy-sid" }, "legacy-sid"],
		["falls back to the legacy conversation_id header", {}, { conversation_id: "legacy-cid" }, "legacy-cid"],
		[
			"keys on codex-rs session-id over the per-thread id sent alongside it",
			{},
			{ "thread-id": "subagent-thread", "session-id": "root-session" },
			"root-session",
		],
		["falls back to x-session-id", {}, { "x-session-id": "x-sid" }, "x-sid"],
		["falls back to x-conversation-id", {}, { "x-conversation-id": "x-cid" }, "x-cid"],
		["ignores empty string body fields", { prompt_cache_key: "" }, { "x-prompt-cache-key": "fallback" }, "fallback"],
		[
			"ignores non-string body fields",
			{ prompt_cache_key: 123, metadata: { session_id: { nested: "wrong-type" } } },
			{ "x-session-id": "hdr-sid" },
			"hdr-sid",
		],
		["returns undefined for an empty body and headers", {}, {}, undefined],
		["returns undefined without headers", {}, undefined, undefined],
		["returns undefined for a null body", null, undefined, undefined],
		["returns undefined for a non-object body", "not-an-object", undefined, undefined],
	])("%s", (_name, body, headers, expected) => {
		expect(resolvePromptCacheKey(body, headers && new Headers(headers))).toBe(expected);
	});
});
