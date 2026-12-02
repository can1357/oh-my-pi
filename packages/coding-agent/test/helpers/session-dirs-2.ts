import type { RedisSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";

export interface FakeRedis extends RedisSessionStorageClient {
	calls: { method: string; args: unknown[] }[];
	strings: Map<string, string>;
	hashes: Map<string, Map<string, string>>;
	/** Make the next call to `method` reject with `error`. */
	failNext(method: string, error: Error): void;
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
	// A script that replaced a command fails as that command did, so `failNext` keeps the command's name.
	const checkFailure = (method: string) => {
		const error = failures.get(method);
		failures.delete(method);
		if (error) throw error;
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
			if (script.includes("OMP_MOVE")) {
				// As the script runs on a Redis 7 server: 0 when a no-replace destination exists.
				checkFailure("rename");
				const [srcKey, dstKey, metaKey, titleKey] = keys;
				const [src, dst, mtimeMs, noReplace] = argv;
				if (noReplace === "1" && strings.has(dstKey)) return 0;
				if (!strings.has(srcKey)) throw new Error("ERR no such key");
				strings.set(dstKey, strings.get(srcKey) as string);
				if (srcKey !== dstKey) strings.delete(srcKey);
				getHash(metaKey).delete(src);
				getHash(metaKey).set(dst, mtimeMs);
				const title = getHash(titleKey).get(src);
				getHash(titleKey).delete(src);
				if (title !== undefined) getHash(titleKey).set(dst, title);
				else getHash(titleKey).delete(dst);
				return 1;
			}
			if (script.includes("OMP_REMOVE")) {
				checkFailure("del");
				const [metaKey, titleKey] = keys;
				const [filePrefix, pattern, ...paths] = argv;
				if (pattern) {
					// The pattern is an escaped key prefix followed by `*`.
					const keyPrefix = pattern.slice(0, -1).replace(/\\(.)/g, "$1");
					for (const key of strings.keys()) {
						if (key.startsWith(keyPrefix)) paths.push(key.slice(filePrefix.length));
					}
				}
				for (const filePath of paths) {
					strings.delete(filePrefix + filePath);
					getHash(metaKey).delete(filePath);
					getHash(titleKey).delete(filePath);
				}
				return paths.length;
			}
			if (script.includes("OMP_READ_FROM")) {
				// As the script runs on a Redis 7 server: the size and a byte range from one read.
				checkFailure("getrange");
				const value = strings.get(keys[0]);
				if (value === undefined) return null;
				const bytes = Buffer.from(value, "utf-8");
				const from = Number(argv[0]);
				const take = Math.min(bytes.length - from, argv[1] === "" ? bytes.length : Number(argv[1]));
				return [bytes.length, take <= 0 ? "" : bytes.subarray(from, from + take).toString("utf-8")];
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
		scan: op("scan", (_cursor: string, ...rest: string[]): [string, string[]] => {
			const prefix = rest[rest.indexOf("MATCH") + 1].replace(/\*$/, "");
			return ["0", [...strings.keys()].filter(k => k.startsWith(prefix))];
		}),
		hgetall: op("hgetall", (key: string) => Object.fromEntries(hashes.get(key) ?? [])),
	};
}
