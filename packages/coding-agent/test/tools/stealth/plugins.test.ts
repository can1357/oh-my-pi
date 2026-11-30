import { describe, expect, it } from "bun:test";
import { buildStealthInjectionScriptForTest, STEALTH_SCRIPTS } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { browserFixture } from "../../helpers/Ucodingagen15";

/** The fabricated plugin set, in order. */
const PLUGIN_NAMES = ["Chrome PDF Plugin", "Chrome PDF Viewer", "Native Client"];
const PLUGIN_FILENAMES = ["internal-pdf-viewer", "mhjfbmdgcfjbbpaeojofohoefgiehjai", "internal-nacl-plugin"];
const PLUGIN_DESCRIPTIONS = ["Portable Document Format", "", ""];
const MIME_TYPE_TYPES = [
	"application/pdf",
	"application/x-google-chrome-pdf",
	"application/x-nacl",
	"application/x-pnacl",
];
const PLUGIN_MIME_TYPES = [
	["application/x-google-chrome-pdf"],
	["application/pdf"],
	["application/x-nacl", "application/x-pnacl"],
];

/**
 * An engine that reports no plugin support at all: the guard's `!("plugins" in navigator)` branch.
 * The native accessors are configurable, so removing them is what a stripped-down embedder looks like.
 */
const NO_PLUGIN_ACCESSORS = `//!world=main
(() => {
	delete Navigator.prototype.plugins;
	delete Navigator.prototype.mimeTypes;
})()`;

/** An engine whose PluginArray exists but is empty: the guard's `navigator.plugins.length === 0` branch. */
const EMPTY_PLUGIN_ARRAYS = `//!world=main
(() => {
	const empty = proto => Object.create(proto, {
		length: { value: 0, writable: false, enumerable: false, configurable: true },
	});
	Object.defineProperty(Navigator.prototype, "plugins", {
		get() { return empty(PluginArray.prototype); },
		enumerable: true,
		configurable: true,
	});
	Object.defineProperty(Navigator.prototype, "mimeTypes", {
		get() { return empty(MimeTypeArray.prototype); },
		enumerable: true,
		configurable: true,
	});
})()`;

/** An engine that reports no plugins because PDF viewing is unavailable. */
const PDF_VIEWING_OFF = `//!world=main
(() => {
	delete Navigator.prototype.plugins;
	delete Navigator.prototype.mimeTypes;
	const descriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, "pdfViewerEnabled");
	Object.defineProperty(Navigator.prototype, "pdfViewerEnabled", {
		get: () => false,
		enumerable: descriptor ? descriptor.enumerable : true,
		configurable: true,
	});
})()`;

interface FunctionReport {
	label: string;
	name: string;
}

interface PluginsReport {
	pluginMimeTypes: string[][];
	mimeTypeTypes: string[];
	mimeEnabledNames: (string | null)[];
	tags: unknown;
	instances: Record<string, boolean>;
	prototypes: Record<string, boolean>;
	iteration: unknown;
	access: { itemFractional: string };
	shape: unknown;
	descriptors: unknown;
	functions: FunctionReport[];
	prototypeFunctions: Record<string, FunctionReport>;
	errors: Record<string, unknown>;
	methods: Record<string, unknown>;
	consistency: { mimeEnabledIsPlugin: boolean[][]; enabledShared: boolean };
	getter: { reflectSource: string; reflectPristine: string; mimeReflectSource: string };
}

