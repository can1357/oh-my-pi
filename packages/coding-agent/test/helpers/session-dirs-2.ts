import type { RedisSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";

export interface FakeRedis extends RedisSessionStorageClient {
	calls: { method: string; args: unknown[] }[];
	strings: Map<string, string>;
	hashes: Map<string, Map<string, string>>;
	/** Make the next call to `method` reject with `error`. */
	failNext(method: string, error: Error): void;
}

/**
 * Redis's glob-style `SCAN MATCH` (`stringmatchlen`): `*`, `?`, `[...]` with a
 * leading `^` and `a-z` ranges, and `\` taking the next character literally.
 */
function redisGlobMatch(pattern: string, key: string): boolean {
	let p = 0;
	let k = 0;
	for (; p < pattern.length; p++, k++) {
		const char = pattern[p];
		if (char === "*") {
			const rest = pattern.slice(p + 1);
			for (let from = k; from <= key.length; from++) if (redisGlobMatch(rest, key.slice(from))) return true;
			return false;
		}
		if (k >= key.length) return false;
		if (char === "[") {
			const negate = pattern[p + 1] === "^";
			let matched = false;
			for (p += negate ? 2 : 1; p < pattern.length && pattern[p] !== "]"; p++) {
				if (pattern[p] === "\\" && p + 1 < pattern.length) matched ||= pattern[++p] === key[k];
				else if (pattern[p + 1] === "-" && p + 2 < pattern.length) {
					const [low, high] = [pattern[p], pattern[p + 2]].sort();
					matched ||= key[k] >= low && key[k] <= high;
					p += 2;
				} else matched ||= pattern[p] === key[k];
			}
			if (matched === negate) return false;
		} else if (char !== "?") {
			const literal = char === "\\" && p + 1 < pattern.length ? pattern[++p] : char;
			if (literal !== key[k]) return false;
		}
	}
	return k === key.length;
}

/** In-memory Redis double covering only the surface RedisSessionStorage uses; records every call. */
export function createFakeRedis(): FakeRedis {
	const strings = new Map<string, string>();
	const hashes = new Map<string, Map<string, string>>();
	const calls: FakeRedis["calls"] = [];
	const failures = new Map<string, Error>();
	const getHash = (key: string) => {
		let h = hashes.get(key);
		if (!h) hashes.set(key, (h = new Map()));
		return h;
	};
	const op =
		<A extends unknown[], R>(method: string, fn: (...args: A) => R) =>
		async (...args: A) => {
			calls.push({ method, args });
			const error = failures.get(method);
			failures.delete(method);
			if (error) throw error;
			return fn(...args);
		};
	const appendTo = (key: string, value: string) => {
		const next = (strings.get(key) ?? "") + value;
		strings.set(key, next);
		return Buffer.byteLength(next, "utf-8");
	};

	return {
		calls,
		strings,
		hashes,
		failNext: (method, error) => void failures.set(method, error),
		send: op("send", (_command: string, args: string[]) => {
			const [script, keyCount] = args;
			const keys = args.slice(2, 2 + Number(keyCount));
			const argv = args.slice(2 + Number(keyCount));
			if (script.includes("OMP_WRITE_FULL")) {
				const [content, filePath, mtimeMs, hasTitle, title, expectedSize] = argv;
				const current = strings.get(keys[0]);
				const actualSize = current === undefined ? -1 : Buffer.byteLength(current, "utf-8");
				if (expectedSize !== "" && actualSize !== Number(expectedSize)) return [0, actualSize];
				strings.set(keys[0], content);
				getHash(keys[1]).set(filePath, mtimeMs);
				if (hasTitle === "1") getHash(keys[2]).set(filePath, title);
				else getHash(keys[2]).delete(filePath);
				return [1, Buffer.byteLength(content, "utf-8")];
			}
			if (script.includes("OMP_APPEND")) {
				getHash(keys[1]).set(argv[1], argv[2]);
				return appendTo(keys[0], argv[0]);
			}
			if (script.includes("OMP_UPDATE_TITLE")) {
				getHash(keys[0]).set(argv[0], argv[1]);
				getHash(keys[1]).set(argv[0], argv[2]);
				return 1;
			}
			if (script.includes("OMP_READ_INDEX")) {
				const content = strings.get(keys[0]);
				if (content === undefined) return [];
				return [
					Buffer.byteLength(content, "utf-8"),
					hashes.get(keys[1])?.get(argv[0]) ?? null,
					hashes.get(keys[2])?.get(argv[0]) ?? null,
				];
			}
			throw new Error("Unsupported Redis script");
		}),
		get: op("get", (key: string) => strings.get(key) ?? null),
		// ASCII-only fixtures: char offsets equal byte offsets; `end` is inclusive like GETRANGE.
		getrange: op("getrange", (key: string, start: number, end: number) =>
			(strings.get(key) ?? "").slice(start, end === -1 ? undefined : end + 1),
		),
		strlen: op("strlen", (key: string) => Buffer.byteLength(strings.get(key) ?? "", "utf-8")),
		set: op("set", (key: string, value: string) => void strings.set(key, value)),
		append: op("append", appendTo),
		del: op("del", (...keys: string[]) => keys.filter(k => strings.delete(k)).length),
		rename: op("rename", (src: string, dst: string) => {
			const value = strings.get(src);
			if (value === undefined) throw new Error("ERR no such key");
			strings.set(dst, value);
			strings.delete(src);
		}),
		scan: op("scan", (_cursor: string, ...rest: string[]): [string, string[]] => {
			const pattern = rest[rest.indexOf("MATCH") + 1];
			return ["0", [...strings.keys()].filter(key => redisGlobMatch(pattern, key))];
		}),
		hset: op("hset", (key: string, field: string, value: string) => void getHash(key).set(field, value)),
		hgetall: op("hgetall", (key: string) => Object.fromEntries(hashes.get(key) ?? [])),
		hdel: op("hdel", (key: string, ...fields: string[]) => fields.filter(f => hashes.get(key)?.delete(f)).length),
	};
}
