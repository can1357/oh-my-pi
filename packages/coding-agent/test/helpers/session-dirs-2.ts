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

	const redis: FakeRedis = {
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
			// With no path-index mark, the move and delete scripts run RENAME or DEL on the file keys
			// and leave the metadata to the caller. They run them through this double's `rename` and
			// `del`, so `failNext("rename")` and `failNext("del")` still fail the operation.
			if (script.includes("OMP_MOVE")) {
				// [source, destination, mtime hash, title hash, mark, path set, size hash]
				if (strings.has(keys[4])) throw new Error("Unsupported Redis script: this double keeps no path index");
				return redis.rename(keys[0], keys[1]).then(() => [0]);
			}
			if (script.includes("OMP_REMOVE")) {
				// [mtime hash, title hash, ...file keys, mark, path set, size hash]
				if (strings.has(keys[keys.length - 3]))
					throw new Error("Unsupported Redis script: this double keeps no path index");
				return redis.del(...keys.slice(2, -3)).then(() => [0]);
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
			// Deleting first keeps the value of a rename onto its own key, as Redis does.
			strings.delete(src);
			strings.set(dst, value);
		}),
		scan: op("scan", (_cursor: string, ...rest: string[]): [string, string[]] => {
			const prefix = rest[rest.indexOf("MATCH") + 1].replace(/\*$/, "");
			return ["0", [...strings.keys()].filter(k => k.startsWith(prefix))];
		}),
		hset: op("hset", (key: string, field: string, value: string) => void getHash(key).set(field, value)),
		hgetall: op("hgetall", (key: string) => Object.fromEntries(hashes.get(key) ?? [])),
		hdel: op("hdel", (key: string, ...fields: string[]) => fields.filter(f => hashes.get(key)?.delete(f)).length),
	};
	return redis;
}
