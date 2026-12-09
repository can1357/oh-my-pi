/**
 * The opt-in Redis path/size index, on a real Redis named by `OMP_TEST_REDIS_URL`.
 * Each case uses a key prefix and ACL users of its own and removes them afterwards.
 */
import { describe, expect, it, spyOn } from "bun:test";
import { RedisSessionStorage } from "@oh-my-pi/pi-coding-agent/session/redis-session-storage";
import { serializeTitleSlot } from "@oh-my-pi/pi-coding-agent/session/session-title-slot";
import { logger } from "@oh-my-pi/pi-utils";
import { RedisClient } from "bun";
import { rejectionOf } from "../helpers/rejection";
import { createFakeRedis, type FakeRedis } from "../helpers/session-dirs-2";

const redisUrl = process.env.OMP_TEST_REDIS_URL || undefined;
/** A separate server started with `rename-command EVAL ""`, for dispatch-time unknown-command replies. */
const noEvalRedisUrl = process.env.OMP_TEST_REDIS_NO_EVAL_URL || undefined;

// Keys an older version wrote: many more than one fill batch of `scanCount`.
const legacy: Record<string, string> = {
	"/s/a/1.jsonl": '{"type":"session","id":"one"}\n',
	"/s/a/2.jsonl": "two\n",
	"/s/a/2/sub.jsonl": "subagent\n",
	"/s/b/3.jsonl": "日本語 ✓\n",
	"/s/b/4.jsonl": "",
	"/s/c/5.jsonl": "five\n",
	"/s/c/6.jsonl": "six\n",
	...Object.fromEntries(Array.from({ length: 24 }, (_, i) => [`/s/bulk/${i}.jsonl`, `bulk ${i}\n`])),
};
const dirs = ["/s/a", "/s/a/2", "/s/b", "/s/c", "/s/bulk"];
const scanCount = 2;
type Listing = Record<string, { size: number; content: string }>;
const expected: Listing = Object.fromEntries(
	Object.entries(legacy).map(([p, content]) => [p, { size: Buffer.byteLength(content), content }]),
);

/** `expected` without `paths`, in its order and with its file objects. */
function expectedWithout(...paths: string[]): Listing {
	return Object.fromEntries(Object.entries(expected).filter(([p]) => !paths.includes(p)));
}

/** The path set and size hash that index `files`: sorted paths and decimal byte sizes. */
function indexOf(files: Listing): { paths: string[]; sizes: Record<string, string> } {
	return {
		paths: Object.keys(files).sort(),
		sizes: Object.fromEntries(Object.entries(files).map(([p, file]) => [p, String(file.size)])),
	};
}

/** Every path a store lists under `dirs`, with the size it reports and the content it reads. */
async function listed(storage: RedisSessionStorage): Promise<Listing> {
	const out: Listing = {};
	for (const dir of dirs) {
		for (const p of storage.listFilesSync(dir, "*")) {
			out[p] = { size: storage.statSync(p).size, content: await storage.readText(p) };
		}
	}
	return out;
}

interface Call {
	command: string;
	args: string[];
}

/**
 * The client with every command it sends recorded: `send` by its command name, every
 * other method by its name. `before` runs ahead of the command and may hold or reject it.
 */
function tracked(
	raw: RedisClient,
	before?: (call: Call) => Promise<void> | void,
): { client: RedisClient; calls: Call[] } {
	const calls: Call[] = [];
	const client = new Proxy(raw, {
		get(target, property) {
			const member: unknown = Reflect.get(target, property, target);
			if (typeof member !== "function") return member;
			return async (...args: unknown[]) => {
				const call =
					property === "send"
						? { command: String(args[0]).toUpperCase(), args: (args[1] ?? []) as string[] }
						: { command: String(property).toUpperCase(), args: args.map(String) };
				calls.push(call);
				await before?.(call);
				return member.apply(target, args);
			};
		},
	});
	return { client, calls };
}

/** A recorded call's name: the storage script's `OMP_*` name for `EVAL`, else the command. */
function callName(call: Call): string {
	return call.command === "EVAL" ? (/^-- (OMP_\w+)/.exec(call.args[0] ?? "")?.[1] ?? "") : call.command;
}

/** The calls recorded from index `from` on whose command is one of `commands`. */
function sent(calls: Call[], from: number, ...commands: string[]): Call[] {
	return calls.slice(from).filter(call => commands.includes(call.command));
}

/** Delete every key that matches `pattern`, one SCAN batch at a time. */
async function deleteMatching(admin: RedisClient, pattern: string): Promise<void> {
	let cursor = "0";
	do {
		const [next, keys] = await admin.scan(cursor, "MATCH", pattern, "COUNT", "1000");
		cursor = next;
		if (keys.length > 0) await admin.del(...keys);
	} while (cursor !== "0");
}

interface OpenOptions {
	enable?: boolean;
	/** A command the writer's user is denied. */
	deny?: string;
	/** Limit the writer's user to the original file, mtime and title keys. */
	baseKeysOnly?: boolean;
	/** Use the separate server whose EVAL command has been renamed away. */
	noEvalUrl?: string;
}

