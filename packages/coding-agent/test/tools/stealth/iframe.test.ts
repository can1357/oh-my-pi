import { beforeAll, describe, expect, it } from "bun:test";
import { buildStealthInjectionScriptForTest, STEALTH_SCRIPTS } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { browserFixture } from "../../helpers/Ucodingagen15";

/** The iframe patch alone, and the bootstrap with no patch for the raw native control. */
const PATCH = buildStealthInjectionScriptForTest([STEALTH_SCRIPTS.iframe]);
const CONTROL = buildStealthInjectionScriptForTest([]);

interface AccessorShape {
	name: string;
	page: string;
	pristine: string;
	length: number;
	ownKeys: string[];
	proto: boolean;
	instanceOf: boolean;
}

interface IframeReport {
	fresh: unknown;
	srcdoc: { sync: Record<string, unknown> & { sameAsBefore: boolean }; loaded: unknown };
	descriptors: Record<"contentWindow" | "srcdoc" | "nativeContentWindow" | "nativeSrcdoc", unknown>;
	accessors: Record<
		"contentWindow" | "srcdocGetter" | "srcdocSetter" | "referenceGetter" | "referenceSetter",
		AccessorShape
	>;
	proxy: Record<"ownSelf" | "ownFrames" | "ownFrameElement" | "ownLength", unknown>;
	sandbox: unknown;
	crossOrigin: unknown;
	proxiedCrossOrigin: unknown;
	nullCases: unknown;
}

