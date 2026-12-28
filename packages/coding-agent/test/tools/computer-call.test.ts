import { expect, it } from "bun:test";
import { isReadOnlyComputerCall, renderComputerCall } from "@oh-my-pi/pi-coding-agent/tools/computer/call";

type Chain = Parameters<typeof renderComputerCall>[0];
const method = (method: string, ...args: unknown[]): Chain[number] => ({ method, args });
const window = method("window", "42");
const ref = method("ref", "e5");

it.each<[Chain, string]>([
	[[method("windows", { app: "Code" })], 'return await desktop.windows({"app":"Code"});'],
	[[method("clipboard.write", "hi")], 'return await desktop.clipboard.write("hi");'],
	[
		[window, method("click", 10, 20, { button: "right" })],
		'return await (await desktop.window("42")).click(10, 20, {"button":"right"});',
	],
	[[ref, method("setValue", "todo")], 'return await desktop.ref("e5").setValue("todo");'],
])("renders chain %j for evaluation", (chain, code) => {
	expect(renderComputerCall(chain)).toBe(code);
});

it.each<[Chain, boolean]>([
	[[method("screenshot")], true],
	[[method("type", "x")], false],
	[[method("clipboard.read")], true],
	[[window, method("ax")], true],
	[[window, method("canvasBasis")], true],
	[[window, method("raise")], false],
	[[ref, method("bounds")], true],
	[[ref, method("press")], false],
])("classifies chain %j by its terminal helper", (chain, readOnly) => {
	expect(isReadOnlyComputerCall(chain)).toBe(readOnly);
});

it.each<[Chain, string]>([
	[[], "requires a non-empty 'chain'"],
	[[window, method("find", {}), method("press")], "one handle hop at most"],
	[[method("launch")], 'Unknown desktop method "launch"'],
	[[method("toString")], 'Unknown desktop method "toString"'],
	[[method("windows"), method("click", 1, 2)], "got desktop.windows()"],
	[[window, method("setValue", "x")], 'Unknown window method "setValue"'],
	[[method("display", "display-1"), method("canvasBasis")], 'Unknown display method "canvasBasis"'],
	[[method("canvasBasis")], 'Unknown desktop method "canvasBasis"'],
	[[window, method("toString")], 'Unknown window method "toString"'],
	[[ref, method("raise")], 'Unknown element method "raise"'],
])("rejects invalid chain %j", (chain, message) => {
	expect(() => renderComputerCall(chain)).toThrow(message);
});

it("rejects an unknown helper instead of assigning it an approval tier", () => {
	expect(() => isReadOnlyComputerCall([method("launch")])).toThrow('Unknown desktop method "launch"');
});
