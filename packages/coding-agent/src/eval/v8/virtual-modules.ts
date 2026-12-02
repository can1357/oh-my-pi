/**
 * Pure-JS virtual built-in modules exposed inside the V8 sandbox.
 *
 * These modules perform zero host I/O and never leak host environment state
 * (such as `process.cwd()`). They allow both direct cell imports
 * (`import * as path from "node:path"`) and pure-logic local modules that
 * depend on `node:path` to execute inside the V8 isolate.
 */

const VIRTUAL_NODE_PATH_SOURCE = `
export const sep = "/";
export const delimiter = ":";

function normalizeStringPosix(path, allowAboveRoot) {
	let res = "";
	let lastSegmentLength = 0;
	let lastSlash = -1;
	let dots = 0;
	let code = 0;
	for (let i = 0; i <= path.length; ++i) {
		if (i < path.length) code = path.charCodeAt(i);
		else if (code === 47) break;
		else code = 47;
		if (code === 47) {
			if (lastSlash === i - 1 || dots === 1) {
				// NOOP
			} else if (dots === 2) {
				if (
					res.length < 2 ||
					lastSegmentLength !== 2 ||
					res.charCodeAt(res.length - 1) !== 46 ||
					res.charCodeAt(res.length - 2) !== 46
				) {
					if (res.length > 2) {
						const lastSlashIndex = res.lastIndexOf("/");
						if (lastSlashIndex === -1) {
							res = "";
							lastSegmentLength = 0;
						} else {
							res = res.slice(0, lastSlashIndex);
							lastSegmentLength = res.length - 1 - res.lastIndexOf("/");
						}
						lastSlash = i;
						dots = 0;
						continue;
					} else if (res.length !== 0) {
						res = "";
						lastSegmentLength = 0;
						lastSlash = i;
						dots = 0;
						continue;
					}
				}
				if (allowAboveRoot) {
					res += res.length > 0 ? "/.." : "..";
					lastSegmentLength = 2;
				}
			} else {
				if (res.length > 0) res += "/" + path.slice(lastSlash + 1, i);
				else res = path.slice(lastSlash + 1, i);
				lastSegmentLength = i - lastSlash - 1;
			}
			lastSlash = i;
			dots = 0;
		} else if (code === 46 && dots !== -1) {
			++dots;
		} else {
			dots = -1;
		}
	}
	return res;
}

export function isAbsolute(p) {
	return typeof p === "string" && p.length > 0 && p.charCodeAt(0) === 47;
}

export function normalize(p) {
	if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
	if (p.length === 0) return ".";
	const abs = p.charCodeAt(0) === 47;
	const trailingSeparator = p.charCodeAt(p.length - 1) === 47;
	let out = normalizeStringPosix(p, !abs);
	if (out.length === 0) {
		if (abs) return "/";
		return trailingSeparator ? "./" : ".";
	}
	if (trailingSeparator) out += "/";
	return abs ? "/" + out : out;
}

export function join(...args) {
	if (args.length === 0) return ".";
	let joined;
	for (let i = 0; i < args.length; ++i) {
		const arg = args[i];
		if (typeof arg !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
		if (arg.length > 0) joined = joined === undefined ? arg : joined + "/" + arg;
	}
	return joined === undefined ? "." : normalize(joined);
}

export function resolve(...args) {
	let resolvedPath = "";
	let resolvedAbsolute = false;
	for (let i = args.length - 1; i >= 0 && !resolvedAbsolute; i--) {
		const p = args[i];
		if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
		if (p.length === 0) continue;
		resolvedPath = p + "/" + resolvedPath;
		resolvedAbsolute = p.charCodeAt(0) === 47;
	}
	resolvedPath = normalizeStringPosix(resolvedPath, !resolvedAbsolute);
	if (resolvedAbsolute) return "/" + resolvedPath;
	return resolvedPath.length > 0 ? "/" + resolvedPath : "/";
}

export function dirname(p) {
	if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
	if (p.length === 0) return ".";
	const hasRoot = p.charCodeAt(0) === 47;
	let end = -1;
	let matchedSlash = true;
	for (let i = p.length - 1; i >= 1; --i) {
		if (p.charCodeAt(i) === 47) {
			if (!matchedSlash) {
				end = i;
				break;
			}
		} else {
			matchedSlash = false;
		}
	}
	if (end === -1) return hasRoot ? "/" : ".";
	if (hasRoot && end === 1) return "//";
	return p.slice(0, end);
}

export function basename(p, suffix) {
	if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
	let start = 0;
	let end = -1;
	let matchedSlash = true;
	for (let i = p.length - 1; i >= 0; --i) {
		if (p.charCodeAt(i) === 47) {
			if (!matchedSlash) {
				start = i + 1;
				break;
			}
		} else if (end === -1) {
			matchedSlash = false;
			end = i + 1;
		}
	}
	if (end === -1) return "";
	const base = p.slice(start, end);
	if (typeof suffix === "string" && suffix.length > 0 && base.endsWith(suffix) && base !== suffix) {
		return base.slice(0, base.length - suffix.length);
	}
	return base;
}

export function extname(p) {
	if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
	const base = basename(p);
	const dot = base.lastIndexOf(".");
	return dot <= 0 ? "" : base.slice(dot);
}

export function relative(from, to) {
	if (typeof from !== "string" || typeof to !== "string") {
		throw new TypeError("The \\"path\\" argument must be of type string");
	}
	const f = resolve(from);
	const t = resolve(to);
	if (f === t) return "";
	const fromParts = f.split("/").filter(Boolean);
	const toParts = t.split("/").filter(Boolean);
	let common = 0;
	while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
		common++;
	}
	const ups = new Array(fromParts.length - common).fill("..");
	return [...ups, ...toParts.slice(common)].join("/");
}

export function parse(p) {
	if (typeof p !== "string") throw new TypeError("The \\"path\\" argument must be of type string");
	const root = isAbsolute(p) ? "/" : "";
	const base = basename(p);
	const ext = extname(base);
	const name = ext ? base.slice(0, -ext.length) : base;
	const dir = p.length === 0 ? "" : dirname(p) === "." && !p.startsWith(".") ? "" : dirname(p);
	return { root, dir, base, ext, name };
}

export function format(obj) {
	if (obj === null || typeof obj !== "object") {
		throw new TypeError("The \\"pathObject\\" argument must be of type object");
	}
	const dir = obj.dir || obj.root || "";
	const base = obj.base || (obj.name || "") + (obj.ext || "");
	if (!dir) return base;
	return dir === obj.root ? dir + base : dir + "/" + base;
}

export const posix = {
	sep,
	delimiter,
	isAbsolute,
	normalize,
	join,
	resolve,
	dirname,
	basename,
	extname,
	relative,
	parse,
	format,
};
posix.posix = posix;

export default posix;
`;

export function resolveVirtualV8Module(specifier: string): { key: string; source: string } | null {
	const trimmed = specifier.trim();
	if (trimmed === "node:path" || trimmed === "path" || trimmed === "node:path/posix" || trimmed === "path/posix") {
		return { key: "virtual:node:path", source: VIRTUAL_NODE_PATH_SOURCE };
	}
	return null;
}
