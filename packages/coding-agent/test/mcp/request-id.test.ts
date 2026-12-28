import { expect, it } from "bun:test";
import { RequestIdAllocator } from "../../src/mcp/request-id";

it("issues unique snowflake strings for servers opting into string ids", () => {
	const allocator = new RequestIdAllocator();
	const ids = [allocator.next("string"), allocator.next("string"), allocator.next("string")];
	expect(ids.every(id => typeof id === "string")).toBe(true);
	expect(new Set(ids).size).toBe(3);
});

it("counts numeric ids per instance, reading the format per call and never reusing an id", () => {
	const first = new RequestIdAllocator();
	first.next("number");
	first.next("number");
	const second = new RequestIdAllocator();
	expect(typeof second.next("string")).toBe("string");
	expect(second.next(undefined)).toBe(1);
	second.next("string");
	expect(second.next("number")).toBe(2);
});
