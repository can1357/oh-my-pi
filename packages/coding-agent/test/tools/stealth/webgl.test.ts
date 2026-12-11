import { describe, expect, it } from "bun:test";
import { buildStealthInjectionScriptForTest, STEALTH_SCRIPTS } from "@oh-my-pi/pi-coding-agent/tools/browser/launch";
import { browserFixture } from "../../helpers/Ucodingagen15";

/**
 * A software renderer is the case the patch exists for: its raw vendor/renderer name is
 * `Google Inc. (Google)` / SwiftShader, so the unmasked enums must come back as the platform
 * profile. On a truthful hardware GPU the patch rewrites nothing and the file would prove little.
 */
const SOFTWARE_RENDERER_ARGS = ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"];

/** The fallback pairs baked into the patch, keyed by the platform it detects. */
const PLATFORM_PROFILES = {
	android: { vendor: "Qualcomm", renderer: "Adreno (TM) 640" },
	ios: { vendor: "Apple Inc.", renderer: "Apple GPU" },
	mac: {
		vendor: "Google Inc. (Intel Inc.)",
		renderer: "ANGLE (Intel Inc., Intel(R) Iris(TM) Plus Graphics 640 OpenGL Engine, OpenGL 4.1)",
	},
	windows: {
		vendor: "Google Inc. (Intel)",
		renderer: "ANGLE (Intel, Intel(R) UHD Graphics 620 Direct3D11 vs_5_0 ps_5_0, D3D11)",
	},
	cros: {
		vendor: "Google Inc. (Intel)",
		renderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)",
	},
	linux: {
		vendor: "Google Inc. (Intel)",
		renderer: "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6)",
	},
} as const;

type PlatformKind = keyof typeof PLATFORM_PROFILES;

interface VersionReport {
	methods: Record<"getParameter" | "getShaderPrecisionFormat" | "getExtension" | "getSupportedExtensions", unknown>;
	methodDescriptors: unknown;
	prototypeOwnKeys: unknown;
	prototypeSymbols: unknown;
	parameters: unknown;
	invalidEnum: unknown;
	missingArgument: unknown;
	badReceiver: unknown;
	precisions: Array<{ values: unknown[] }>;
	extensions: Record<string, unknown> & { debug: Record<string, unknown> | null };
}

interface Report {
	platform: string;
	userAgentDataPlatform: string;
	userAgent: string;
	functionToString: { page: string };
	functionToStringDescriptor: unknown;
	versions: { webgl: VersionReport | null; webgl2: VersionReport | null };
}

const PATCHED = buildStealthInjectionScriptForTest([STEALTH_SCRIPTS.webgl]);
const CONTROL = buildStealthInjectionScriptForTest([]);