/** Legacy keys under an isolated prefix, optional operator enablement, a writer and a documented read-only user. */
async function openRedis(options: OpenOptions = {}) {
	const id = Bun.randomUUIDv7().replaceAll("-", "").slice(-12);
	const prefix = `omp-test-${id}:`;
	const endpoint = options.noEvalUrl ?? redisUrl;
	const admin = new RedisClient(endpoint);
	const clients = [admin];
	const users: string[] = [];
	const baseKeys = [`~${prefix}file:*`, `~${prefix}meta`, `~${prefix}title`];
	const connectAs = async (name: string, rules: string[]) => {
		const user = `omp-test-${id}-${name}`;
		users.push(user);
		await admin.send("ACL", ["SETUSER", user, "reset", "on", `>${id}`, ...rules]);
		const url = new URL(endpoint ?? "");
		url.username = user;
		url.password = id;
		const client = new RedisClient(url.href);
		clients.push(client);
		return { user, client };
	};
	const dispose = async () => {
		await deleteMatching(admin, `${prefix}*`);
		for (const user of users) await admin.send("ACL", ["DELUSER", user]);
		for (const client of clients) client.close();
	};
	try {
		const major = Number(/redis_version:(\d+)/.exec(String(await admin.send("INFO", ["server"])))?.[1]);
		// docs/session.md: the read-only grant for each Redis version.
		const readerRules =
			major >= 7
				? [`%R~${prefix}*`, "+@read", "+@connection", "+eval_ro"]
				: [`~${prefix}*`, "+@read", "+@connection", "+select", ...(options.noEvalUrl ? [] : ["+eval"])];
		for (const [p, content] of Object.entries(legacy)) {
			await admin.set(`${prefix}file:${p}`, content);
			await admin.hset(`${prefix}meta`, p, "1000");
		}
		if (options.enable) await RedisSessionStorage.enablePathIndex({ client: admin, prefix, scanCount });
		const writerRules = [
			...(options.baseKeysOnly ? baseKeys : [`~${prefix}*`]),
			"+@all",
			...(options.deny ? [`-${options.deny}`] : []),
		];
		const writer = await connectAs("writer", writerRules);
		const reader = await connectAs("reader", readerRules);
		/** A fresh read-only store's listing, and the per-file commands (SCAN, file STRLEN) it sent. */
		const readerListing = async () => {
			const { client, calls } = tracked(reader.client);
			const files = await listed(await RedisSessionStorage.create({ client, prefix, scanCount }));
			const perKey = calls.filter(
				call =>
					call.command === "SCAN" || (call.command === "STRLEN" && call.args[0]?.startsWith(`${prefix}file:`)),
			);
			return { files, perKey: perKey.length, calls };
		};
		return {
			admin,
			prefix,
			major,
			connectAs,
			reader: reader.client,
			readerRules,
			writer: writer.client,
			storage: await RedisSessionStorage.create({ client: writer.client, prefix, scanCount }),
			readerListing,
			/** The writer's key grant: every prefix key, or only the original keys. */
			setWriterIndexAccess: (allowed: boolean) =>
				admin.send("ACL", ["SETUSER", writer.user, "resetkeys", ...(allowed ? [`~${prefix}*`] : baseKeys)]),
			/** Deny the writer's user `command`, as `ACL SETUSER <user> -<command>` does. */
			denyWriter: (command: string) => admin.send("ACL", ["SETUSER", writer.user, `-${command}`]),
			/** Every key of the prefix with its type and contents; hash field order is not part of the contract. */
			snapshot: async () => {
				const out: Record<string, unknown> = {};
				const keys = ((await admin.send("KEYS", [`${prefix}*`])) as string[]).sort();
				for (const key of keys) {
					const type = String(await admin.send("TYPE", [key]));
					out[key.slice(prefix.length)] =
						type === "zset"
							? [type, await admin.send("ZRANGE", [key, "0", "-1", "WITHSCORES"])]
							: type === "hash"
								? [type, Object.entries(await admin.hgetall(key)).sort(([a], [b]) => a.localeCompare(b))]
								: [type, type === "string" ? await admin.get(key) : null];
				}
				return out;
			},
			/** The path set and size hash, which must equal the stored file keys and their lengths. */
			indexed: async () => ({
				paths: ((await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"])) as string[]).sort(),
				sizes: { ...(await admin.hgetall(`${prefix}sizes`)) },
			}),
			/** The stored file keys of the prefix, with their contents and byte sizes. */
			stored: async (): Promise<Listing> => {
				const out: Listing = {};
				const keys = (await admin.send("KEYS", [`${prefix}file:*`])) as string[];
				for (const key of keys) {
					const content = (await admin.get(key)) ?? "";
					out[key.slice(`${prefix}file:`.length)] = { size: Buffer.byteLength(content), content };
				}
				return out;
			},
			/** The prefix's keys other than the original file, mtime and title keys. */
			unexpectedKeys: async () =>
				((await admin.send("KEYS", [`${prefix}*`])) as string[]).filter(
					key => !key.startsWith(`${prefix}file:`) && key !== `${prefix}meta` && key !== `${prefix}title`,
				),
			[Symbol.asyncDispose]: dispose,
		};
	} catch (err) {
		await dispose();
		throw err;
	}
}

/**
 * An operator client whose enabling step stops before its second fill batch (`fill`) or before
 * its finish script (`finish`) until `release` settles. `paused` rejects if the step ends first.
 */
function pausingOperator(admin: RedisClient, stage: "fill" | "finish") {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let batches = 0;
	const { client } = tracked(admin, async call => {
		if (call.command !== "EVAL") return;
		const script = call.args[0] ?? "";
		const fill = stage === "fill" && script.includes("OMP_FILL_INDEX") && ++batches === 2;
		if (fill || (stage === "finish" && script.includes("OMP_FINISH_INDEX"))) {
			reached.resolve();
			await release.promise;
		}
	});
	return {
		client,
		release,
		/** Await the pause; `running` must not settle first. */
		paused: (running: Promise<unknown>) =>
			Promise.race([
				reached.promise,
				running.then(() => {
					throw new Error(`the enabling step finished without reaching its ${stage} pause`);
				}),
			]),
	};
}

/**
 * The refusal docs/session.md gives a writer that read the prefix as filling or enabled and then lost the path
 * index: a NOPERM error that names the prefix and says to restart the writer, with Redis's refusal as its cause.
 */
function expectRestartRefusal(error: unknown, prefix: string, cause = /^NOPERM /): void {
	expect(error).toBeInstanceOf(Error);
	if (!(error instanceof Error)) return;
	expect(error.message).toMatch(/^NOPERM /);
	expect(error.message).toContain(prefix);
	expect(error.message).toMatch(/restart the writer/i);
	expect(error.cause).toMatchObject({ message: expect.stringMatching(cause) });
}

/** Redis's dispatch-time refusal of EVAL itself to `client`'s user, which a no-EVAL writer's scripts get. */
async function evalRefusal(client: RedisClient): Promise<Error> {
	const refusal = await rejectionOf(client.send("EVAL", ["return 1", "0"]));
	if (!(refusal instanceof Error)) throw new Error("Redis must refuse this user EVAL with an error");
	expect(refusal.message).toMatch(/^NOPERM .*'eval' command/i);
	return refusal;
}

/** A counted marker and both collection lengths must agree with the actual files. */
async function expectCountedFiles(admin: RedisClient, prefix: string, files: Listing): Promise<void> {
	const count = Object.keys(files).length;
	expect(Number(await admin.send("ZCARD", [`${prefix}paths`]))).toBe(count);
	expect(Number(await admin.send("HLEN", [`${prefix}sizes`]))).toBe(count);
	expect((await admin.get(`${prefix}path-index`))?.match(/:count:(\d+)$/)?.[1]).toBe(String(count));
}

/** More than one fixed reader page, without changing SCAN's existing test hint. */
const pagedPaths = Array.from({ length: 501 }, (_, i) => `/s/bulk/paged-${String(i).padStart(4, "0")}.jsonl`);

async function seedPagedFiles(admin: RedisClient, prefix: string, paths: string[]): Promise<void> {
	for (const path of paths) {
		await admin.set(`${prefix}file:${path}`, `${path}\n`);
		await admin.hset(`${prefix}meta`, path, "2000");
	}
}

/**
 * Hold the actual second server page before execution. Record real replies, not
 * fabricated adapter rows: the store's path-keyed in-memory index would hide an
 * inclusive cursor's duplicates. Count only the command that serves pages: Redis 6
 * first answers `EVAL_RO` as unknown, so counting it would pause before the first page.
 */
function pausingPagedReader(raw: RedisClient, major: number) {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const replies: unknown[][][] = [];
	let pages = 0;
	const observing = new Proxy(raw, {
		get(target, property) {
			if (property === "send") {
				return async (command: string, args: string[]) => {
					const page = command === (major >= 7 ? "EVAL_RO" : "EVAL") && args[0]?.startsWith("-- OMP_READ_INDEX\n");
					if (page && ++pages === 2) {
						reached.resolve();
						await release.promise;
					}
					const reply: unknown = await target.send(command, args);
					if (page && Array.isArray(reply) && reply.every(Array.isArray)) replies.push(reply);
					return reply;
				};
			}
			const member: unknown = Reflect.get(target, property, target);
			return typeof member === "function" ? member.bind(target) : member;
		},
	});
	const recording = tracked(observing);
	return {
		...recording,
		replies,
		release,
		paused: (running: Promise<unknown>) =>
			Promise.race([
				reached.promise,
				running.then(() => {
					throw new Error("the listing finished without reaching its second page");
				}),
			]),
	};
}

describe.skipIf(!redisUrl)("RedisSessionStorage paged index on Redis", () => {
	it("index loss between pages discards earlier sizes and metadata before a whole scan", async () => {
		await using s = await openRedis();
		await seedPagedFiles(s.admin, s.prefix, pagedPaths);
		await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix });
		const early = "/s/a/1.jsonl";
		// Balanced but non-corresponding rows exercise the existing missing-size
		// repair too. No STRLEN may start for a walk that will be discarded.
		await s.admin.hdel(`${s.prefix}sizes`, "/s/a/2.jsonl");
		await s.admin.hset(`${s.prefix}sizes`, "/s/bulk/orphan.jsonl", "0");
		const gate = pausingPagedReader(s.writer, s.major);
		const opening = RedisSessionStorage.create({ client: gate.client, prefix: s.prefix, scanCount });
		const settled = opening.then(
			storage => ({ storage, error: undefined }),
			(error: unknown) => ({ storage: undefined, error }),
		);
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			try {
				await gate.paused(opening);
				expect(sent(gate.calls, 0, "STRLEN", "SCAN", "HGETALL")).toEqual([]);
				await s.storage.writeText(early, "changed after page one ✓\n");
				await s.storage.updateSessionTitle(early, { title: "After page one", source: "user", updatedAt: "t2" });
				await s.admin.send("ZREM", [`${s.prefix}paths`, "/s/c/6.jsonl"]);
			} finally {
				gate.release.resolve();
				await settled;
			}
			const outcome = await settled;
			expect(outcome.error).toBeUndefined();
			if (!outcome.storage) throw outcome.error;
			const reader = outcome.storage;
			expect(reader.statSync(early).size).toBe(Buffer.byteLength("changed after page one ✓\n"));
			expect(reader.statSync(early).mtimeMs).toBe(s.storage.statSync(early).mtimeMs);
			expect(JSON.parse((await reader.readText(early)).split("\n")[0])).toMatchObject({
				title: "After page one",
				source: "user",
				updatedAt: "t2",
			});
			expect(reader.existsSync("/s/c/6.jsonl")).toBe(true);
			const files = await s.stored();
			// Title overlays affect readText, not the stored file bytes or its stat.
			for (const [path, file] of Object.entries(files)) expect(reader.statSync(path).size).toBe(file.size);
			expect(sent(gate.calls, 0, "SCAN").length).toBeGreaterThan(0);
			expect(
				warn.mock.calls.some(
					([message]) =>
						message.includes(s.prefix) &&
						message.includes("incomplete") &&
						message.includes("disable and enable"),
				),
			).toBe(true);
			await s.setWriterIndexAccess(false);
			expectRestartRefusal(await rejectionOf(reader.writeText("/s/a/refused.jsonl", "refused\n")), s.prefix);
		} finally {
			warn.mockRestore();
		}
	});

	it("writes between pages list every stable path exactly once despite deletion before the cursor", async () => {
		await using s = await openRedis();
		await seedPagedFiles(s.admin, s.prefix, pagedPaths);
		await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix });
		const deleted = "/s/a/1.jsonl";
		const stable = [...Object.keys(legacy), ...pagedPaths].filter(path => path !== deleted);
		const gate = pausingPagedReader(s.reader, s.major);
		const opening = RedisSessionStorage.create({ client: gate.client, prefix: s.prefix, scanCount });
		const settled = opening.then(
			storage => ({ storage, error: undefined }),
			(error: unknown) => ({ storage: undefined, error }),
		);
		try {
			await gate.paused(opening);
			await s.storage.unlink(deleted);
			await s.storage.writeText("/s/c/new-after-cursor.jsonl", "new after cursor\n");
			await s.storage.writeText("/s/a/2.jsonl", "rewritten between pages\n");
		} finally {
			gate.release.resolve();
			await settled;
		}
		const outcome = await settled;
		const returned = gate.replies.flatMap(reply => reply[0] as string[]);
		const counts = new Map<string, number>();
		for (const path of returned) counts.set(path, (counts.get(path) ?? 0) + 1);
		const occurrenceErrors = stable.filter(path => counts.get(path) !== 1).map(path => [path, counts.get(path) ?? 0]);
		expect(occurrenceErrors).toEqual([]);
		expect(outcome.error).toBeUndefined();
		if (!outcome.storage) throw outcome.error;
		for (const path of stable) expect(outcome.storage.existsSync(path)).toBe(true);
		expect(outcome.storage.existsSync("/s/c/new-after-cursor.jsonl")).toBe(true);
		// Every returned path was seeded or written while the walk ran.
		const allowed = new Set([...stable, deleted, "/s/c/new-after-cursor.jsonl"]);
		expect(returned.filter(path => !allowed.has(path))).toEqual([]);
		expect(sent(gate.calls, 0, "SCAN", "STRLEN", "HGETALL")).toEqual([]);
	});

	it("page boundaries preserve prefix extensions and UTF-8 order with bounded metadata reads", async () => {
		await using s = await openRedis();
		await deleteMatching(s.admin, `${s.prefix}*`);
		const x = "/s/bulk/x.jsonl";
		const extension = `${x}.1`;
		const replacement = "/s/bulk/\uFFFD.jsonl";
		const astral = "/s/bulk/😀.jsonl";
		const paths = [
			...Array.from({ length: 499 }, (_, i) => `/s/bulk/boundary-${String(i).padStart(4, "0")}.jsonl`),
			x,
			extension,
			...Array.from({ length: 498 }, (_, i) => `/s/bulk/y-${String(i).padStart(4, "0")}.jsonl`),
			replacement,
			astral,
		];
		await seedPagedFiles(s.admin, s.prefix, paths);
		await s.admin.hdel(`${s.prefix}meta`, x);
		await s.admin.hset(`${s.prefix}meta`, extension, "not a timestamp");
		await s.admin.hset(
			`${s.prefix}title`,
			x,
			JSON.stringify({ title: "At boundary", source: "user", updatedAt: "t1" }),
		);
		await s.admin.hset(`${s.prefix}title`, replacement, "not JSON");
		const orphan = `${x}.0`;
		await s.admin.hset(`${s.prefix}meta`, orphan, "3000");
		await s.admin.hset(`${s.prefix}title`, orphan, JSON.stringify({ title: "Orphan", updatedAt: "t0" }));
		await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix });
		const gate = pausingPagedReader(s.reader, s.major);
		const before = Date.now();
		const opening = RedisSessionStorage.create({ client: gate.client, prefix: s.prefix, scanCount });
		const settled = opening.then(
			storage => ({ storage, error: undefined }),
			(error: unknown) => ({ storage: undefined, error }),
		);
		try {
			await gate.paused(opening);
		} finally {
			gate.release.resolve();
			await settled;
		}
		const outcome = await settled;
		expect(outcome.error).toBeUndefined();
		if (!outcome.storage) throw outcome.error;
		const reader = outcome.storage;
		expect(reader.listFilesSync("/s/bulk", "*").sort()).toEqual([...paths].sort());
		expect(gate.replies.map(reply => reply[0].length)).toEqual([500, 500, 1]);
		expect((gate.replies[0][0] as string[]).at(-1)).toBe(x);
		expect((gate.replies[1][0] as string[]).at(-1)).toBe(replacement);
		for (const reply of gate.replies) {
			expect(reply).toHaveLength(4);
			for (const fields of reply) expect(fields).toHaveLength(reply[0].length);
		}
		for (const path of [x, extension]) {
			expect(reader.statSync(path).mtimeMs).toBeGreaterThanOrEqual(before);
			expect(reader.statSync(path).mtimeMs).toBeLessThanOrEqual(Date.now());
		}
		expect(reader.statSync(replacement).mtimeMs).toBe(2000);
		expect(reader.statSync(astral).size).toBe(Buffer.byteLength(`${astral}\n`));
		expect(reader.existsSync(orphan)).toBe(false);
		expect(JSON.parse((await reader.readText(x)).split("\n")[0])).toMatchObject({
			title: "At boundary",
			updatedAt: "t1",
		});
		expect(await reader.readText(replacement)).toBe(`${replacement}\n`);
		const peer = await RedisSessionStorage.create({ client: s.writer, prefix: s.prefix });
		await peer.unlink(astral);
		const start = gate.replies.length;
		await reader.refresh();
		expect(reader.listFilesSync("/s/bulk", "*").sort()).toEqual(paths.filter(path => path !== astral).sort());
		// An exact multiple terminates with an empty page, without a zero-field HMGET.
		expect(gate.replies.slice(start).map(reply => reply[0].length)).toEqual([500, 500, 0]);
		expect(sent(gate.calls, 0, "SCAN", "STRLEN", "HGETALL")).toEqual([]);
	});

	it("an EVAL-only paged listing tries EVAL_RO once, and a refresh retries only a refusal", async () => {
		await using s = await openRedis();
		await seedPagedFiles(s.admin, s.prefix, pagedPaths);
		// Sorted after the first 500 paths, so the second page reads its title.
		const titled = "/s/bulk/paged-0500.jsonl";
		await s.admin.hset(`${s.prefix}title`, titled, JSON.stringify({ title: "Second page", updatedAt: "t1" }));
		await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix });
		// docs/session.md: Redis 7's EVAL grant refuses EVAL_RO; Redis 6's grant is EVAL-only.
		const rules = s.major >= 7 ? [`~${s.prefix}*`, "+@read", "+@connection", "+eval", "-eval_ro"] : s.readerRules;
		const { user, client } = await s.connectAs("reader-eval", rules);
		expect(await rejectionOf(client.send("EVAL_RO", ["return 1", "0"]))).toMatchObject({
			message: expect.stringMatching(s.major >= 7 ? /^NOPERM .*'eval_ro' command/i : /^ERR unknown command/i),
		});
		const readScripts: string[] = [];
		const { client: observed, calls } = tracked(client, call => {
			if (call.args[0]?.startsWith("-- OMP_READ_INDEX\n")) readScripts.push(call.command);
		});
		const reader = await RedisSessionStorage.create({ client: observed, prefix: s.prefix, scanCount });
		expect(readScripts).toEqual(["EVAL_RO", "EVAL", "EVAL"]);
		const paths = [...Object.keys(legacy), ...pagedPaths].sort();
		expect(dirs.flatMap(dir => reader.listFilesSync(dir, "*")).sort()).toEqual(paths);
		const sizes = paths.map(path => Buffer.byteLength(path in legacy ? legacy[path] : `${path}\n`));
		const mtimes = paths.map(path => (path in legacy ? 1000 : 2000));
		expect(paths.map(path => reader.statSync(path).size)).toEqual(sizes);
		expect(paths.map(path => reader.statSync(path).mtimeMs)).toEqual(mtimes);
		expect(JSON.parse((await reader.readText(titled)).split("\n")[0])).toMatchObject({
			title: "Second page",
			updatedAt: "t1",
		});
		const added = "/s/c/after-first-listing.jsonl";
		await s.storage.writeText(added, "after the first listing\n");
		// A grant after a refusal reaches the same store's next listing; Redis 6 keeps its missing command.
		if (s.major >= 7) await s.admin.send("ACL", ["SETUSER", user, "+eval_ro"]);
		const walked = readScripts.length;
		await reader.refresh();
		expect(readScripts.slice(walked)).toEqual(s.major >= 7 ? ["EVAL_RO", "EVAL_RO"] : ["EVAL", "EVAL"]);
		expect(reader.statSync(added).size).toBe(Buffer.byteLength("after the first listing\n"));
		expect(sent(calls, 0, "SCAN", "STRLEN", "HGETALL")).toEqual([]);
	});
});