const PROBE = `//!world=main
(() => {
	const frame = document.body.appendChild(document.createElement("iframe"));
	const pristineToString = frame.contentWindow.Function.prototype.toString;
	const pristine = fn => pristineToString.call(fn);
	const attempt = (fn) => {
		try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
	};
	const describe = (obj, prop) => {
		const d = Object.getOwnPropertyDescriptor(obj, prop);
		if (d === undefined) return null;
		return { writable: d.writable, enumerable: d.enumerable, configurable: d.configurable, kind: "value" in d ? "value" : "accessor" };
	};
	const report = (label, fn) => ({ label, name: fn.name, length: fn.length, page: fn.toString(), pristine: pristine(fn) });

	// Captured first: the tampering patch only registers an accessor's source the first time
	// Object.getOwnPropertyDescriptor hands it out, so Reflect is the unmasked path.
	const reflectPlugins = Reflect.getOwnPropertyDescriptor(Navigator.prototype, "plugins");
	const reflectMimeTypes = Reflect.getOwnPropertyDescriptor(Navigator.prototype, "mimeTypes");
	// Read the sources now: a later Object.getOwnPropertyDescriptor call registers the getter in
	// the toString mask, after which the same function prints as native everywhere.
	const reflectSources = {
		plugins: reflectPlugins.get.toString(),
		pluginsPristine: pristine(reflectPlugins.get),
		pluginsName: reflectPlugins.get.name,
		mimeTypes: reflectMimeTypes.get.toString(),
	};

	const plugins = navigator.plugins;
	const mimeTypes = navigator.mimeTypes;
	const enabledPlugin = mime => (mime.enabledPlugin ? mime.enabledPlugin : null);
	const tag = value => Object.prototype.toString.call(value);
	const ownNames = value => Object.getOwnPropertyNames(value);
	const keys = value => Object.keys(value);
	const listed = (value, read) => Array.from({ length: value.length }, (_, index) => read(value[index], index));

	return {
		pluginsLength: plugins.length,
		mimeTypesLength: mimeTypes.length,
		pluginNames: listed(plugins, plugin => plugin.name),
		pluginFilenames: listed(plugins, plugin => plugin.filename),
		pluginDescriptions: listed(plugins, plugin => plugin.description),
		pluginLengths: listed(plugins, plugin => plugin.length),
		pluginMimeTypes: listed(plugins, plugin => listed(plugin, mime => mime.type)),
		mimeTypeTypes: listed(mimeTypes, mime => mime.type),
		mimeTypeSuffixes: listed(mimeTypes, mime => mime.suffixes),
		mimeEnabledNames: listed(mimeTypes, mime => (enabledPlugin(mime) ? enabledPlugin(mime).name : null)),
		tags: { plugins: tag(plugins), plugin: tag(plugins[0]), mimeTypes: tag(mimeTypes), mimeType: tag(mimeTypes[0]) },
		instances: {
			plugins: plugins instanceof PluginArray,
			plugin: plugins[0] instanceof Plugin,
			mimeTypes: mimeTypes instanceof MimeTypeArray,
			mimeType: mimeTypes[0] instanceof MimeType,
			pluginCtor: plugins[0].constructor === Plugin,
			mimeCtor: mimeTypes[0].constructor === MimeType,
		},
		prototypes: {
			plugins: Object.getPrototypeOf(plugins) === PluginArray.prototype,
			plugin: Object.getPrototypeOf(plugins[0]) === Plugin.prototype,
			mimeTypes: Object.getPrototypeOf(mimeTypes) === MimeTypeArray.prototype,
			mimeType: Object.getPrototypeOf(mimeTypes[0]) === MimeType.prototype,
		},
		iteration: {
			arrayFromPlugins: Array.from(plugins).map(plugin => plugin.name),
			arrayFromMimeTypes: Array.from(mimeTypes).map(mime => mime.type),
			forOfPlugins: (() => { let count = 0; for (const _ of plugins) count += 1; return count; })(),
			spreadPlugins: [...plugins].length,
			forOfMimeTypes: (() => { let count = 0; for (const _ of mimeTypes) count += 1; return count; })(),
			spreadMimeTypes: [...mimeTypes].length,
			arrayFromPlugin: Array.from(plugins[2]).map(mime => mime.type),
			forOfPlugin: (() => { let count = 0; for (const _ of plugins[2]) count += 1; return count; })(),
		},
		access: {
			index0: plugins[0].name,
			index2: plugins[2].name,
			outOfRange: plugins[3] === undefined,
			negativeIndex: plugins[-1] === undefined,
			named: plugins["Chrome PDF Viewer"] === plugins[1],
			namedItem: plugins.namedItem("Native Client") && plugins.namedItem("Native Client").name,
			item0: plugins.item(0).name,
			item2: plugins.item(2).name,
			itemOutOfRange: plugins.item(99),
			itemStringIndex: plugins.item("1").name,
			itemNegative: plugins.item(-1),
			itemFractional: plugins.item(1.5) && plugins.item(1.5).name,
				refreshResult: attempt(() => plugins.refresh()),
		},
		shape: {
			pluginMimeOwnNames: ownNames(plugins[0]).filter(name => name.includes("/")),
			mimeOwnNames: ownNames(mimeTypes[0]),
			mimeKeys: keys(mimeTypes[0]),
			pluginsOwnNames: ownNames(plugins),
			pluginsKeys: keys(plugins),
			mimeTypesOwnNames: ownNames(mimeTypes),
			mimeTypesKeys: keys(mimeTypes),
			hasOwnLength: Object.prototype.hasOwnProperty.call(plugins, "length"),
			lengthDescriptor: describe(plugins, "length"),
			json: JSON.stringify(plugins),
			stable: navigator.plugins === plugins && navigator.mimeTypes === mimeTypes,
		},
		descriptors: {
			index: describe(plugins, "0"),
			pluginIndex: describe(plugins[0], "0"),
			pluginMimeNamed: describe(plugins[0], "application/x-google-chrome-pdf"),
			namedPlugin: describe(plugins, "Chrome PDF Plugin"),
			namedMimeType: describe(mimeTypes, "application/pdf"),
			navigatorPlugins: {
				enumerable: reflectPlugins.enumerable,
				configurable: reflectPlugins.configurable,
				kind: "accessor",
			},
			navigatorMimeTypes: {
				enumerable: reflectMimeTypes.enumerable,
				configurable: reflectMimeTypes.configurable,
				kind: "accessor",
			},
		},
		functions: [
			report("plugins.item", plugins.item),
			report("plugins.namedItem", plugins.namedItem),
			report("plugins.refresh", plugins.refresh),
			report("mimeTypes.item", mimeTypes.item),
			report("mimeTypes.namedItem", mimeTypes.namedItem),
		],
		prototypeFunctions: {
			item: report("PluginArray.prototype.item", PluginArray.prototype.item),
			refresh: report("PluginArray.prototype.refresh", PluginArray.prototype.refresh),
		},
		errors: {
			itemNoArg: attempt(() => plugins.item()),
			namedItemNoArg: attempt(() => plugins.namedItem()),
			mimeItemNoArg: attempt(() => mimeTypes.item()),
			mimeNamedItemNoArg: attempt(() => mimeTypes.namedItem()),
			itemBrand: attempt(() => plugins.item.call({}, 0).name),
			protoItemBrand: attempt(() => PluginArray.prototype.item.call({}, 0)),
			namedItemCoercion: attempt(() => {
				const found = plugins.namedItem(new String("Chrome PDF Viewer"));
				return found && found.name;
			}),
			getterBrand: attempt(() => Object.getOwnPropertyDescriptor(Navigator.prototype, "plugins").get.call({}) === plugins),
		},
		methods: {
			pluginItem: attempt(() => plugins[0].item(0).type),
			pluginNamedItem: attempt(() => plugins[0].namedItem("application/x-google-chrome-pdf").type),
			pluginLengthGetter: attempt(() => Object.getOwnPropertyDescriptor(Plugin.prototype, "length").get.call(plugins[0])),
			mimeTypeGetter: attempt(() => Object.getOwnPropertyDescriptor(MimeType.prototype, "type").get.call(mimeTypes[0])),
			arrayLengthGetter: attempt(() => Object.getOwnPropertyDescriptor(PluginArray.prototype, "length").get.call(plugins)),
		},
		consistency: {
			mimeEnabledIsPlugin: listed(mimeTypes, mime => listed(plugins, plugin => mime.enabledPlugin === plugin)),
			enabledShared: mimeTypes[0].enabledPlugin === mimeTypes[1].enabledPlugin,
			pluginMimeSelf: plugins[0][0].enabledPlugin === plugins[0],
			pluginNamedMimeSame: plugins[0]["application/x-google-chrome-pdf"] === mimeTypes["application/x-google-chrome-pdf"],
			pdfViewerEnabled: navigator.pdfViewerEnabled,
		},
		getter: {
			reflectSource: reflectSources.plugins,
			reflectPristine: reflectSources.pluginsPristine,
			reflectName: reflectSources.pluginsName,
			objectSource: Object.getOwnPropertyDescriptor(Navigator.prototype, "plugins").get.toString(),
			objectName: Object.getOwnPropertyDescriptor(Navigator.prototype, "plugins").get.name,
			mimeReflectSource: reflectSources.mimeTypes,
		},
	};
})()`;