const PROBE = `//!world=main
(() => {
	const frame = document.body.appendChild(document.createElement("iframe"));
	frame.style.display = "none";
	// A fresh same-origin realm keeps the browser's own Function.prototype.toString, so a call
	// through it shows what the unwitting page would print for any function, patched or not.
	const pristineToString = frame.contentWindow.Function.prototype.toString;
	const pristine = (fn) => pristineToString.call(fn);

	const propertyShape = (descriptor) => {
		if (!descriptor) return null;
		return {
			kind: "value" in descriptor ? "data" : "accessor",
			writable: descriptor.writable,
			enumerable: descriptor.enumerable,
			configurable: descriptor.configurable,
			valueType: typeof descriptor.value,
			getType: typeof descriptor.get,
			setType: typeof descriptor.set,
		};
	};

	const methodShape = (fn) => ({
		pristine: pristine(fn),
		page: fn.toString(),
		name: fn.name,
		length: fn.length,
		ownKeys: Object.getOwnPropertyNames(fn).sort(),
		symbols: Object.getOwnPropertySymbols(fn).length,
		prototypeIsFunctionPrototype: Object.getPrototypeOf(fn) === Function.prototype,
		instanceofFunction: fn instanceof Function,
		nameDescriptor: propertyShape(Object.getOwnPropertyDescriptor(fn, "name")),
		lengthDescriptor: propertyShape(Object.getOwnPropertyDescriptor(fn, "length")),
	});

	const serialize = (value) => {
		if (value === null || typeof value !== "object") return value;
		if (ArrayBuffer.isView(value)) return { kind: value.constructor.name, values: Array.from(value) };
		if (Array.isArray(value)) return { kind: "array", values: value.slice() };
		return { kind: "object", text: String(value) };
	};

	// Representative native results: string, number, typed array, array, and a WebGL2-only parameter.
	const PARAMETERS = ["VERSION", "MAX_TEXTURE_SIZE", "MAX_VIEWPORT_DIMS", "COLOR_WRITEMASK", "MAX_3D_TEXTURE_SIZE"];
	const SHADER_TYPES = ["VERTEX_SHADER", "FRAGMENT_SHADER"];
	const PRECISION_TYPES = ["LOW_FLOAT", "HIGH_INT"];

	const describePrecision = (result) => {
		const values = [];
		let error = null;
		for (const key of ["rangeMin", "rangeMax", "precision"]) {
			try {
				values.push(result[key]);
			} catch (thrown) {
				values.push("throw:" + thrown.name);
				if (!error) error = thrown.name + ": " + thrown.message;
			}
		}
		return {
			values,
			error,
			ownKeys: Object.getOwnPropertyNames(result).sort(),
			symbols: Object.getOwnPropertySymbols(result).length,
			prototypeIsNative: Object.getPrototypeOf(result) === WebGLShaderPrecisionFormat.prototype,
			instanceofNative: result instanceof WebGLShaderPrecisionFormat,
			constructorIsNative: result.constructor === WebGLShaderPrecisionFormat,
			prototypeOwnKeys: Object.getOwnPropertyNames(Object.getPrototypeOf(result)).sort(),
		};
	};

	const describeVersion = (kind) => {
		const gl = document.createElement("canvas").getContext(kind);
		if (!gl) return null;
		const proto = Object.getPrototypeOf(gl);
		const Context = kind === "webgl" ? window.WebGLRenderingContext : window.WebGL2RenderingContext;

		const parameters = {};
		for (const name of PARAMETERS) {
			const pname = gl[name];
			if (pname === undefined) continue;
			let value;
			try {
				value = serialize(gl.getParameter(pname));
			} catch (thrown) {
				value = "throw:" + thrown.name;
			}
			parameters[name] = value;
		}

		// Native WebIDL conversion, missing-argument and brand-check behaviour.
		for (let drained = 0; drained < 8 && gl.getError() !== gl.NO_ERROR; drained += 1) {}
		const invalidValue = gl.getParameter(0x1234);
		const invalidError = gl.getError();
		const failure = (invoke) => {
			try {
				invoke();
				return null;
			} catch (thrown) {
				return thrown.constructor.name + ": " + thrown.message;
			}
		};
		const missingArgument = failure(() => Reflect.apply(gl.getParameter, gl, []));
		const badReceiver = failure(() => Reflect.apply(gl.getParameter, {}, [gl.VENDOR]));

		const precisions = [];
		for (const shader of SHADER_TYPES) {
			for (const type of PRECISION_TYPES) {
				const result = gl.getShaderPrecisionFormat(gl[shader], gl[type]);
				precisions.push({
					shader,
					type,
					...(result ? describePrecision(result) : { values: [], error: "no result", ownKeys: [], symbols: 0, prototypeIsNative: false, instanceofNative: false, constructorIsNative: false, prototypeOwnKeys: [] }),
				});
			}
		}

		const debug = gl.getExtension("WEBGL_debug_renderer_info");
		const anisotropic = gl.getExtension("EXT_texture_filter_anisotropic");

		return {
			contextPrototypeIsNative: Context ? proto === Context.prototype : false,
			contextInstanceofNative: Context ? gl instanceof Context : false,
			prototypeOwnKeys: Object.getOwnPropertyNames(proto).sort(),
			prototypeSymbols: Object.getOwnPropertySymbols(proto).map(String),
			methods: {
				getParameter: methodShape(proto.getParameter),
				getShaderPrecisionFormat: methodShape(proto.getShaderPrecisionFormat),
				getExtension: methodShape(proto.getExtension),
				getSupportedExtensions: methodShape(proto.getSupportedExtensions),
			},
			methodDescriptors: {
				getParameter: propertyShape(Object.getOwnPropertyDescriptor(proto, "getParameter")),
				getShaderPrecisionFormat: propertyShape(Object.getOwnPropertyDescriptor(proto, "getShaderPrecisionFormat")),
				getExtension: propertyShape(Object.getOwnPropertyDescriptor(proto, "getExtension")),
				getSupportedExtensions: propertyShape(Object.getOwnPropertyDescriptor(proto, "getSupportedExtensions")),
			},
			parameters,
			invalidEnum: { value: serialize(invalidValue), error: invalidError },
			missingArgument,
			badReceiver,
			precisions,
			extensions: {
				supported: gl.getSupportedExtensions(),
				debug: debug
					? {
							vendorEnum: debug.UNMASKED_VENDOR_WEBGL,
							rendererEnum: debug.UNMASKED_RENDERER_WEBGL,
							ownKeys: Object.getOwnPropertyNames(debug).sort(),
							prototypeIsObjectPrototype: Object.getPrototypeOf(debug) === Object.prototype,
							unmaskedVendor: serialize(gl.getParameter(debug.UNMASKED_VENDOR_WEBGL)),
							unmaskedRenderer: serialize(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL)),
						}
					: null,
				anisotropicStable: anisotropic !== null && gl.getExtension("EXT_texture_filter_anisotropic") === anisotropic,
				anisotropicKeys: anisotropic ? Object.getOwnPropertyNames(anisotropic).sort() : null,
				absentIsNull: gl.getExtension("KHR_absent_extension") === null,
				legacyVendor: serialize(gl.getParameter(gl.VENDOR)),
				legacyRenderer: serialize(gl.getParameter(gl.RENDERER)),
			},
		};
	};

	const report = {
		platform: String(navigator.platform || ""),
		userAgentDataPlatform: String(navigator.userAgentData?.platform || ""),
		userAgent: String(navigator.userAgent || ""),
		functionToString: methodShape(Function.prototype.toString),
		functionToStringDescriptor: propertyShape(Object.getOwnPropertyDescriptor(Function.prototype, "toString")),
		versions: { webgl: describeVersion("webgl"), webgl2: describeVersion("webgl2") },
	};
	frame.remove();
	return report;
})()`;