describe.skipIf(!redisUrl)("RedisSessionStorage path index on Redis", () => {
	for (const session of ["/s/a/2.jsonl", "/s/a/日本[?]😀.jsonl"]) {
		it(`a counted done directory delete of ${session} atomically removes a peer-renamed child and preserves siblings`, async () => {
			await using s = await openRedis({ enable: true, deny: "scan" });
			const directory = `${session.slice(0, -6)}/`;
			const artifact = `${directory}sub.jsonl`;
			const source = "/s/c/6.jsonl";
			const target = `${directory}peer.jsonl`;
			const sibling = `${directory.slice(0, -1)}0/keep.txt`;
			if (!s.storage.existsSync(session)) {
				await s.storage.writeText(session, "transcript\n");
				await s.storage.writeText(artifact, "artifact\n");
			}
			await s.storage.writeText(sibling, "sibling\n");
			await s.storage.updateSessionTitle(session, { title: "Delete", source: "user", updatedAt: "t1" });
			await s.storage.updateSessionTitle(source, { title: "Peer", source: "user", updatedAt: "t2" });
			const original = await s.stored();
			const peer = await RedisSessionStorage.create({ client: s.admin, prefix: s.prefix, scanCount });
			let attempts = 0;
			let discoveredState!: Record<string, unknown>;
			const writer = tracked(s.writer, async call => {
				if (callName(call) !== "OMP_REMOVE") return;
				if (++attempts === 1) {
					await peer.rename(source, target);
					discoveredState = await s.snapshot();
				} else {
					// The first script returned discovery, not a partial deletion.
					expect(await s.snapshot()).toEqual(discoveredState);
					const keys = call.args.slice(2, 2 + Number(call.args[1]));
					expect(keys).toContain(`${s.prefix}file:${target}`);
				}
			});
			const storage = await RedisSessionStorage.create({ client: writer.client, prefix: s.prefix, scanCount });
			const opened = writer.calls.length;
			await storage.deleteSessionWithArtifacts(session);
			const files = { ...original };
			for (const path of [session, artifact, source]) delete files[path];
			expect(await s.stored()).toEqual(files);
			expect(await s.admin.get(`${s.prefix}file:${target}`)).toBeNull();
			expect(await s.admin.get(`${s.prefix}file:${sibling}`)).toBe("sibling\n");
			expect(attempts).toBe(2);
			expect(await s.indexed()).toEqual(indexOf(files));
			await expectCountedFiles(s.admin, s.prefix, files);
			const mtimes = await s.admin.hgetall(`${s.prefix}meta`);
			const titles = await s.admin.hgetall(`${s.prefix}title`);
			for (const path of [session, artifact, source, target]) {
				expect(mtimes[path]).toBeUndefined();
				expect(titles[path]).toBeUndefined();
			}
			expect(sent(writer.calls, opened, "DEL", "HDEL", "SCAN")).toEqual([]);
		});
	}

	for (const state of ["unmarked", "disabled", "filling", "uncounted", "missing paths", "missing sizes"] as const) {
		it(`a directory delete on a ${state} prefix removes only captured paths without SCAN or lex discovery`, async () => {
			await using s = await openRedis({ enable: state !== "unmarked" });
			const source = "/s/c/6.jsonl";
			const target = "/s/a/2/peer.jsonl";
			const lost = "/s/b/4.jsonl";
			const peer = await RedisSessionStorage.create({ client: s.admin, prefix: s.prefix, scanCount });
			let attempts = 0;
			const writer = tracked(s.writer, async call => {
				if (callName(call) !== "OMP_REMOVE") return;
				attempts++;
				const marker = (await s.admin.get(`${s.prefix}path-index`)) ?? "";
				if (state === "disabled") await RedisSessionStorage.disablePathIndex({ client: s.admin, prefix: s.prefix });
				if (state === "filling") await s.admin.set(`${s.prefix}path-index`, marker.replace(/^done:/, "filling:"));
				if (state === "uncounted") await s.admin.set(`${s.prefix}path-index`, marker.replace(/:count:\d+$/, ""));
				if (state === "missing paths") await s.admin.send("ZREM", [`${s.prefix}paths`, lost]);
				if (state === "missing sizes") await s.admin.hdel(`${s.prefix}sizes`, lost);
				await peer.rename(source, target);
			});
			const storage = await RedisSessionStorage.create({ client: writer.client, prefix: s.prefix, scanCount });
			// A forbidden call inside Lua fails too, not just a client-side SCAN.
			await s.denyWriter("scan");
			await s.denyWriter("zrangebylex");
			const opened = writer.calls.length;
			await storage.deleteSessionWithArtifacts("/s/a/2.jsonl");
			expect(sent(writer.calls, opened, "SCAN")).toEqual([]);
			expect(attempts).toBe(1);
			const files = expectedWithout("/s/a/2.jsonl", "/s/a/2/sub.jsonl", source);
			files[target] = expected[source];
			expect(await s.stored()).toEqual(files);
			const mtimes = await s.admin.hgetall(`${s.prefix}meta`);
			expect(mtimes[target]).toBe("1000");
			expect(mtimes["/s/a/2.jsonl"]).toBeUndefined();
			expect(mtimes["/s/a/2/sub.jsonl"]).toBeUndefined();
			if (state === "unmarked" || state === "disabled") {
				expect(await s.unexpectedKeys()).toEqual([]);
			} else {
				const indexed = await s.indexed();
				const expectedIndex = indexOf(files);
				if (state === "missing paths") expectedIndex.paths = expectedIndex.paths.filter(path => path !== lost);
				if (state === "missing sizes") delete expectedIndex.sizes[lost];
				expect(indexed).toEqual(expectedIndex);
				const marker = await s.admin.get(`${s.prefix}path-index`);
				if (state === "uncounted") expect(marker).not.toContain(":count:");
				else expect(marker?.match(/:count:(\d+)$/)?.[1]).toBe(String(Object.keys(files).length));
			}
		});
	}

	it("six consecutive directory discoveries fail without deleting any files, metadata or counted rows", async () => {
		await using s = await openRedis({ enable: true });
		const peer = await RedisSessionStorage.create({ client: s.admin, prefix: s.prefix, scanCount });
		await peer.updateSessionTitle("/s/a/2.jsonl", { title: "Keep", source: "user", updatedAt: "t1" });
		let attempts = 0;
		let before: Record<string, unknown> = await s.snapshot();
		const writer = tracked(s.writer, async call => {
			if (callName(call) !== "OMP_REMOVE") return;
			expect(await s.snapshot()).toEqual(before);
			const path = `/s/a/2/peer-${++attempts}.jsonl`;
			await peer.writeText(path, `${serializeTitleSlot({ title: path, source: "user", updatedAt: "t2" })}peer\n`);
			before = await s.snapshot();
		});
		const storage = await RedisSessionStorage.create({ client: writer.client, prefix: s.prefix, scanCount });
		const opened = writer.calls.length;
		const error = await rejectionOf(storage.deleteSessionWithArtifacts("/s/a/2.jsonl"));
		expect(error).toBeInstanceOf(Error);
		expect(error).toMatchObject({
			message: expect.stringMatching(/directory \/s\/a\/2\/.*nothing was deleted after 6 attempts/i),
		});
		expect(attempts).toBe(6);
		expect(await s.snapshot()).toEqual(before);
		const files = await s.stored();
		expect(Object.keys(files)).toHaveLength(Object.keys(legacy).length + 6);
		expect(files["/s/a/2.jsonl"]).toEqual(expected["/s/a/2.jsonl"]);
		expect(files["/s/a/2/sub.jsonl"]).toEqual(expected["/s/a/2/sub.jsonl"]);
		expect(await s.indexed()).toEqual(indexOf(files));
		await expectCountedFiles(s.admin, s.prefix, files);
		expect(sent(writer.calls, opened, "DEL", "HDEL")).toEqual([]);
	});

	it("disable between discovery and retry deletes the declared union and preserves a later peer child", async () => {
		await using s = await openRedis({ enable: true });
		const peer = await RedisSessionStorage.create({ client: s.admin, prefix: s.prefix, scanCount });
		const source = "/s/c/6.jsonl";
		const discovered = "/s/a/2/discovered.jsonl";
		const late = "/s/a/2/late.jsonl";
		let attempts = 0;
		const writer = tracked(s.writer, async call => {
			if (callName(call) !== "OMP_REMOVE") return;
			if (++attempts === 1) await peer.rename(source, discovered);
			else if (attempts === 2) {
				await RedisSessionStorage.disablePathIndex({ client: s.admin, prefix: s.prefix });
				await peer.writeText(late, "after disable\n");
			}
		});
		const storage = await RedisSessionStorage.create({ client: writer.client, prefix: s.prefix, scanCount });
		await storage.deleteSessionWithArtifacts("/s/a/2.jsonl");
		expect(attempts).toBe(2);
		const files = expectedWithout("/s/a/2.jsonl", "/s/a/2/sub.jsonl", source);
		files[late] = { content: "after disable\n", size: Buffer.byteLength("after disable\n") };
		expect(await s.stored()).toEqual(files);
		expect(await s.admin.get(`${s.prefix}file:${discovered}`)).toBeNull();
		expect((await s.admin.hgetall(`${s.prefix}meta`))[discovered]).toBeUndefined();
		expect(await s.unexpectedKeys()).toEqual([]);
	});

	it("a discovery reply remembers a newly enabled index and refuses narrowed grants on retry without writes", async () => {
		await using s = await openRedis();
		const peer = await RedisSessionStorage.create({ client: s.admin, prefix: s.prefix, scanCount });
		let attempts = 0;
		let before!: Record<string, unknown>;
		const writer = tracked(s.writer, async call => {
			if (callName(call) !== "OMP_REMOVE") return;
			if (++attempts === 1) {
				await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
				await peer.rename("/s/c/6.jsonl", "/s/a/2/peer.jsonl");
				before = await s.snapshot();
			} else {
				expect(await s.snapshot()).toEqual(before);
				await s.setWriterIndexAccess(false);
			}
		});
		// This writer has never read or maintained an enabled marker before the discovery reply.
		const storage = await RedisSessionStorage.create({ client: writer.client, prefix: s.prefix, scanCount });
		const opened = writer.calls.length;
		expectRestartRefusal(await rejectionOf(storage.deleteSessionWithArtifacts("/s/a/2.jsonl")), s.prefix);
		expect(attempts).toBe(2);
		expect(await s.snapshot()).toEqual(before);
		expect(sent(writer.calls, opened, "DEL", "HDEL")).toEqual([]);
		expect(await s.indexed()).toEqual(indexOf(await s.stored()));
		await expectCountedFiles(s.admin, s.prefix, await s.stored());
	});

	it("a gated same-store child publishes after delete and leaves the local and Redis indexes equal without refresh", async () => {
		await using s = await openRedis({ enable: true });
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const child = "/s/a/2/new.jsonl";
		const outside = "/s/b/independent.jsonl";
		const writer = tracked(s.writer, async call => {
			if (callName(call) !== "OMP_REMOVE") return;
			started.resolve();
			await release.promise;
		});
		const storage = await RedisSessionStorage.create({ client: writer.client, prefix: s.prefix, scanCount });
		const deleting = storage.deleteSessionWithArtifacts("/s/a/2.jsonl");
		await started.promise;
		storage.writeTextSync(child, "new child\n");
		await storage.writeText(outside, "sibling\n");
		expect(storage.existsSync(child)).toBe(true);
		expect(await s.admin.get(`${s.prefix}file:${child}`)).toBeNull();
		release.resolve();
		await deleting;
		await storage.drain();
		const files = expectedWithout("/s/a/2.jsonl", "/s/a/2/sub.jsonl");
		files[child] = { content: "new child\n", size: Buffer.byteLength("new child\n") };
		files[outside] = { content: "sibling\n", size: Buffer.byteLength("sibling\n") };
		expect(await s.stored()).toEqual(files);
		expect(await listed(storage)).toEqual(files);
		expect(await s.indexed()).toEqual(indexOf(files));
		await expectCountedFiles(s.admin, s.prefix, files);
	});

	it("an inner WRONGTYPE during directory delete never replays native DEL or metadata deletion", async () => {
		await using s = await openRedis({ enable: true });
		const writer = tracked(s.writer);
		const storage = await RedisSessionStorage.create({ client: writer.client, prefix: s.prefix, scanCount });
		await s.admin.del(`${s.prefix}meta`);
		await s.admin.set(`${s.prefix}meta`, "not a hash");
		const before = await s.snapshot();
		const opened = writer.calls.length;
		await expect(storage.deleteSessionWithArtifacts("/s/a/2.jsonl")).rejects.toThrow(/WRONGTYPE/);
		expect(await s.snapshot()).toEqual(before);
		expect(sent(writer.calls, opened, "DEL", "HDEL")).toEqual([]);
		expect(await s.indexed()).toEqual(indexOf(expected));
		await expectCountedFiles(s.admin, s.prefix, expected);
	});

	for (const loss of [
		{ name: "paths", keys: ["paths"] },
		{ name: "sizes", keys: ["sizes"] },
		{ name: "both collections", keys: ["paths", "sizes"] },
	]) {
		it(`a counted prefix scans all files after ${loss.name} are lost and a new file is written; disable/enable rebuilds it`, async () => {
			await using s = await openRedis({ enable: true });
			const refreshing = tracked(s.reader);
			const reader = await RedisSessionStorage.create({ client: refreshing.client, prefix: s.prefix, scanCount });
			const warn = spyOn(logger, "warn").mockImplementation(() => {});
			try {
				await s.admin.del(...loss.keys.map(key => `${s.prefix}${key}`));
				const beforeWrite = await s.readerListing();
				const lossRefreshStart = refreshing.calls.length;
				await reader.refresh();
				const refreshedBeforeWrite = await listed(reader);
				const lossRefreshScanned = sent(refreshing.calls, lossRefreshStart, "SCAN").length > 0;
				const created = "/s/a/after-loss.jsonl";
				const content = "after loss ✓\n";
				await s.storage.writeText(created, content);
				const files = { ...expected, [created]: { size: Buffer.byteLength(content), content } };
				expect(await s.stored()).toEqual(files);

				const fresh = await s.readerListing();
				expect(fresh.files).toEqual(files);
				expect(fresh.perKey).toBeGreaterThan(0);
				expect(beforeWrite.files).toEqual(expected);
				expect(beforeWrite.perKey).toBeGreaterThan(0);
				expect(refreshedBeforeWrite).toEqual(expected);
				expect(lossRefreshScanned).toBe(true);
				const opened = refreshing.calls.length;
				await reader.refresh();
				expect(await listed(reader)).toEqual(files);
				expect(sent(refreshing.calls, opened, "SCAN")).not.toEqual([]);
				expect(
					warn.mock.calls.some(
						([message]) =>
							message.includes(s.prefix) &&
							message.includes("incomplete") &&
							message.includes("disable and enable"),
					),
				).toBe(true);

				// Enable alone must not invent a new count from damaged collections.
				const damaged = await s.snapshot();
				await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
				expect(await s.snapshot()).toEqual(damaged);
				expect(await s.readerListing()).toMatchObject({ files });
				await RedisSessionStorage.disablePathIndex({ client: s.admin, prefix: s.prefix });
				await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
				warn.mockClear();
				expect(await s.readerListing()).toMatchObject({ files, perKey: 0 });
				const rebuilt = refreshing.calls.length;
				await reader.refresh();
				expect(await listed(reader)).toEqual(files);
				expect(sent(refreshing.calls, rebuilt, "SCAN")).toEqual([]);
				expect(await s.indexed()).toEqual(indexOf(files));
				expect(warn).not.toHaveBeenCalled();
			} finally {
				warn.mockRestore();
			}
		});
	}

	it("a counted create cannot hide a later lost path and size row", async () => {
		await using s = await openRedis({ enable: true });
		const reader = await RedisSessionStorage.create({ client: s.reader, prefix: s.prefix, scanCount });
		const created = "/s/a/counted-create.jsonl";
		const content = "count this create ✓\n";
		await s.storage.writeText(created, content);
		// Without the create's count increment, both damaged cardinalities match the old count.
		// The file still exists and must remain visible, not just the new file and surviving rows.
		const lost = "/s/a/1.jsonl";
		await s.admin.send("ZREM", [`${s.prefix}paths`, lost]);
		await s.admin.hdel(`${s.prefix}sizes`, lost);
		const files = { ...expected, [created]: { size: Buffer.byteLength(content), content } };
		const fresh = await s.readerListing();
		expect(fresh.files).toEqual(files);
		expect(fresh.perKey).toBeGreaterThan(0);
		await reader.refresh();
		expect(await listed(reader)).toEqual(files);
	});

	it("a genuinely empty counted prefix lists empty without a scan or a rebuild report", async () => {
		await using s = await openRedis({ enable: true });
		const refreshing = tracked(s.reader);
		const reader = await RedisSessionStorage.create({ client: refreshing.client, prefix: s.prefix, scanCount });
		for (const path of Object.keys(legacy)) await s.storage.unlink(path);
		const before = await s.snapshot();
		const warn = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			expect(await s.stored()).toEqual({});
			expect(await s.readerListing()).toMatchObject({ files: {}, perKey: 0 });
			const opened = refreshing.calls.length;
			await reader.refresh();
			expect(await listed(reader)).toEqual({});
			expect(sent(refreshing.calls, opened, "SCAN")).toEqual([]);
			expect(await s.snapshot()).toEqual(before);
			expect(warn).not.toHaveBeenCalled();
		} finally {
			warn.mockRestore();
		}
	});

	for (const phase of ["filling", "done"] as const) {
		it(`an uncounted ${phase} marker always scans and stays uncounted until disable/enable rebuilds it`, async () => {
			await using s = await openRedis({ enable: true });
			const refreshing = tracked(s.reader);
			const reader = await RedisSessionStorage.create({ client: refreshing.client, prefix: s.prefix, scanCount });
			const marker = `${phase}:published-token`;
			await s.admin.set(`${s.prefix}path-index`, marker);
			const uncounted = await s.readerListing();
			expect(uncounted.files).toEqual(expected);
			expect(uncounted.perKey).toBeGreaterThan(0);
			const opened = refreshing.calls.length;
			await reader.refresh();
			expect(await listed(reader)).toEqual(expected);
			expect(sent(refreshing.calls, opened, "SCAN")).not.toEqual([]);

			const created = "/s/a/uncounted.jsonl";
			const content = "still uncounted ✓\n";
			await s.storage.writeText(created, content);
			expect(await s.admin.get(`${s.prefix}path-index`)).toBe(marker);
			const files = { ...expected, [created]: { size: Buffer.byteLength(content), content } };
			const afterWrite = await s.readerListing();
			expect(afterWrite.files).toEqual(files);
			expect(afterWrite.perKey).toBeGreaterThan(0);
			await reader.refresh();
			expect(await listed(reader)).toEqual(files);

			// Resuming an old fill can finish it, but must not manufacture a count.
			await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
			expect(await s.admin.get(`${s.prefix}path-index`)).toBe("done:published-token");
			const completed = await s.readerListing();
			expect(completed.files).toEqual(files);
			expect(completed.perKey).toBeGreaterThan(0);
			await RedisSessionStorage.disablePathIndex({ client: s.admin, prefix: s.prefix });
			await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
			expect(await s.readerListing()).toMatchObject({ files, perKey: 0 });
			await reader.refresh();
			expect(await listed(reader)).toEqual(files);
		});
	}

	it("a scan after collection loss still remembers the enabled marker and refuses a narrowed writer", async () => {
		await using s = await openRedis({ enable: true });
		await s.admin.del(`${s.prefix}paths`, `${s.prefix}sizes`);
		await s.storage.refresh();
		expect(await listed(s.storage)).toEqual(expected);
		await s.setWriterIndexAccess(false);
		const before = await s.snapshot();
		const refused = await rejectionOf(s.storage.writeText("/s/a/refused.jsonl", "refused\n"));
		expectRestartRefusal(refused, s.prefix);
		expect(await s.snapshot()).toEqual(before);
	});

	it("stays disabled across writer opens until the operator enables this prefix", async () => {
		await using s = await openRedis();
		const before = await s.snapshot();
		const unfilled = await s.readerListing();
		expect(unfilled.files).toEqual(expected);
		expect(unfilled.perKey).toBeGreaterThan(0);

		await RedisSessionStorage.create({ client: s.writer, prefix: s.prefix, scanCount });
		expect(await s.snapshot()).toEqual(before);

		const operator = tracked(s.admin);
		await RedisSessionStorage.enablePathIndex({ client: operator.client, prefix: s.prefix, scanCount });
		const fillBatches = operator.calls.filter(
			call => call.command === "EVAL" && call.args[0]?.includes("OMP_FILL_INDEX"),
		);
		expect(fillBatches.length).toBeGreaterThan(1);
		const enabled = await s.readerListing();
		expect(enabled.files).toEqual(expected);
		expect(enabled.perKey).toBe(0);
	});

	it("lists by SCAN during a paused or stopped operator fill; rerunning enablement completes it", async () => {
		await using s = await openRedis();
		const first = pausingOperator(s.admin, "fill");
		const opening = RedisSessionStorage.enablePathIndex({ client: first.client, prefix: s.prefix, scanCount });
		await first.paused(opening);
		const partial = (await s.indexed()).paths.length;
		expect(partial).toBeGreaterThan(0);
		expect(partial).toBeLessThan(Object.keys(legacy).length);
		expect((await s.readerListing()).files).toEqual(expected);

		first.release.reject(new Error("operator stopped"));
		await expect(opening).rejects.toThrow("operator stopped");
		expect((await s.readerListing()).files).toEqual(expected);

		// Opening another store does not finish the fill.
		await RedisSessionStorage.create({ client: s.writer, prefix: s.prefix, scanCount });
		expect((await s.readerListing()).perKey).toBeGreaterThan(0);
		await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
		const completed = await s.readerListing();
		expect(completed.files).toEqual(expected);
		expect(completed.perKey).toBe(0);
	});

	for (const stage of ["fill", "finish"] as const) {
		it(`a concurrent operator completing the same token does not falsely cancel a paused ${stage}`, async () => {
			await using s = await openRedis();
			const slow = pausingOperator(s.admin, stage);
			const first = RedisSessionStorage.enablePathIndex({ client: slow.client, prefix: s.prefix, scanCount });
			await slow.paused(first);
			await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
			slow.release.resolve();
			await first;
			const listing = await s.readerListing();
			expect(listing.files).toEqual(expected);
			expect(listing.perKey).toBe(0);
		});
	}

	it("disable switches an already-open reader to legacy answers, and reenabling rebuilds current keys", async () => {
		await using s = await openRedis();
		const reader = await RedisSessionStorage.create({ client: s.reader, prefix: s.prefix, scanCount });
		await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
		await reader.refresh();
		await RedisSessionStorage.disablePathIndex({ client: s.admin, prefix: s.prefix });
		// An older build changes only the file keys.
		const key = (p: string) => `${s.prefix}file:${p}`;
		await s.admin.del(key("/s/a/1.jsonl"));
		await s.admin.set(key("/s/a/new.jsonl"), "new\n");
		await s.admin.set(key("/s/b/3.jsonl"), "changed\n");
		await s.admin.set(key("/s/c/moved.jsonl"), legacy["/s/c/6.jsonl"]);
		await s.admin.del(key("/s/c/6.jsonl"));
		const files = { ...expected };
		delete files["/s/a/1.jsonl"];
		delete files["/s/c/6.jsonl"];
		files["/s/a/new.jsonl"] = { size: 4, content: "new\n" };
		files["/s/b/3.jsonl"] = { size: 8, content: "changed\n" };
		files["/s/c/moved.jsonl"] = expected["/s/c/6.jsonl"];
		await reader.refresh();
		expect(await listed(reader)).toEqual(files);
		expect((await s.readerListing()).files).toEqual(files);

		await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
		const rebuilt = await s.readerListing();
		expect(rebuilt).toMatchObject({ files, perKey: 0 });
		expect((await s.indexed()).paths).toEqual(Object.keys(files).sort());
	});

	it("disable cancels an in-flight fill before it can change the index again or publish completion", async () => {
		await using s = await openRedis();
		const first = pausingOperator(s.admin, "fill");
		const enabling = RedisSessionStorage.enablePathIndex({ client: first.client, prefix: s.prefix, scanCount });
		await first.paused(enabling);
		await RedisSessionStorage.disablePathIndex({ client: s.admin, prefix: s.prefix });
		// An older build may now change any path, including those of the paused batch.
		const key = (p: string) => `${s.prefix}file:${p}`;
		await s.admin.del(key("/s/a/1.jsonl"));
		await s.admin.set(key("/s/a/2.jsonl"), "old append\n");
		await s.admin.set(key("/s/a/moved.jsonl"), legacy["/s/a/2/sub.jsonl"]);
		await s.admin.del(key("/s/a/2/sub.jsonl"));
		const before = await s.snapshot();
		first.release.resolve();
		await expect(enabling).rejects.toThrow("cancelled");
		expect(await s.snapshot()).toEqual(before);

		const files = { ...expected };
		delete files["/s/a/1.jsonl"];
		delete files["/s/a/2/sub.jsonl"];
		files["/s/a/2.jsonl"] = { size: 11, content: "old append\n" };
		files["/s/a/moved.jsonl"] = expected["/s/a/2/sub.jsonl"];
		expect((await s.readerListing()).files).toEqual(files);
		await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
		expect(await s.readerListing()).toMatchObject({ files, perKey: 0 });
	});

	it("writers opened before enablement maintain create, append, move and delete during the paused fill", async () => {
		await using s = await openRedis();
		const slow = pausingOperator(s.admin, "fill");
		const opening = RedisSessionStorage.enablePathIndex({ client: slow.client, prefix: s.prefix, scanCount });
		await slow.paused(opening);

		const [deleted, appended, created, source, target] = [
			"/s/a/1.jsonl",
			"/s/b/3.jsonl",
			"/s/a/new.jsonl",
			"/s/c/6.jsonl",
			"/s/c/moved.jsonl",
		];
		await s.storage.unlink(deleted);
		const writer = s.storage.openWriter(appended);
		await writer.append("more ✓\n");
		await writer.close();
		await s.storage.writeText(created, "new\n");
		await s.storage.rename(source, target);
		const appendedContent = `${legacy[appended]}more ✓\n`;
		// Check maintenance BEFORE the fill resumes: a later scan must not hide a writer that skipped it.
		const { paths, sizes } = await s.indexed();
		expect(paths).not.toContain(deleted);
		expect(sizes[deleted]).toBeUndefined();
		expect(paths).toContain(created);
		expect(sizes[created]).toBe("4");
		expect(sizes[appended]).toBe(String(Buffer.byteLength(appendedContent)));
		expect(paths).not.toContain(source);
		expect(sizes[source]).toBeUndefined();
		expect(paths).toContain(target);
		expect(sizes[target]).toBe(String(Buffer.byteLength(legacy[source])));

		const files = expectedWithout(deleted, source);
		files[appended] = { size: Buffer.byteLength(appendedContent), content: appendedContent };
		files[created] = { size: 4, content: "new\n" };
		files[target] = expected[source];
		expect((await s.readerListing()).files).toEqual(files);
		slow.release.resolve();
		await opening;
		expect(await s.readerListing()).toMatchObject({ files, perKey: 0 });
	});

	// A move or delete that chose RENAME or DEL from an earlier read of the mark would land after
	// the enabling step and leave the index listing the old path or missing the new one.
	for (const operation of ["move", "delete"] as const) {
		it(`a ${operation} held at its committing command while the operator enables leaves the index equal to the keys`, async () => {
			await using s = await openRedis();
			const reached = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			let armed = false;
			const writer = tracked(s.writer, async call => {
				const name = callName(call);
				if (!armed || !["OMP_MOVE", "OMP_REMOVE", "RENAME", "DEL"].includes(name)) return;
				armed = false;
				reached.resolve();
				await release.promise;
			});
			const storage = await RedisSessionStorage.create({ client: writer.client, prefix: s.prefix, scanCount });
			armed = true;
			const running =
				operation === "move"
					? storage.rename("/s/c/6.jsonl", "/s/c/moved.jsonl")
					: storage.deleteSessionWithArtifacts("/s/a/2.jsonl");
			await Promise.race([
				reached.promise,
				running.then(() => {
					throw new Error(`the ${operation} finished without a committing command`);
				}),
			]);
			await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
			release.resolve();
			await running;

			const stored = await s.stored();
			expect(await s.indexed()).toEqual(indexOf(stored));
		});
	}

	it("writes, appends, truncates, moves and deletes keep the index equal to the stored keys", async () => {
		await using s = await openRedis({ enable: true });
		const storage = s.storage;
		await storage.writeText("/s/a/new.jsonl", "new ✓\n");
		await storage.writeText("/s/a/1.jsonl", "rewritten\n");
		const appended = storage.openWriter("/s/b/3.jsonl");
		await appended.append("más\n");
		await appended.close();
		const truncated = storage.openWriter("/s/c/5.jsonl", { flags: "w" });
		await truncated.close();
		await storage.rename("/s/c/6.jsonl", "/s/c/6-moved.jsonl");
		await storage.rename("/s/a/new.jsonl", "/s/b/4.jsonl");
		await storage.deleteSessionWithArtifacts("/s/a/2.jsonl");
		storage.writeTextSync("/s/c/sync.jsonl", "sync\n");
		await storage.drain();

		const stored = await s.stored();
		expect(stored["/s/a/2.jsonl"]).toBeUndefined();
		expect(stored["/s/a/2/sub.jsonl"]).toBeUndefined();
		expect(stored["/s/c/6.jsonl"]).toBeUndefined();
		expect(stored["/s/b/4.jsonl"]).toEqual({ size: Buffer.byteLength("new ✓\n"), content: "new ✓\n" });
		expect(await s.indexed()).toEqual(indexOf(stored));
		const { client, calls } = tracked(s.reader);
		const reader = await RedisSessionStorage.create({ client, prefix: s.prefix, scanCount });
		expect(await listed(reader)).toEqual(stored);
		expect(calls.filter(call => call.command === "SCAN" || call.command === "STRLEN")).toEqual([]);
		for (const p of Object.keys(stored)) expect(reader.statSync(p).mtimeMs).toBe(storage.statSync(p).mtimeMs);
	});

	it("counted append creation, overwrite, self-move and replacement keep fresh and refreshed listings indexed", async () => {
		await using s = await openRedis({ enable: true });
		const refreshing = tracked(s.reader);
		const reader = await RedisSessionStorage.create({ client: refreshing.client, prefix: s.prefix, scanCount });
		const files = { ...expected };
		const assertIndexed = async () => {
			expect(await s.stored()).toEqual(files);
			expect(await s.readerListing()).toMatchObject({ files, perKey: 0 });
			const opened = refreshing.calls.length;
			await reader.refresh();
			expect(await listed(reader)).toEqual(files);
			expect(sent(refreshing.calls, opened, "SCAN")).toEqual([]);
		};
		const created = "/s/a/append-created.jsonl";
		const content = "append created ✓\n";
		const writer = s.storage.openWriter(created);
		await writer.append(content);
		await writer.close();
		files[created] = { size: Buffer.byteLength(content), content };
		await assertIndexed();
		await s.storage.writeText(created, "overwritten\n");
		files[created] = { size: 12, content: "overwritten\n" };
		await assertIndexed();
		await s.storage.rename(created, created);
		await assertIndexed();
		await s.storage.rename(created, "/s/b/4.jsonl");
		delete files[created];
		files["/s/b/4.jsonl"] = { size: 12, content: "overwritten\n" };
		await assertIndexed();
		await s.storage.unlink("/s/b/4.jsonl");
		delete files["/s/b/4.jsonl"];
		await assertIndexed();
	});

	it("a writer denied HGET can fill the index and publish every mutation using its HGETALL grant", async () => {
		await using s = await openRedis({ deny: "hget" });
		expect(await rejectionOf(s.writer.send("HGET", [`${s.prefix}meta`, "/s/a/1.jsonl"]))).toMatchObject({
			message: expect.stringMatching(/^NOPERM .*'hget' command/i),
		});
		await RedisSessionStorage.enablePathIndex({ client: s.writer, prefix: s.prefix, scanCount });
		expect(await s.readerListing()).toMatchObject({ files: expected, perKey: 0 });

		const created = "/s/a/new.jsonl";
		const content = `${serializeTitleSlot({ title: "Before", source: "auto", updatedAt: "t1" })}body ✓\n`;
		await s.storage.writeText(created, content);
		const appended = s.storage.openWriter("/s/b/3.jsonl");
		await appended.append("more ✓\n");
		await appended.close();
		await s.storage.openWriter("/s/c/5.jsonl", { flags: "w" }).close();
		await s.storage.rename("/s/c/6.jsonl", "/s/c/moved.jsonl");
		await s.storage.unlink("/s/a/1.jsonl");
		await s.storage.deleteSessionWithArtifacts("/s/a/2.jsonl");

		const files = expectedWithout("/s/a/1.jsonl", "/s/a/2.jsonl", "/s/a/2/sub.jsonl", "/s/c/6.jsonl");
		const appendedContent = `${legacy["/s/b/3.jsonl"]}more ✓\n`;
		files[created] = { size: Buffer.byteLength(content), content };
		files["/s/b/3.jsonl"] = { size: Buffer.byteLength(appendedContent), content: appendedContent };
		files["/s/c/5.jsonl"] = { size: 0, content: "" };
		files["/s/c/moved.jsonl"] = expected["/s/c/6.jsonl"];
		expect(await s.stored()).toEqual(files);
		expect(await s.indexed()).toEqual(indexOf(files));
		expect(await s.readerListing()).toMatchObject({ files, perKey: 0 });

		await s.storage.updateSessionTitle(created, { title: "After", source: "user", updatedAt: "t2" });
		const fresh = await RedisSessionStorage.create({ client: s.reader, prefix: s.prefix, scanCount });
		const titled = await fresh.readText(created);
		expect(JSON.parse(titled.split("\n")[0])).toMatchObject({
			type: "title",
			title: "After",
			source: "user",
			updatedAt: "t2",
		});
		expect(titled.slice(titled.indexOf("\n") + 1)).toBe("body ✓\n");
		expect(await s.indexed()).toEqual(indexOf(files));
	});

	for (const acl of [
		{ name: "a base-key-only writer", baseKeysOnly: true },
		{ name: "a writer denied GET", deny: "get" },
	]) {
		it(`${acl.name} on a disabled prefix can create, append, truncate, move, delete and slice without index keys`, async () => {
			await using s = await openRedis(acl);
			const created = "/s/a/new.jsonl";
			await s.storage.writeText(created, "new\n");
			const writer = s.storage.openWriter("/s/b/3.jsonl");
			await writer.append("more\n");
			await writer.close();
			await s.storage.openWriter("/s/c/5.jsonl", { flags: "w" }).close();
			await s.storage.rename("/s/c/6.jsonl", "/s/c/moved.jsonl");
			await s.storage.unlink("/s/a/2/sub.jsonl");
			expect(await s.storage.readTextSlices(created, 2, 2)).toEqual(["ne", "w\n"]);
			const files = { ...expected };
			delete files["/s/a/2/sub.jsonl"];
			delete files["/s/c/6.jsonl"];
			files[created] = { size: 4, content: "new\n" };
			files["/s/b/3.jsonl"] = {
				size: Buffer.byteLength(`${legacy["/s/b/3.jsonl"]}more\n`),
				content: `${legacy["/s/b/3.jsonl"]}more\n`,
			};
			files["/s/c/5.jsonl"] = { size: 0, content: "" };
			files["/s/c/moved.jsonl"] = expected["/s/c/6.jsonl"];
			expect((await s.readerListing()).files).toEqual(files);
			expect(await s.unexpectedKeys()).toEqual([]);
		});
	}

	it("a writer narrowed to the original keys after a successful write keeps writing a disabled prefix", async () => {
		await using s = await openRedis();
		await s.storage.writeText("/s/a/first.jsonl", "one\n");
		await s.setWriterIndexAccess(false);
		await s.storage.writeText("/s/a/second.jsonl", "two\n");
		const writer = s.storage.openWriter("/s/a/second.jsonl");
		await writer.append("more\n");
		await writer.close();
		expect(await s.admin.get(`${s.prefix}file:/s/a/first.jsonl`)).toBe("one\n");
		expect(await s.admin.get(`${s.prefix}file:/s/a/second.jsonl`)).toBe("two\nmore\n");
		expect((await s.readerListing()).files["/s/a/second.jsonl"]).toEqual({ size: 9, content: "two\nmore\n" });
		expect(await s.unexpectedKeys()).toEqual([]);
	});

	it("a read-only user with a documented grant lists a completed index without per-file commands", async () => {
		await using s = await openRedis({ enable: true });
		await expect(s.reader.set(`${s.prefix}file:/s/a/new.jsonl`, "forbidden")).rejects.toThrow();
		await expect(s.reader.hset(`${s.prefix}meta`, "/s/a/1.jsonl", "0")).rejects.toThrow();
		const indexed = await s.readerListing();
		expect(indexed.files).toEqual(expected);
		expect(indexed.perKey).toBe(0);
		expect(indexed.calls.map(call => call.command)).toContain(s.major >= 7 ? "EVAL_RO" : "EVAL");

		/** A listing by a user with `rules`, and whether it scanned. */
		const listedAs = async (name: string, rules: string[]) => {
			const { client } = await s.connectAs(name, rules);
			const tracker = tracked(client);
			const files = await listed(
				await RedisSessionStorage.create({ client: tracker.client, prefix: s.prefix, scanCount }),
			);
			return { files, scanned: tracker.calls.some(call => call.command === "SCAN") };
		};
		if (s.major >= 7) {
			// The other documented Redis 7 grant: read-write key patterns with EVAL, refused EVAL_RO.
			const viaEval = await listedAs("reader-eval", [
				`~${s.prefix}*`,
				"+@read",
				"+@connection",
				"+eval",
				"-eval_ro",
			]);
			expect(viaEval).toEqual({ files: expected, scanned: false });
		}
		// Without a script grant, a reader still gets every file, by the scan.
		const scriptRule = s.major >= 7 ? "+eval_ro" : "+eval";
		const withoutScript = await listedAs("reader-no-script", [
			...s.readerRules.filter(rule => rule !== scriptRule),
			`-${scriptRule.slice(1)}`,
		]);
		expect(withoutScript).toEqual({ files: expected, scanned: true });
	});

	it("an already-open limited writer reprobes after an ACL grant and then maintains the enabled index", async () => {
		await using s = await openRedis({ baseKeysOnly: true });
		await s.storage.writeText("/s/a/before.jsonl", "before\n");
		await s.setWriterIndexAccess(true);
		await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
		await s.storage.writeText("/s/a/after.jsonl", "after\n");
		const { paths, sizes } = await s.indexed();
		expect(paths).toContain("/s/a/after.jsonl");
		expect(sizes["/s/a/after.jsonl"]).toBe("6");
	});

	it("a writer that opened an enabled prefix reports a later key refusal instead of writing only the original keys", async () => {
		await using s = await openRedis({ enable: true });
		await s.setWriterIndexAccess(false);
		const before = await s.indexed();
		const refused = s.storage.writeText("/s/a/forbidden.jsonl", "forbidden\n");
		await expect(refused).rejects.toThrow("NOPERM");
		expect(await s.admin.get(`${s.prefix}file:/s/a/forbidden.jsonl`)).toBeNull();
		expect(await s.indexed()).toEqual(before);
		expectRestartRefusal(await rejectionOf(refused), s.prefix);
		// The set and the size hash still equal the keys.
		expect(before).toEqual(indexOf(await s.stored()));
	});

	it("a writer that maintained the index after enablement reports a later key refusal", async () => {
		await using s = await openRedis();
		await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
		await s.storage.writeText("/s/a/maintained.jsonl", "maintained\n");
		await s.setWriterIndexAccess(false);
		const refused = s.storage.writeText("/s/a/forbidden.jsonl", "forbidden\n");
		await expect(refused).rejects.toThrow("NOPERM");
		expectRestartRefusal(await rejectionOf(refused), s.prefix);
		expect(await s.admin.get(`${s.prefix}file:/s/a/forbidden.jsonl`)).toBeNull();
		await s.setWriterIndexAccess(true);
		const listing = await s.readerListing();
		expect(listing.files).toEqual(await s.stored());
		expect(listing.perKey).toBe(0);
	});

	it("a writer that read an enabled prefix and is then denied GET writes nothing and says to restart it", async () => {
		await using s = await openRedis({ enable: true });
		await s.denyWriter("get");
		const before = await s.snapshot();
		const refused = await rejectionOf(s.storage.writeText("/s/a/refused.jsonl", "refused\n"));
		expect(await s.snapshot()).toEqual(before);
		expectRestartRefusal(refused, s.prefix);
	});

	it("a writer that read an enabled prefix and is narrowed after the disabling step without a restart writes nothing and says to restart it; a store opened anew for that user writes the original keys alone", async () => {
		await using s = await openRedis({ enable: true });
		await s.storage.writeText("/s/a/enabled.jsonl", "enabled\n");
		// The disabling step, then the narrowing, with no restart between them: the order docs/session.md forbids.
		await RedisSessionStorage.disablePathIndex({ client: s.admin, prefix: s.prefix });
		await s.setWriterIndexAccess(false);
		const before = await s.snapshot();
		const refused = await rejectionOf(s.storage.writeText("/s/a/refused.jsonl", "refused\n"));
		expect(await s.snapshot()).toEqual(before);
		expectRestartRefusal(refused, s.prefix);

		// A store opened anew for the same narrowed user has read nothing of the prefix, like a restarted writer.
		const reopened = await RedisSessionStorage.create({ client: s.writer, prefix: s.prefix, scanCount });
		await reopened.writeText("/s/a/reopened.jsonl", "reopened\n");
		const files: Listing = {
			...expected,
			"/s/a/enabled.jsonl": { size: 8, content: "enabled\n" },
			"/s/a/reopened.jsonl": { size: 9, content: "reopened\n" },
		};
		expect(await s.stored()).toEqual(files);
		expect((await s.readerListing()).files).toEqual(files);
		expect(await listed(reopened)).toEqual(files);
		expect(await s.unexpectedKeys()).toEqual([]);
	});

	it("a writer that read the prefix as filling during a paused fill and is then narrowed writes nothing and says to restart it", async () => {
		await using s = await openRedis();
		const slow = pausingOperator(s.admin, "fill");
		const opening = RedisSessionStorage.enablePathIndex({ client: slow.client, prefix: s.prefix, scanCount });
		try {
			await slow.paused(opening);
			// A store opened during the paused fill reads the prefix as filling.
			const writer = await RedisSessionStorage.create({ client: s.writer, prefix: s.prefix, scanCount });
			await s.setWriterIndexAccess(false);
			const before = await s.snapshot();
			const refused = await rejectionOf(writer.writeText("/s/a/refused.jsonl", "refused\n"));
			expect(await s.snapshot()).toEqual(before);
			expectRestartRefusal(refused, s.prefix);
		} finally {
			slow.release.resolve();
			await opening.catch(() => {});
		}
	});

	// Older builds moved and deleted with RENAME and DEL, so a user that Redis refuses EVAL itself could do both. On a
	// prefix with no mark it still does: after the refused script, the store reads the mark, or is refused that read as
	// a user limited to the original keys or denied GETRANGE is, and sends the same command.
	for (const acl of [
		{ name: "a writer refused EVAL", markRefused: false },
		{ name: "a writer limited to the original keys and refused EVAL", baseKeysOnly: true, markRefused: true },
		{ name: "a writer refused EVAL and GETRANGE", denyAlso: "getrange", markRefused: true },
	]) {
		it(`${acl.name} moves and deletes a prefix with no index mark by RENAME and DEL after its read of the mark`, async () => {
			await using s = await openRedis({ deny: "eval", baseKeysOnly: acl.baseKeysOnly });
			if (acl.denyAlso) await s.denyWriter(acl.denyAlso);
			const key = (name: string) => `${s.prefix}${name}`;
			await evalRefusal(s.writer);
			// The row's user reads the mark, or Redis refuses it that read.
			const refusedMark = await s.writer.getrange(key("path-index"), 0, -1).then(
				() => false,
				() => true,
			);
			expect(refusedMark).toBe(acl.markRefused);
			const writer = tracked(s.writer);
			const storage = await RedisSessionStorage.create({ client: writer.client, prefix: s.prefix, scanCount });
			const opened = writer.calls.length;
			await storage.rename("/s/c/6.jsonl", "/s/c/moved.jsonl");
			await storage.unlink("/s/a/1.jsonl");
			await storage.deleteSessionWithArtifacts("/s/a/2.jsonl");

			// Each operation's refused script by name, its read of the mark, then the command an older build sent.
			const commands = ["GETRANGE", "RENAME", "DEL"];
			const sentInOrder = writer.calls.slice(opened).flatMap(call => {
				if (call.command === "EVAL") return [callName(call)];
				return commands.includes(call.command) ? [[call.command, ...call.args].join(" ")] : [];
			});
			const markRead = `GETRANGE ${key("path-index")} 0 -1`;
			expect(sentInOrder).toEqual([
				"OMP_MOVE",
				markRead,
				`RENAME ${key("file:/s/c/6.jsonl")} ${key("file:/s/c/moved.jsonl")}`,
				"OMP_REMOVE",
				markRead,
				`DEL ${key("file:/s/a/1.jsonl")}`,
				"OMP_REMOVE",
				markRead,
				`DEL ${key("file:/s/a/2.jsonl")} ${key("file:/s/a/2/sub.jsonl")}`,
			]);

			const files = expectedWithout("/s/a/1.jsonl", "/s/a/2.jsonl", "/s/a/2/sub.jsonl", "/s/c/6.jsonl");
			files["/s/c/moved.jsonl"] = expected["/s/c/6.jsonl"];
			expect(await s.stored()).toEqual(files);
			// An older build's metadata updates follow: the moved file keeps its mtime, and deleted files lose theirs.
			const mtimes = await s.admin.hgetall(key("meta"));
			expect(Object.keys(mtimes).sort()).toEqual(Object.keys(files).sort());
			expect(mtimes["/s/c/moved.jsonl"]).toBe("1000");
			expect((await s.readerListing()).files).toEqual(files);
			expect(await s.unexpectedKeys()).toEqual([]);
		});
	}

	// A user refused EVAL cannot maintain an index, so docs/session.md forbids enabling one it writes. When an operator
	// does, the store's next move or delete reads the mark, writes nothing and says to restart the writer.
	for (const mark of ["filling", "enabled"] as const) {
		it(`a writer refused EVAL that finds the prefix ${mark} after it opened moves and deletes nothing and says to restart it, also after the disabling step; a store opened anew moves and deletes`, async () => {
			await using s = await openRedis({ deny: "eval" });
			// Opened while the prefix had no mark, before the operator's step.
			const storage = await RedisSessionStorage.create({ client: s.writer, prefix: s.prefix, scanCount });
			const slow = pausingOperator(s.admin, "fill");
			const enabling = RedisSessionStorage.enablePathIndex({
				client: mark === "filling" ? slow.client : s.admin,
				prefix: s.prefix,
				scanCount,
			});
			try {
				await (mark === "filling" ? slow.paused(enabling) : enabling);
				const before = await s.snapshot();
				expectRestartRefusal(await rejectionOf(storage.rename("/s/c/6.jsonl", "/s/c/moved.jsonl")), s.prefix);
				expectRestartRefusal(await rejectionOf(storage.unlink("/s/a/1.jsonl")), s.prefix);
				expectRestartRefusal(await rejectionOf(storage.deleteSessionWithArtifacts("/s/a/2.jsonl")), s.prefix);
				expect(await s.snapshot()).toEqual(before);
			} finally {
				slow.release.resolve();
				await enabling.catch(() => {});
			}

			// The disabling step alone does not let this store move: it last found the prefix filling or enabled.
			await RedisSessionStorage.disablePathIndex({ client: s.admin, prefix: s.prefix });
			const disabled = await s.snapshot();
			expectRestartRefusal(await rejectionOf(storage.rename("/s/c/6.jsonl", "/s/c/moved.jsonl")), s.prefix);
			expect(await s.snapshot()).toEqual(disabled);

			// A store opened anew, as a restarted writer opens it, reads no mark and sends RENAME and DEL.
			const restarted = await RedisSessionStorage.create({ client: s.writer, prefix: s.prefix, scanCount });
			await restarted.rename("/s/c/6.jsonl", "/s/c/moved.jsonl");
			await restarted.unlink("/s/a/1.jsonl");
			const files = expectedWithout("/s/a/1.jsonl", "/s/c/6.jsonl");
			files["/s/c/moved.jsonl"] = expected["/s/c/6.jsonl"];
			expect(await s.stored()).toEqual(files);
			expect(await s.unexpectedKeys()).toEqual([]);
		});
	}

	it("in the documented order, disable, open the writer's store anew with its full grant, then narrow: its writes land on the original keys alone and readers get the base's answers", async () => {
		await using s = await openRedis({ enable: true });
		await s.storage.writeText("/s/a/enabled.jsonl", "enabled\n");
		await RedisSessionStorage.disablePathIndex({ client: s.admin, prefix: s.prefix });
		// A store opened anew, as a restarted writer opens it, while its user still holds every key; then the narrowing.
		const reopened = await RedisSessionStorage.create({ client: s.writer, prefix: s.prefix, scanCount });
		await s.setWriterIndexAccess(false);
		await reopened.writeText("/s/a/narrowed.jsonl", "narrowed\n");
		const files: Listing = {
			...expected,
			"/s/a/enabled.jsonl": { size: 8, content: "enabled\n" },
			"/s/a/narrowed.jsonl": { size: 9, content: "narrowed\n" },
		};
		expect(await s.stored()).toEqual(files);
		expect((await s.readerListing()).files).toEqual(files);
		expect(await listed(reopened)).toEqual(files);
		const operator = await RedisSessionStorage.create({ client: s.admin, prefix: s.prefix, scanCount });
		expect(await listed(operator)).toEqual(files);
		expect(await s.unexpectedKeys()).toEqual([]);
	});

	it("an enabled replacement move transfers the source title and mtime with its bytes", async () => {
		await using s = await openRedis({ enable: true });
		const source = "/s/a/1.jsonl";
		const destination = "/s/b/3.jsonl";
		const body = `${serializeTitleSlot({ title: "Source", source: "user", updatedAt: "t1" })}source body\n`;
		await s.storage.writeText(source, body);
		const mtime = s.storage.statSync(source).mtimeMs;
		await s.storage.writeText(
			destination,
			`${serializeTitleSlot({ title: "Destination", source: "user", updatedAt: "t2" })}different body\n`,
		);
		await s.storage.rename(source, destination);
		const fresh = await RedisSessionStorage.create({ client: s.reader, prefix: s.prefix });
		expect(await fresh.readText(destination)).toBe(body);
		expect(fresh.statSync(destination).mtimeMs).toBe(mtime);
		expect(fresh.existsSync(source)).toBe(false);
	});

	it("an enabled prefix holding glob syntax indexes and lists only its own keys", async () => {
		const id = Bun.randomUUIDv7().replaceAll("-", "").slice(-12);
		// As a SCAN pattern, `[x]` matches the second prefix's `x` and never its own `[x]`; `*` matches both.
		const owned = [`omp-test-${id}:[x]:`, `omp-test-${id}:x:`, `omp-test-${id}:*:`].map(prefix => ({
			prefix,
			files: Object.fromEntries(
				Object.entries(legacy).map(([p, content]) => {
					const body = `${prefix}${content}`;
					return [p, { size: Buffer.byteLength(body), content: body }];
				}),
			),
		}));
		const admin = new RedisClient(redisUrl);
		try {
			for (const { prefix, files } of owned) {
				for (const [p, { content }] of Object.entries(files)) {
					await admin.set(`${prefix}file:${p}`, content);
					await admin.hset(`${prefix}meta`, p, "1000");
				}
			}
			for (const { prefix } of owned)
				await RedisSessionStorage.enablePathIndex({ client: admin, prefix, scanCount });
			for (const { prefix, files } of owned) {
				const paths = (await admin.send("ZRANGE", [`${prefix}paths`, "0", "-1"])) as string[];
				const sizes = { ...(await admin.hgetall(`${prefix}sizes`)) };
				expect({ paths: paths.sort(), sizes }).toEqual(indexOf(files));
				expect(await listed(await RedisSessionStorage.create({ client: admin, prefix, scanCount }))).toEqual(files);
				const reader = await RedisSessionStorage.create({ client: admin, prefix, scanCount });
				await admin.del(`${prefix}paths`, `${prefix}sizes`);
				await reader.refresh();
				expect(await listed(reader)).toEqual(files);
				expect(await listed(await RedisSessionStorage.create({ client: admin, prefix, scanCount }))).toEqual(files);
			}
		} finally {
			await deleteMatching(admin, `omp-test-${id}:*`);
			admin.close();
		}
	});

	const existing = "/s/a/1.jsonl";
	const moved = "/s/b/moved.jsonl";
	const cases: {
		name: string;
		deny?: string;
		wrongKey?: "sizes" | "meta" | "title";
		run: (s: RedisSessionStorage) => Promise<unknown>;
	}[] = [
		{
			name: "a new file's write, with the size hash holding another type",
			wrongKey: "sizes",
			run: s => s.writeText("/s/a/new.jsonl", "new\n"),
		},
		{
			name: "a new file's write, refused at its size row",
			deny: "hset",
			run: s => s.writeText("/s/a/new.jsonl", "new\n"),
		},
		{ name: "a full write, refused at the file key", deny: "set", run: s => s.writeText(existing, "replaced\n") },
		{
			name: "an append, refused at the file key",
			deny: "append",
			run: async s => {
				const writer = s.openWriter(existing);
				try {
					await writer.append("more\n");
				} finally {
					await writer.close().catch(() => {});
				}
			},
		},
		{
			name: "an append, refused at the counted marker SET",
			deny: "set",
			run: async s => {
				const writer = s.openWriter(existing);
				try {
					await writer.append("more\n");
				} finally {
					await writer.close().catch(() => {});
				}
			},
		},
		{ name: "a move, refused at RENAME", deny: "rename", run: s => s.rename(existing, moved) },
		{ name: "a move, refused at its destination index entry", deny: "zadd", run: s => s.rename(existing, moved) },
		{ name: "a delete, refused at its size row", deny: "hdel", run: s => s.unlink(existing) },
		{ name: "a delete, refused at the file key", deny: "del", run: s => s.unlink(existing) },
		{
			name: "a full write with wrong-type mtime metadata",
			wrongKey: "meta",
			run: s => s.writeText(existing, "replacement\n"),
		},
		{ name: "a move with wrong-type title metadata", wrongKey: "title", run: s => s.rename(existing, moved) },
	];
	for (const c of cases) {
		it(`${c.name} leaves no store listing a missing, extra or resized file`, async () => {
			await using s = await openRedis({ enable: true, deny: c.deny });
			const wrong = c.wrongKey ? `${s.prefix}${c.wrongKey}` : undefined;
			if (wrong) {
				await s.admin.del(wrong);
				await s.admin.set(wrong, "not a hash");
			}
			const before = await s.snapshot();
			await expect(c.run(s.storage)).rejects.toThrow();
			expect(await s.snapshot()).toEqual(before);
			if (wrong) await s.admin.del(wrong);

			expect((await s.readerListing()).files).toEqual(expected);
			await RedisSessionStorage.enablePathIndex({ client: s.admin, prefix: s.prefix, scanCount });
			expect((await s.readerListing()).files).toEqual(expected);
		});
	}
});

