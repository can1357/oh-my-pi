import { describe, expect, it } from "bun:test";
import { OAuthError } from "@oh-my-pi/pi-ai/error";
import type { OAuthController } from "@oh-my-pi/pi-ai/registry/oauth/types";
import { ProbeCallbackFlow } from "./helpers/uai2";

class FixedStateFlow extends ProbeCallbackFlow {
	override generateState(): string {
		return "flow-state";
	}
}

/** Flow whose manual prompt answers `attempts` in order; `prompts()` counts the requests. */
function manualFlow(attempts: string[], ctrl: OAuthController = {}) {
	let prompts = 0;
	const flow = new FixedStateFlow(
		{
			onAuth: () => {},
			onManualCodeInput: async () => {
				const value = attempts[prompts++];
				if (value === undefined) throw new Error("unexpected extra manual input request");
				return value;
			},
			signal: AbortSignal.timeout(1_000),
			...ctrl,
		},
		0,
	);
	return { flow, prompts: () => prompts };
}

describe("OAuthCallbackFlow manual input retries", () => {
	it.each([
		["a missing code", "http://localhost/callback?state=missing-code"],
		["a mismatched state", "http://localhost/callback?code=first-code&state=wrong-state"],
		[
			"a denial carrying another flow's state",
			"http://127.0.0.1:5/oauth2callback?error=access_denied&state=other-flow",
		],
	])("retries manual input after %s", async (_, invalid) => {
		const { flow, prompts } = manualFlow([invalid, "http://localhost/callback?code=good-code&state=flow-state"]);
		expect((await flow.login()).access).toBe("access-good-code");
		expect(prompts()).toBe(2);
	});

	it("does not reopen the prompt after manual input rejects", async () => {
		const promptError = new Error("manual input dismissed");
		let prompts = 0;
		const flow = new FixedStateFlow(
			{
				onAuth: () => {},
				onManualCodeInput: async () => {
					prompts += 1;
					throw promptError;
				},
			},
			{ preferredPort: 0, redirectUri: "test-oauth://callback", manualInputOnly: true },
		);

		expect(await flow.login().catch((caught: unknown) => caught)).toBe(promptError);
		expect(prompts).toBe(1);
	});

	it("cancels when the only manual receiver is dismissed", async () => {
		let prompts = 0;
		const flow = new FixedStateFlow(
			{
				onManualCodeInput: async () => {
					prompts++;
					return undefined;
				},
			},
			{ preferredPort: 0, redirectUri: "test-oauth://callback", manualInputOnly: true },
		);
		await expect(flow.login()).rejects.toMatchObject({ name: "LoginCancelledError" });
		expect(prompts).toBe(1);
	});

	it("ends the login when the pasted redirect reports a denied consent for this flow", async () => {
		const { flow } = manualFlow(["http://127.0.0.1:5/oauth2callback?error=access_denied&state=flow-state"]);
		const error = await flow.login().catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(OAuthError);
		expect((error as OAuthError).code).toBe("access_denied");
	});
});