const probeSource = (otherOrigin: string) => `//!world=main
(async () => {
	const read = (fn) => {
		try {
			return { ok: true, value: fn() };
		} catch (error) {
			return { ok: false, name: error.name };
		}
	};
	const waitForLoad = (frame) => new Promise((resolve) => frame.addEventListener("load", () => resolve(), { once: true }));
	const clean = [];
	const append = (element) => {
		document.body.appendChild(element);
		clean.push(element);
		return element;
	};

	const pristineFrame = append(document.createElement("iframe"));
	const pristineToString = pristineFrame.contentWindow.Function.prototype.toString;
	const pristine = (fn) => pristineToString.call(fn);
	const pristineIframeProto = pristineFrame.contentWindow.HTMLIFrameElement.prototype;

	const describeDescriptor = (descriptor) => descriptor === undefined ? null : ({
		hasValue: "value" in descriptor,
		writable: descriptor.writable,
		enumerable: descriptor.enumerable,
		configurable: descriptor.configurable,
		get: typeof descriptor.get,
		set: typeof descriptor.set,
	});
	const describeAccessor = (fn) => ({
		page: fn.toString(),
		pristine: pristine(fn),
		name: fn.name,
		length: fn.length,
		ownKeys: Object.getOwnPropertyNames(fn).sort(),
		proto: Object.getPrototypeOf(fn) === Function.prototype,
		instanceOf: fn instanceof Function,
	});

	// Item 1: a freshly inserted iframe exposes its window in the same tick.
	const fresh = append(document.createElement("iframe"));
	const freshWindow = fresh.contentWindow;
	const freshAgain = fresh.contentWindow;

	const docFrame = append(document.createElement("iframe"));
	const beforeSrcdoc = docFrame.contentWindow;
	const markup = '<p id="mark">srcdoc-ok</p>';
	const docLoaded = waitForLoad(docFrame);
	docFrame.srcdoc = markup;
	const syncWindow = docFrame.contentWindow;
	const sync = {
		hasWindow: syncWindow !== null,
		sameAsBefore: syncWindow === beforeSrcdoc,
		url: syncWindow.document.URL,
		readyState: syncWindow.document.readyState,
		srcdoc: docFrame.srcdoc,
		attribute: docFrame.getAttribute("srcdoc"),
		identity: syncWindow === docFrame.contentWindow,
		self: syncWindow.self === syncWindow,
		window: syncWindow.window === syncWindow,
		frames: syncWindow.frames === syncWindow,
		globalThis: syncWindow.globalThis === syncWindow,
		frameElement: syncWindow.frameElement === docFrame,
		closed: syncWindow.closed,
	};
	await docLoaded;
	const loadedWindow = docFrame.contentWindow;
	const loaded = {
		hasWindow: loadedWindow !== null,
		url: loadedWindow.document.URL,
		text: loadedWindow.document.body.textContent,
		markup: loadedWindow.document.querySelector("#mark").textContent,
		srcdoc: docFrame.srcdoc,
		identityWithSync: loadedWindow === syncWindow,
		frameElement: loadedWindow.frameElement === docFrame,
	};

	// Item 2: the installed accessors and their descriptors.
	const contentWindowDescriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "contentWindow");
	const srcdocDescriptor = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, "srcdoc");
	const nativeContentWindowDescriptor = Object.getOwnPropertyDescriptor(pristineIframeProto, "contentWindow");
	const nativeSrcdocDescriptor = Object.getOwnPropertyDescriptor(pristineIframeProto, "srcdoc");
	// A main-realm native accessor pair, for shape fields that are realm-relative (prototype identity).
	const referenceGetter = Object.getOwnPropertyDescriptor(Node.prototype, "textContent").get;
	const referenceSetter = Object.getOwnPropertyDescriptor(Node.prototype, "textContent").set;
	const accessors = {
		contentWindow: describeAccessor(contentWindowDescriptor.get),
		srcdocGetter: describeAccessor(srcdocDescriptor.get),
		srcdocSetter: describeAccessor(srcdocDescriptor.set),
		referenceGetter: describeAccessor(referenceGetter),
		referenceSetter: describeAccessor(referenceSetter),
	};

	// The proxy's own face, measured on a srcdoc frame that actually has two child frames.
	const nestedFrame = append(document.createElement("iframe"));
	const nestedLoaded = waitForLoad(nestedFrame);
	nestedFrame.srcdoc = "<iframe></iframe><iframe></iframe>";
	await nestedLoaded;
	const nestedWindow = nestedFrame.contentWindow;
	const windowKind = (key) => {
		const descriptor = Object.getOwnPropertyDescriptor(nestedWindow, key);
		if (descriptor === undefined) return "absent";
		return "value" in descriptor ? "data" : "accessor";
	};
	const proxy = {
		nestedLength: nestedWindow.length,
		hasIndexKey: Object.getOwnPropertyNames(nestedWindow).includes("0"),
		self: nestedWindow.self === nestedWindow,
		frameElement: nestedWindow.frameElement === nestedFrame,
		ownSelf: windowKind("self"),
		ownFrames: windowKind("frames"),
		ownFrameElement: windowKind("frameElement"),
		ownLength: windowKind("length"),
	};

	// Item 3: sandbox, cross-origin and platform-null cases.
	const detached = document.createElement("iframe");
	const detachedWithSrcdoc = document.createElement("iframe");
	detachedWithSrcdoc.srcdoc = "<p>detached</p>";
	const removed = append(document.createElement("iframe"));
	const removedBefore = removed.contentWindow !== null;
	removed.remove();
	const proxiedRemoved = append(document.createElement("iframe"));
	proxiedRemoved.srcdoc = "<p>proxied</p>";
	const proxiedRemovedBefore = proxiedRemoved.contentWindow !== null;
	proxiedRemoved.remove();
	const hidden = append(document.createElement("iframe"));
	hidden.style.display = "none";
	const template = document.createElement("template");
	template.innerHTML = "<iframe></iframe>";
	const templateFrame = template.content.firstElementChild;
	const templateBefore = templateFrame.contentWindow === null;
	append(templateFrame);
	const templateAfter = templateFrame.contentWindow !== null;

	const sandbox = append(document.createElement("iframe"));
	sandbox.setAttribute("sandbox", "allow-scripts");
	const sandboxLoaded = waitForLoad(sandbox);
	sandbox.srcdoc = "<script>document.body.textContent = 'sandbox-ok'<\\/script>";
	await sandboxLoaded;
	const sandboxWindow = sandbox.contentWindow;
	const sandboxReport = {
		hasWindow: sandboxWindow !== null,
		documentUrl: read(() => sandboxWindow.document.URL),
		self: sandboxWindow.self === sandboxWindow,
		frameElement: read(() => sandboxWindow.frameElement === sandbox),
	};

	const cross = append(document.createElement("iframe"));
	const crossLoaded = waitForLoad(cross);
	cross.src = ${JSON.stringify(otherOrigin)};
	const crossSync = cross.contentWindow;
	const crossSyncDocument = read(() => cross.contentWindow.document.URL);
	await crossLoaded;
	const crossWindow = cross.contentWindow;
	const crossReport = {
		hasWindow: crossWindow !== null,
		syncDocumentUrl: crossSyncDocument,
		documentUrl: read(() => crossWindow.document.URL),
		locationHref: read(() => crossWindow.location.href),
		frameElement: read(() => crossWindow.frameElement === cross),
		identity: crossSync === crossWindow,
		length: read(() => crossWindow.length),
		self: read(() => crossWindow.self === crossWindow),
	};

	// An iframe the patch proxied through srcdoc, then navigated to another origin.
	const proxied = append(document.createElement("iframe"));
	proxied.srcdoc = "<p>proxied</p>";
	const proxiedSync = proxied.contentWindow;
	proxied.removeAttribute("srcdoc");
	const proxiedLoaded = waitForLoad(proxied);
	proxied.src = ${JSON.stringify(otherOrigin)};
	await proxiedLoaded;
	const proxiedWindow = proxied.contentWindow;
	const proxiedReport = {
		hasWindow: proxiedWindow !== null,
		identity: proxiedSync === proxiedWindow,
		documentUrl: read(() => proxiedWindow.document.URL),
		locationHref: read(() => proxiedWindow.location.href),
		frameElement: read(() => proxiedWindow.frameElement === proxied),
		self: read(() => proxiedWindow.self === proxiedWindow),
		length: read(() => proxiedWindow.length),
	};

	const report = {
		fresh: {
			hasWindow: freshWindow !== null,
			url: freshWindow.document.URL,
			readyState: freshWindow.document.readyState,
			identity: freshWindow === freshAgain,
			self: freshWindow.self === freshWindow,
			window: freshWindow.window === freshWindow,
			frames: freshWindow.frames === freshWindow,
			globalThis: freshWindow.globalThis === freshWindow,
			frameElement: freshWindow.frameElement === fresh,
			closed: freshWindow.closed,
		},
		srcdoc: { sync, loaded },
		accessors,
		descriptors: {
			contentWindow: describeDescriptor(contentWindowDescriptor),
			srcdoc: describeDescriptor(srcdocDescriptor),
			nativeContentWindow: describeDescriptor(nativeContentWindowDescriptor),
			nativeSrcdoc: describeDescriptor(nativeSrcdocDescriptor),
		},
		proxy,
		sandbox: sandboxReport,
		crossOrigin: crossReport,
		proxiedCrossOrigin: proxiedReport,
		nullCases: {
			detached: detached.contentWindow === null,
			detachedWithSrcdoc: detachedWithSrcdoc.contentWindow === null,
			removedBefore,
			removedAfter: removed.contentWindow === null,
			proxiedRemovedBefore,
			proxiedRemovedAfter: proxiedRemoved.contentWindow === null,
			hidden: hidden.contentWindow !== null,
			templateBefore,
			templateAfter,
		},
	};
	// Removal nulls contentWindow natively, so every reading above happens while connected.
	for (const frame of clean) frame.remove();
	return report;
})()`;

