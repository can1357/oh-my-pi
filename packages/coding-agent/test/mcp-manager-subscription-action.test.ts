import { expect, it } from "bun:test";
import { resolveSubscriptionPostAction } from "@oh-my-pi/pi-coding-agent/mcp/manager";

it.each([
	[false, 5, 5, "rollback"],
	[false, 10, 2, "rollback"],
	[true, 8, 7, "ignore"],
	[true, 3, 3, "apply"],
] as const)("resolveSubscriptionPostAction(%p, %p, %p) is %p", (enabled, epoch, current, action) => {
	expect(resolveSubscriptionPostAction(enabled, epoch, current)).toBe(action);
});
