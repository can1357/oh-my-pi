import { expect, it } from "bun:test";
import { toJsonRpcError } from "@oh-my-pi/pi-coding-agent/mcp/types";

it.each([
	["Error carrying a numeric code", Object.assign(new Error("not found"), { code: -32601 }), -32601, "not found"],
	["ordinary Error", new Error("boom"), -32603, "boom"],
	["Error with system code", Object.assign(new Error("bad"), { code: "ENOENT" }), -32603, "bad"],
	["plain protocol error", { code: -32601, message: "Method not found" }, -32601, "Method not found"],
	["missing message", { code: 42 }, -32603, "Internal error"],
	["missing code", { message: "hi" }, -32603, "Internal error"],
	["primitive", "string error", -32603, "Internal error"],
	["null", null, -32603, "Internal error"],
] as const)("serializes %s", (_name, error, code, message) => {
	expect(toJsonRpcError(error)).toEqual({ code, message });
});
