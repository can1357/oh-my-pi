import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { ToolError } from "../tools/tool-errors";
import { logger, untilAborted } from "@oh-my-pi/pi-utils";
import type { HostEvalPreludeDefinition } from "../eval/preludes";
import dsmDocumentation from "../prompts/tools/dsm.md" with { type: "text" };
import dsmGuidance from "../prompts/tools/dsm-guidance.md" with { type: "text" };
import type { ToolSession } from "../tools";
import { approvalTargetKey } from "../tools/approval-targets";
import { resolveToCwd } from "../tools/path-utils";
import { parseBinaryView } from "../tools/read-binary";
import { cfgToolsMaxTimeout } from "../tools/settings";
import { clampTimeout } from "../tools/tool-timeouts";
import { cfgDisasmBackend } from "./active";
import { DISASM_BACKEND_IDS, DISASM_BACKENDS, type DisasmBackendId, databaseOwner } from "./backend";
import { acquireDatabase, type DisasmDatabase, findDatabaseHandle, findOpenDatabase, listDatabases } from "./client";
// @ts-expect-error Bun imports this JavaScript source as text instead of evaluating its module shape.
import dsmJavascript from "./prelude.js" with { type: "text" };
import dsmPython from "./prelude.py" with { type: "text" };
import { parseDatabaseHandle } from "./protocol";
import { DSM_REFERENCES, type DsmReferenceOwner } from "./reference-owner";
import { isExecutableFile, locateDatabase, splitSliceRef } from "./store";

const REQUEST_TIMEOUT_MS = 120_000;
const handleFields = { lease: type("string > 0"), backend: type.enumerated(...DISASM_BACKEND_IDS) };
const target = type("string > 0").or("number.integer");
const paramsSchema = type({ action: "'open'", path: "string > 0", "+": "reject" })
	.or({ action: "'list'", "+": "reject" })
	.or({ action: "'get'", "ref?": "string > 0", "+": "reject" })
	.or({ ...handleFields, action: "'view'", "view?": "string", "+": "reject" })
	.or({ ...handleFields, action: "'exec'", code: "string > 0", "timeout?": "number", "+": "reject" })
	.or({ ...handleFields, action: "'rename'", target, name: "string > 0", "+": "reject" })
	.or({ ...handleFields, action: "'comment'", target, text: "string", "repeatable?": "boolean", "+": "reject" })
	.or({ ...handleFields, action: "'set_type'", target, decl: "string > 0", "+": "reject" })
	.or({ ...handleFields, action: "'make_function'", target, "+": "reject" })
	.or({ ...handleFields, action: "'save'", "+": "reject" })
	.or({ ...handleFields, action: "'close'", "save?": "boolean", "+": "reject" });

type DsmParams = typeof paramsSchema.infer;

interface ExecResult {
	output: string;
	value: string | null;
	error: string | null;
}

function releaseConversation(owner: DsmReferenceOwner): Promise<void> {
	owner.generation++;
	const references = [...owner.references.values()];
	owner.references.clear();
	const pending = [...owner.pending];
	// Detach synchronously, but let already-running calls settle before dropping their references.
	owner.cleanup = owner.cleanup.then(async () => {
		await Promise.allSettled(pending);
		await Promise.all(
			references.map(async entry => {
				if (!entry.db.connected) return;
				try {
					await entry.db.release(entry.reference.lease, { save: true });
				} catch (error) {
					logger.warn("dsm reference cleanup failed", { id: entry.db.id, error: String(error) });
				}
			}),
		);
	});
	return owner.cleanup;
}

/** Release only this session's dsm references, including in-flight retains; SDK disposal awaits it. */
export function releaseDsmReferences(session: ToolSession): Promise<void> {
	const owner = session[DSM_REFERENCES];
	if (!owner) return Promise.resolve();
	if (owner.disposed) return owner.cleanup;
	owner.disposed = true;
	for (const unregister of owner.unregister) unregister();
	owner.unregister.length = 0;
	return releaseConversation(owner);
}

