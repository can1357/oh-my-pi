import { logger, toError } from "@oh-my-pi/pi-utils";
import {
	IndexedSessionStorage,
	type SessionStorageBackend,
	type SessionStorageIndexEntry,
} from "./indexed-session-storage";
import { SessionWriteConflictError } from "./session-storage";
import type { SessionTitleUpdate } from "./session-title-slot";

/**
 * Minimal subset of the `bun:redis` `RedisClient` surface used by
 * {@link RedisSessionStorage}. Keeping the contract narrow (and accepting any
 * client that conforms) lets callers swap in test doubles or shared clients
 * without dragging the entire Bun typings into this module. `send` must forward
 * `EVAL` with the storage's Lua scripts, each named on its first line: a write
 * (`OMP_WRITE_FULL`), append (`OMP_APPEND`), title update (`OMP_UPDATE_TITLE`),
 * move (`OMP_MOVE`) or delete (`OMP_REMOVE`) checks the marker in its script.
 * Listing an enabled path index sends `OMP_READ_INDEX` with `EVAL_RO` (or `EVAL`)
 * once per page of at most 500 paths: five declared keys and one argument, the
 * page's `ZRANGEBYLEX` lower bound, which excludes the previous page's last path.
 * The operator methods send their own scripts.
 * An indexed directory delete may repeat read-only discovery before its atomic deletion.
 */
export interface RedisSessionStorageClient {
	send(command: string, args: string[]): Promise<unknown>;
	get(key: string): Promise<string | null>;
	getrange(key: string, start: number, end: number): Promise<string>;
	strlen(key: string): Promise<number>;
	set(key: string, value: string): Promise<unknown>;
	append(key: string, value: string): Promise<number>;
	del(...keys: string[]): Promise<number>;
	rename(src: string, dst: string): Promise<unknown>;
	scan(cursor: string, ...args: string[]): Promise<[string, string[]]>;
	hset(key: string, field: string, value: string): Promise<unknown>;
	hgetall(key: string): Promise<Record<string, string>>;
	hdel(key: string, ...fields: string[]): Promise<unknown>;
}

export interface RedisSessionStorageOptions {
	/** A connected `bun:redis` RedisClient (or any compatible adapter). */
	client: RedisSessionStorageClient;
	/**
	 * Key prefix applied to every Redis key this storage owns. Default `omp:sessions:`.
	 * Trailing colon is preserved verbatim — set to a project-scoped prefix to share
	 * one Redis instance between multiple agents. Redis glob characters in the prefix
	 * (`*`, `?`, `[`, `]`, `\`) are literal, so `project[qa]:` owns only `project[qa]:` keys.
	 */
	prefix?: string;
	/**
	 * Maximum number of keys returned per SCAN batch when warming the metadata index
	 * and when the operator fill (`enablePathIndex`) scans file keys. Default 500.
	 */
	scanCount?: number;
}

const DEFAULT_PREFIX = "omp:sessions:";
const DEFAULT_SCAN_COUNT = 500;
// Match the existing batch scale while bounding every enabled read script's work,
// including size, mtime and title fields. This is independent of SCAN's count hint.
const INDEX_PAGE_SIZE = 500;
const MARKER_GET_DENIED = "OMP_INDEX_MARKER_GET_DENIED";
const REMOVE_ATTEMPTS = 6;

const INDEX_REBUILD = "OMP_INDEX_REBUILD";

// The optional count suffix leaves filling/done recognizable to published readers.
// Only a new enablement after disable creates it; old markers remain uncounted.
const MARKER_LUA = `local function markerState(state)
	if not state then return nil end
	local phase, token = string.match(state, "^(%a+):(.+)$")
	if phase ~= "filling" and phase ~= "done" then error("invalid Redis path index state") end
	local identity, count = string.match(token, "^(.+):count:(%-?%d+)$")
	return phase, identity or token, count and tonumber(count) or nil
end
local function markerText(phase, token, count)
	return phase .. ":" .. token .. (count and (":count:" .. string.format("%.0f", count)) or "")
end`;

const STATE_LUA = `${MARKER_LUA}
local function failed(reply)
	return type(reply) == "table" and reply.err ~= nil
end
local function enabled(marker)
	local state = redis.pcall("GET", marker)
	if failed(state) then
		if string.find(state.err, "The user executing the script can't run this command or subcommand", 1, true) or
			string.find(state.err, "has no permissions to run the 'get' command", 1, true) then
			return "get-denied"
		end
		error(state.err)
	end
	if not state then return false end
	markerState(state)
	return state
end`;

const ENABLE_INDEX_SCRIPT = `-- OMP_ENABLE_INDEX
${MARKER_LUA}
local state = redis.call("GET", KEYS[1])
local phase, token = markerState(state)
if phase == "done" then return false end
if phase == "filling" then return token end
redis.call("DEL", KEYS[2], KEYS[3])
redis.call("SET", KEYS[1], markerText("filling", ARGV[1], 0))
return ARGV[1]`;

const FINISH_INDEX_SCRIPT = `-- OMP_FINISH_INDEX
${MARKER_LUA}
local state = redis.call("GET", KEYS[1])
local phase, token, count = markerState(state)
if token ~= ARGV[1] then return 0 end
if phase == "done" then return 1 end
redis.call("SET", KEYS[1], markerText("done", token, count))
return 1`;

