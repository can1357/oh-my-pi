import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	connectToServer,
	disconnectServer,
	type HostedMCPConnection,
	listResourceTemplates,
} from "@oh-my-pi/pi-coding-agent/mcp/client";
import { disposeLocalMcpHost } from "@oh-my-pi/pi-coding-agent/mcp/host/local";
import { MCPManager } from "@oh-my-pi/pi-coding-agent/mcp/manager";
import type { MCPStdioServerConfig } from "@oh-my-pi/pi-coding-agent/mcp/types";
import { RESOURCE_URIS } from "./fixtures/resources-no-templates-mcp";
import { rejectionOf } from "./helpers/rejection";
import { FakeHost } from "./mcp-host/link-fake-host";

const FIXTURE_PATH = path.join(import.meta.dir, "fixtures", "resources-no-templates-mcp.ts");

const TEMPLATES = "resources/templates/list";

describe("listResourceTemplates -32601 handling", () => {
	let host: FakeHost;
	let connection: HostedMCPConnection | undefined;

	/** A modern server with resources whose templates listing answers with `code`. */
	async function connectAnsweringTemplatesWith(code: number, message: string): Promise<HostedMCPConnection> {
		host = new FakeHost();
		host.answer = (request, tunnel) => {
			if (request.method === "server/discover") {
				queueMicrotask(() =>
					tunnel.push({
						id: request.id,
						result: {
							resultType: "complete",
							supportedVersions: ["2026-07-28"],
							capabilities: { resources: {} },
						},
					}),
				);
			} else if (request.method === "subscriptions/listen") {
				queueMicrotask(() => tunnel.acknowledge(request));
			} else if (request.method === TEMPLATES) {
				queueMicrotask(() => tunnel.push({ id: request.id, error: { code, message } }));
			}
		};
		connection = await connectToServer(
			"docs",
			{ type: "http", url: "https://mcp.example.test/mcp" },
			{ access: host },
		);
		return connection;
	}

	afterEach(async () => {
		if (connection) await disconnectServer(connection);
		connection = undefined;
	});

	it("returns [] when the server answers resources/templates/list with -32601", async () => {
		const docs = await connectAnsweringTemplatesWith(-32601, "Method not found");

		expect(await listResourceTemplates(docs)).toEqual([]);
		// Remembered as "no templates": a second call does not ask again.
		expect(await listResourceTemplates(docs)).toEqual([]);
		expect(host.tunnel.sent.filter(request => request.method === TEMPLATES)).toHaveLength(1);
	});

	it("rethrows non-method-not-found errors", async () => {
		const docs = await connectAnsweringTemplatesWith(-32603, "Internal error");

		expect(String(await rejectionOf(listResourceTemplates(docs)))).toContain("-32603");
		// Not remembered: a transient failure must be retryable.
		expect(String(await rejectionOf(listResourceTemplates(docs)))).toContain("-32603");
		expect(host.tunnel.sent.filter(request => request.method === TEMPLATES)).toHaveLength(2);
	});
});

it.each([undefined, "-32603"])(
	"keeps concrete resources on templates list error %s",
	async errorCode => {
		await using dir = await TempDir.create("@omp-mcp-templates-");
		const manager = new MCPManager(dir.path());
		const docs: MCPStdioServerConfig = {
			type: "stdio",
			command: process.execPath,
			args: [FIXTURE_PATH],
			env: errorCode ? { FIXTURE_TEMPLATES_ERROR_CODE: errorCode } : undefined,
		};
		try {
			await manager.connectServers({ docs }, {}, undefined, 0);
			await manager.ensureServerResources("docs");
			const resources = manager.getServerResources("docs");
			expect(resources?.resources.map(resource => resource.uri).sort()).toEqual([...RESOURCE_URIS].sort());
			expect(resources?.templates).toEqual([]);
		} finally {
			await manager.disconnectAll();
			await disposeLocalMcpHost();
		}
	},
	20_000,
);
