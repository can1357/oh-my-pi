import { describe, expect, it } from "bun:test";
import {
	applyCodexResidencyHeader,
	getCodexAccountId,
	getCodexResidency,
	JWT_CLAIM_PATH,
	OPENAI_HEADERS,
} from "@oh-my-pi/pi-catalog/wire/codex";

function codexToken(auth: Record<string, unknown>): string {
	const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
	return `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ [JWT_CLAIM_PATH]: auth })}.signature`;
}

describe("getCodexResidency", () => {
	it.each([
		[
			"a region-pinned workspace's data residency",
			{ chatgpt_data_residency: "us", chatgpt_compute_residency: "us" },
			"us",
		],
		[
			"data over compute residency when they disagree",
			{ chatgpt_data_residency: "eu", chatgpt_compute_residency: "us" },
			"eu",
		],
		["compute residency when only that claim is present", { chatgpt_compute_residency: "eu" }, "eu"],
		// The common case: a personal ChatGPT account, not pinned to any region.
		["nothing without residency claims", { chatgpt_account_id: "acct-1" }, undefined],
		// The authoritative data claim is not overridden by a compute residency (#16493).
		[
			"nothing for an unconstrained account",
			{ chatgpt_data_residency: "no_constraint", chatgpt_compute_residency: "us" },
			undefined,
		],
		["nothing for a blank claim", { chatgpt_data_residency: "   " }, undefined],
		["nothing for a non-string claim", { chatgpt_data_residency: 42 }, undefined],
		[
			"compute residency past an empty data claim",
			{ chatgpt_data_residency: "", chatgpt_compute_residency: "us" },
			"us",
		],
	])("reads %s", (_label, claims, expected) => {
		expect(getCodexResidency(codexToken(claims))).toBe(expected);
	});

	it("shares the claim block with the account id and ignores opaque non-JWT proxy keys", () => {
		expect(getCodexAccountId(codexToken({ chatgpt_account_id: "acct-1", chatgpt_data_residency: "us" }))).toBe(
			"acct-1",
		);
		expect(getCodexResidency("opaque-proxy-key")).toBeUndefined();
		expect(getCodexResidency("not.a.jwt")).toBeUndefined();
	});

	it("applies residency without replacing caller-supplied values and never declares no_constraint (#16493)", () => {
		const token = codexToken({ chatgpt_data_residency: "us" });
		const headers = new Headers();
		applyCodexResidencyHeader(headers, token);
		expect(headers.get(OPENAI_HEADERS.RESIDENCY)).toBe("us");

		const configured = { "X-OpenAI-Internal-Codex-Residency": "eu" };
		applyCodexResidencyHeader(configured, token);
		expect(configured).toEqual({ "X-OpenAI-Internal-Codex-Residency": "eu" });

		// Personal Plus tokens carry `no_constraint`; declaring it makes every request 404.
		const unconstrained = new Headers();
		applyCodexResidencyHeader(unconstrained, codexToken({ chatgpt_data_residency: "no_constraint" }));
		expect(unconstrained.has(OPENAI_HEADERS.RESIDENCY)).toBe(false);
	});
});