/** Reads only, so Redis 7 and later run it with `EVAL_RO`. Never trusts an uncounted or incomplete index. */
const READ_INDEX_SCRIPT = `-- OMP_READ_INDEX
${MARKER_LUA}
local phase, _, count = markerState(redis.call("GET", KEYS[1]))
if phase ~= "done" then return false end
if count == nil then return {"${INDEX_REBUILD}", "uncounted"} end
local paths = redis.call("ZCARD", KEYS[2])
local sizes = redis.call("HLEN", KEYS[3])
if count ~= paths or count ~= sizes then return {"${INDEX_REBUILD}", "incomplete"} end
local page = redis.call("ZRANGEBYLEX", KEYS[2], ARGV[1], "+", "LIMIT", 0, ${INDEX_PAGE_SIZE})
if #page == 0 then return {page, {}, {}, {}} end
return {page, redis.call("HMGET", KEYS[3], unpack(page)),
	redis.call("HMGET", KEYS[4], unpack(page)), redis.call("HMGET", KEYS[5], unpack(page))}`;

/**
 * Preflight every index/metadata type and write permission before publishing
 * a file. Redis 6 has no ACL dry-run API: valid-arity, invalid-syntax probes
 * test HSET/ZADD/SET at their ACTUAL target keys, and confirmed-absent removals
 * test HDEL/ZREM without changing data. No undo permission is assumed.
 * Effects replication permits writes after Redis 6's nondeterministic HGETALL
 * fallback, even with lua-replicate-commands=no.
 */
const INDEX_LUA = `redis.replicate_commands()
${STATE_LUA}
local legacyHashes = {}
local function hashField(key, field)
	local rows = legacyHashes[key]
	if not rows then
		local reply = redis.pcall("HGET", key, field)
		if not failed(reply) then return reply end
		-- Reuse the base reader's HGETALL grant if a new HGET grant is absent.
		rows = redis.call("HGETALL", key); legacyHashes[key] = rows
	end
	for i = 1, #rows, 2 do if rows[i] == field then return rows[i + 1] end end
	return false
end
local function absentHashField(key, prefix)
	local field = prefix
	while hashField(key, field) do field = field .. "." end
	return field
end
local function absentMember(key, prefix)
	local member = prefix
	local score = redis.pcall("ZSCORE", key, member)
	if failed(score) then
		local existing = {}
		for _, value in ipairs(redis.call("ZRANGE", key, 0, -1)) do existing[value] = true end
		while existing[member] do member = member .. "." end
	else
		while score do member = member .. "."; score = redis.call("ZSCORE", key, member) end
	end
	return member
end
local function fileCommand(command)
	return command == "SET" or command == "APPEND" or command == "RENAME" or command == "DEL"
end
local function run(marker, state, writes)
	local hashTypes, setTypes, checked = {}, {}, {}
	local prefix = marker .. ":permission-probe"
	local phase, token, count = markerState(state)
	local updateMarker = false
	for _, write in ipairs(writes) do
		local command, key = write[1], write[2]
		if count ~= nil and (command == "ZADD" or command == "ZREM") then updateMarker = true end
		if (command == "HSET" or command == "HDEL") and not hashTypes[key] then
			hashField(key, write[3]); hashTypes[key] = true
		elseif (command == "ZADD" or command == "ZREM") and not setTypes[key] then
			redis.call("ZRANGE", key, 0, 0); setTypes[key] = true
		end
		if redis.acl_check_cmd then
			if not redis.acl_check_cmd(unpack(write)) then
				return redis.error_reply("NOPERM write command is not permitted: " .. command)
			end
		elseif not fileCommand(command) then
			local commands = checked[command]
			if not commands then commands = {}; checked[command] = commands end
			if not commands[key] then
				local probe
				if command == "HSET" then
					-- Five arguments pass HSET's command-table arity check
					-- (and ACL check) but fail its field/value pairing check.
					probe = redis.pcall("HSET", key, "", "", "")
					if not failed(probe) or not string.find(string.lower(probe.err), "wrong number of arg", 1, true) then return probe end
				elseif command == "HDEL" then
					probe = redis.pcall("HDEL", key, absentHashField(key, prefix))
					if failed(probe) then return probe end
				elseif command == "ZADD" then
					probe = redis.pcall("ZADD", key, "NX", "XX", 0, prefix)
					if not failed(probe) or not (
						string.find(probe.err, "XX and NX options", 1, true) or
						string.find(string.lower(probe.err), "not a valid float", 1, true) or
						string.lower(probe.err) == "err syntax error"
					) then return probe end
				elseif command == "ZREM" then
					probe = redis.pcall("ZREM", key, absentMember(key, prefix))
					if failed(probe) then return probe end
				end
				commands[key] = true
			end
		end
	end
	-- The marker SET runs after membership changes, so validate it before any publication too.
	if updateMarker then
		if redis.acl_check_cmd then
			if not redis.acl_check_cmd("SET", marker, state) then
				return redis.error_reply("NOPERM write command is not permitted: SET")
			end
		else
			local probe = redis.pcall("SET", marker, state, "NX", "XX")
			if not failed(probe) or string.lower(probe.err) ~= "err syntax error" then return probe end
		end
	end
	-- A native file command either rejects without changing data or succeeds.
	-- For a multi-file DEL, every chunk has the same first key/ACL argument.
	-- All later index/metadata commands have already passed type/ACL checks.
	for _, write in ipairs(writes) do
		if fileCommand(write[1]) then
			local reply = redis.pcall(unpack(write))
			if failed(reply) then return reply end
		end
	end
	local delta = 0
	for _, write in ipairs(writes) do
		if not fileCommand(write[1]) then
			local reply = redis.call(unpack(write))
			if write[1] == "ZADD" then delta = delta + reply
			elseif write[1] == "ZREM" then delta = delta - reply end
		end
	end
	if updateMarker and delta ~= 0 then
		redis.call("SET", marker, markerText(phase, token, count + delta))
	end
	return nil
end`;

