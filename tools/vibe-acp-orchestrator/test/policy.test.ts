import { describe, expect, it } from "bun:test";
import type { SessionConfigOption } from "@oh-my-pi/pi-utils/acp";
import { assertCompatible, clientCapabilities, decidePermission, normalizeModelKey, selectModel } from "../src/policy";
import { briefLine, redact } from "../src/redact";
import { VIBE_PERMISSION_OPTIONS } from "./fixtures/fake-agent";

function modelOption(currentValue: string, values: Array<[string, string]>): SessionConfigOption[] {
	return [
		{ id: "mode", name: "Mode", type: "select", currentValue: "accept-edits", options: [] },
		{
			id: "model",
			name: "Model",
			type: "select",
			currentValue,
			options: values.map(([value, name]) => ({ value, name })),
		},
	];
}

const OFFERED: Array<[string, string]> = [
	["mistral-medium-latest", "Mistral Medium"],
	["deepseek-v4-1-flash-1017", "DeepSeek V4.1 Flash"],
];

describe("capabilities", () => {
	it("advertises scoped fs but no terminal", () => {
		expect(clientCapabilities()).toEqual({ fs: { readTextFile: true, writeTextFile: true }, terminal: false });
	});

	it("rejects an agent on another protocol version", () => {
		expect(() => assertCompatible({ protocolVersion: 2 })).toThrow("protocol 2");
		expect(() => assertCompatible({ protocolVersion: 1 })).not.toThrow();
	});
});

describe("selectModel", () => {
	it("normalizes display names and dated aliases to one key", () => {
		expect(normalizeModelKey("DeepSeek V4.1 Flash")).toBe("deepseekv41flash");
		expect(selectModel(modelOption("mistral-medium-latest", OFFERED), "DeepSeek V4.1 Flash")).toEqual({
			status: "set",
			value: "deepseek-v4-1-flash-1017",
			previous: "mistral-medium-latest",
		});
		expect(selectModel(modelOption("mistral-medium-latest", OFFERED), "deepseek-v4-1-flash")).toMatchObject({
			status: "set",
			value: "deepseek-v4-1-flash-1017",
		});
	});

	it("skips the set when the model is already active", () => {
		expect(selectModel(modelOption("deepseek-v4-1-flash-1017", OFFERED), "DeepSeek V4.1 Flash")).toEqual({
			status: "active",
			value: "deepseek-v4-1-flash-1017",
		});
	});

	it("reports unsupported, unavailable and ambiguous instead of guessing", () => {
		expect(selectModel([], "DeepSeek V4.1 Flash")).toEqual({ status: "unsupported" });
		expect(selectModel(modelOption("mistral-medium-latest", [OFFERED[0]]), "DeepSeek V4.1 Flash")).toEqual({
			status: "unavailable",
			offered: ["mistral-medium-latest"],
		});
		expect(
			selectModel(
				modelOption("x", [
					["deepseek-v4-1-flash-1017", "a"],
					["deepseek-v4-1-flash-lite", "b"],
				]),
				"deepseek v4.1 flash",
			),
		).toEqual({ status: "ambiguous", candidates: ["deepseek-v4-1-flash-1017", "deepseek-v4-1-flash-lite"] });
	});
});

describe("decidePermission", () => {
	const root = "/work/root";
	const decide = (kind: Parameters<typeof decidePermission>[1]["kind"], locations: string[], allowWrite = false) =>
		decidePermission(VIBE_PERMISSION_OPTIONS, { kind, locations, root, allowWrite });

	it("rejects execute, fetch and unknown kinds once", () => {
		for (const kind of ["execute", "fetch", "switch_mode", "other", undefined] as const) {
			expect(decide(kind, []).outcome).toEqual({ outcome: "selected", optionId: "reject_once" });
		}
	});

	it("allows read-only kinds inside the workspace, once and never permanently", () => {
		expect(decide("read", ["/work/root/a.txt", "b/c.txt"])).toMatchObject({
			decision: "allow_once",
			outcome: { outcome: "selected", optionId: "allow_once" },
		});
		expect(decide("search", ["/work/other"]).decision).toBe("reject_once");
		expect(decide("read", ["../escape.txt"]).decision).toBe("reject_once");
	});

	it("gates edits on --allow-write and a named in-workspace path", () => {
		expect(decide("edit", ["/work/root/a.txt"]).reason).toContain("--allow-write");
		expect(decide("edit", [], true).decision).toBe("reject_once");
		expect(decide("delete", ["/etc/passwd"], true).decision).toBe("reject_once");
		expect(decide("edit", ["/work/root/a.txt"], true).decision).toBe("allow_once");
	});

	it("cancels when no one-time rejection exists and never falls back to allow_always", () => {
		const onlyAlways = VIBE_PERMISSION_OPTIONS.filter(option => option.kind === "allow_always");
		expect(decidePermission(onlyAlways, { kind: "read", locations: [], root, allowWrite: false })).toMatchObject({
			decision: "cancelled",
			outcome: { outcome: "cancelled" },
		});
		expect(decidePermission(onlyAlways, { kind: "execute", locations: [], root, allowWrite: true }).decision).toBe(
			"cancelled",
		);
	});
});

describe("redact", () => {
	it("scrubs credential shapes but keeps git hashes and ids", () => {
		const key = ["Ab3dEf7hIj1lMn5pQr9tUv2xYz4bCd6f"].join("");
		const text = redact(
			`Authorization: Bearer abcdefghijk.lmn key=${key} MISTRAL_API_KEY=${key} sk-abcdefghijklmnop`,
		);
		expect(text).not.toContain(key);
		expect(text).not.toContain("abcdefghijk.lmn");
		expect(text).not.toContain("sk-abcdefghijklmnop");
		const sha = "0123456789abcdef0123456789abcdef01234567";
		expect(redact(`commit ${sha} session 3f1c2a9e-0b7d-4c1e-9a55-2b8d6c4e1f00`)).toContain(sha);
	});

	it("collapses to one bounded line", () => {
		expect(briefLine("a\n\nb\tc", 240)).toBe("a b c");
		expect(briefLine("x".repeat(500), 10)).toHaveLength(10);
	});
});