const fixture = browserFixture({ args: SOFTWARE_RENDERER_ARGS });

const probe = (scripts: string) => fixture.probe<Report>(PROBE, [scripts]);

let cached: Promise<{ patched: Report; control: Report }> | undefined;
function reports(): Promise<{ patched: Report; control: Report }> {
	cached ??= Promise.all([probe(PATCHED), probe(CONTROL)]).then(([patched, control]) => ({ patched, control }));
	return cached;
}

/** The platform kind the patch derives from `navigator.userAgentData.platform || navigator.platform` + UA. */
function platformKind(report: Report): PlatformKind {
	const text = `${report.userAgentDataPlatform || report.platform} ${report.userAgent}`.toLowerCase();
	if (text.includes("android")) return "android";
	if (text.includes("iphone") || text.includes("ipad") || text.includes("ipod")) return "ios";
	if (text.includes("mac")) return "mac";
	if (text.includes("win")) return "windows";
	if (text.includes("cros")) return "cros";
	return "linux";
}

function versionOf(report: Report, kind: "webgl" | "webgl2"): VersionReport {
	const version = report.versions[kind];
	if (!version) throw new Error(`${kind} context unavailable`);
	return version;
}

const NATIVE_METHOD = (name: string) => `function ${name}() { [native code] }`;

describe.skipIf(!fixture.available)("stealth webgl patch", () => {
	it.each(["webgl", "webgl2"] as const)(
		"changes only GPU identity and keeps %s native behavior",
		async kind => {
			const { patched, control } = await reports();
			const { vendor, renderer } = PLATFORM_PROFILES[platformKind(patched)];
			const actual = versionOf(patched, kind);
			const native = versionOf(control, kind);

			expect(native.extensions.debug).toMatchObject({
				unmaskedVendor: "Google Inc. (Google)",
				unmaskedRenderer: expect.stringContaining("SwiftShader"),
			});
			expect(actual.extensions).toEqual({
				...native.extensions,
				debug: {
					...native.extensions.debug,
					vendorEnum: 37445,
					rendererEnum: 37446,
					unmaskedVendor: vendor,
					unmaskedRenderer: renderer,
				},
				legacyVendor: "WebKit",
				legacyRenderer: "WebKit WebGL",
				anisotropicStable: true,
				absentIsNull: true,
			});
			for (const key of ["parameters", "invalidEnum", "missingArgument", "badReceiver", "precisions"] as const) {
				expect(actual[key]).toEqual(native[key]);
			}
			expect(actual).toMatchObject({ contextPrototypeIsNative: true, contextInstanceofNative: true });
			for (const precision of actual.precisions) {
				expect(precision).toMatchObject({ error: null, prototypeIsNative: true, instanceofNative: true });
				expect(precision.values.map(value => typeof value)).toEqual(["number", "number", "number"]);
			}
		},
		30_000,
	);

	it.each(["webgl", "webgl2"] as const)(
		"preserves %s method metadata and source in both realms",
		async kind => {
			const { patched, control } = await reports();
			const actual = versionOf(patched, kind);
			const native = versionOf(control, kind);
			for (const key of ["methodDescriptors", "prototypeOwnKeys", "prototypeSymbols", "methods"] as const) {
				expect(actual[key]).toEqual(native[key]);
			}
			for (const name of [
				"getParameter",
				"getShaderPrecisionFormat",
				"getExtension",
				"getSupportedExtensions",
			] as const) {
				const source = NATIVE_METHOD(name);
				expect(actual.methods[name]).toMatchObject({ name, pristine: source, page: source });
			}
			expect(patched.functionToStringDescriptor).toEqual(control.functionToStringDescriptor);
			expect(patched.functionToString).toEqual(control.functionToString);
			expect(patched.functionToString.page).toBe(NATIVE_METHOD("toString"));
		},
		30_000,
	);
});
