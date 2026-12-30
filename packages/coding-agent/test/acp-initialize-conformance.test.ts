import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { AcpAgent } from "@oh-my-pi/pi-coding-agent/modes/acp/acp-agent";
import { ACP_TERMINAL_AUTH_FLAG, prepareAcpTerminalAuthArgs } from "@oh-my-pi/pi-coding-agent/modes/acp/terminal-auth";
import type { AgentSideConnection } from "@oh-my-pi/pi-utils/acp";
import pkg from "../package.json";
import { expectAcpStructure } from "./helpers/acp-schema";

const arkInitializeResponse = type({
	protocolVersion: "number",
	"_meta?": type({ "[string]": "unknown" }).or("null"),
	"agentCapabilities?": type({ "[string]": "unknown" }),
	"agentInfo?": type({ "[string]": "unknown" }).or("null"),
	"authMethods?": type({ "[string]": "unknown" }).array(),
});

function createAgent(): AcpAgent {
	const connection = { signal: new AbortController().signal } as AgentSideConnection;
	return new AcpAgent(connection, async () => {
		throw new Error("Initialize must not create a session");
	});
}

describe("ACP initialize conformance", () => {
	it("advertises agent auth, capabilities, package version and top-level steering metadata", async () => {
		const response = await createAgent().initialize({ protocolVersion: 1, clientCapabilities: {} });
		expectAcpStructure(arkInitializeResponse, response);
		expect(response.authMethods).toEqual([
			expect.objectContaining({ id: "agent", name: expect.any(String), description: expect.any(String) }),
		]);
		// AuthMethodAgent omits the type discriminator on the wire.
		expect(response.authMethods?.[0]).not.toHaveProperty("type");
		expect(response.agentInfo).toEqual(expect.objectContaining({ title: "omp", version: pkg.version }));
		expect(response.agentCapabilities).toEqual(
			expect.objectContaining({
				loadSession: true,
				mcpCapabilities: expect.objectContaining({ http: true, sse: true }),
				promptCapabilities: expect.objectContaining({ embeddedContext: true, image: true }),
				sessionCapabilities: expect.objectContaining({
					list: expect.any(Object),
					fork: expect.any(Object),
					resume: expect.any(Object),
					close: expect.any(Object),
					delete: expect.any(Object),
					title: {},
				}),
			}),
		);
		expect(response._meta).toEqual({ steering: { supported: true } });
	});

	it("appends terminal setup only for an opted-in client", async () => {
		const response = await createAgent().initialize({
			protocolVersion: 1,
			clientCapabilities: { auth: { terminal: true } },
		});
		expectAcpStructure(arkInitializeResponse, response);
		expect(response.authMethods).toEqual([
			expect.objectContaining({ id: "agent" }),
			expect.objectContaining({ type: "terminal", id: "terminal", args: [ACP_TERMINAL_AUTH_FLAG] }),
		]);
	});

	it.each([[["--mode", "acp"]], [["--mode=acp"]]])("strips ACP mode from terminal setup (%j)", mode => {
		expect(prepareAcpTerminalAuthArgs([...mode, "--no-extensions", ACP_TERMINAL_AUTH_FLAG])).toEqual({
			args: ["--no-extensions"],
			terminalAuth: true,
		});
	});
});