const GUARD_PROBE = `//!world=main
(() => {
	const plugins = navigator.plugins;
	const mimeTypes = navigator.mimeTypes;
	const attempt = (fn) => { try { return fn(); } catch { return null; } };
	return {
		pluginCount: plugins.length,
		pluginNames: Array.from({ length: plugins.length }, (_, index) => plugins[index].name),
		mimeTypeTypes: Array.from({ length: mimeTypes.length }, (_, index) => mimeTypes[index].type),
		itemIdentity: plugins.item === PluginArray.prototype.item,
		itemIdentityMime: mimeTypes.item === MimeTypeArray.prototype.item,
		getterName: Object.getOwnPropertyDescriptor(Navigator.prototype, "plugins").get.name,
		getterSource: Object.getOwnPropertyDescriptor(Navigator.prototype, "plugins").get.toString(),
		pluginItem: attempt(() => plugins[0].item(0).type),
		indexWritable: Object.getOwnPropertyDescriptor(plugins, "0").writable,
		pdfViewerEnabled: navigator.pdfViewerEnabled,
	};
})()`;

const PDF_OFF_PROBE = `//!world=main
(() => ({
	pdfViewerEnabled: navigator.pdfViewerEnabled,
	pluginNames: Array.from({ length: navigator.plugins.length }, (_, index) => navigator.plugins[index].name),
	mimeTypeTypes: Array.from({ length: navigator.mimeTypes.length }, (_, index) => navigator.mimeTypes[index].type),
}))()`;