// Mutation replies end with 1 when they observed an active index (filling
// or done), including read-only directory discovery, and 0 when absent.

const WRITE_FULL_SCRIPT = `-- OMP_WRITE_FULL
${INDEX_LUA}
local active = #KEYS > 3 and enabled(KEYS[4])
if active == "get-denied" then return {"${MARKER_GET_DENIED}"} end
local indexed = active and 1 or 0
local expected = ARGV[6]
if expected ~= "" then
	local actual = -1
	if redis.call("EXISTS", KEYS[1]) == 1 then actual = redis.call("STRLEN", KEYS[1]) end
	if actual ~= tonumber(expected) then return {0, actual, indexed} end
end
if active then
	local index = {KEYS[4], KEYS[5], KEYS[6]}
	local title = ARGV[4] == "1" and {"HSET", KEYS[3], ARGV[2], ARGV[5]} or {"HDEL", KEYS[3], ARGV[2]}
	local failure = run(index[1], active, {
		{"ZADD", index[2], 0, ARGV[2]}, {"HSET", index[3], ARGV[2], string.len(ARGV[1])},
		{"SET", KEYS[1], ARGV[1]}, {"HSET", KEYS[2], ARGV[2], ARGV[3]}, title,
	})
	if failure then return failure end
else
	redis.call("SET", KEYS[1], ARGV[1])
	redis.call("HSET", KEYS[2], ARGV[2], ARGV[3])
	if ARGV[4] == "1" then redis.call("HSET", KEYS[3], ARGV[2], ARGV[5])
	else redis.call("HDEL", KEYS[3], ARGV[2]) end
end
return {1, string.len(ARGV[1]), indexed}`;

const APPEND_SCRIPT = `-- OMP_APPEND
${INDEX_LUA}
local active = #KEYS > 2 and enabled(KEYS[3])
if active == "get-denied" then return {"${MARKER_GET_DENIED}"} end
local size
if active then
	local index = {KEYS[3], KEYS[4], KEYS[5]}
	size = redis.call("STRLEN", KEYS[1]) + string.len(ARGV[1])
	local failure = run(index[1], active, {
		{"ZADD", index[2], 0, ARGV[2]}, {"HSET", index[3], ARGV[2], size},
		{"APPEND", KEYS[1], ARGV[1]}, {"HSET", KEYS[2], ARGV[2], ARGV[3]},
	})
	if failure then return failure end
else
	size = redis.call("APPEND", KEYS[1], ARGV[1])
	redis.call("HSET", KEYS[2], ARGV[2], ARGV[3])
end
return {size, active and 1 or 0}`;

const UPDATE_TITLE_SCRIPT = `-- OMP_UPDATE_TITLE
${INDEX_LUA}
local active = #KEYS > 2 and enabled(KEYS[3])
if active == "get-denied" then return {"${MARKER_GET_DENIED}"} end
if active then
	local failure = run(KEYS[3], active, {
		{"HSET", KEYS[1], ARGV[1], ARGV[2]}, {"HSET", KEYS[2], ARGV[1], ARGV[3]},
	})
	if failure then return failure end
else
	redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
	redis.call("HSET", KEYS[2], ARGV[1], ARGV[3])
end
return {1, active and 1 or 0}`;

const MOVE_SCRIPT = `-- OMP_MOVE
${INDEX_LUA}
local active = enabled(KEYS[5])
if active == "get-denied" then return {"${MARKER_GET_DENIED}"} end
if not active then
	local reply = redis.pcall("RENAME", KEYS[1], KEYS[2])
	if failed(reply) then return reply end
	return {0}
end
if redis.call("EXISTS", KEYS[1]) == 0 then return redis.error_reply("ERR no such key") end
local size = redis.call("STRLEN", KEYS[1])
local title = hashField(KEYS[4], ARGV[1])
local index = {KEYS[5], KEYS[6], KEYS[7]}
local writes = {
	{"ZREM", index[2], ARGV[1]}, {"HDEL", index[3], ARGV[1]},
	{"ZADD", index[2], 0, ARGV[2]}, {"HSET", index[3], ARGV[2], size},
	{"RENAME", KEYS[1], KEYS[2]},
	{"HDEL", KEYS[3], ARGV[1]}, {"HSET", KEYS[3], ARGV[2], ARGV[3]},
	{"HDEL", KEYS[4], ARGV[1]},
}
if title then writes[#writes + 1] = {"HSET", KEYS[4], ARGV[2], title} end
local failure = run(index[1], active, writes)
if failure then return failure end
return {1}`;

