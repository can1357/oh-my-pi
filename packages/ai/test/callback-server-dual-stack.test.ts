import { afterEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import type { OAuthCallbackFlowOptions } from "@oh-my-pi/pi-ai/registry/oauth/callback-server";
import {
	canBindIpv6Loopback,
	freeLoopbackPort,
	mockIpv4OnlyInterfaces,
	occupyPort,
	startCallbackFlow,
} from "./helpers/uai2";

/** The redirect URI a flow advertises, plus its progress messages. */
async function advertise(options: OAuthCallbackFlowOptions) {
	const progress: string[] = [];
	const flow = await startCallbackFlow(options, { onProgress: msg => progress.push(msg) });
	await flow.stop();
	return { redirectUri: flow.redirectUri, fellBack: progress.some(msg => msg.includes("unavailable")) };
}

/** Make `Bun.serve` throw for `::1` binds while binding everything else for real. */
function failIpv6Bind(error: (port: number | undefined) => Error): void {
	const realServe = Bun.serve.bind(Bun) as typeof Bun.serve;
	vi.spyOn(Bun, "serve").mockImplementation(((options: { hostname?: string; port?: number }) => {
		if (options.hostname === "::1") throw error(options.port);
		return realServe(options as Parameters<typeof Bun.serve>[0]);
	}) as typeof Bun.serve);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("OAuthCallbackFlow loopback address families", () => {
	it.skipIf(!canBindIpv6Loopback())("falls back when the IPv6 loopback address itself is taken", async () => {
		const squatter = occupyPort("::1");
		try {
			// `::1` cannot be shared, so this port cannot serve both families.
			const { redirectUri, fellBack } = await advertise({ preferredPort: squatter.port });
			expect(redirectUri).toMatch(/^http:\/\/localhost:\d+\/callback$/);
			expect(redirectUri).not.toContain(`:${squatter.port}/`);
			expect(fellBack).toBe(true);
		} finally {
			squatter.release();
		}
	});

	it.each([
		{
			label: "the host cannot bind ::1",
			setup: () =>
				failIpv6Bind(() =>
					Object.assign(new Error("address family not supported by protocol"), { code: "EAFNOSUPPORT" }),
				),
			pinRedirect: false,
		},
		{
			// IPv6 disabled at the kernel (#8814); Bun reports the companion failure with the
			// generic "Is port X in use?" message of a real collision (oven-sh/bun#7187).
			// A pinned redirect URI (Codex) would turn a misclassification into a bogus error.
			label: "IPv6 is disabled and the companion bind reports a misleading in-use error",
			setup: () => {
				mockIpv4OnlyInterfaces();
				failIpv6Bind(port =>
					Object.assign(new Error(`Failed to start server. Is port ${port} in use?`), { code: "EADDRINUSE" }),
				);
			},
			pinRedirect: true,
		},
		{
			// Android blocks getifaddrs for apps, so networkInterfaces() throws (#16127).
			label: "interface enumeration is denied",
			setup: () => {
				vi.spyOn(os, "networkInterfaces").mockImplementation(() => {
					throw Object.assign(new Error("A system error occurred: getifaddrs returned an error"), {
						code: "ERR_SYSTEM_ERROR",
					});
				});
			},
			pinRedirect: false,
		},
	])("keeps the preferred IPv4 port when $label", async ({ setup, pinRedirect }) => {
		setup();
		const port = freeLoopbackPort();
		const pinned = `http://localhost:${port}/callback`;
		const { redirectUri, fellBack } = await advertise({
			preferredPort: port,
			...(pinRedirect ? { redirectUri: pinned } : {}),
		});
		expect(redirectUri).toBe(pinned);
		expect(fellBack).toBe(false);
	});
});