describe.skipIf(!noEvalRedisUrl)("RedisSessionStorage with EVAL renamed away", () => {
	const unknownEval = /^ERR unknown command [`']EVAL[`'],/i;

	it("moves, unlinks and deletes artifacts on an unmarked prefix through native commands", async () => {
		await using s = await openRedis({ noEvalUrl: noEvalRedisUrl });
		expect(await rejectionOf(s.writer.send("EVAL", ["return 1", "0"]))).toMatchObject({
			message: expect.stringMatching(unknownEval),
		});
		const writer = tracked(s.writer);
		const storage = await RedisSessionStorage.create({ client: writer.client, prefix: s.prefix, scanCount });
		await storage.rename("/s/c/6.jsonl", "/s/c/moved.jsonl");
		await storage.unlink("/s/a/1.jsonl");
		await storage.deleteSessionWithArtifacts("/s/a/2.jsonl");
		expect(writer.calls.filter(call => call.command === "RENAME" || call.command === "DEL")).toEqual([
			{
				command: "RENAME",
				args: [`${s.prefix}file:/s/c/6.jsonl`, `${s.prefix}file:/s/c/moved.jsonl`],
			},
			{ command: "DEL", args: [`${s.prefix}file:/s/a/1.jsonl`] },
			{ command: "DEL", args: [`${s.prefix}file:/s/a/2.jsonl`, `${s.prefix}file:/s/a/2/sub.jsonl`] },
		]);

		const files = expectedWithout("/s/a/1.jsonl", "/s/a/2.jsonl", "/s/a/2/sub.jsonl", "/s/c/6.jsonl");
		files["/s/c/moved.jsonl"] = expected["/s/c/6.jsonl"];
		expect(await s.stored()).toEqual(files);
		expect(await listed(storage)).toEqual(files);
		expect((await s.readerListing()).files).toEqual(files);
		expect(Object.keys(await s.admin.hgetall(`${s.prefix}meta`)).sort()).toEqual(Object.keys(files).sort());
		expect(await s.unexpectedKeys()).toEqual([]);
	});

	for (const state of ["filling", "done"] as const) {
		it(`a ${state} marker blocks native mutations until disable and a writer restart`, async () => {
			await using s = await openRedis({ noEvalUrl: noEvalRedisUrl });
			const writer = tracked(s.writer);
			const storage = await RedisSessionStorage.create({ client: writer.client, prefix: s.prefix, scanCount });
			// The operator cannot use EVAL on this server; seed its index state with native commands.
			await s.admin.send("ZADD", [`${s.prefix}paths`, ...Object.keys(legacy).flatMap(path => ["0", path])]);
			for (const [path, file] of Object.entries(expected))
				await s.admin.hset(`${s.prefix}sizes`, path, String(file.size));
			await s.admin.set(`${s.prefix}path-index`, `${state}:test`);
			const before = await s.snapshot();
			for (const mutate of [
				() => storage.rename("/s/c/6.jsonl", "/s/c/moved.jsonl"),
				() => storage.unlink("/s/a/1.jsonl"),
				() => storage.deleteSessionWithArtifacts("/s/a/2.jsonl"),
			]) {
				expectRestartRefusal(await rejectionOf(mutate()), s.prefix, unknownEval);
			}
			expect(await s.snapshot()).toEqual(before);
			expect(await listed(storage)).toEqual(expected);
			expect(writer.calls.filter(call => call.command === "RENAME" || call.command === "DEL")).toEqual([]);

			const openedAfter = await RedisSessionStorage.create({ client: s.writer, prefix: s.prefix, scanCount });
			expect(await listed(openedAfter)).toEqual(expected);
			expectRestartRefusal(await rejectionOf(openedAfter.unlink("/s/a/1.jsonl")), s.prefix, unknownEval);
			expect(await s.snapshot()).toEqual(before);

			await RedisSessionStorage.disablePathIndex({ client: s.admin, prefix: s.prefix });
			const disabled = await s.snapshot();
			const beforeRename = writer.calls.length;
			expectRestartRefusal(
				await rejectionOf(storage.rename("/s/c/6.jsonl", "/s/c/moved.jsonl")),
				s.prefix,
				unknownEval,
			);
			expect(writer.calls.slice(beforeRename).map(callName)).toEqual(["OMP_MOVE"]);
			expect(await s.snapshot()).toEqual(disabled);

			const restarted = await RedisSessionStorage.create({ client: s.writer, prefix: s.prefix, scanCount });
			await restarted.rename("/s/c/6.jsonl", "/s/c/moved.jsonl");
			await restarted.unlink("/s/a/1.jsonl");
			const files = expectedWithout("/s/a/1.jsonl", "/s/c/6.jsonl");
			files["/s/c/moved.jsonl"] = expected["/s/c/6.jsonl"];
			expect(await s.stored()).toEqual(files);
			expect(await listed(restarted)).toEqual(files);
			expect(await s.unexpectedKeys()).toEqual([]);
		});
	}
});

/** A prefix's stored keys, file contents, mtime fields and titles, read the same way from the double and from Redis. */
interface StoredState {
	keys: string[];
	files: Record<string, string>;
	metaFields: string[];
	titles: Record<string, string>;
}

function doubleState(redis: FakeRedis, prefix = "omp:sessions:"): StoredState {
	const keys: string[] = [];
	const files: Record<string, string> = {};
	for (const [key, value] of redis.strings) {
		if (!key.startsWith(prefix)) continue;
		keys.push(key.slice(prefix.length));
		if (key.startsWith(`${prefix}file:`)) files[key.slice(`${prefix}file:`.length)] = value;
	}
	// Redis deletes an emptied hash; the double keeps it.
	for (const [key, hash] of redis.hashes) {
		if (key.startsWith(prefix) && hash.size > 0) keys.push(key.slice(prefix.length));
	}
	return {
		keys: keys.sort(),
		files,
		metaFields: [...(redis.hashes.get(`${prefix}meta`)?.keys() ?? [])].sort(),
		titles: Object.fromEntries(redis.hashes.get(`${prefix}title`) ?? []),
	};
}

async function redisState(admin: RedisClient, prefix: string): Promise<StoredState> {
	const keys = ((await admin.send("KEYS", [`${prefix}*`])) as string[]).map(key => key.slice(prefix.length)).sort();
	const files: Record<string, string> = {};
	for (const key of keys) {
		if (key.startsWith("file:")) files[key.slice("file:".length)] = (await admin.get(`${prefix}${key}`)) ?? "";
	}
	return {
		keys,
		files,
		metaFields: Object.keys(await admin.hgetall(`${prefix}meta`)).sort(),
		titles: { ...(await admin.hgetall(`${prefix}title`)) },
	};
}

describe.skipIf(!redisUrl)("the Redis test double's move and delete scripts against Redis", () => {
	// Same inputs through createFakeRedis() and a real server: two stores share each keyspace.
	const cases: { name: string; run: (a: RedisSessionStorage, b: RedisSessionStorage) => Promise<unknown> }[] = [
		{ name: "a move", run: a => a.rename("/p/a.jsonl", "/p/b.jsonl") },
		{ name: "a move onto an existing file", run: a => a.rename("/p/a.jsonl", "/p/c.jsonl") },
		{ name: "a move onto itself", run: a => a.rename("/p/a.jsonl", "/p/a.jsonl") },
		{
			name: "a move whose source another store deleted",
			run: async (a, b) => {
				await b.unlink("/p/a.jsonl");
				await a.rename("/p/a.jsonl", "/p/b.jsonl");
			},
		},
		{ name: "a delete", run: a => a.unlink("/p/c.jsonl") },
		{ name: "a delete with artifacts", run: a => a.deleteSessionWithArtifacts("/p/a.jsonl") },
		{
			name: "a delete of files another store deleted",
			run: async (a, b) => {
				await b.deleteSessionWithArtifacts("/p/a.jsonl");
				await a.deleteSessionWithArtifacts("/p/a.jsonl");
			},
		},
	];

	/** Seed, run one case, and report its answer, a fresh store's listing and the stored state. */
	async function observe(
		client: FakeRedis | RedisClient,
		prefix: string | undefined,
		run: (a: RedisSessionStorage, b: RedisSessionStorage) => Promise<unknown>,
	) {
		const a = await RedisSessionStorage.create({ client, prefix });
		await a.writeText("/p/a.jsonl", `${serializeTitleSlot({ title: "A", source: "user", updatedAt: "t1" })}{}\n`);
		await a.writeText("/p/a/artifact.txt", "artifact\n");
		await a.writeText("/p/c.jsonl", `${serializeTitleSlot({ title: "C", source: "auto", updatedAt: "t2" })}{}\n`);
		await a.writeText("/p/other.jsonl", "other\n");
		const b = await RedisSessionStorage.create({ client, prefix });
		let answer: { error?: string } = {};
		try {
			await run(a, b);
		} catch (error) {
			answer = { error: error instanceof Error ? error.message : String(error) };
		}
		const fresh = await RedisSessionStorage.create({ client, prefix });
		return {
			answer,
			listed: fresh.listFilesSync("/p", "*").sort(),
			artifact: fresh.existsSync("/p/a/artifact.txt"),
		};
	}

	for (const c of cases) {
		it(`${c.name} answers and stores the same keys through the double as through Redis`, async () => {
			const redis = createFakeRedis();
			const viaDouble = await observe(redis, undefined, c.run);
			const prefix = `omp-test-${Bun.randomUUIDv7().replaceAll("-", "").slice(-12)}:`;
			const admin = new RedisClient(redisUrl);
			try {
				const viaRedis = await observe(admin, prefix, c.run);
				expect(viaDouble).toEqual(viaRedis);
				expect(doubleState(redis)).toEqual(await redisState(admin, prefix));
			} finally {
				await deleteMatching(admin, `${prefix}*`);
				admin.close();
			}
		});
	}

	// The move above reaches the double's `rename` through its script; this one through the direct command.
	it("a move onto itself by a store Redis refuses EVAL sends RENAME and keeps the file through the double as through Redis", async () => {
		await using s = await openRedis({ deny: "eval" });
		// The refusal this server gives the writer's user, which the double then gives the store's move script.
		const refusal = await evalRefusal(s.writer);
		const redis = createFakeRedis();
		for (const [p, content] of Object.entries(legacy)) {
			await redis.set(`${s.prefix}file:${p}`, content);
			await redis.hset(`${s.prefix}meta`, p, "1000");
		}
		const file = "/s/a/1.jsonl";
		const viaDouble = await RedisSessionStorage.create({ client: redis, prefix: s.prefix, scanCount });
		redis.failNext("send", refusal);
		await viaDouble.rename(file, file);
		const viaRedis = await RedisSessionStorage.create({ client: s.writer, prefix: s.prefix, scanCount });
		await viaRedis.rename(file, file);

		const key = `${s.prefix}file:${file}`;
		expect(redis.calls.filter(call => call.method === "rename").map(call => call.args)).toEqual([[key, key]]);
		const stored = await redisState(s.admin, s.prefix);
		expect(stored.files[file]).toBe(legacy[file]);
		expect(doubleState(redis, s.prefix)).toEqual(stored);
	});
});
