import { afterEach, describe, expect, it, vi } from "bun:test";
import { parseHTML } from "@oh-my-pi/pi-utils/dom";
import {
	canBindIpv6Loopback,
	mockIpv4OnlyInterfaces,
	type StartedCallbackFlow,
	startCallbackFlow,
} from "./helpers/uai2";

const ipv6Loopback = canBindIpv6Loopback();

/** Run `body` against a live flow, always tearing it down. */
async function withFlow(body: (flow: StartedCallbackFlow) => Promise<void>) {
	const flow = await startCallbackFlow();
	try {
		await body(flow);
	} finally {
		await flow.stop();
	}
}

const callbackUrl = (redirectUri: string, params: Record<string, string>) =>
	`${redirectUri}?${new URLSearchParams(params)}`;

async function pageState(response: Response): Promise<unknown> {
	const { document } = parseHTML(await response.text());
	expect(document.getElementById("injected")).toBeNull();
	return JSON.parse(document.getElementById("server-state")?.textContent ?? "");
}

/** Record every hostname the flow hands to `Bun.serve` while still binding for real. */
function recordBoundHostnames(): (string | undefined)[] {
	const serve = Bun.serve;
	const hostnames: (string | undefined)[] = [];
	vi.spyOn(Bun, "serve").mockImplementation(options => {
		hostnames.push(options.hostname);
		return serve(options);
	});
	return hostnames;
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("OAuthCallbackFlow callback security", () => {
	it.each([
		["markup", "</ScRiPt><script id=injected>globalThis.callbackInjected=1</script><b>denied & retry</b>"],
		["replacement patterns", "$& $' $" + "` $$"],
	])("preserves %s in provider errors as inert page data without a valid state", (_, errorText) =>
		withFlow(async ({ redirectUri }) => {
			const response = await fetch(
				callbackUrl(redirectUri, { error: "access_denied", error_description: errorText }),
			);
			expect(response.status).toBe(500);
			expect(await pageState(response)).toEqual({ ok: false, error: `Authorization failed: ${errorText}` });
		}),
	);

	it("preserves callback codes containing markup and replacement patterns", () =>
		withFlow(async ({ redirectUri, state, login }) => {
			const code = "</script><script id=injected>globalThis.callbackInjected=1</script> $& $'";
			const response = await fetch(callbackUrl(redirectUri, { code, state }));
			expect(response.status).toBe(200);
			expect((await login).access).toBe(`access-${code}`);
			expect(await pageState(response)).toEqual({ ok: true, code, state });
		}));

	it("keeps waiting after invalid callback requests and accepts the legitimate callback", () =>
		withFlow(async ({ redirectUri, state, login }) => {
			for (const invalid of [
				callbackUrl(redirectUri, { error: "access_denied", error_description: "Denied" }),
				redirectUri,
				callbackUrl(redirectUri, { code: "attacker-code", state: "wrong-state" }),
			]) {
				expect((await fetch(invalid)).status).toBe(500);
			}
			expect((await fetch(callbackUrl(redirectUri, { code: "legitimate-code", state }))).status).toBe(200);
			expect((await login).access).toBe("access-legitimate-code");
		}));

	it("surfaces provider denials that carry the expected state instead of waiting for the timeout", () =>
		withFlow(async ({ redirectUri, state, login }) => {
			const response = await fetch(
				callbackUrl(redirectUri, { error: "access_denied", error_description: "User denied", state }),
			);
			// Declining consent is a choice: the page reads as canceled, not failed.
			expect(response.status).toBe(200);
			expect(await pageState(response)).toMatchObject({ ok: false, canceled: true });
			await expect(login).rejects.toThrow("Authorization failed: User denied");
		}));

	it("returns 404 on /launch and advertises no launchUrl for strict-issuer flows", async () => {
		const flow = await startCallbackFlow({
			preferredPort: 0,
			expectedIssuer: "https://uts.kiloapps.io",
		});
		try {
			expect(flow.info.launchUrl).toBeUndefined();
			const launch = await fetch(`${new URL(flow.redirectUri).origin}/launch`);
			expect(launch.status).toBe(404);
			expect(await launch.text()).not.toContain("state=");
		} finally {
			await flow.stop();
		}
	});

	it("strict-issuer flows ignore wrong, missing, and duplicate callback fields until the correct callback", async () => {
		const flow = await startCallbackFlow({ preferredPort: 0, expectedIssuer: "https://uts.kiloapps.io" });
		try {
			const { redirectUri, state, login } = flow;
			for (const invalid of [
				callbackUrl(redirectUri, { iss: "https://evil.example", state, code: "attacker-code" }),
				callbackUrl(redirectUri, { state, code: "attacker-code" }),
				callbackUrl(redirectUri, { iss: "https://uts.kiloapps.io", state: "wrong-state", code: "attacker-code" }),
				`${redirectUri}?iss=https://uts.kiloapps.io&state=${state}&code=one&code=two`,
				`${redirectUri}?iss=https://uts.kiloapps.io&state=${state}&code=one&error=access_denied`,
			]) {
				expect((await fetch(invalid)).status).toBe(400);
			}
			const legit = await fetch(
				callbackUrl(redirectUri, { iss: "https://uts.kiloapps.io", state, code: "legitimate-code" }),
			);
			expect(legit.status).toBe(200);
			expect((await login).access).toBe("access-legitimate-code");
		} finally {
			await flow.stop();
		}
	});

	it("binds localhost callbacks to the loopback literals only, IPv4 first", async () => {
		const hostnames = recordBoundHostnames();
		await withFlow(async () => {
			expect(hostnames[0]).toBe("127.0.0.1");
			expect(hostnames.every(hostname => hostname === "127.0.0.1" || hostname === "::1")).toBe(true);
			// The ::1 companion keeps a wildcard-bound dev server from answering
			// `localhost` traffic the browser resolved to ::1 (#8081).
			if (ipv6Loopback) expect(hostnames).toContain("::1");
		});
	});

	it("serves IPv4 alone without attempting ::1 when the host has no IPv6 loopback", async () => {
		mockIpv4OnlyInterfaces();
		const hostnames = recordBoundHostnames();
		// No ::1 attempt: a misleading bind error can never be misread as a port collision.
		await withFlow(async () => expect(hostnames).toEqual(["127.0.0.1"]));
	});
});
