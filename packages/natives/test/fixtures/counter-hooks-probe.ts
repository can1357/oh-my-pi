/**
 * One `MessageCounter` built while `Array.prototype` has, at each of its five hook indices, a getter and a setter that
 * drops the assignment, then counted while those indices hold a replacement function as a plain value. Prints one JSON
 * line. Its own process, because an indexed accessor on `Array.prototype` leaves that realm's arrays slow for good.
 * Plain enough for Node as well as Bun:
 *
 *   node counter-hooks-probe.ts <addon path>
 */
import type { countTokens, MessageCounter, ReplayPlan } from "../../native/index.js";

interface Addon {
	MessageCounter: typeof MessageCounter;
	countTokens: typeof countTokens;
}

const [addonPath] = process.argv.slice(2);
const addon = { exports: {} as Addon };
process.dlopen(addon, addonPath);

const replaced: unknown[] = [];
const replacement = (value: unknown) => {
	replaced.push(value);
	return "replaced";
};

/** `fn()` while `Array.prototype` has `descriptor` at each of the five hook indices. */
function withInherited<T>(descriptor: PropertyDescriptor, fn: () => T): T {
	const indices = [0, 1, 2, 3, 4];
	for (const index of indices) Object.defineProperty(Array.prototype, index, { ...descriptor, configurable: true });
	try {
		return fn();
	} finally {
		for (const index of indices) delete Array.prototype[index];
	}
}

const jsonHookArgs: unknown[] = [];
const counter = withInherited(
	{ get: () => replacement, set: () => {} },
	() =>
		new addon.exports.MessageCounter({
			image: () => 0,
			frame: () => 0,
			demote: () => undefined,
			keepsThinking: () => false,
			json: value => {
				jsonHookArgs.push(value);
				return JSON.stringify(value);
			},
		}),
);
const plan: ReplayPlan = {
	thinking: 0,
	signatures: true,
	redacted: true,
	serverTools: true,
	reasoningTokens: 0,
	keepsAbandonedSignatures: false,
};
// A Date leaves the arguments to the json hook.
const value = { when: new Date(0) };
const message = { role: "assistant", content: [{ type: "toolCall", name: "edit", arguments: value }] };
const tokens = withInherited({ value: replacement, writable: true }, () => counter.count(message, plan));
const hooks = Object.getOwnPropertyDescriptor(counter, Reflect.ownKeys(counter)[0])?.value;
console.log(
	JSON.stringify({
		tokens,
		expected: addon.exports.countTokens(["edit", JSON.stringify(value)]),
		jsonHook: jsonHookArgs.map(arg => arg === value),
		replacement: replaced.length,
		elements: Object.keys(hooks),
	}),
);