const CONTROL_PROBE = `//!world=main
(() => ({
	pluginsType: typeof navigator.plugins,
	mimeTypesType: typeof navigator.mimeTypes,
	pluginsLength: navigator.plugins ? navigator.plugins.length : null,
	mimeTypesLength: navigator.mimeTypes ? navigator.mimeTypes.length : null,
}))()`;

interface NativeSnapshot {
	pluginNames: string[];
	mimeTypeTypes: string[];
	indexWritable: boolean;
	pluginItem: string | null;
	enabledShared: boolean | null;
	namedItemCoerces: boolean;
	itemFractional: string | null;
}

const NATIVE_PROBE = `//!world=main
(() => {
	const plugins = navigator.plugins;
	const mimeTypes = navigator.mimeTypes;
	const attempt = (fn) => { try { return { ok: true, value: fn() }; } catch { return { ok: false }; } };
	return {
		pluginNames: Array.from({ length: plugins.length }, (_, index) => plugins[index].name),
		mimeTypeTypes: Array.from({ length: mimeTypes.length }, (_, index) => mimeTypes[index].type),
		indexWritable: Object.getOwnPropertyDescriptor(plugins, "0").writable,
		pluginItem: attempt(() => plugins[0].item(0).type).value ?? null,
		enabledShared: mimeTypes.length > 1 ? mimeTypes[0].enabledPlugin === mimeTypes[1].enabledPlugin : null,
		namedItemCoerces: attempt(() => plugins.namedItem(new String(plugins[0].name)).name).ok,
		itemFractional: attempt(() => plugins.item(1.5).name).value ?? null,
	};
})()`;

const fixture = browserFixture();

const patch = buildStealthInjectionScriptForTest([STEALTH_SCRIPTS.plugins]);
const control = buildStealthInjectionScriptForTest([]);
let synthesized: Promise<PluginsReport> | undefined;
const patched = () => (synthesized ??= fixture.probe<PluginsReport>(PROBE, [NO_PLUGIN_ACCESSORS, patch]));

const accessor = "function get plugins() { [native code] }";
const namedDescriptor = { writable: false, enumerable: false, configurable: true, kind: "value" };