// ARGV: lex lower bound, lex upper bound, then declared paths. A counted done index returns
// the discovered undeclared paths as {0, paths, 1} without writing.
const REMOVE_SCRIPT = `-- OMP_REMOVE
${INDEX_LUA}
local index = {KEYS[#KEYS - 2], KEYS[#KEYS - 1], KEYS[#KEYS]}
local active = enabled(index[1])
if active == "get-denied" then return {"${MARKER_GET_DENIED}"} end
local function fileDeletes()
	local commands = {}
	for first = 3, #KEYS - 3, 500 do
		-- Keep the base bulk DEL's first argument in every bounded chunk.
		local command = {"DEL", KEYS[3]}
		for i = first, math.min(first + 499, #KEYS - 3) do
			if i ~= 3 then command[#command + 1] = KEYS[i] end
		end
		commands[#commands + 1] = command
	end
	return commands
end
if not active then
	for _, command in ipairs(fileDeletes()) do
		local reply = redis.pcall(unpack(command))
		if failed(reply) then return reply end
	end
	return {0}
end
local paths, seen = {}, {}
for i = 3, #ARGV do
	if not seen[ARGV[i]] then
		seen[ARGV[i]] = true
		paths[#paths + 1] = ARGV[i]
	end
end
if ARGV[1] ~= "" then
	local phase, _, count = markerState(active)
	if phase == "done" and count ~= nil and
		count == redis.call("ZCARD", index[2]) and count == redis.call("HLEN", index[3]) then
		local extra = {}
		for _, path in ipairs(redis.call("ZRANGEBYLEX", index[2], ARGV[1], ARGV[2])) do
			if not seen[path] then extra[#extra + 1] = path end
		end
		if #extra > 0 then return {0, extra, 1} end
	end
end
local writes = {}
for _, path in ipairs(paths) do
	writes[#writes + 1] = {"ZREM", index[2], path}
	writes[#writes + 1] = {"HDEL", index[3], path}
end
for _, command in ipairs(fileDeletes()) do writes[#writes + 1] = command end
for _, path in ipairs(paths) do
	writes[#writes + 1] = {"HDEL", KEYS[1], path}
	writes[#writes + 1] = {"HDEL", KEYS[2], path}
end
local failure = run(index[1], active, writes)
if failure then return failure end
return {1}`;

const FILL_INDEX_SCRIPT = `-- OMP_FILL_INDEX
${INDEX_LUA}
local state = redis.call("GET", KEYS[1])
local phase, token = markerState(state)
if token ~= ARGV[1] then return 0 end
if phase == "done" then return 2 end
local writes = {}
for i = 4, #KEYS do
	local path = ARGV[i - 2]
	if redis.call("EXISTS", KEYS[i]) == 1 then
		writes[#writes + 1] = {"ZADD", KEYS[2], 0, path}
		writes[#writes + 1] = {"HSET", KEYS[3], path, redis.call("STRLEN", KEYS[i])}
	else
		writes[#writes + 1] = {"ZREM", KEYS[2], path}
		writes[#writes + 1] = {"HDEL", KEYS[3], path}
	end
end
local failure = run(KEYS[1], state, writes)
if failure then return failure end
return 1`;

function keyPermissionRefused(error: unknown): boolean {
	// These are dispatch-time replies observed on Redis 6 and 8. Inner Lua
	// errors carry script context; our own preflight errors use distinct text.
	const message = toError(error).message;
	return (
		message === "NOPERM No permissions to access a key" ||
		message === "NOPERM this user has no permissions to access one of the keys used as arguments"
	);
}

/** The dispatch-time refusal of `command` itself (Redis 6 and 7.0 wording, then 7.2 and later). */
function commandPermissionRefused(error: unknown, command: string): boolean {
	return new RegExp(
		`^NOPERM (?:this user|User [^\\r\\n]+) has no permissions to run the '${command}' command(?: or its subcommand)?$`,
		"i",
	).test(toError(error).message);
}

/** Redis's dispatch-time unknown-command reply, without Lua/script context. */
function commandMissing(error: unknown, command: "eval" | "eval_ro"): boolean {
	return new RegExp(`^ERR unknown command [\`']?${command}[\`']?(?:,|$)`, "i").test(toError(error).message);
}

/**
 * The flag that ends a mutation script's reply table of `length` elements.
 * Any other shape, such as an adapter's own reply, says nothing.
 */
function indexedFlag(reply: unknown, length: number): boolean | undefined {
	return Array.isArray(reply) && reply.length === length ? Number(reply[length - 1]) === 1 : undefined;
}

/**
 * The error of a write that Redis refused the path index after this store last found `prefix` filling or done. The
 * write sends nothing more: from the refusal alone the store cannot tell a disabled prefix from an enabled one whose
 * writer lost its grants, and writing only the original keys there would leave the index without the file.
 */
function indexAccessLost(prefix: string, cause: unknown): Error {
	return new Error(
		`NOPERM Redis refused this writer the path index of prefix ${prefix}, which it last read as filling or enabled. It wrote nothing. Restart the writer. To narrow writers to the original keys, disable the index, restart every writer, then narrow (docs/session.md).`,
		{ cause },
	);
}