function referenceOwner(session: ToolSession): DsmReferenceOwner {
	const existing = session[DSM_REFERENCES];
	if (existing) return existing;
	const owner: DsmReferenceOwner = {
		references: new Map(),
		pending: new Set(),
		generation: 0,
		disposed: false,
		cleanup: Promise.resolve(),
		unregister: [],
	};
	Object.defineProperty(session, DSM_REFERENCES, { value: owner, configurable: true });
	owner.unregister.push(
		cfgDisasmBackend.listen(session.settings, () => {
			void releaseConversation(owner);
		}),
	);
	const stopSession = session.registerSessionChangeCallback?.(() => {
		void releaseConversation(owner);
	});
	if (typeof stopSession === "function") owner.unregister.push(stopSession);
	const stopDispose = session.registerDisposeCallback?.(() => {
		void releaseDsmReferences(session);
	});
	if (typeof stopDispose === "function") owner.unregister.push(stopDispose);
	return owner;
}

function describeCall(parameters: unknown): string | undefined {
	const params = paramsSchema(parameters);
	if (params instanceof type.errors) return undefined;
	switch (params.action) {
		case "open":
			return `dsm.open(${JSON.stringify(params.path)})`;
		case "get":
			return `dsm.get(${params.ref === undefined ? "" : JSON.stringify(params.ref)})`;
		case "list":
			return "dsm.list()";
		case "view":
			return `dsm.view(${JSON.stringify(params.view ?? "overview")})`;
		case "rename":
			return `dsm.rename(${JSON.stringify(params.target)}, ${JSON.stringify(params.name)})`;
		case "comment":
		case "set_type":
		case "make_function":
			return `dsm.${params.action}(${JSON.stringify(params.target)})`;
		default:
			return `dsm.${params.action}()`;
	}
}

