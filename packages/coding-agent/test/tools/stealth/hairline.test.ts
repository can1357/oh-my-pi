import { describe, expect, it } from "bun:test";
import { buildStealthInjectionScriptForTest, STEALTH_SCRIPTS } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { browserFixture } from "../../helpers/Ucodingagen15";

/** The hairline patch alone, and the bootstrap with no patch for the raw native control. */
const PATCH = buildStealthInjectionScriptForTest([STEALTH_SCRIPTS.hairline]);
const CONTROL = buildStealthInjectionScriptForTest([]);

interface DescriptorReport {
	get: string;
	set: string;
	enumerable: boolean | undefined;
	configurable: boolean | undefined;
	hasValue: boolean;
	writable: boolean | undefined;
}

interface Measurement {
	offsetHeight: number;
	offsetWidth: number;
	rectHeight: number;
	rectWidth: number;
}

interface GetterReport {
	page: string;
	pristine: string;
	originalPristine: string;
	name: string;
	length: number;
	ownKeys: string[];
	proto: boolean;
	instanceOf: boolean;
}

interface HairlineReport {
	/** Laid-out `.5px` border: the tell the patch exists for. */
	hairline: Measurement;
	/** Sub-pixel box with side hairlines whose native `offsetHeight` is 0. */
	collapsed: Measurement;
	/** Border box that already measures an integer. */
	integer: Measurement;
	/** Collapsed box without the `modernizr` id. */
	foreign: Measurement;
	/** Collapsed `span` with the `modernizr` id: not an `HTMLDivElement`. */
	span: Measurement;
	/** `display:none` modernizr box: no layout box at all. */
	hidden: Measurement;
	descriptor: DescriptorReport | null;
	originalDescriptor: DescriptorReport | null;
	getter: GetterReport;
	widthDescriptor: { page: string; pristine: string };
	rect: { page: string; pristine: string };
}

/**
 * Reads layout and the installed accessor in the page's main world. The pristine-realm `toString`
 * comes from a fresh same-origin iframe; it bypasses the page's masked `Function.prototype.toString`
 * the same way a detector's would.
 */
const PROBE = `//!world=main
(() => {
	const frame = document.createElement("iframe");
	frame.style.display = "none";
	document.body.appendChild(frame);
	const pristineToString = frame.contentWindow.Function.prototype.toString;
	const pristine = (fn) => pristineToString.call(fn);
	const originalDescriptor = Object.getOwnPropertyDescriptor(frame.contentWindow.HTMLElement.prototype, "offsetHeight");
	const originalGetter = originalDescriptor.get;
	const originalWidthGetter = Object.getOwnPropertyDescriptor(frame.contentWindow.HTMLElement.prototype, "offsetWidth").get;

	const make = (css, id) => {
		const div = document.createElement("div");
		if (id !== null) div.id = id;
		div.style.cssText = css;
		document.body.appendChild(div);
		return div;
	};
	const hairline = make("border:.5px solid transparent", "modernizr");
	const collapsed = make(
		"height:.4px;width:10px;border-left:.5px solid transparent;border-right:.5px solid transparent",
		"modernizr",
	);
	const integer = make("height:40px;width:40px;border:.5px solid transparent", "modernizr");
	const foreign = make("height:.4px", null);
	const span = document.createElement("span");
	span.id = "modernizr";
	span.style.cssText = "display:none";
	document.body.appendChild(span);
	const hidden = make("display:none;border:.5px solid transparent", "modernizr");

	const measure = (element) => {
		const rect = element.getBoundingClientRect();
		return { offsetHeight: element.offsetHeight, offsetWidth: element.offsetWidth, rectHeight: rect.height, rectWidth: rect.width };
	};
	const describeDescriptor = (descriptor) => descriptor === null || descriptor === undefined ? null : ({
		get: typeof descriptor.get,
		set: typeof descriptor.set,
		enumerable: descriptor.enumerable,
		configurable: descriptor.configurable,
		hasValue: "value" in descriptor,
		writable: descriptor.writable,
	});
	const installed = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetHeight");
	const installedGetter = installed.get;
	const installedWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");

	const report = {
		hairline: measure(hairline),
		collapsed: measure(collapsed),
		integer: measure(integer),
		foreign: measure(foreign),
		span: measure(span),
		hidden: measure(hidden),
		descriptor: describeDescriptor(installed),
		originalDescriptor: describeDescriptor(originalDescriptor),
		getter: {
			page: installedGetter.toString(),
			pristine: pristine(installedGetter),
			originalPristine: pristine(originalGetter),
			name: installedGetter.name,
			length: installedGetter.length,
			ownKeys: Object.getOwnPropertyNames(installedGetter).sort(),
			proto: Object.getPrototypeOf(installedGetter) === Function.prototype,
			instanceOf: installedGetter instanceof Function,
		},
		widthDescriptor: {
			page: installedWidth.get.toString(),
			pristine: pristine(installedWidth.get),
		},
		rect: {
			page: Element.prototype.getBoundingClientRect.toString(),
			pristine: pristine(Element.prototype.getBoundingClientRect),
		},
	};
	for (const element of [hairline, collapsed, integer, foreign, span, hidden]) element.remove();
	frame.remove();
	return report;
})()`;

const fixture = browserFixture();

const probe = (scripts: string) => fixture.probe<HairlineReport>(PROBE, [scripts]);

describe.skipIf(!fixture.available)("stealth hairline patch", () => {
	it("rounds only the measured hairline offsets without altering the bounding rect", async () => {
		const patched = await probe(PATCH);
		const native = await probe(CONTROL);
		for (const box of ["collapsed", "hidden", "foreign", "span"] as const) {
			expect(native[box].offsetHeight).toBe(0);
			expect(patched[box].offsetHeight).toBe(box === "collapsed" || box === "hidden" ? 1 : 0);
		}
		expect(patched.collapsed).toEqual({ ...native.collapsed, offsetHeight: 1 });
		expect(patched.collapsed.rectHeight).toBeLessThan(1);
		expect(patched.hairline).toEqual(native.hairline);
		expect(patched.hairline.offsetHeight).toBeGreaterThan(0);
		expect(patched.integer).toEqual(native.integer);
		expect(patched.integer).toEqual({ offsetHeight: 42, offsetWidth: 42, rectHeight: 42, rectWidth: 42 });
		expect(patched.rect).toEqual(native.rect);
	}, 30_000);

	it("keeps accessor descriptors and page/pristine source indistinguishable from native", async () => {
		const patched = await probe(PATCH);
		const native = await probe(CONTROL);
		expect(patched.descriptor).toEqual(native.descriptor);
		expect(patched.descriptor).toEqual(patched.originalDescriptor);
		expect(patched.getter).toEqual(native.getter);
		expect(patched.widthDescriptor).toEqual(native.widthDescriptor);
		expect(patched.getter.page).toBe("function get offsetHeight() { [native code] }");
		expect(patched.widthDescriptor.page).toBe("function get offsetWidth() { [native code] }");
	}, 30_000);
});
