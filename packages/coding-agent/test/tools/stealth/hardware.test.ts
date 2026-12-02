import { describe, expect, it } from "bun:test";
import {
	applyStealthPatches,
	buildStealthInjectionScriptForTest,
	STEALTH_SCRIPTS,
	type StealthState,
} from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import type { Page } from "puppeteer-core";
import { browserFixture } from "../../helpers/Ucodingagen15";

/**
 * The hardware patch, with the worker patch that is meant to carry the page's identity into
 * workers. Without another patch the bootstrap installs no `toString` mask at all, so the worker
 * patch is also what lets this test observe worker construction on its own terms.
 */
const PATCH = buildStealthInjectionScriptForTest([STEALTH_SCRIPTS.hardware, STEALTH_SCRIPTS.worker]);
/** The raw browser: its native core count is the value the patch has to replace. */
const CONTROL = buildStealthInjectionScriptForTest([]);
/** `hardwareConcurrencyValue` in `puppeteer/11_stealth_hardware.txt`. */
const PATCHED_CORES = 8;

interface DescriptorReport {
	hasValue: boolean;
	writable: boolean | undefined;
	enumerable: boolean | undefined;
	configurable: boolean | undefined;
	set: string;
}

interface GetterReport {
	name: string;
	length: number;
	ownKeys: string[];
	protoIsFunctionProto: boolean;
	instanceOf: boolean;
	/** `Function.prototype.toString` as the page's own (possibly masked) function prints it. */
	page: string;
	/** The same call through a fresh same-origin realm's pristine `toString`. */
	pristine: string;
}

interface WorkerReport {
	value: number;
	type: string;
	source: string;
}

interface HardwareReport {
	value: number;
	type: string;
	ownerName: string;
	ownerIsNavigatorProto: boolean;
	descriptor: DescriptorReport;
	getter: GetterReport;
	/** A known-native accessor in the same realm, as the pristine `toString` prints it. */
	pristineNative: string;
	/** Calling the accessor with a non-`Navigator` receiver. */
	illegalInvocation: string;
	deviceMemory: number | undefined;
	userAgentData: { mobile: boolean; platform: string } | null;
	/** A child frame's own realm, patched by the same bootstrap. */
	frameCores: number;
	dedicated: WorkerReport;
	shared: WorkerReport;
}

const WORKER_REPORT = `
const find = (target, prop) => {
	let owner = target;
	while (owner) {
		const descriptor = Object.getOwnPropertyDescriptor(owner, prop);
		if (descriptor) return descriptor;
		owner = Object.getPrototypeOf(owner);
	}
	return undefined;
};
const report = () => {
	const descriptor = find(navigator, "hardwareConcurrency");
	return {
		value: navigator.hardwareConcurrency,
		type: typeof navigator.hardwareConcurrency,
		source: Function.prototype.toString.call(descriptor.get),
	};
};`;

/**
 * Reads the page's navigator in the main world, then drives both worker kinds the worker patch
 * wraps. The pristine `toString` comes from a fresh same-origin iframe, the way a detector's
 * second realm would; the bootstrap reaches child frames too, so that frame's value is compared as
 * well.
 */
