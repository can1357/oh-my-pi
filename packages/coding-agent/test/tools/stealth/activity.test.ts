import { describe, expect, it } from "bun:test";
import { buildStealthInjectionScriptForTest, STEALTH_SCRIPTS } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { Page } from "puppeteer-core";
import { browserFixture } from "../../helpers/Ucodingagen15";

/** The activity patch alone, and the bootstrap with no patch for the raw native control. */
const PATCH = buildStealthInjectionScriptForTest([STEALTH_SCRIPTS.activity]);
const CONTROL = buildStealthInjectionScriptForTest([]);

const VISIBILITY_GETTERS = ["hidden", "visibilityState", "webkitHidden", "webkitVisibilityState"] as const;

interface DescriptorShape {
	kind: "accessor" | "data";
	writable: boolean | null;
	enumerable: boolean;
	configurable: boolean;
	getType: string;
	setType: string;
}

interface GetterReport {
	key: string;
	name: string;
	length: number;
	/** What the page's (masked) `Function.prototype.toString` prints. */
	maskedSource: string;
	/** What a fresh realm's own, unmasked `toString` prints for the same function. */
	pristineSource: string;
	/** The same getter read through that realm's `Object.getOwnPropertyDescriptor`. */
	realmGetterSource: string;
	ownKeys: string[];
	protoIsFunctionPrototype: boolean;
	instanceOfFunction: boolean;
	descriptor: DescriptorShape;
}

interface FocusState {
	hasFocus: boolean;
	visibilityState: string;
	hidden: boolean;
	webkitHidden: boolean;
	webkitVisibilityState: string;
}

interface ActivityReport {
	prototype: {
		documentPrototype: boolean;
		ownHasFocus: boolean;
		ownVisibilityState: boolean;
		documentPrototypeSlot: boolean;
		htmlDocumentSlot: boolean;
	};
	hasFocus: {
		name: string;
		length: number;
		maskedSource: string;
		pristineSource: string;
		realmOwnSource: string;
		ownKeys: string[];
		protoIsFunctionPrototype: boolean;
		instanceOfFunction: boolean;
		descriptor: DescriptorShape;
	};
	getters: GetterReport[];
	toString: {
		maskedSource: string;
		descriptor: DescriptorShape;
	};
}

/**
 * Reads the installed focus/visibility surface in the page's main world. The pristine-realm
 * `toString` comes from a fresh same-origin iframe, the way a detector would get one; reading a
 * getter back through that realm's own `getOwnPropertyDescriptor` also exercises its registry.
 */
const PROBE = `//!world=main
(() => {
	const describe = (descriptor) => ({
		kind: "value" in descriptor ? "data" : "accessor",
		writable: "value" in descriptor ? descriptor.writable === true : null,
		enumerable: descriptor.enumerable === true,
		configurable: descriptor.configurable === true,
		getType: typeof descriptor.get,
		setType: typeof descriptor.set,
	});

	const frame = document.createElement("iframe");
	frame.style.display = "none";
	(document.body ?? document.documentElement).appendChild(frame);
	const realm = frame.contentWindow;
	const pristineToString = realm.Function.prototype.toString;
	const realmGetOwnPropertyDescriptor = realm.Object.getOwnPropertyDescriptor;
	const pristine = (fn) => pristineToString.call(fn);

	const getters = ${JSON.stringify([...VISIBILITY_GETTERS])}.map((key) => {
		const descriptor = Object.getOwnPropertyDescriptor(Document.prototype, key);
		return {
			key,
			name: descriptor.get.name,
			length: descriptor.get.length,
			maskedSource: descriptor.get.toString(),
			pristineSource: pristine(descriptor.get),
			realmGetterSource: pristine(realmGetOwnPropertyDescriptor(Document.prototype, key).get),
			ownKeys: Object.getOwnPropertyNames(descriptor.get).sort(),
			protoIsFunctionPrototype: Object.getPrototypeOf(descriptor.get) === Function.prototype,
			instanceOfFunction: descriptor.get instanceof Function,
			descriptor: describe(descriptor),
		};
	});

	const hasFocusDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, "hasFocus");
	const toStringDescriptor = Object.getOwnPropertyDescriptor(Function.prototype, "toString");

	const report = {
		prototype: {
			documentPrototype: Object.getPrototypeOf(document) === HTMLDocument.prototype,
			ownHasFocus: Object.hasOwn(document, "hasFocus"),
			ownVisibilityState: Object.hasOwn(document, "visibilityState"),
			documentPrototypeSlot: Object.hasOwn(Document.prototype, "hasFocus"),
			htmlDocumentSlot: Object.hasOwn(HTMLDocument.prototype, "hasFocus"),
		},
		hasFocus: {
			name: hasFocusDescriptor.value.name,
			length: hasFocusDescriptor.value.length,
			maskedSource: hasFocusDescriptor.value.toString(),
			pristineSource: pristine(hasFocusDescriptor.value),
			realmOwnSource: pristine(realm.Document.prototype.hasFocus),
			ownKeys: Object.getOwnPropertyNames(hasFocusDescriptor.value).sort(),
			protoIsFunctionPrototype: Object.getPrototypeOf(hasFocusDescriptor.value) === Function.prototype,
			instanceOfFunction: hasFocusDescriptor.value instanceof Function,
			descriptor: describe(hasFocusDescriptor),
		},
		getters,
		toString: {
			maskedSource: toStringDescriptor.value.toString(),
			descriptor: describe(toStringDescriptor),
		},
	};
	frame.remove();
	return report;
})()`;

