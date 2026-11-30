import type { RedisSessionStorageClient } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";

export interface FakeRedis extends RedisSessionStorageClient {
	calls: { method: string; args: unknown[] }[];
	strings: Map<string, string>;
	hashes: Map<string, Map<string, string>>;
	/**
	 * Make the next call to `method` reject with `error`: a client method, or a write command a script runs (in lower
	 * case), which fails that script at that command. As on a server, the script's commands before it stay as they
	 * ran, and none after it runs.
	 */
	failNext(method: string, error: Error): void;
}

/**
 * In-memory Redis double covering only the surface RedisSessionStorage uses; records every call. It answers each
 * script the storage sends by the marker on the script's first line (`-- OMP_…`), doing what that script does on a
 * server. As on a server, a key holds a string or a hash, and a hash command on a key that holds a string fails with
 * WRONGTYPE: in a script, the writes before it stay, and none after it runs.
 */
export function createFakeRedis(): FakeRedis {
	const strings = new Map<string, string>();
	const hashes = new Map<string, Map<string, string>>();
	const calls: FakeRedis["calls"] = [];
	const failures = new Map<string, Error>();
	const checkFailure = (method: string) => {
		const error = failures.get(method);
		failures.delete(method);
		if (error) throw error;
	};
	/** The hash at `key`, if any; a key that holds a string fails a hash command with WRONGTYPE, as on a server. */
	const hashAt = (key: string) => {
		if (strings.has(key)) throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
		return hashes.get(key);
	};
	const getHash = (key: string) => {
		let h = hashAt(key);
		if (!h) hashes.set(key, (h = new Map()));
		return h;
	};
	/** HGET's reply: `field` of the hash `key`, null when missing. */
	const readField = (key: string, field: string) => hashAt(key)?.get(field) ?? null;
	const byteLength = (key: string) => Buffer.byteLength(strings.get(key) ?? "", "utf-8");
	/** GETRANGE's bytes of `key`: `end` is inclusive, and negative offsets count from the end. */
	const byteRange = (key: string, start: number, end: number) => {
		const bytes = Buffer.from(strings.get(key) ?? "", "utf-8");
		const from = Math.max(0, start < 0 ? bytes.length + start : start);
		const to = Math.min(bytes.length - 1, end < 0 ? bytes.length + end : end);
		return to < from ? "" : bytes.subarray(from, to + 1).toString("utf-8");
	};
	const op =
		<A extends unknown[], R>(method: string, fn: (...args: A) => R) =>
		async (...args: A) => {
			calls.push({ method, args });
			checkFailure(method);
			return fn(...args);
		};
	const appendTo = (key: string, value: string) => {
		const next = (strings.get(key) ?? "") + value;
		strings.set(key, next);
		return Buffer.byteLength(next, "utf-8");
	};

	/**
	 * What each script does, by its marker, given its keys and its arguments, as the storage's script with that
	 * marker does it and in its order: each write command takes the failure `failNext` set for it just before its
	 * own write, so a failing command leaves the writes before it in place, as on a server, and so does a hash read
	 * or write on a key that holds a string. A missing hash field is null, as a script's nil reply is.
	 */
	const scripts: Record<string, (keys: string[], argv: string[]) => unknown> = {
		"-- OMP_WRITE_FULL": ([fileKey, metaKey, titleKey], [content, path, mtimeMs, hasTitle, title, expected]) => {
			const actual = strings.has(fileKey) ? byteLength(fileKey) : -1;
			if (expected !== "" && Number(expected) !== actual) return [0, actual];
			hashAt(metaKey);
			hashAt(titleKey);
			checkFailure("set");
			strings.set(fileKey, content);
			checkFailure("hset");
			getHash(metaKey).set(path, mtimeMs);
			if (hasTitle === "1") {
				checkFailure("hset");
				getHash(titleKey).set(path, title);
			} else {
				checkFailure("hdel");
				getHash(titleKey).delete(path);
			}
			return [1, Buffer.byteLength(content, "utf-8")];
		},
		"-- OMP_APPEND": ([fileKey, metaKey, titleKey], [line, path, mtimeMs]) => {
			if (!strings.has(fileKey)) {
				checkFailure("hdel");
				getHash(titleKey).delete(path);
			}
			checkFailure("append");
			const size = appendTo(fileKey, line);
			checkFailure("hset");
			getHash(metaKey).set(path, mtimeMs);
			return size;
		},
		"-- OMP_UPDATE_TITLE": ([metaKey, titleKey, fileKey], [path, mtimeMs, title]) => {
			if (!strings.has(fileKey)) return 0;
			hashAt(titleKey);
			checkFailure("hset");
			getHash(metaKey).set(path, mtimeMs);
			checkFailure("hset");
			getHash(titleKey).set(path, title);
			return 1;
		},
		"-- OMP_READ_FULL": ([fileKey, titleKey], [path]) => {
			const text = strings.get(fileKey);
			return text === undefined ? null : [text, readField(titleKey, path)];
		},
		"-- OMP_READ_SLICES": ([fileKey, titleKey], [path, prefix, suffix]) => {
			if (!strings.has(fileKey)) return null;
			const head = Number(prefix) > 0 ? byteRange(fileKey, 0, Number(prefix) - 1) : "";
			const tail = Number(suffix) > 0 ? byteRange(fileKey, -Number(suffix), -1) : "";
			return [head, tail, readField(titleKey, path)];
		},
		"-- OMP_MOVE": ([srcKey, dstKey, metaKey, titleKey], [src, dst, mtimeMs]) => {
			const title = readField(titleKey, src);
			hashAt(metaKey);
			checkFailure("rename");
			const content = strings.get(srcKey);
			if (content === undefined) throw new Error("ERR no such key");
			strings.delete(srcKey);
			strings.set(dstKey, content);
			checkFailure("hdel");
			getHash(metaKey).delete(src);
			checkFailure("hset");
			getHash(metaKey).set(dst, mtimeMs);
			checkFailure("hdel");
			getHash(titleKey).delete(src);
			if (title !== null) {
				checkFailure("hset");
				getHash(titleKey).set(dst, title);
			} else {
				checkFailure("hdel");
				getHash(titleKey).delete(dst);
			}
			return 1;
		},
		"-- OMP_REMOVE": ([metaKey, titleKey, ...fileKeys], paths) => {
			hashAt(metaKey);
			hashAt(titleKey);
			for (const fileKey of fileKeys) {
				checkFailure("del");
				strings.delete(fileKey);
			}
			for (const path of paths) {
				checkFailure("hdel");
				getHash(metaKey).delete(path);
				checkFailure("hdel");
				getHash(titleKey).delete(path);
			}
			return paths.length;
		},
	};

	return {
		calls,
		strings,
		hashes,
		failNext: (method, error) => void failures.set(method, error),
		send: op("send", (_command: string, args: string[]) => {
			const [source = "", keyCount = "0"] = args;
			const marker = source.split("\n")[0];
			const script = scripts[marker];
			if (!script) throw new Error(`Unsupported Redis script: ${marker}`);
			return script(args.slice(2, 2 + Number(keyCount)), args.slice(2 + Number(keyCount)));
		}),
		get: op("get", (key: string) => strings.get(key) ?? null),
		getrange: op("getrange", byteRange),
		strlen: op("strlen", byteLength),
		set: op("set", (key: string, value: string) => {
			hashes.delete(key);
			strings.set(key, value);
		}),
		append: op("append", appendTo),
		del: op("del", (...keys: string[]) => keys.filter(k => strings.delete(k)).length),
		rename: op("rename", (src: string, dst: string) => {
			const value = strings.get(src);
			if (value === undefined) throw new Error("ERR no such key");
			strings.set(dst, value);
			strings.delete(src);
		}),
		scan: op("scan", (_cursor: string, ...rest: string[]): [string, string[]] => {
			const prefix = rest[rest.indexOf("MATCH") + 1].replace(/\*$/, "");
			return ["0", [...strings.keys()].filter(k => k.startsWith(prefix))];
		}),
		hset: op("hset", (key: string, field: string, value: string) => void getHash(key).set(field, value)),
		hgetall: op("hgetall", (key: string) => Object.fromEntries(hashAt(key) ?? [])),
		hdel: op("hdel", (key: string, ...fields: string[]) => fields.filter(f => hashAt(key)?.delete(f)).length),
	};
}
