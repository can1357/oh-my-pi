/**
 * The system-prompt block describing the OS sandbox.
 */
import { prompt } from "@oh-my-pi/pi-utils";
import sandboxPromptTemplate from "../prompts/system/sandbox.md" with { type: "text" };
import { sandboxEnabled } from "./policy";
import { SandboxRuntime } from "./runtime";

/**
 * The system-prompt block describing the OS sandbox while it is active for `workspace`, else
 * `undefined`. Everything is derived from what containment itself uses (the process-global
 * settings through {@link SandboxRuntime}), never from the session's settings: a session or subagent
 * overlay that differs from the global ones does not change what `bash`/`eval` actually run under.
 * A `sandbox.*` change reaches the prompt through the session's settings-wide head refresh.
 */
export async function buildSandboxPrompt(
	workspace: string,
	options: { requestTool?: boolean } = {},
): Promise<string | undefined> {
	// The config read is pure; a disabled sandbox never creates the runtime (or runs its native probes).
	const settings = await SandboxRuntime.settings();
	if (!settings || !sandboxEnabled(settings)) return undefined;
	const runtime = await SandboxRuntime.for(workspace);
	const status = runtime.status();
	if (status.state !== "active") return undefined;
	const policy = runtime.effectivePolicy();
	// `status` is active, so `applies` neither throws nor warns.
	return prompt
		.render(sandboxPromptTemplate, {
			bash: runtime.applies("bash"),
			eval: runtime.applies("eval"),
			exec: runtime.applies("exec"),
			backend: status.backend,
			writable: policy.readwritePaths,
			denied: policy.deniedPaths,
			networkAllow: status.network === "allow",
			networkDeny: status.network === "deny",
			// Writes cannot be requested in read-only mode: only the user can switch modes.
			readOnly: runtime.resultMeta()?.mode === "read-only",
			// `sandbox_request` is registered: point denials at it instead of prose.
			requestTool: options.requestTool === true,
		})
		.trim();
}
