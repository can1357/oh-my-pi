import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";

async function resolvedEnv(config: Omit<MCPStdioServerConfig, "type" | "command">) {
	const resolved = await new MCPManager(process.cwd()).prepareConfig({ type: "stdio", command: "server", ...config });
	if (resolved.type === "http" || resolved.type === "sse") throw new Error("expected a stdio config");
	return resolved.env;
}

describe("stdio env value resolution policy", () => {
	it("keeps literal-policy env values byte-for-byte and never executes commands", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mcp-env-policy-"));
		const sentinel = path.join(tempDir, "pwned");
		try {
			const env = { NAME_OF_AMBIENT: "HOME", EMPTY: "", BANG: `!touch ${sentinel}` };
			// Agent Plugins §§4.1/9.2: values are opaque package data — no ambient
			// env lookup, no empty-value dropping, no `!command` resolution.
			expect(await resolvedEnv({ envPolicy: "literal", env: { ...env } })).toEqual(env);
			// prepareConfig awaits any (buggy) resolution, so a shell `touch` would have completed by now.
			expect(fs.existsSync(sentinel)).toBe(false);
		} finally {
			fs.rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("keeps legacy env-name expansion for servers without the literal policy", async () => {
		// Non-plugin servers keep the existing contract: a value naming an ambient variable expands, and empty values
		// are dropped.
		const env = await resolvedEnv({ env: { LOOKUP: "HOME", EMPTY: "" } });
		expect(env?.LOOKUP).toBe(process.env.HOME ?? "HOME");
		expect(env?.EMPTY).toBeUndefined();
	});
});