/** Escape Redis glob syntax so a SCAN pattern matches `text` literally. */
function literalGlob(text: string): string {
	return text.replace(/[\\*?[\]]/g, "\\$&");
}

/** The inclusive start and exclusive end of a UTF-8 path prefix, in Redis's byte order. */
function pathPrefixBounds(prefix: string): [string, string] {
	prefix = prefix.toWellFormed();
	for (let end = prefix.length; end > 0;) {
		let at = end - 1;
		const unit = prefix.charCodeAt(at);
		if (unit >= 0xdc00 && unit <= 0xdfff) at--;
		const point = prefix.codePointAt(at)!;
		if (point < 0x10ffff) {
			const next = point === 0xd7ff ? 0xe000 : point + 1;
			return [`[${prefix}`, `(${prefix.slice(0, at)}${String.fromCodePoint(next)}`];
		}
		end = at;
	}
	return [prefix === "" ? "-" : `[${prefix}`, "+"];
}

function indexedSize(path: string, row: string): number {
	const size = Number(row);
	if (!/^\d+$/.test(row) || !Number.isSafeInteger(size)) throw new Error(`Invalid Redis index size for ${path}`);
	return size;
}

/** Unicode scalar order equals UTF-8 byte order, unlike JavaScript's UTF-16 string comparison. */
function compareIndexPaths(left: string, right: string): number {
	let a = 0;
	let b = 0;
	while (a < left.length && b < right.length) {
		const x = left.codePointAt(a)!;
		const y = right.codePointAt(b)!;
		if (x !== y) return x - y;
		a += x > 0xffff ? 2 : 1;
		b += y > 0xffff ? 2 : 1;
	}
	return left.length - right.length;
}

/** HMGET's nil fields can arrive as null or false, depending on the adapter's protocol. */
function indexField(raw: unknown): string | undefined {
	if (raw === null || raw === undefined || raw === false) return undefined;
	if (typeof raw !== "string") throw new Error("Unexpected Redis path index reply");
	return raw;
}

function encodeTitleMeta(title: SessionTitleUpdate): string {
	return JSON.stringify(title);
}

function decodeTitleMeta(raw: string | undefined): SessionTitleUpdate | undefined {
	if (!raw) return undefined;
	try {
		const parsed = JSON.parse(raw) as unknown;
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const record = parsed as Record<string, unknown>;
		if (typeof record.updatedAt !== "string") return undefined;
		const source = record.source === "auto" || record.source === "user" ? record.source : undefined;
		return {
			title: typeof record.title === "string" ? record.title : undefined,
			source,
			updatedAt: record.updatedAt,
		};
	} catch {
		return undefined;
	}
}

function sessionIndexEntry(
	path: string,
	size: number,
	rawMtime: string | undefined,
	rawTitle: string | undefined,
	fallbackMtimeMs: number,
): SessionStorageIndexEntry {
	const parsedMtime = rawMtime === undefined ? Number.NaN : Number(rawMtime);
	const title = decodeTitleMeta(rawTitle);
	return {
		path,
		size,
		mtimeMs: Number.isFinite(parsedMtime) ? parsedMtime : fallbackMtimeMs,
		title: title?.title,
		titleSource: title?.source,
		titleUpdatedAt: title?.updatedAt,
	};
}

/**
 * Redis-backed implementation of {@link SessionStorage}. Each session JSONL
 * file maps to a Redis STRING key, with per-key metadata (mtime) tracked in a
 * single sibling HASH. This process keeps only a metadata index (`size`,
 * `mtimeMs`) in memory so synchronous `existsSync` / `statSync` /
 * `listFilesSync` calls remain available without mirroring full content.
 */
export class RedisSessionStorage extends IndexedSessionStorage {
	/**
	 * Warm the metadata index with every existing session key under the configured
	 * prefix and return the ready-to-use storage. Must be awaited before passing
	 * the storage into `SessionManager.create()` so synchronous lookups (session
	 * resume, recent sessions, EPERM-backup recovery) see the existing keyspace.
	 */
	static async create(options: RedisSessionStorageOptions): Promise<RedisSessionStorage> {
		const storage = new RedisSessionStorage(new RedisSessionStorageBackend(options));
		await storage.initialize();
		return storage;
	}

	/**
	 * Operator action: build and enable the optional path/size index of one prefix.
	 * Run it only in the order docs/session.md gives; rerun it to finish an interrupted fill.
	 */
	static async enablePathIndex(options: RedisSessionStorageOptions): Promise<void> {
		await new RedisSessionStorageBackend(options).enablePathIndex();
	}

	/** Operator action: cancel any fill and disable the index of one prefix, before older builds write it. */
	static async disablePathIndex(options: RedisSessionStorageOptions): Promise<void> {
		await new RedisSessionStorageBackend(options).disablePathIndex();
	}
}

class RedisSessionStorageBackend implements SessionStorageBackend {
	readonly #client: RedisSessionStorageClient;
	readonly #prefix: string;
	readonly #scanCount: number;
	/**
	 * Whether the marker this store last read, or the last declared-key script it
	 * ran, found the prefix filling or done. A refusal then fails the write with
	 * nothing written (`indexAccessLost`) instead of writing only the original keys.
	 */
	#indexSeen = false;
	/** Redis 6 has no `EVAL_RO`; Redis 7 and later do. */
	#evalRoMissing = false;