const READ_STATE = `//!world=main
(() => ({
	hasFocus: document.hasFocus(),
	visibilityState: document.visibilityState,
	hidden: document.hidden,
	webkitHidden: document.webkitHidden,
	webkitVisibilityState: document.webkitVisibilityState,
}))()`;

const INSTALL_EVENTS = `//!world=main
(() => {
	window.__activityEvents = [];
	for (const type of ["focus", "blur"]) {
		window.addEventListener(type, () => window.__activityEvents.push(type));
	}
	document.addEventListener("visibilitychange", () => window.__activityEvents.push("visibilitychange:" + document.visibilityState));
})()`;

const READ_EVENTS = `//!world=main
window.__activityEvents`;

const fixture = browserFixture();

const probe = (scripts: string) => fixture.probe<ActivityReport>(PROBE, [scripts]);

const openPage = (scripts: string) => fixture.open([scripts]);

async function readState(page: Page): Promise<FocusState> {
	return (await page.evaluate(READ_STATE)) as FocusState;
}

async function installEvents(page: Page): Promise<void> {
	await page.evaluate(INSTALL_EVENTS);
}

async function resetEvents(page: Page): Promise<void> {
	await page.evaluate(`//!world=main\nwindow.__activityEvents = []`);
}

async function readEvents(page: Page): Promise<string[]> {
	return (await page.evaluate(READ_EVENTS)) as string[];
}

/** Polls a page-side read until the browser has settled into the focus state the step expects. */
async function waitFor<T>(read: () => Promise<T>, settled: (value: T) => boolean, label: string): Promise<T> {
	const deadline = Date.now() + 5_000;
	for (;;) {
		const value = await read();
		if (settled(value)) return value;
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
		await Bun.sleep(25);
	}
}

/** Every visibility view of the document must tell the same story as `visibilityState`. */
const visible: FocusState = {
	hasFocus: true,
	visibilityState: "visible",
	hidden: false,
	webkitHidden: false,
	webkitVisibilityState: "visible",
};
const hidden: FocusState = {
	hasFocus: false,
	visibilityState: "hidden",
	hidden: true,
	webkitHidden: true,
	webkitVisibilityState: "hidden",
};

describe.skipIf(!fixture.available)("stealth activity patch", () => {
	it("keeps native getter and function descriptors, metadata and source across realms", async () => {
		const patched = await probe(PATCH);
		const native = await probe(CONTROL);
		expect(patched.prototype).toEqual({
			documentPrototype: true,
			ownHasFocus: false,
			ownVisibilityState: false,
			documentPrototypeSlot: true,
			htmlDocumentSlot: false,
		});
		expect(patched.getters.map(getter => getter.key)).toEqual([...VISIBILITY_GETTERS]);
		for (const [index, getter] of patched.getters.entries()) {
			const name = `get ${getter.key}`;
			const source = `function ${name}() { [native code] }`;
			expect(getter).toMatchObject({
				name,
				length: 0,
				ownKeys: ["length", "name"],
				protoIsFunctionPrototype: true,
				instanceOfFunction: true,
				descriptor: native.getters[index].descriptor,
				maskedSource: source,
				realmGetterSource: source,
			});
			expect(getter.pristineSource).toContain("[native code]");
		}
		const source = "function hasFocus() { [native code] }";
		expect(patched.hasFocus).toMatchObject({
			name: "hasFocus",
			length: 0,
			ownKeys: ["length", "name"],
			protoIsFunctionPrototype: true,
			instanceOfFunction: true,
			descriptor: native.hasFocus.descriptor,
			maskedSource: source,
			realmOwnSource: source,
			pristineSource: expect.stringContaining("[native code]"),
		});
		expect(patched.toString.descriptor).toEqual(native.toString.descriptor);
		expect(patched.toString.maskedSource).toBe("function toString() { [native code] }");
	}, 30_000);

	it("keeps reporting visible while actual focus and visibility listeners still fire", async () => {
		const patched = await openPage(PATCH);
		const native = await openPage(CONTROL);
		try {
			await installEvents(patched);
			await installEvents(native);
			const hasFocus = (state: FocusState) => state.hasFocus && state.visibilityState === "visible";
			const blurred = (state: FocusState) => !state.hasFocus && state.visibilityState === "hidden";
			await patched.bringToFront();
			expect(await waitFor(() => readState(native), blurred, "native tab to blur")).toEqual(hidden);
			expect(await readEvents(native)).toEqual(expect.arrayContaining(["blur", "visibilitychange:hidden"]));
			expect(await readState(patched)).toEqual(visible);

			await resetEvents(patched);
			await resetEvents(native);
			await native.bringToFront();
			expect(await waitFor(() => readState(native), hasFocus, "native tab to gain focus")).toEqual(visible);
			const events = await waitFor(
				() => readEvents(patched),
				events => events.includes("blur"),
				"patched tab to blur",
			);
			expect(events).toContain("visibilitychange:visible");
			expect(events).not.toContain("visibilitychange:hidden");
			expect(await readEvents(native)).toEqual(expect.arrayContaining(["focus", "visibilitychange:visible"]));
			expect(await readState(patched)).toEqual(visible);

			await resetEvents(patched);
			await patched.bringToFront();
			await waitFor(
				() => readEvents(patched),
				events => events.includes("focus"),
				"patched tab to regain focus",
			);
			expect(await readState(patched)).toEqual(visible);
			expect(await waitFor(() => readState(native), blurred, "native tab to blur again")).toEqual(hidden);
		} finally {
			await patched.close();
			await native.close();
		}
	}, 30_000);
});
