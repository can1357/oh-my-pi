import { expect, test } from "bun:test";
import { markRealm } from "./realm-mark";
import { sendOneLine } from "./use-addon";

markRealm();

test("sends one line over a local connection", async () => {
	expect(await sendOneLine()).toBe("a line");
});