	constructor(options: RedisSessionStorageOptions) {
		this.#client = options.client;
		this.#prefix = options.prefix ?? DEFAULT_PREFIX;
		this.#scanCount = options.scanCount ?? DEFAULT_SCAN_COUNT;
	}

	init(): Promise<void> {
		return Promise.resolve();
	}

	async enablePathIndex(): Promise<void> {
		const token = await this.#client.send("EVAL", [
			ENABLE_INDEX_SCRIPT,
			"3",
			...this.#indexKeys(),
			Bun.randomUUIDv7(),
		]);
		if (token === null || token === false) return;
		if (typeof token !== "string" || token === "") throw new Error("Unexpected Redis index enable reply");
		const filePrefix = this.#fileKey("");
		// The index holds exactly this prefix's file keys, the keys its writers maintain.
		for await (const keys of this.#scanKeys(`${literalGlob(filePrefix)}*`)) {
			if (keys.length === 0) continue;
			const result = await this.#client.send("EVAL", [
				FILL_INDEX_SCRIPT,
				String(keys.length + 3),
				...this.#indexKeys(),
				...keys,
				token,
				...keys.map(key => key.slice(filePrefix.length)),
			]);
			if (Number(result) === 2) return;
			if (Number(result) !== 1) throw new Error("Redis path index enablement was cancelled");
		}
		const done = await this.#client.send("EVAL", [FINISH_INDEX_SCRIPT, "1", this.#markerKey(), token]);
		if (Number(done) !== 1) throw new Error("Redis path index enablement was cancelled");
	}

	async disablePathIndex(): Promise<void> {
		await this.#client.del(...this.#indexKeys());
	}

	/**
	 * One attempt with the index keys declared; the script reads the marker in the
	 * same command. Only Redis refusing those keys before running it, or the script's
	 * report that it may not GET the marker, selects the original keys, and only
	 * while `#indexSeen` is false; while it is true, the write sends nothing more and
	 * fails with `indexAccessLost`. A move or delete passes `native`, the command older
	 * builds sent, which Redis refusing or not recognizing `EVAL` itself selects on
	 * the same terms, unless a marker read that Redis allows finds the prefix filling
	 * or done. Such a writer cannot maintain an index, and the operator precondition
	 * forbids enabling one it writes. Any other error propagates, so nothing is published twice.
	 */
	async #sendMutation(
		script: string,
		baseKeys: string[],
		args: string[],
		replyLength: number,
		native?: () => Promise<unknown>,
	): Promise<unknown> {
		const original =
			native ?? (() => this.#client.send("EVAL", [script, String(baseKeys.length), ...baseKeys, ...args]));
		const keys = [...baseKeys, ...this.#indexKeys()];
		let reply: unknown;
		try {
			reply = await this.#client.send("EVAL", [script, String(keys.length), ...keys, ...args]);
		} catch (error) {
			const evalRefused =
				native !== undefined && (commandPermissionRefused(error, "eval") || commandMissing(error, "eval"));
			if (!evalRefused && !keyPermissionRefused(error)) throw error;
			if (this.#indexSeen) throw indexAccessLost(this.#prefix, error);
			// A refused EVAL, unlike a refused index key, says nothing of the marker, so read it if Redis allows.
			if (evalRefused && (await this.#readMarker())) {
				this.#indexSeen = true;
				throw indexAccessLost(this.#prefix, error);
			}
			return original();
		}
		if (Array.isArray(reply) && reply.length === 1 && reply[0] === MARKER_GET_DENIED) {
			if (this.#indexSeen)
				throw indexAccessLost(this.#prefix, new Error("NOPERM Redis path-index marker GET is not permitted"));
			return original();
		}
		const indexed = indexedFlag(reply, replyLength);
		if (indexed !== undefined) this.#indexSeen = indexed;
		return reply;
	}

	/**
	 * The marker, or null when Redis refuses this user its read. It is read with
	 * `getrange`, since warming never sends the content read `get`.
	 */
	async #readMarker(): Promise<string | null> {
		let state: string;
		try {
			state = await this.#client.getrange(this.#markerKey(), 0, -1);
		} catch (error) {
			if (keyPermissionRefused(error) || commandPermissionRefused(error, "getrange")) return null;
			throw error;
		}
		if (state !== "" && !/^(?:filling|done):.+$/s.test(state)) throw new Error("Invalid Redis path index state");
		return state;
	}

	async loadIndex(): Promise<SessionStorageIndexEntry[]> {
		const indexed = await this.#indexedEntries();
		if (indexed) return indexed;
		const filePrefix = this.#fileKey("");
		const metaRaw = await this.#client.hgetall(this.#metaKey());
		const titleRaw = await this.#client.hgetall(this.#titleMetaKey());
		const meta: Record<string, string> = metaRaw ?? {};
		const titles: Record<string, string> = titleRaw ?? {};
		const seen = new Set<string>();
		// Every fallback scan matches the prefix literally, as the fill does.
		const pattern = `${literalGlob(filePrefix)}*`;
		for await (const batch of this.#scanKeys(pattern)) for (const key of batch) seen.add(key);

		const fallbackMtimeMs = Date.now();
		return Promise.all(
			Array.from(seen, async key => {
				const path = key.slice(filePrefix.length);
				return sessionIndexEntry(path, await this.#client.strlen(key), meta[path], titles[path], fallbackMtimeMs);
			}),
		);
	}

	/**
	 * Index rows only while every page's counted done marker agrees with both
	 * collection lengths, else null for the whole scan. The marker read here is
	 * only a hint; each script checks completeness. A user refused index access scans too.
	 */
	async #indexedEntries(): Promise<SessionStorageIndexEntry[] | null> {
		const state = await this.#readMarker();
		if (state === null) return null;
		this.#indexSeen = state !== "";
		if (!state.startsWith("done:")) return null;
		const entries: SessionStorageIndexEntry[] = [];
		const missing: SessionStorageIndexEntry[] = [];
		// One refused `EVAL_RO` per listing: its later pages send `EVAL`, and the next
		// listing tries `EVAL_RO` again, so it notices a later grant.
		const walk = { evalRoRefused: false };
		let cursor: string | undefined;
		for (;;) {
			let result: unknown;
			try {
				result = await this.#readIndex(cursor, walk);
			} catch (error) {
				if (keyPermissionRefused(error) || commandPermissionRefused(error, "eval") || commandMissing(error, "eval"))
					return null;
				throw error;
			}
			// A later refusal discards the entire walk, never merging it into the scan.
			if (result === null || result === false) return null;
			if (Array.isArray(result) && result.length === 2 && result[0] === INDEX_REBUILD) {
				logger.warn(
					`Redis path index of prefix ${this.#prefix} is ${String(result[1])}; listing by file scan. Upgrade every index writer to the counted format, then disable and enable the path index to rebuild it (docs/session.md).`,
				);
				return null;
			}
			if (!Array.isArray(result) || result.length !== 4 || !result.every(Array.isArray))
				throw new Error("Unexpected Redis path index reply");
			const [paths, sizes, mtimes, titles] = result as unknown[][];
			if (
				paths.length > INDEX_PAGE_SIZE ||
				sizes.length !== paths.length ||
				mtimes.length !== paths.length ||
				titles.length !== paths.length
			)
				throw new Error("Unexpected Redis path index reply");
			for (let i = 0; i < paths.length; i++) {
				const path = paths[i];
				if (typeof path !== "string") throw new Error("Unexpected Redis path index reply");
				if (cursor !== undefined && compareIndexPaths(path, cursor) <= 0)
					throw new Error("Non-progressing Redis path index reply");
				const size = indexField(sizes[i]);
				const entry = sessionIndexEntry(
					path,
					size === undefined ? 0 : indexedSize(path, size),
					indexField(mtimes[i]),
					indexField(titles[i]),
					Number.NaN,
				);
				entries.push(entry);
				if (size === undefined) missing.push(entry);
				cursor = path;
			}
			if (paths.length < INDEX_PAGE_SIZE) break;
		}
		// Start no per-file work until every page has passed: a discarded walk has
		// nothing outstanding that could reject after the fallback has returned.
		await Promise.all(
			missing.map(async entry => {
				entry.size = await this.#client.strlen(this.#fileKey(entry.path));
			}),
		);
		const fallbackMtimeMs = Date.now();
		for (const entry of entries) if (!Number.isFinite(entry.mtimeMs)) entry.mtimeMs = fallbackMtimeMs;
		return entries;
	}

	/**
	 * The read script is side-effect free. `EVAL_RO` lets a read-only key grant run it;
	 * `EVAL` serves Redis 6, which has no `EVAL_RO`, and a user refused `EVAL_RO`.
	 * The store keeps a missing `EVAL_RO`; a refusal lasts only for `walk`.
	 */
	async #readIndex(cursor: string | undefined, walk: { evalRoRefused: boolean }): Promise<unknown> {
		const lower = cursor === undefined ? "-" : `(${cursor}`;
		const args = [READ_INDEX_SCRIPT, "5", ...this.#indexKeys(), this.#metaKey(), this.#titleMetaKey(), lower];
		if (!this.#evalRoMissing && !walk.evalRoRefused) {
			try {
				return await this.#client.send("EVAL_RO", args);
			} catch (error) {
				if (commandMissing(error, "eval_ro")) this.#evalRoMissing = true;
				else if (commandPermissionRefused(error, "eval_ro")) walk.evalRoRefused = true;
				else throw error;
			}
		}
		return this.#client.send("EVAL", args);
	}

	/** SCAN batches of the keys that match `pattern`. */
	async *#scanKeys(pattern: string): AsyncGenerator<string[]> {
		let cursor = "0";
		do {
			const [next, batch] = await this.#client.scan(cursor, "MATCH", pattern, "COUNT", String(this.#scanCount));
			cursor = next;
			yield batch;
		} while (cursor !== "0");
	}

	readFull(path: string): Promise<string | null> {
		return this.#client.get(this.#fileKey(path));
	}

	async readSlices(path: string, prefixBytes: number, suffixBytes: number): Promise<[string, string]> {
		const key = this.#fileKey(path);
		const head = prefixBytes > 0 ? this.#client.getrange(key, 0, prefixBytes - 1) : Promise.resolve("");
		const tail = suffixBytes > 0 ? this.#client.getrange(key, -suffixBytes, -1) : Promise.resolve("");
		return Promise.all([head, tail]);
	}

	async writeFull(
		path: string,
		content: string,
		mtimeMs: number,
		title?: SessionTitleUpdate,
		expectedSize?: number | null,
	): Promise<void> {
		const result = await this.#sendMutation(
			WRITE_FULL_SCRIPT,
			[this.#fileKey(path), this.#metaKey(), this.#titleMetaKey()],
			[
				content,
				path,
				String(mtimeMs),
				title ? "1" : "0",
				title ? encodeTitleMeta(title) : "",
				expectedSize === undefined ? "" : String(expectedSize ?? -1),
			],
			3,
		);
		if (expectedSize === undefined) return;
		const written = Array.isArray(result) && Number(result[0]) === 1;
		if (written) return;
		const encodedActual = Array.isArray(result) ? Number(result[1]) : Number.NaN;
		const actualSize = encodedActual === -1 ? null : Number.isFinite(encodedActual) ? encodedActual : null;
		throw new SessionWriteConflictError(path, expectedSize, actualSize);
	}

	async append(path: string, line: string, mtimeMs: number): Promise<void> {
		await this.#sendMutation(APPEND_SCRIPT, [this.#fileKey(path), this.#metaKey()], [line, path, String(mtimeMs)], 2);
	}

	async updateSessionTitle(path: string, title: SessionTitleUpdate, mtimeMs: number): Promise<void> {
		await this.#sendMutation(
			UPDATE_TITLE_SCRIPT,
			[this.#metaKey(), this.#titleMetaKey()],
			[path, String(mtimeMs), encodeTitleMeta(title)],
			2,
		);
	}

	async truncate(path: string, mtimeMs: number): Promise<void> {
		await this.writeFull(path, "", mtimeMs);
	}

	remove(paths: string[]): Promise<void> {
		return this.#remove(paths);
	}

	removeDirectory(paths: string[], directoryPrefix: string): Promise<void> {
		return this.#remove(paths, directoryPrefix);
	}

	async #remove(paths: string[], directoryPrefix?: string): Promise<void> {
		if (paths.length === 0) return;
		const declared = new Set(paths);
		const bounds = directoryPrefix === undefined ? ["", ""] : pathPrefixBounds(directoryPrefix);
		for (let attempt = 1; attempt <= REMOVE_ATTEMPTS; attempt++) {
			const files = [...declared];
			const fileKeys = files.map(path => this.#fileKey(path));
			const result = await this.#sendMutation(
				REMOVE_SCRIPT,
				[this.#metaKey(), this.#titleMetaKey(), ...fileKeys],
				[...bounds, ...files],
				1,
				() => this.#client.del(...fileKeys),
			);
			if (Array.isArray(result) && Number(result[0]) === 0 && Array.isArray(result[1]) && indexedFlag(result, 3)) {
				// Read-only discovery observed an active index.
				this.#indexSeen = true;
				if (attempt === REMOVE_ATTEMPTS) {
					throw new Error(
						`RedisSessionStorage: directory ${directoryPrefix} kept changing; nothing was deleted after ${attempt} attempts`,
					);
				}
				for (const path of result[1]) declared.add(String(path));
				continue;
			}
			if (indexedFlag(result, 1)) return;
			await this.#client.hdel(this.#metaKey(), ...files);
			await this.#client.hdel(this.#titleMetaKey(), ...files);
			return;
		}
	}

	async move(src: string, dst: string, mtimeMs: number): Promise<void> {
		const result = await this.#sendMutation(
			MOVE_SCRIPT,
			[this.#fileKey(src), this.#fileKey(dst), this.#metaKey(), this.#titleMetaKey()],
			[src, dst, String(mtimeMs)],
			1,
			() => this.#client.rename(this.#fileKey(src), this.#fileKey(dst)),
		);
		if (indexedFlag(result, 1)) return;
		try {
			const titleMeta = await this.#client.hgetall(this.#titleMetaKey());
			await this.#client.hdel(this.#metaKey(), src);
			await this.#client.hset(this.#metaKey(), dst, String(mtimeMs));
			await this.#client.hdel(this.#titleMetaKey(), src);
			const title = titleMeta[src];
			if (title !== undefined) await this.#client.hset(this.#titleMetaKey(), dst, title);
		} catch (err) {
			logger.warn("Redis session storage meta rename failed", {
				src,
				dst,
				error: toError(err).message,
			});
		}
	}

	#fileKey(path: string): string {
		return `${this.#prefix}file:${path}`;
	}

	#metaKey(): string {
		return `${this.#prefix}meta`;
	}

	#titleMetaKey(): string {
		return `${this.#prefix}title`;
	}

	#markerKey(): string {
		return `${this.#prefix}path-index`;
	}

	#pathsKey(): string {
		return `${this.#prefix}paths`;
	}

	#sizesKey(): string {
		return `${this.#prefix}sizes`;
	}

	#indexKeys(): string[] {
		return [this.#markerKey(), this.#pathsKey(), this.#sizesKey()];
	}
}
