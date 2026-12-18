import { describe, expect, it } from "bun:test";

import { buildServerSpec } from "@oh-my-pi/pi-coding-agent/mcp/client";
import type { McpStdioSpec } from "@oh-my-pi/pi-coding-agent/mcp/host/contract";

const PARENT_KEY = "OMP_TEST_BUILD_SERVER_SPEC_PARENT";

describe("buildServerSpec spawnEnv isolation", () => {
	it("stdio server with inheritEnv: false excludes the parent environment", () => {
		const config = {
			type: "stdio" as const,
			command: "lightpanda",
			args: ["mcp"],
			env: { CONFIGURED: "value" },
			inheritEnv: false,
			enabled: true,
		};
		const spec = buildServerSpec(config) as McpStdioSpec;
		expect(spec.spawnEnv).toEqual({ CONFIGURED: "value" });
	});

	it("stdio server with inheritEnv: true inherits parent env and overlays configured env", () => {
		const previous = process.env[PARENT_KEY];
		process.env[PARENT_KEY] = "from-parent";
		try {
			const config = {
				type: "stdio" as const,
				command: "lightpanda",
				args: ["mcp"],
				env: { CONFIGURED: "value" },
				inheritEnv: true,
				enabled: true,
			};
			const spec = buildServerSpec(config) as McpStdioSpec;
			expect(spec.spawnEnv[PARENT_KEY]).toBe("from-parent");
			expect(spec.spawnEnv.CONFIGURED).toBe("value");
		} finally {
			if (previous === undefined) delete process.env[PARENT_KEY];
			else process.env[PARENT_KEY] = previous;
		}
	});

	it("stdio server without inheritEnv defaults to inheriting parent env", () => {
		const previous = process.env[PARENT_KEY];
		process.env[PARENT_KEY] = "from-parent";
		try {
			const config = {
				type: "stdio" as const,
				command: "lightpanda",
				args: ["mcp"],
				enabled: true,
			};
			const spec = buildServerSpec(config) as McpStdioSpec;
			expect(spec.spawnEnv[PARENT_KEY]).toBe("from-parent");
		} finally {
			if (previous === undefined) delete process.env[PARENT_KEY];
			else process.env[PARENT_KEY] = previous;
		}
	});

	it("http server has no spawnEnv", () => {
		const config = {
			type: "http" as const,
			url: "http://localhost:1234",
			inheritEnv: false,
			enabled: true,
		};
		const spec = buildServerSpec(config);
		expect("spawnEnv" in spec).toBe(false);
	});
});