const fixture = browserFixture({ otherHtml: "<!doctype html><p id=other>other</p>" });

const probe = (scripts: string) => fixture.probe<IframeReport>(probeSource(fixture.otherUrl), [scripts]);

describe.skipIf(!fixture.available)("stealth iframe patch", () => {
	let pair: Promise<[IframeReport, IframeReport]>;
	beforeAll(() => {
		pair = Promise.all([probe(PATCH), probe(CONTROL)]);
	});

	it("preserves same-tick window properties and renders srcdoc after load", async () => {
		const [patched, control] = await pair;
		expect(patched.fresh).toEqual(control.fresh);
		const blank = {
			hasWindow: true,
			url: "about:blank",
			readyState: "complete",
			identity: true,
			self: true,
			window: true,
			frames: true,
			globalThis: true,
			frameElement: true,
			closed: false,
		};
		expect(patched.fresh).toEqual(blank);
		const markup = '<p id="mark">srcdoc-ok</p>';
		expect(patched.srcdoc.sync).toEqual({ ...blank, srcdoc: markup, attribute: markup, sameAsBefore: false });
		expect(control.srcdoc.sync.sameAsBefore).toBe(true);
		expect(patched.srcdoc.loaded).toEqual(control.srcdoc.loaded);
		expect(patched.srcdoc.loaded).toEqual({
			hasWindow: true,
			url: "about:srcdoc",
			text: "srcdoc-ok",
			markup: "srcdoc-ok",
			srcdoc: markup,
			frameElement: true,
			identityWithSync: true,
		});
	}, 30_000);

	it("keeps native accessor flags and source in both realms", async () => {
		const [patched, control] = await pair;
		for (const property of ["contentWindow", "srcdoc"] as const) {
			const reference = property === "contentWindow" ? "nativeContentWindow" : "nativeSrcdoc";
			expect(patched.descriptors[property]).toEqual(patched.descriptors[reference]);
			expect(patched.descriptors[property]).toEqual(control.descriptors[property]);
		}
		for (const [accessor, name, reference] of [
			["contentWindow", "get contentWindow", "referenceGetter"],
			["srcdocGetter", "get srcdoc", "referenceGetter"],
			["srcdocSetter", "set srcdoc", "referenceSetter"],
		] as const) {
			const source = `function ${name}() { [native code] }`;
			const { length, ownKeys, proto, instanceOf } = control.accessors[reference];
			expect(patched.accessors[accessor]).toEqual({
				name,
				length,
				ownKeys,
				proto,
				instanceOf,
				page: source,
				pristine: source,
			});
		}
	}, 30_000);

	it("proxies a srcdoc frame without exposing its child frames", async () => {
		const [patched, control] = await pair;
		expect(patched.proxy).toMatchObject({ self: true, frameElement: true, nestedLength: 0, hasIndexKey: false });
		expect(control.proxy).toMatchObject({ nestedLength: 2, hasIndexKey: true });
		for (const property of ["ownSelf", "ownFrames", "ownFrameElement", "ownLength"] as const) {
			expect(patched.proxy[property]).toBe("data");
			expect(control.proxy[property]).toBe("accessor");
		}
	}, 30_000);

	it("matches the control for sandboxed, cross-origin and platform-null frames", async () => {
		const [patched, control] = await pair;
		const blocked = { ok: false, name: "SecurityError" };
		const foreign = {
			hasWindow: true,
			identity: true,
			documentUrl: blocked,
			locationHref: blocked,
			length: { ok: true, value: 0 },
			self: { ok: true, value: true },
		};
		expect(patched).toMatchObject({
			sandbox: { hasWindow: true, self: true, documentUrl: blocked, frameElement: blocked },
			crossOrigin: { ...foreign, syncDocumentUrl: { ok: true, value: "about:blank" }, frameElement: blocked },
			proxiedCrossOrigin: foreign,
		});
		for (const key of ["sandbox", "crossOrigin", "proxiedCrossOrigin", "nullCases"] as const) {
			expect(patched[key]).toEqual(control[key]);
		}
		expect(patched.nullCases).toEqual({
			detached: true,
			detachedWithSrcdoc: true,
			removedBefore: true,
			removedAfter: true,
			proxiedRemovedBefore: true,
			proxiedRemovedAfter: true,
			hidden: true,
			templateBefore: true,
			templateAfter: true,
		});
	}, 30_000);
});