describe.skipIf(!fixture.available)("stealth plugins patch", () => {
	it.each([
		{ label: "missing", setup: NO_PLUGIN_ACCESSORS, type: "undefined", length: null },
		{ label: "empty", setup: EMPTY_PLUGIN_ARRAYS, type: "object", length: 0 },
	])(
		"supplies consistent PDF and MIME arrays when the native arrays are $label",
		async ({ setup, type, length }) => {
			const native = await fixture.probe(CONTROL_PROBE, [setup, control]);
			expect(native).toEqual({
				pluginsType: type,
				mimeTypesType: type,
				pluginsLength: length,
				mimeTypesLength: length,
			});
			const report =
				setup === NO_PLUGIN_ACCESSORS ? await patched() : await fixture.probe<PluginsReport>(PROBE, [setup, patch]);
			expect(report).toMatchObject({
				pluginsLength: 3,
				mimeTypesLength: 4,
				pluginNames: PLUGIN_NAMES,
				pluginFilenames: PLUGIN_FILENAMES,
				pluginDescriptions: PLUGIN_DESCRIPTIONS,
				pluginLengths: [1, 1, 2],
				pluginMimeTypes: PLUGIN_MIME_TYPES,
				mimeTypeTypes: MIME_TYPE_TYPES,
				mimeTypeSuffixes: ["pdf", "pdf", "", ""],
				mimeEnabledNames: ["Chrome PDF Viewer", "Chrome PDF Plugin", "Native Client", "Native Client"],
			});
			for (const [index, type] of report.mimeTypeTypes.entries()) {
				const owner = PLUGIN_NAMES.indexOf(report.mimeEnabledNames[index] ?? "");
				expect(report.pluginMimeTypes[owner]).toContain(type);
			}
			expect(report.consistency).toMatchObject({
				pdfViewerEnabled: true,
				pluginNamedMimeSame: true,
				pluginMimeSelf: false,
			});
			expect(report.consistency.mimeEnabledIsPlugin).toEqual(
				MIME_TYPE_TYPES.map(() => PLUGIN_NAMES.map(() => false)),
			);
		},
		30_000,
	);

	it("has the expected native-facing index, name, enumeration and arity behavior", async () => {
		const report = await patched();
		expect(report.tags).toEqual({
			plugins: "[object PluginArray]",
			plugin: "[object Plugin]",
			mimeTypes: "[object MimeTypeArray]",
			mimeType: "[object MimeType]",
		});
		expect(Object.values(report.instances)).toEqual(Array(6).fill(true));
		expect(Object.values(report.prototypes)).toEqual(Array(4).fill(true));
		expect(report.iteration).toEqual({
			arrayFromPlugins: PLUGIN_NAMES,
			arrayFromMimeTypes: MIME_TYPE_TYPES,
			forOfPlugins: 3,
			spreadPlugins: 3,
			forOfMimeTypes: 4,
			spreadMimeTypes: 4,
			arrayFromPlugin: PLUGIN_MIME_TYPES[2],
			forOfPlugin: 2,
		});
		expect(report.access).toMatchObject({
			index0: PLUGIN_NAMES[0],
			index2: PLUGIN_NAMES[2],
			outOfRange: true,
			negativeIndex: true,
			named: true,
			namedItem: PLUGIN_NAMES[2],
			item0: PLUGIN_NAMES[0],
			item2: PLUGIN_NAMES[2],
			itemOutOfRange: null,
			itemStringIndex: PLUGIN_NAMES[1],
			itemNegative: null,
			refreshResult: { ok: true },
		});
		expect(report.shape).toMatchObject({
			pluginMimeOwnNames: PLUGIN_MIME_TYPES[0],
			mimeOwnNames: [],
			mimeKeys: [],
			pluginsOwnNames: ["0", "1", "2", ...PLUGIN_NAMES],
			mimeTypesOwnNames: ["0", "1", "2", "3", ...MIME_TYPE_TYPES],
			pluginsKeys: ["0", "1", "2"],
			mimeTypesKeys: ["0", "1", "2", "3"],
			hasOwnLength: false,
			lengthDescriptor: null,
			stable: true,
			json: '{"0":{"0":{}},"1":{"0":{}},"2":{"0":{},"1":{}}}',
		});
		for (const [key, method, owner] of [
			["itemNoArg", "item", "PluginArray"],
			["namedItemNoArg", "namedItem", "PluginArray"],
			["mimeItemNoArg", "item", "MimeTypeArray"],
			["mimeNamedItemNoArg", "namedItem", "MimeTypeArray"],
		] as const) {
			expect(report.errors[key]).toEqual({
				ok: false,
				error: `Failed to execute '${method}' on '${owner}': 1 argument required, but only 0 present.`,
			});
		}
	}, 30_000);

	it("keeps native reflection of the supplied accessors and methods", async () => {
		const report = await patched();
		for (const fn of report.functions) {
			const name = fn.label.split(".").at(-1);
			expect(fn).toMatchObject({
				name,
				length: name === "refresh" ? 0 : 1,
				page: `function ${name}() { [native code] }`,
				pristine: expect.stringMatching(/\[native code\] \}$/),
			});
		}
		for (const fn of Object.values(report.prototypeFunctions)) {
			const source = `function ${fn.name}() { [native code] }`;
			expect(fn).toMatchObject({ page: source, pristine: source });
		}
		expect(report.descriptors).toMatchObject({
			namedPlugin: namedDescriptor,
			namedMimeType: namedDescriptor,
			pluginMimeNamed: namedDescriptor,
			navigatorPlugins: { enumerable: true, configurable: true, kind: "accessor" },
		});
		expect(report.getter).toMatchObject({
			reflectName: "get plugins",
			objectName: "get plugins",
			objectSource: accessor,
		});
		for (const observation of ["reflectSource", "reflectPristine", "mimeReflectSource"] as const) {
			expect(report.getter[observation]).not.toContain("return value");
		}
	}, 30_000);

	it("supplies PDF types independently of the PDF viewing flag", async () => {
		const report = await fixture.probe(PDF_OFF_PROBE, [PDF_VIEWING_OFF, patch]);
		expect(report).toMatchObject({
			pdfViewerEnabled: false,
			pluginNames: PLUGIN_NAMES,
			mimeTypeTypes: expect.arrayContaining(["application/pdf"]),
		});
	}, 30_000);

	it("leaves a browser that already reports plugins untouched", async () => {
		const native = await fixture.probe(GUARD_PROBE, []);
		const report = await fixture.probe(GUARD_PROBE, [patch]);
		expect(report).toEqual(native);
		expect(report).toMatchObject({
			itemIdentity: true,
			itemIdentityMime: true,
			getterName: "get plugins",
			getterSource: accessor,
		});
	}, 30_000);

	it("distinguishes the synthesized objects from native receiver and coercion behavior", async () => {
		const report = await patched();
		const native = await fixture.probe<NativeSnapshot>(NATIVE_PROBE, []);
		const indexed = { ...namedDescriptor, writable: true, enumerable: true };
		expect(report.descriptors).toMatchObject({ index: indexed, pluginIndex: indexed });
		for (const attempt of Object.values(report.methods))
			expect(attempt).toEqual({ ok: false, error: "Illegal invocation" });
		expect(report.errors).toMatchObject({
			itemBrand: { ok: true, value: PLUGIN_NAMES[0] },
			protoItemBrand: { ok: false },
			getterBrand: { ok: true, value: true },
			namedItemCoercion: { ok: true, value: null },
		});
		expect(report.access.itemFractional).toBe(PLUGIN_NAMES[0]);
		expect(report.consistency.enabledShared).toBe(false);
		expect(native).toMatchObject({
			indexWritable: false,
			pluginItem: "application/pdf",
			namedItemCoerces: true,
			itemFractional: "Chrome PDF Viewer",
			enabledShared: true,
		});
		expect(native.pluginNames).not.toContain("Native Client");
		expect(native.mimeTypeTypes).not.toContain("application/x-nacl");
		expect(native.mimeTypeTypes).toContain("text/pdf");
	}, 30_000);
});