/** Hidden, backend-neutral disassembly capability with independently retained cross-agent database handles. */
export function createDsmPrelude(session: ToolSession): HostEvalPreludeDefinition {
	const owner = referenceOwner(session);
	const notOpen = () =>
		new ToolError("Database reference is closed or expired; reopen with dsm.open(path or handle).");
	const describe = (db: DisasmDatabase, backend: DisasmBackendId) => ({
		id: db.id,
		backend,
		ref: db.ref,
		path: db.idbPath,
		info: db.info,
		handle: db.handle,
		references: db.status.references,
	});
	const invoke = async (params: DsmParams, signal?: AbortSignal): Promise<unknown> => {
		const generation = owner.generation;
		await owner.cleanup;
		const active = (expected?: DisasmBackendId): DisasmBackendId => {
			signal?.throwIfAborted();
			if (owner.disposed || session.isDisposed?.() || owner.generation !== generation) {
				throw new ToolError("dsm session changed or was disposed; obtain a new database reference.");
			}
			const backend = cfgDisasmBackend.get(session.settings);
			if (backend === undefined) throw new ToolError("dsm is disabled in the current session.");
			if (expected !== undefined && backend !== expected)
				throw new ToolError("Disassembler backend changed; reopen with dsm.open(path or handle).");
			return backend;
		};
		const backend = active();
		const remember = async (db: DisasmDatabase, expected = db.handle) => {
			active(backend);
			const reference = await db.retain(expected);
			try {
				active(backend);
			} catch (error) {
				await db.release(reference.lease, { save: true });
				throw error;
			}
			owner.references.set(reference.lease, { backend, db, reference });
			return { ...describe(db, backend), lease: reference.lease, handle: reference.handle };
		};
		const openDatabases = async () => {
			const databases = new Map((await listDatabases(backend)).map(db => [db.handle, db]));
			for (const entry of owner.references.values()) {
				if (entry.backend !== backend || !entry.db.connected || databases.has(entry.db.handle)) continue;
				await entry.db.refresh();
				if (entry.db.status.state === "open") databases.set(entry.db.handle, entry.db);
			}
			active(backend);
			return [...databases.values()].filter(db => db.status.state === "open");
		};
		switch (params.action) {
			case "list":
				return (await openDatabases()).map(db => describe(db, backend));
			case "get": {
				if (params.ref === undefined) {
					const dbs = await openDatabases();
					if (dbs.length === 0) throw notOpen();
					if (dbs.length > 1)
						throw new ToolError(
							`Multiple databases open (${dbs.map(db => db.id).join(", ")}); pass dsm.get(ref).`,
						);
					return remember(dbs[0]);
				}
				const ref = params.ref;
				const owned = [...owner.references.values()].find(
					entry =>
						entry.backend === backend &&
						entry.db.connected &&
						(entry.db.id === ref || entry.db.name === ref || entry.db.ref === ref),
				);
				if (owned) return remember(owned.db);
				let db = await findOpenDatabase(backend, ref);
				active(backend);
				if (!db) {
					const { path, arch } = splitSliceRef(ref);
					const absolutePath = resolveToCwd(path, session.cwd);
					const stat = await fs.stat(absolutePath).catch(() => null);
					active(backend);
					if (!stat?.isFile()) throw notOpen();
					const loc = await locateDatabase(DISASM_BACKENDS[backend], absolutePath, { arch });
					active(backend);
					db = await findOpenDatabase(backend, loc.id);
				}
				if (!db) throw notOpen();
				return remember(db);
			}
			case "open": {
				const portable = parseDatabaseHandle(params.path);
				if (portable) {
					active(portable.backend);
					return remember(await findDatabaseHandle(portable), params.path);
				}
				const { path, arch } = splitSliceRef(params.path);
				const absolutePath = resolveToCwd(path, session.cwd);
				const stat = await fs.stat(absolutePath).catch(() => null);
				const databaseBackend = stat?.isFile() ? databaseOwner(absolutePath) : undefined;
				if (databaseBackend && databaseBackend.id !== backend) {
					throw new ToolError(
						`${databaseBackend.label} database ${params.path} cannot be opened with the active ${DISASM_BACKENDS[backend].label} backend; set disassembler.backend to ${databaseBackend.id}.`,
					);
				}
				if (!stat?.isFile() || (!databaseBackend && !(await isExecutableFile(absolutePath)))) {
					throw new ToolError(`Not an executable or supported database: ${params.path}`);
				}
				active(backend);
				return remember(await acquireDatabase(session, backend, absolutePath, { arch, signal }));
			}
		}
		active(params.backend);
		const entry = owner.references.get(params.lease);
		if (!entry || entry.backend !== backend || !entry.db.connected) throw notOpen();
		await entry.db.refresh();
		active(params.backend);
		if (
			owner.references.get(params.lease) !== entry ||
			entry.db.status.state !== "open" ||
			entry.db.handle !== entry.reference.handle
		)
			throw notOpen();
		const db = entry.db;
		const options = { signal, timeoutMs: REQUEST_TIMEOUT_MS };
		switch (params.action) {
			case "view":
				return (await db.request<{ text: string }>("view", parseBinaryView(params.view ?? "overview"), options))
					.text;
			case "exec": {
				const seconds = clampTimeout("dsm", params.timeout, cfgToolsMaxTimeout.get(session.settings));
				return db.request<ExecResult>("exec", { code: params.code }, { signal, timeoutMs: seconds * 1000 });
			}
			case "rename":
				return db.request<unknown>("rename", { target: params.target, name: params.name }, options);
			case "comment":
				return db.request<unknown>(
					"comment",
					{ target: params.target, text: params.text, repeatable: params.repeatable ?? false },
					options,
				);
			case "set_type":
				return db.request<unknown>("set_type", { target: params.target, decl: params.decl }, options);
			case "make_function":
				return db.request<unknown>("make_function", { target: params.target }, options);
			case "save":
				return { path: (await db.request<{ idb: string }>("save", {}, options)).idb };
			case "close":
				owner.references.delete(params.lease);
				await db.release(entry.reference.lease, { save: params.save ?? true });
				return null;
		}
	};
	/** Ref of the first connected database this session holds under the active backend that `match` accepts. */
	const findOwnedRef = (match: (db: DisasmDatabase) => boolean): string | undefined => {
		const backend = cfgDisasmBackend.get(session.settings);
		for (const entry of owner.references.values()) {
			if (entry.backend === backend && entry.db.connected && match(entry.db)) return entry.db.ref;
		}
		return undefined;
	};
	/** Ref of the only distinct connected database this session holds, or undefined when none or several. */
	const soleOwnedRef = (): string | undefined => {
		const backend = cfgDisasmBackend.get(session.settings);
		let sole: DisasmDatabase | undefined;
		for (const entry of owner.references.values()) {
			if (entry.backend !== backend || !entry.db.connected) continue;
			if (!sole) sole = entry.db;
			else if (sole.handle !== entry.db.handle) return undefined;
		}
		return sole?.ref;
	};
	const resolveDsmTargetRef = (parameters: unknown): string | undefined => {
		const parsed = paramsSchema(parameters);
		if (parsed instanceof type.errors) return undefined;
		if (parsed.action === "open") {
			const handle = parseDatabaseHandle(parsed.path);
			return handle ? findOwnedRef(db => db.handle === parsed.path || db.id === handle.id) : parsed.path;
		}
		if (parsed.action === "get") {
			if (parsed.ref) {
				const ref = parsed.ref;
				return findOwnedRef(db => db.id === ref || db.name === ref || db.ref === ref) ?? ref;
			}
			return soleOwnedRef();
		}
		if (!("lease" in parsed)) return undefined;
		const entry = owner.references.get(parsed.lease);
		return entry && entry.backend === cfgDisasmBackend.get(session.settings) && entry.db.connected
			? entry.db.ref
			: undefined;
	};
	return {
		name: "dsm",
		documentation: dsmDocumentation,
		guidance: dsmGuidance,
		javascript: dsmJavascript,
		python: dsmPython,
		exports: ["dsm"],
		enabled: () => !owner.disposed && !session.isDisposed?.() && cfgDisasmBackend.get(session.settings) !== undefined,
		approval: parameters => {
			const parsed = paramsSchema(parameters);
			if (parsed instanceof type.errors || parsed.action === "exec") return "exec";
			return parsed.action === "list" || parsed.action === "get" || parsed.action === "view" ? "read" : "write";
		},
		approvalCacheTargets: parameters => {
			const ref = resolveDsmTargetRef(parameters);
			if (!ref) return undefined;
			// An unowned bare id is an opaque database name, not a path: never offer the cwd as a folder grant for it.
			// `open` names a file path, so it keeps path semantics.
			const parsed = paramsSchema(parameters);
			const bareId =
				!(parsed instanceof type.errors) &&
				parsed.action !== "open" &&
				!findOwnedRef(db => db.ref === ref) &&
				!path.isAbsolute(ref) &&
				!ref.includes("/") &&
				!ref.startsWith(".") &&
				!ref.startsWith("~");
			if (bareId) return [`dsm:id:${ref}`];
			const key = approvalTargetKey(session.cwd, splitSliceRef(ref).path);
			return key ? [key] : undefined;
		},
		// An unowned bare ref is cached under an opaque `dsm:id:` key, but `get` may still open it as a file below the cwd.
		approvalRestrictionPaths: parameters => {
			const ref = resolveDsmTargetRef(parameters);
			const parsed = paramsSchema(parameters);
			if (!ref || parsed instanceof type.errors || parsed.action !== "get" || findOwnedRef(db => db.ref === ref)) {
				return undefined;
			}
			return [resolveToCwd(splitSliceRef(ref).path, session.cwd)];
		},
		invoke: async (parameters, context) => {
			const parsed = paramsSchema(parameters);
			if (parsed instanceof type.errors) throw new ToolError(`dsm received invalid arguments: ${parsed.summary}`);
			const pending = invoke(parsed, context.signal);
			owner.pending.add(pending);
			void pending.then(
				() => {
					owner.pending.delete(pending);
				},
				() => {
					owner.pending.delete(pending);
				},
			);
			return { content: [], details: { value: await untilAborted(context.signal, pending) } };
		},
		status: describeCall,
	};
}
