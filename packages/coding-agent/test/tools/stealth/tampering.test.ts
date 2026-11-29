import { describe, expect, it } from "bun:test";
import { buildStealthInjectionScriptForTest, STEALTH_SCRIPTS } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { browserFixture } from "../../helpers/Ucodingagen15";

/**
 * The tampering patch is the mask itself: it installs the `toString` proxy and replaces
 * `Object.getOwnPropertyDescriptor`. The bootstrap only runs it when another patch replaced a
 * native, so pair it with one that always does to exercise the mask on its own terms.
 */
const TAMPERING = buildStealthInjectionScriptForTest([STEALTH_SCRIPTS.tampering, STEALTH_SCRIPTS.activity]);
const CONTROL = buildStealthInjectionScriptForTest([]);

/** Everything the patch registers native-looking source for, in its own order. */
const REGISTERED = [
	"alert",
	"prompt",
	"confirm",
	"fetch",
	"XMLHttpRequest",
	"WebSocket",
	"getItem",
	"setItem",
	"getCurrentPosition",
	"watchPosition",
	"getImageData",
	"toDataURL",
	"toBlob",
] as const;

interface DescriptorReport {
	hasValue: boolean;
	value: unknown;
	writable: boolean | undefined;
	enumerable: boolean | undefined;
	configurable: boolean | undefined;
	getType: string;
	setType: string;
	getPristine: string | null;
	getPage: string | null;
	setPristine: string | null;
	setPage: string | null;
}

interface TamperingReport {
	registered: { name: string; present: boolean; pristine: string | null; page: string | null }[];
	gopd: {
		name: string;
		length: number;
		pristineSource: string;
		pageSource: string;
		descriptor: DescriptorReport;
	};
	ordinary: DescriptorReport;
	arrayLength: DescriptorReport;
	missing: boolean;
	accessor: DescriptorReport;
	readThroughAccessor: number;
	maskedToString: { pristine: string; page: string };
}

const PROBE = `//!world=main
(() => {
	const frame = document.createElement("iframe");
	frame.style.display = "none";
	document.body.appendChild(frame);
	// A fresh same-origin realm still holds the browser's own Function.prototype.toString, so a
	// call through it shows what the page would print for a function it never patched.
	const pristineToString = frame.contentWindow.Function.prototype.toString;
	const pristine = (fn) => pristineToString.call(fn);
	const describe = (descriptor) => descriptor === undefined ? null : ({
		hasValue: "value" in descriptor,
		value: "value" in descriptor ? (typeof descriptor.value === "function" ? "[function]" : descriptor.value) : undefined,
		writable: descriptor.writable,
		enumerable: descriptor.enumerable,
		configurable: descriptor.configurable,
		getType: typeof descriptor.get,
		setType: typeof descriptor.set,
		getPristine: typeof descriptor.get === "function" ? pristine(descriptor.get) : null,
		getPage: typeof descriptor.get === "function" ? descriptor.get.toString() : null,
		setPristine: typeof descriptor.set === "function" ? pristine(descriptor.set) : null,
		setPage: typeof descriptor.set === "function" ? descriptor.set.toString() : null,
	});

	const entries = [
		["alert", window.alert],
		["prompt", window.prompt],
		["confirm", window.confirm],
		["fetch", window.fetch],
		["XMLHttpRequest", window.XMLHttpRequest],
		["WebSocket", window.WebSocket],
		["getItem", window.localStorage && window.localStorage.getItem],
		["setItem", window.localStorage && window.localStorage.setItem],
		["getCurrentPosition", window.navigator.geolocation && window.navigator.geolocation.getCurrentPosition],
		["watchPosition", window.navigator.geolocation && window.navigator.geolocation.watchPosition],
		["getImageData", window.CanvasRenderingContext2D && window.CanvasRenderingContext2D.prototype.getImageData],
		["toDataURL", window.HTMLCanvasElement && window.HTMLCanvasElement.prototype.toDataURL],
		["toBlob", window.HTMLCanvasElement && window.HTMLCanvasElement.prototype.toBlob],
	];
	const registered = entries.map(([name, fn]) => ({
		name,
		present: typeof fn === "function",
		pristine: typeof fn === "function" ? pristine(fn) : null,
		page: typeof fn === "function" ? fn.toString() : null,
	}));

	const gopd = Object.getOwnPropertyDescriptor;
	const gopdDescriptor = Object.getOwnPropertyDescriptor(Object, "getOwnPropertyDescriptor");
	const ordinary = Object.getOwnPropertyDescriptor({ plain: 1 }, "plain");
	const arrayLength = Object.getOwnPropertyDescriptor([1, 2], "length");
	const missing = Object.getOwnPropertyDescriptor({}, "absent") === undefined;

	// An accessor written in this page, copied flag-for-flag onto a holder object.
	const source = {
		get x() {
			return 42;
		},
		set x(_value) {},
	};
	const holder = {};
	Object.defineProperty(holder, "x", Object.getOwnPropertyDescriptor(source, "x"));
	const accessor = Object.getOwnPropertyDescriptor(holder, "x");
	const readThroughAccessor = holder.x;

	frame.remove();
	return {
		registered,
		gopd: {
			name: gopd.name,
			length: gopd.length,
			pristineSource: pristine(gopd),
			pageSource: gopd.toString(),
			descriptor: describe(gopdDescriptor),
		},
		ordinary: describe(ordinary),
		arrayLength: describe(arrayLength),
		missing,
		accessor: describe(accessor),
		readThroughAccessor,
		maskedToString: {
			pristine: pristine(Function.prototype.toString),
			page: Function.prototype.toString.toString(),
		},
	};
})()`;

const fixture = browserFixture();

const probe = (scripts: string) => fixture.probe<TamperingReport>(PROBE, [scripts]);

describe.skipIf(!fixture.available)("stealth tampering patch", () => {
	it("preserves native descriptor flags but masks the page's own accessor sources", async () => {
		const patched = await probe(TAMPERING);
		const native = await probe(CONTROL);
		expect(patched.registered.map(entry => entry.name)).toEqual([...REGISTERED]);
		expect(patched.registered).toEqual(native.registered);
		for (const { name, present, pristine, page } of patched.registered) {
			const source = `function ${name}() { [native code] }`;
			expect({ name, present, pristine, page }).toEqual({ name, present: true, pristine: source, page: source });
		}
		for (const key of ["gopd", "ordinary", "arrayLength", "maskedToString"] as const)
			expect(patched[key]).toEqual(native[key]);
		expect(patched).toMatchObject({ missing: true, readThroughAccessor: 42 });
		expect(native).toMatchObject({ missing: true, readThroughAccessor: 42 });
		expect(native.accessor.getPage).toContain("return 42");
		expect(native.accessor.getPristine).toContain("return 42");
		expect(native.accessor.setPage).not.toContain("[native code]");
		expect(patched.accessor).toEqual({
			...native.accessor,
			getPage: "function get x() { [native code] }",
			getPristine: "function get x() { [native code] }",
			setPage: "function set x() { [native code] }",
			setPristine: expect.stringContaining("[native code]"),
		});
	}, 30_000);
});