const PROBE = `//!world=main
(async () => {
	const frame = document.createElement("iframe");
	frame.style.display = "none";
	document.body.appendChild(frame);
	const pristine = frame.contentWindow.Function.prototype.toString;
	const frameCores = frame.contentWindow.navigator.hardwareConcurrency;
	frame.remove();

	const find = (target, prop) => {
		let owner = target;
		while (owner) {
			const descriptor = Object.getOwnPropertyDescriptor(owner, prop);
			if (descriptor) return [owner, descriptor];
			owner = Object.getPrototypeOf(owner);
		}
		return [null, null];
	};
	const [owner, descriptor] = find(navigator, "hardwareConcurrency");
	const getter = descriptor.get;
	const probeNativeGetter = Object.getOwnPropertyDescriptor(Navigator.prototype, "userAgent").get;

	const report = {
		value: navigator.hardwareConcurrency,
		type: typeof navigator.hardwareConcurrency,
		ownerName: owner && owner.constructor && owner.constructor.name,
		ownerIsNavigatorProto: owner === Object.getPrototypeOf(navigator),
		descriptor: {
			hasValue: "value" in descriptor,
			writable: descriptor.writable,
			enumerable: descriptor.enumerable,
			configurable: descriptor.configurable,
			set: String(descriptor.set),
		},
		getter: {
			name: getter.name,
			length: getter.length,
			ownKeys: Object.getOwnPropertyNames(getter),
			protoIsFunctionProto: Object.getPrototypeOf(getter) === Function.prototype,
			instanceOf: getter instanceof Function,
			page: Function.prototype.toString.call(getter),
			pristine: pristine.call(getter),
		},
		pristineNative: pristine.call(probeNativeGetter),
		illegalInvocation: (() => {
			try {
				descriptor.get.call({});
				return "returned";
			} catch (error) {
				return error.constructor.name + ": " + error.message;
			}
		})(),
		deviceMemory: navigator.deviceMemory,
		userAgentData: navigator.userAgentData
			? { mobile: navigator.userAgentData.mobile, platform: navigator.userAgentData.platform }
			: null,
		frameCores,
	};

	const dedicated = await new Promise((resolve) => {
		const worker = new Worker("/dedicated.js");
		worker.onmessage = (event) => resolve(event.data);
	});
	const shared = await new Promise((resolve) => {
		const worker = new SharedWorker("/shared.js");
		worker.port.onmessage = (event) => resolve(event.data);
	});

	return { ...report, dedicated, shared };
})()`;

const fixture = browserFixture({
	route(request) {
		const javascript = { headers: { "content-type": "text/javascript" } };
		switch (new URL(request.url).pathname) {
			case "/dedicated.js":
				return new Response(`${WORKER_REPORT} postMessage(report());`, javascript);
			case "/shared.js":
				return new Response(
					`${WORKER_REPORT} onconnect = (event) => event.ports[0].postMessage(report());`,
					javascript,
				);
			default:
				return new Response("<!doctype html><title>hardware</title>", {
					headers: { "content-type": "text/html" },
				});
		}
	},
});

const probe = (scripts: string) => fixture.probe<HardwareReport>(PROBE, [scripts]);

describe.skipIf(!fixture.available)("stealth hardware patch", () => {
	it("mirrors the patched number and accessor source across page, frame, and workers", async () => {
		const patched = await probe(PATCH);
		const native = await probe(CONTROL);
		const source = "function get hardwareConcurrency() { [native code] }";
		expect(patched).toMatchObject({
			value: PATCHED_CORES,
			frameCores: PATCHED_CORES,
			ownerIsNavigatorProto: true,
			illegalInvocation: "TypeError: Illegal invocation",
			descriptor: native.descriptor,
			getter: { ...native.getter, page: source, pristine: source },
		});
		for (const realm of ["dedicated", "shared"] as const) {
			expect(patched[realm]).toEqual({ type: "number", value: PATCHED_CORES, source });
			expect(native[realm].value).toBe(native.value);
		}
		expect(native.frameCores).toBe(native.value);
	}, 30_000);

	it("leaves the native core count alone unless the launcher gate sees fewer than four", async () => {
		const native = (await probe(CONTROL)).value;
		const state: StealthState = { browserSession: null, override: null };
		const page: Page = await fixture.browser.newPage();
		try {
			await applyStealthPatches(fixture.browser, page, state);
			await page.goto(fixture.url);
			const report = (await page.evaluate(`//!world=main
				(() => {
					const descriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "hardwareConcurrency");
					return {
						value: navigator.hardwareConcurrency,
						page: Function.prototype.toString.call(descriptor.get),
					};
				})()`)) as { value: number; page: string };

			const gated = native > 0 && native < 4;
			// `stealthScriptsFor` selects the hardware patch (and its worker counterpart) only for a
			// low reported core count; a normal machine keeps its natives untouched.
			expect(state.stealthScripts?.includes(STEALTH_SCRIPTS.hardware)).toBe(gated);
			expect(report.value).toBe(gated ? PATCHED_CORES : native);
			if (!gated) {
				expect(report.page).toBe("function get hardwareConcurrency() { [native code] }");
			}
		} finally {
			await page.close();
		}
	}, 30_000);
});
