import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import { rasterizeSvg } from "@oh-my-pi/pi-natives";
import { isRecord, parseImageMetadata } from "@oh-my-pi/pi-utils";
import { authorizeBridgeSubject } from "../../extensibility/extensions/wrapper";
import { InternalUrlRouter } from "../../internal-urls";
import { sessionResolveContext, sessionWriteContext } from "../../internal-urls/context";
import { buildDirectoryResource } from "../../internal-urls/filesystem-resource";
import { EVAL_MCP_BRIDGE_NAME } from "../../mcp/eval-namespaces";
import type { ToolSession } from "../../tools";
import type { ApprovalSubject } from "../../tools/approval";
import { parseSel, resolveTailSelector } from "../../tools/read-selector";
import { containsFnMarker } from "../../tools/run-code";
import { ToolError } from "../../tools/tool-errors";
import { loadInMemoryImageInput } from "../../utils/image-loading";
import { readImageHeaderDimensions } from "../../utils/image-resize";
import { EVAL_AGENT_BRIDGE_NAME } from "../agent-bridge";
import { withBridgeTimeoutPause } from "../bridge-timeout";
import { EVAL_BUDGET_BRIDGE_NAME } from "../budget-bridge";
import { EVAL_COMPLETION_BRIDGE_NAME } from "../completion-bridge";
import { EVAL_CANCEL_BRIDGE_NAME, EVAL_STATUS_BRIDGE_NAME, EVAL_WAIT_BRIDGE_NAME } from "../handle-bridge";
import { surfaceBridgedToolImages } from "../js/shared/runtime";
import {
	buildBridgeToolContext,
	callSessionTool,
	getTool,
	NO_REPLY_SINK,
	runSessionTool,
	type SessionToolDispatchPolicy,
	type ToolBridgeOptions,
} from "../js/tool-bridge";
import { EVAL_JUDGMENT_BATCH_BRIDGE_NAME } from "../judgment-batch-bridge";
import { EVAL_JUDGMENT_BRIDGE_NAME } from "../judgment-bridge";
import type { EvalDisplayOutput } from "../types";
import { EVAL_WORKPOOL_BRIDGE_NAME } from "../workpool-bridge";
import type { V8ReadOptions, V8WriteEncoding } from "./protocol";
import { isDirectReadableV8Url, isDirectWritableV8Url } from "./url-policy";

const MAX_V8_DIRECT_READ_BYTES = 4 * 1024 * 1024;
const MAX_V8_DIRECT_WRITE_BYTES = 4 * 1024 * 1024;
const MAX_V8_SESSION_WRITE_BYTES = 32 * 1024 * 1024;
const MAX_V8_SESSION_WRITE_FILES = 128;
const MAX_V8_MODEL_CALLS_PER_CELL = 64;
const MAX_V8_MODEL_CALLS_PER_SESSION = 256;
const MAX_V8_JUDGMENT_IMAGES = 16;
const MAX_V8_JUDGMENT_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_V8_JUDGMENT_IMAGE_DIM = 8192;
const MAX_V8_JUDGMENT_IMAGE_PIXELS = 16 * 1024 * 1024;
const SVG_JUDGMENT_MAX_EDGE_PX = 2048;

interface LocalWriteQuotaState {
	bytes: number;
	committed: Map<string, number>;
	inFlight: Map<string, number[]>;
}

const sessionLocalWriteQuotas = new WeakMap<ToolSession, LocalWriteQuotaState>();
const sessionModelCallQuotas = new WeakMap<ToolSession, { used: number }>();
const localPathWriteQueues = new Map<string, Promise<void>>();

async function serializeLocalPathWrite<T>(key: string, fn: () => Promise<T>): Promise<T> {
	const prev = localPathWriteQueues.get(key) ?? Promise.resolve();
	const { promise: done, resolve: release } = Promise.withResolvers<void>();
	localPathWriteQueues.set(key, done);
	try {
		await prev;
		return await fn();
	} finally {
		release();
		if (localPathWriteQueues.get(key) === done) {
			localPathWriteQueues.delete(key);
		}
	}
}

function pathReservedBytes(quota: LocalWriteQuotaState, targetPath: string): number {
	let maxBytes = quota.committed.get(targetPath) ?? 0;
	const active = quota.inFlight.get(targetPath);
	if (active) {
		for (const sz of active) {
			if (sz > maxBytes) maxBytes = sz;
		}
	}
	return maxBytes;
}

function reserveLocalWriteQuota(
	session: ToolSession,
	targetPath: string,
	bytes: number,
): { commit: () => void; rollback: () => void } {
	let quota = sessionLocalWriteQuotas.get(session);
	if (!quota) {
		quota = { bytes: 0, committed: new Map(), inFlight: new Map() };
		sessionLocalWriteQuotas.set(session, quota);
	}
	const trackedFiles = new Set([...quota.committed.keys(), ...quota.inFlight.keys()]);
	if (!trackedFiles.has(targetPath) && trackedFiles.size >= MAX_V8_SESSION_WRITE_FILES) {
		throw new ToolError(`Session local:// write limit exceeded (${MAX_V8_SESSION_WRITE_FILES} files).`);
	}
	const beforeReserved = pathReservedBytes(quota, targetPath);
	const afterReserved = Math.max(beforeReserved, bytes);
	const delta = afterReserved - beforeReserved;
	if (quota.bytes + delta > MAX_V8_SESSION_WRITE_BYTES) {
		throw new ToolError(`Session local:// write quota exceeded (${MAX_V8_SESSION_WRITE_BYTES} bytes).`);
	}
	const active = quota.inFlight.get(targetPath) ?? [];
	active.push(bytes);
	quota.inFlight.set(targetPath, active);
	quota.bytes += delta;
	const removeOneInFlight = () => {
		const list = quota.inFlight.get(targetPath);
		if (!list) return;
		const idx = list.indexOf(bytes);
		if (idx >= 0) list.splice(idx, 1);
		if (list.length === 0) quota.inFlight.delete(targetPath);
	};
	return {
		commit: () => {
			const prevReserved = pathReservedBytes(quota, targetPath);
			removeOneInFlight();
			quota.committed.set(targetPath, bytes);
			const nextReserved = pathReservedBytes(quota, targetPath);
			quota.bytes = Math.max(0, quota.bytes + (nextReserved - prevReserved));
		},
		rollback: () => {
			const prevReserved = pathReservedBytes(quota, targetPath);
			removeOneInFlight();
			const nextReserved = pathReservedBytes(quota, targetPath);
			quota.bytes = Math.max(0, quota.bytes + (nextReserved - prevReserved));
		},
	};
}

async function writeLocalFileNoFollow(filePath: string, payload: string | Buffer): Promise<void> {
	await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
	const flags =
		fs.constants.O_WRONLY | fs.constants.O_CREAT | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
	const fh = await fs.open(filePath, flags, 0o600);
	try {
		const st = await fh.stat();
		if (!st.isFile()) {
			throw new ToolError(`Cannot write ${filePath}: target is not a regular file`);
		}
		await fh.truncate(0);
		const buf = typeof payload === "string" ? Buffer.from(payload, "utf-8") : payload;
		let offset = 0;
		while (offset < buf.byteLength) {
			const { bytesWritten } = await fh.write(buf, offset, buf.byteLength - offset);
			offset += bytesWritten;
		}
	} finally {
		await fh.close();
	}
}
// Lazily initialized to avoid TDZ across agent-bridge -> sdk -> eval/index -> v8/host-bridge.
let cachedV8AllowedBridges: ReadonlySet<string> | undefined;
function getV8AllowedBridges(): ReadonlySet<string> {
	cachedV8AllowedBridges ??= new Set([
		"__prelude__",
		EVAL_COMPLETION_BRIDGE_NAME,
		EVAL_JUDGMENT_BRIDGE_NAME,
		EVAL_JUDGMENT_BATCH_BRIDGE_NAME,
		EVAL_AGENT_BRIDGE_NAME,
		EVAL_BUDGET_BRIDGE_NAME,
		EVAL_WAIT_BRIDGE_NAME,
		EVAL_STATUS_BRIDGE_NAME,
		EVAL_CANCEL_BRIDGE_NAME,
		EVAL_WORKPOOL_BRIDGE_NAME,
		EVAL_MCP_BRIDGE_NAME,
	]);
	return cachedV8AllowedBridges;
}
export interface V8HostBridgeOptions extends ToolBridgeOptions {
	onDisplay?: (output: EvalDisplayOutput) => void;
	modelCallBudget?: { used: number };
	rejectDirectory?: boolean;
}

export type BoundedFileReadResult = { ok: true; data: Buffer } | { ok: false; reason: "too-large" };

/**
 * Safely read a regular file up to `maxBytes` using `O_NONBLOCK` to avoid
 * blocking on FIFOs/devices.
 */
export async function readBoundedRegularFile(
	filePath: string,
	label: string,
	maxBytes: number,
	signal?: AbortSignal,
): Promise<BoundedFileReadResult> {
	const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
	const fh = await fs.open(filePath, flags);
	try {
		const fstat = await fh.stat();
		if (!fstat.isFile()) {
			throw new ToolError(`Cannot read ${label}: target is not a regular file`);
		}
		if (fstat.size > maxBytes) return { ok: false, reason: "too-large" };
		const cap = maxBytes + 1;
		let buf = Buffer.allocUnsafe(Math.min(cap, Math.max(4096, fstat.size + 1)));
		let total = 0;
		while (total < cap) {
			signal?.throwIfAborted();
			if (total === buf.length) {
				const next = Buffer.allocUnsafe(Math.min(cap, buf.length * 2));
				buf.copy(next, 0, 0, total);
				buf = next;
			}
			const { bytesRead } = await fh.read(buf, total, buf.length - total, null);
			if (bytesRead === 0) break;
			total += bytesRead;
		}
		if (total > maxBytes) return { ok: false, reason: "too-large" };
		return { ok: true, data: buf.subarray(0, total) };
	} finally {
		await fh.close();
	}
}
function formatDelegatedReadPath(rawPath: string, options?: V8ReadOptions): string | null {
	const base = /^https?:\/\//i.test(rawPath) || /:raw(?::|$)/i.test(rawPath) ? rawPath : `${rawPath}:raw`;
	const offset = typeof options?.offset === "number" ? options.offset : 1;
	const limit = typeof options?.limit === "number" ? options.limit : undefined;
	if (offset <= 1 && limit === undefined) return base;
	if (limit !== undefined && limit <= 0) return null;
	const start = Math.max(1, offset);
	if (limit === undefined) return `${base}:${start}-`;
	return `${base}:${start}-${start + limit - 1}`;
}

async function delegateRead(
	rawPath: string,
	readOptions: V8ReadOptions | undefined,
	options: V8HostBridgeOptions,
	maxBytes?: number,
): Promise<string> {
	const delegatedPath = formatDelegatedReadPath(rawPath, readOptions);
	if (delegatedPath === null) return "";
	const readOpts: V8HostBridgeOptions = {
		...options,
		singlePathOnly: true,
		...(maxBytes !== undefined ? { maxRawBytes: maxBytes } : {}),
	};
	const res = await handleV8ToolCall("read", { path: delegatedPath }, readOpts);
	if (isRecord(res) && res.hasError) {
		throw new ToolError(typeof res.text === "string" && res.text.length > 0 ? res.text : `Failed to read ${rawPath}`);
	}
	if (options.rejectDirectory && isRecord(res) && isRecord(res.details) && res.details.isDirectory === true) {
		throw new ToolError(`EISDIR: ${rawPath} is a directory`);
	}
	const text =
		isRecord(res) && typeof res.text === "string"
			? res.text
			: typeof res === "string"
				? res
				: JSON.stringify(res ?? "");
	if (maxBytes !== undefined && Buffer.byteLength(text, "utf-8") > maxBytes) {
		throw new ToolError(`Cannot read ${rawPath}: exceeds ${maxBytes} byte limit`);
	}
	return text;
}

function sliceLines(text: string, options?: V8ReadOptions): string {
	const offset = typeof options?.offset === "number" ? options.offset : 1;
	const limit = typeof options?.limit === "number" ? options.limit : undefined;
	if (offset <= 1 && limit === undefined) return text;
	if (limit !== undefined && limit <= 0) return "";
	const lines = text.split(/\r?\n/);
	const start = Math.max(0, offset - 1);
	const end = limit !== undefined ? start + limit : lines.length;
	return lines.slice(start, end).join("\n");
}

function applyTargetSelector(text: string, sel: string): string | null {
	const parsed = parseSel(sel);
	if (parsed.kind === "none" || parsed.kind === "raw") return text;
	if (parsed.kind === "image" || parsed.kind === "conflicts") return null;
	const lines = text.split(/\r?\n/);
	const resolved = resolveTailSelector(parsed, lines.length);
	if (resolved.kind !== "lines") return text;
	const chunks: string[] = [];
	for (const range of resolved.ranges) {
		const start = Math.max(0, range.startLine - 1);
		const end = range.endLine !== undefined ? range.endLine : lines.length;
		chunks.push(lines.slice(start, end).join("\n"));
	}
	return chunks.join("\n");
}

function buildSubagentApprovalParams(kind: "agent" | "workpool", args: unknown): Record<string, unknown> {
	const record = isRecord(args) ? args : {};
	if (kind === "agent") {
		return {
			...(typeof record.agent === "string" ? { agent: record.agent } : {}),
			...(typeof record.label === "string" ? { name: record.label } : {}),
			...(typeof record.model === "string" ? { model: record.model } : {}),
			...(typeof record.prompt === "string" ? { task: record.prompt } : {}),
			...(typeof record.isolated === "boolean" ? { isolated: record.isolated } : {}),
			...(typeof record.apply === "boolean" ? { apply: record.apply } : {}),
			...(typeof record.merge === "boolean" ? { merge: record.merge } : {}),
		};
	}
	if (record.op === "push") {
		const items = Array.isArray(record.items)
			? record.items.filter((item): item is string => typeof item === "string")
			: [];
		return {
			...(typeof record.name === "string" ? { name: record.name } : {}),
			tasks: items.map(task => ({ task })),
		};
	}
	return {
		...(typeof record.agent === "string" ? { agent: record.agent } : {}),
		...(typeof record.name === "string" ? { name: record.name } : {}),
		...(typeof record.model === "string" ? { model: record.model } : {}),
		...(typeof record.context === "string" ? { context: record.context } : {}),
		task: `Create workpool ${typeof record.name === "string" ? record.name : typeof record.agent === "string" ? record.agent : "worker"}`,
	};
}

interface RevisionFieldSpec {
	key: string;
	target?: string;
	type: "string" | "boolean";
	deleteOnUndefined?: boolean;
}

function assertAllowedRevisionKeys(
	effectiveParams: Record<string, unknown>,
	fields: readonly RevisionFieldSpec[],
	extraKeys: readonly string[],
	contextLabel: string,
): void {
	const allowed = new Set<string>(extraKeys);
	for (const field of fields) allowed.add(field.key);
	for (const key of Object.keys(effectiveParams)) {
		if (!allowed.has(key)) {
			throw new ToolError(`${contextLabel} hook revision field "${key}" is not supported in V8 sandbox.`);
		}
	}
}

function applyTypedRevisionFields(
	next: Record<string, unknown>,
	effectiveParams: Record<string, unknown>,
	contextLabel: string,
	fields: readonly RevisionFieldSpec[],
): void {
	for (const field of fields) {
		const value = effectiveParams[field.key];
		const target = field.target ?? field.key;
		if (typeof value === field.type) {
			next[target] = value;
		} else if (value === undefined) {
			if (field.deleteOnUndefined !== false) delete next[target];
		} else {
			throw new ToolError(`${contextLabel} hook revision must keep ${field.key} as a ${field.type}.`);
		}
	}
}

const AGENT_REVISION_FIELDS: readonly RevisionFieldSpec[] = [
	{ key: "agent", type: "string" },
	{ key: "name", target: "label", type: "string" },
	{ key: "model", type: "string" },
	{ key: "isolated", type: "boolean" },
	{ key: "apply", type: "boolean" },
	{ key: "merge", type: "boolean" },
];
const WORKPOOL_PUSH_REVISION_FIELDS: readonly RevisionFieldSpec[] = [
	{ key: "name", type: "string", deleteOnUndefined: false },
];
const WORKPOOL_CREATE_REVISION_FIELDS: readonly RevisionFieldSpec[] = [
	{ key: "agent", type: "string" },
	{ key: "name", type: "string" },
	{ key: "model", type: "string" },
	{ key: "context", type: "string" },
];

function isStringOnlyTaskEntry(entry: unknown): entry is { task: string } {
	return isRecord(entry) && typeof entry.task === "string" && Object.keys(entry).every(k => k === "task");
}

function applySubagentRevision(
	kind: "agent" | "workpool",
	originalArgs: unknown,
	approvalParams: Record<string, unknown>,
	effectiveParams: unknown,
): unknown {
	if (Bun.deepEquals(effectiveParams, approvalParams)) return originalArgs;
	if (!isRecord(effectiveParams) || !isRecord(originalArgs)) {
		throw new ToolError(`Subagent ${kind}() input revision cannot be applied in V8 sandbox.`);
	}
	if (effectiveParams.tools !== undefined) {
		throw new ToolError(`Eval-defined custom tools on ${kind}() are not supported in V8 sandbox.`);
	}
	if (kind === "agent") {
		assertAllowedRevisionKeys(effectiveParams, AGENT_REVISION_FIELDS, ["task"], "Subagent agent()");
		if (typeof effectiveParams.task !== "string" || effectiveParams.task.length === 0) {
			throw new ToolError("Subagent agent() hook revision must provide a non-empty string task.");
		}
		const next: Record<string, unknown> = { ...originalArgs, prompt: effectiveParams.task };
		applyTypedRevisionFields(next, effectiveParams, "Subagent agent()", AGENT_REVISION_FIELDS);
		return next;
	}
	if (originalArgs.op === "push") {
		assertAllowedRevisionKeys(effectiveParams, WORKPOOL_PUSH_REVISION_FIELDS, ["tasks"], "Workpool push");
		if (!Array.isArray(effectiveParams.tasks) || !effectiveParams.tasks.every(isStringOnlyTaskEntry)) {
			throw new ToolError("Workpool push hook revision must provide string-only task entries.");
		}
		const next: Record<string, unknown> = {
			...originalArgs,
			items: effectiveParams.tasks.map(t => t.task),
		};
		applyTypedRevisionFields(next, effectiveParams, "Workpool push", WORKPOOL_PUSH_REVISION_FIELDS);
		return next;
	}
	assertAllowedRevisionKeys(effectiveParams, WORKPOOL_CREATE_REVISION_FIELDS, ["task"], "Workpool create");
	if (effectiveParams.task !== approvalParams.task) {
		throw new ToolError("Workpool create hook revision cannot rewrite synthetic task summary in V8 sandbox.");
	}
	const next: Record<string, unknown> = { ...originalArgs };
	applyTypedRevisionFields(next, effectiveParams, "Workpool create", WORKPOOL_CREATE_REVISION_FIELDS);
	return next;
}

async function authorizeV8SubagentSpawn(
	kind: "agent" | "workpool",
	args: unknown,
	options: V8HostBridgeOptions,
): Promise<unknown> {
	if (isRecord(args) && args.tools !== undefined) {
		throw new ToolError(
			`Eval-defined custom tools on ${kind}() are not supported in V8 sandbox. Use language: "js" instead.`,
		);
	}
	if (kind === "workpool" && (!isRecord(args) || (args.op !== "create" && args.op !== "push"))) {
		return args;
	}
	const taskTool = getTool(options.session, "task");
	const approvalParams = buildSubagentApprovalParams(kind, args);
	const context = buildBridgeToolContext(options);
	return await withBridgeTimeoutPause(options.emitStatus, async () => {
		const effectiveParams = await authorizeBridgeSubject(taskTool, approvalParams, {
			session: options.session,
			toolCallId: `v8-${kind}-${crypto.randomUUID()}`,
			label: `Subagent spawn (${kind})`,
			signal: options.signal,
			context,
		});
		return applySubagentRevision(kind, args, approvalParams, effectiveParams);
	});
}

interface JudgmentImageBudget {
	remainingCount: number;
	remainingBytes: number;
}

function chargeJudgmentImageBudget(budget: JudgmentImageBudget, imageBytes: number): void {
	if (budget.remainingCount <= 0) {
		throw new ToolError(`V8 judgment request exceeds ${MAX_V8_JUDGMENT_IMAGES} image limit`);
	}
	if (imageBytes > budget.remainingBytes) {
		throw new ToolError(`V8 judgment images exceed ${MAX_V8_JUDGMENT_IMAGE_BYTES} byte aggregate limit`);
	}
	budget.remainingCount -= 1;
	budget.remainingBytes -= imageBytes;
}

export function isValidBoundedV8ImageHeader(
	bytes: Uint8Array,
	expectedMime?: string,
	fallbackDims?: { width?: number; height?: number },
): boolean {
	const header = readImageHeaderDimensions(bytes);
	if (expectedMime !== undefined && (!header || header.mimeType !== expectedMime)) {
		return false;
	}
	const width = header?.width ?? fallbackDims?.width ?? 0;
	const height = header?.height ?? fallbackDims?.height ?? 0;
	return (
		width > 0 &&
		height > 0 &&
		width <= MAX_V8_JUDGMENT_IMAGE_DIM &&
		height <= MAX_V8_JUDGMENT_IMAGE_DIM &&
		width * height <= MAX_V8_JUDGMENT_IMAGE_PIXELS
	);
}

async function decodeBoundedImageBuffer(
	bytes: Buffer,
	resolvedPath: string,
	maxBytes: number,
): Promise<ImageContent | null> {
	const ext = path.extname(resolvedPath).toLowerCase();
	if (ext === ".svg" || ext === ".svgz") {
		let png: Uint8Array;
		try {
			png = await rasterizeSvg(bytes, SVG_JUDGMENT_MAX_EDGE_PX, SVG_JUDGMENT_MAX_EDGE_PX);
		} catch (error) {
			throw new ToolError(`Could not rasterize SVG: ${error instanceof Error ? error.message : String(error)}`);
		}
		const loaded = await loadInMemoryImageInput({
			image: { type: "image", data: png.toBase64(), mimeType: "image/png" },
			bytes: png,
			resolvedPath,
			textNotePrefix: "Read SVG file",
			sourceMimeType: "image/svg+xml",
			autoResize: false,
			maxBytes,
			excludeWebP: undefined,
		});
		return { type: "image", data: loaded.data, mimeType: loaded.mimeType };
	}
	const meta = parseImageMetadata(bytes);
	if (!meta?.mimeType) return null;
	if (!isValidBoundedV8ImageHeader(bytes, undefined, meta)) {
		throw new ToolError("Judgment image dimensions exceed V8 sandbox pixel limit.");
	}
	const loaded = await loadInMemoryImageInput({
		image: { type: "image", data: bytes.toBase64(), mimeType: meta.mimeType },
		bytes,
		resolvedPath,
		textNotePrefix: "Read image file",
		autoResize: false,
		maxBytes,
		excludeWebP: undefined,
	});
	return { type: "image", data: loaded.data, mimeType: loaded.mimeType };
}

async function loadV8JudgmentImageString(
	source: string,
	options: V8HostBridgeOptions,
	budget: JudgmentImageBudget,
): Promise<ImageContent> {
	if (budget.remainingCount <= 0) {
		throw new ToolError(`V8 judgment request exceeds ${MAX_V8_JUDGMENT_IMAGES} image limit`);
	}
	const perImageMax = Math.min(MAX_V8_DIRECT_READ_BYTES, budget.remainingBytes);
	const policy = isDirectReadableV8Url(source, options.session);
	if (policy.allowed) {
		const router = InternalUrlRouter.instance();
		const resolveCtx = sessionResolveContext(options.session, { signal: options.signal });
		const target = await router.target(policy.normalized, resolveCtx);
		if (target && target.kind === "file") {
			const bounded = await readBoundedRegularFile(target.path, policy.normalized, perImageMax, options.signal);
			if (!bounded.ok) {
				throw new ToolError(`Cannot read judgment image ${policy.normalized}: exceeds ${perImageMax} byte limit`);
			}
			const image = await decodeBoundedImageBuffer(bounded.data, target.path, perImageMax);
			if (!image) {
				throw new ToolError(`invalid judgment image source: ${JSON.stringify(source)} is not a supported image`);
			}
			chargeJudgmentImageBudget(budget, Buffer.byteLength(image.data, "base64"));
			return image;
		}
	}
	// Host paths and non-direct URLs must go through ReadTool so approval, restrictedFolders,
	// and extension hooks are enforced before touching the host filesystem.
	const call = await runSessionTool(
		getTool(options.session, "read"),
		{ path: source },
		{ ...options, singlePathOnly: true },
	);
	const imageBlock = call.result.content.find(
		(block): block is ImageContent =>
			block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string",
	);
	if (!imageBlock) {
		throw new ToolError(
			`invalid judgment image source: ${JSON.stringify(source)} did not resolve to an image via read`,
		);
	}
	chargeJudgmentImageBudget(budget, Buffer.byteLength(imageBlock.data, "base64"));
	return { type: "image", data: imageBlock.data, mimeType: imageBlock.mimeType };
}

async function sanitizeV8JudgmentImages(
	images: unknown,
	options: V8HostBridgeOptions,
	budget: JudgmentImageBudget,
): Promise<unknown> {
	if (!Array.isArray(images)) return images;
	const sanitized: unknown[] = [];
	for (const entry of images) {
		if (typeof entry === "string") {
			if (entry.length === 0) {
				sanitized.push(entry);
			} else {
				sanitized.push(await loadV8JudgmentImageString(entry, options, budget));
			}
		} else if (isRecord(entry) && typeof entry.data === "string") {
			const normalizedBase64 = entry.data.replace(/\s+/g, "");
			const imageBytes = Buffer.byteLength(normalizedBase64, "base64");
			if (imageBytes > budget.remainingBytes) {
				throw new ToolError(`V8 judgment images exceed ${MAX_V8_JUDGMENT_IMAGE_BYTES} byte aggregate limit`);
			}
			const bytes = Buffer.from(normalizedBase64, "base64");
			const expectedMime = typeof entry.mimeType === "string" ? entry.mimeType.toLowerCase() : undefined;
			if (!isValidBoundedV8ImageHeader(bytes, expectedMime)) {
				throw new ToolError("Judgment image dimensions exceed V8 sandbox pixel limit.");
			}
			chargeJudgmentImageBudget(budget, imageBytes);
			sanitized.push(entry);
		} else {
			sanitized.push(entry);
		}
	}
	return sanitized;
}

async function sanitizeV8JudgmentArgs(
	kind: "judge" | "judge_batch",
	args: unknown,
	options: V8HostBridgeOptions,
): Promise<unknown> {
	if (!isRecord(args)) return args;
	const budget: JudgmentImageBudget = {
		remainingCount: MAX_V8_JUDGMENT_IMAGES,
		remainingBytes: MAX_V8_JUDGMENT_IMAGE_BYTES,
	};
	if (kind === "judge") {
		if (args.images === undefined) return args;
		return { ...args, images: await sanitizeV8JudgmentImages(args.images, options, budget) };
	}
	if (!Array.isArray(args.items)) return args;
	const items: unknown[] = [];
	for (const item of args.items) {
		if (isRecord(item) && item.images !== undefined) {
			items.push({ ...item, images: await sanitizeV8JudgmentImages(item.images, options, budget) });
		} else {
			items.push(item);
		}
	}
	return { ...args, items };
}

function estimateModelCallCost(name: string, args: unknown): number {
	if (name === EVAL_COMPLETION_BRIDGE_NAME || name === EVAL_JUDGMENT_BRIDGE_NAME) {
		return 1;
	}
	if (name === EVAL_JUDGMENT_BATCH_BRIDGE_NAME) {
		if (!isRecord(args) || args.op !== "create") return 0;
		const itemCount = Array.isArray(args.items) ? args.items.length : 1;
		const retries =
			typeof args.retries === "number" && Number.isFinite(args.retries) && args.retries >= 0
				? Math.floor(args.retries)
				: 1;
		return Math.max(1, itemCount * (1 + retries));
	}
	return 0;
}

async function authorizeV8ModelCall(name: string, args: unknown, options: V8HostBridgeOptions): Promise<unknown> {
	const helperName =
		name === EVAL_COMPLETION_BRIDGE_NAME
			? "completion"
			: name === EVAL_JUDGMENT_BRIDGE_NAME
				? "judge"
				: "judge_batch";
	const subject: ApprovalSubject = {
		name: helperName,
		approval: "exec",
		approvalTouchesFilesystem: () => false,
	};
	const context = buildBridgeToolContext(options);
	const rawParams = isRecord(args) ? args : {};
	return await withBridgeTimeoutPause(options.emitStatus, async () =>
		authorizeBridgeSubject(subject, rawParams, {
			session: options.session,
			toolCallId: `v8-${helperName}-${crypto.randomUUID()}`,
			label: `V8 ${helperName}()`,
			signal: options.signal,
			context,
			wrapWithRunner: true,
		}),
	);
}

async function authorizeV8CancelCall(args: unknown, options: V8HostBridgeOptions): Promise<unknown> {
	const subject: ApprovalSubject = {
		name: "cancel",
		approval: "exec",
		approvalTouchesFilesystem: () => false,
	};
	const context = buildBridgeToolContext(options);
	return await withBridgeTimeoutPause(options.emitStatus, async () =>
		authorizeBridgeSubject(subject, isRecord(args) ? args : {}, {
			session: options.session,
			toolCallId: `v8-cancel-${crypto.randomUUID()}`,
			label: "V8 cancel()",
			signal: options.signal,
			context,
			wrapWithRunner: true,
		}),
	);
}

function validateV8PreludeCall(name: string, parameters: unknown): void {
	if (name !== "browser" && name !== "computer") return;
	if (!isRecord(parameters)) return;
	if (parameters.action === "run") {
		throw new ToolError(
			`${name}.run() executes unsandboxed host JavaScript and is not allowed in V8 sandbox. Use direct ${name} helper calls or language: "js".`,
		);
	}
	if (parameters.action === "call" && Array.isArray(parameters.chain)) {
		if (containsFnMarker(parameters.chain)) {
			throw new ToolError(
				`Function arguments in ${name} helper calls execute host JavaScript and are not allowed in V8 sandbox. Use plain data arguments or language: "js".`,
			);
		}
		if (name === "browser" && parameters.chain.length === 2) {
			const root = parameters.chain[0];
			const step = parameters.chain[1];
			if (
				isRecord(root) &&
				(root.method === "id" || root.method === "ref") &&
				isRecord(step) &&
				step.method === "evaluate" &&
				Array.isArray(step.args) &&
				typeof step.args[0] === "string"
			) {
				throw new ToolError(
					'Element handle .evaluate(source) compiles host JavaScript and is not allowed in V8 sandbox. Use tab.evaluate(...) or language: "js".',
				);
			}
		}
	}
}

export async function handleV8ToolCall(name: string, args: unknown, options: V8HostBridgeOptions): Promise<unknown> {
	let modelCost = estimateModelCallCost(name, args);
	const chargedCellBudget = modelCost > 0 && options.modelCallBudget ? options.modelCallBudget : undefined;
	let chargedSessionBudget: { used: number } | undefined;
	if (modelCost > 0) {
		if (chargedCellBudget && chargedCellBudget.used + modelCost > MAX_V8_MODEL_CALLS_PER_CELL) {
			throw new ToolError(
				`V8 cell exceeded ${MAX_V8_MODEL_CALLS_PER_CELL} model-call limit (${name}, requested ${modelCost}, used ${chargedCellBudget.used}).`,
			);
		}
		let sessionQuota = sessionModelCallQuotas.get(options.session);
		if (!sessionQuota) {
			sessionQuota = { used: 0 };
			sessionModelCallQuotas.set(options.session, sessionQuota);
		}
		if (sessionQuota.used + modelCost > MAX_V8_MODEL_CALLS_PER_SESSION) {
			throw new ToolError(
				`V8 session exceeded ${MAX_V8_MODEL_CALLS_PER_SESSION} model-call limit (${name}, requested ${modelCost}, used ${sessionQuota.used}).`,
			);
		}
		if (chargedCellBudget) chargedCellBudget.used += modelCost;
		sessionQuota.used += modelCost;
		chargedSessionBudget = sessionQuota;
	}
	const rollbackModelBudget = () => {
		if (chargedCellBudget) chargedCellBudget.used = Math.max(0, chargedCellBudget.used - modelCost);
		if (chargedSessionBudget) chargedSessionBudget.used = Math.max(0, chargedSessionBudget.used - modelCost);
	};
	let effectiveArgs = args;
	if (modelCost > 0) {
		try {
			effectiveArgs = await authorizeV8ModelCall(name, args, options);
			const effectiveCost = estimateModelCallCost(name, effectiveArgs);
			const diff = effectiveCost - modelCost;
			if (diff > 0) {
				if (
					(chargedCellBudget && chargedCellBudget.used + diff > MAX_V8_MODEL_CALLS_PER_CELL) ||
					(chargedSessionBudget && chargedSessionBudget.used + diff > MAX_V8_MODEL_CALLS_PER_SESSION)
				) {
					throw new ToolError("V8 model-call budget exceeded after hook parameter rewrite.");
				}
				if (chargedCellBudget) chargedCellBudget.used += diff;
				if (chargedSessionBudget) chargedSessionBudget.used += diff;
			} else if (diff < 0) {
				const refund = -diff;
				if (chargedCellBudget) chargedCellBudget.used = Math.max(0, chargedCellBudget.used - refund);
				if (chargedSessionBudget) chargedSessionBudget.used = Math.max(0, chargedSessionBudget.used - refund);
			}
			modelCost = effectiveCost;
		} catch (error) {
			rollbackModelBudget();
			throw error;
		}
	}
	if (name === EVAL_CANCEL_BRIDGE_NAME) {
		effectiveArgs = await authorizeV8CancelCall(effectiveArgs, options);
	}
	const policy: SessionToolDispatchPolicy = {
		allowedBridges: getV8AllowedBridges(),
		authorizeSubagent: (kind, subagentArgs) => authorizeV8SubagentSpawn(kind, subagentArgs, options),
		sanitizeJudgmentArgs: (kind, judgeArgs) => sanitizeV8JudgmentArgs(kind, judgeArgs, options),
		validatePreludeCall: validateV8PreludeCall,
	};
	try {
		const value = await callSessionTool(name, effectiveArgs, options, policy);
		return surfaceBridgedToolImages(value, options.onDisplay);
	} catch (error) {
		if (modelCost > 0 && name === EVAL_JUDGMENT_BATCH_BRIDGE_NAME) {
			rollbackModelBudget();
		}
		throw error;
	}
}
export async function handleV8UrlRead(
	rawPath: string,
	readOptions: V8ReadOptions | undefined,
	options: V8HostBridgeOptions,
	maxBytes?: number,
): Promise<string> {
	const effectiveMaxBytes =
		maxBytes !== undefined ? Math.min(MAX_V8_DIRECT_READ_BYTES, maxBytes) : MAX_V8_DIRECT_READ_BYTES;
	const policy = isDirectReadableV8Url(rawPath, options.session);
	if (!policy.allowed) {
		return await delegateRead(rawPath, readOptions, options, effectiveMaxBytes);
	}
	const router = InternalUrlRouter.instance();
	const resolveCtx = sessionResolveContext(options.session, { signal: options.signal });
	const target = await router.target(policy.normalized, resolveCtx);
	if (!target) {
		return await delegateRead(rawPath, readOptions, options, effectiveMaxBytes);
	}

	let text: string;
	if (target.kind === "file") {
		try {
			const stat = await fs.lstat(target.path);
			if (stat.isSymbolicLink()) {
				throw new ToolError(`Cannot read ${policy.normalized}: symbolic links are not permitted`);
			}
			if (stat.isDirectory()) {
				const listing = await buildDirectoryResource(target.url.href, target.path);
				text = listing.content;
			} else if (!stat.isFile()) {
				throw new ToolError(`Cannot read ${policy.normalized}: target is not a regular file`);
			} else {
				const bounded = await readBoundedRegularFile(
					target.path,
					policy.normalized,
					effectiveMaxBytes,
					options.signal,
				);
				if (!bounded.ok) {
					throw new ToolError(`Cannot read ${policy.normalized}: exceeds ${effectiveMaxBytes} byte limit`);
				}
				if (bounded.data.subarray(0, 8192).includes(0)) {
					return await delegateRead(rawPath, readOptions, options, effectiveMaxBytes);
				}
				text = bounded.data.toString("utf-8");
			}
		} catch (error) {
			if (error instanceof ToolError) throw error;
			throw new ToolError(
				`Cannot read ${policy.normalized}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	} else {
		const resource = await router.resolve(target.url.href, resolveCtx);
		text = typeof resource.content === "string" ? resource.content : resource.content.toString("utf-8");
	}

	if (target.sel) {
		const selected = applyTargetSelector(text, target.sel);
		if (selected === null) {
			return await delegateRead(rawPath, readOptions, options, effectiveMaxBytes);
		}
		text = selected;
	}

	const sliced = sliceLines(text, readOptions);
	if (Buffer.byteLength(sliced, "utf-8") > effectiveMaxBytes) {
		throw new ToolError(`Cannot read ${policy.normalized}: exceeds ${effectiveMaxBytes} byte limit`);
	}
	options.emitStatus?.({ op: "read", path: policy.normalized, chars: sliced.length });
	return sliced;
}

export async function handleV8UrlWrite(
	rawPath: string,
	data: string,
	encoding: V8WriteEncoding,
	options: V8HostBridgeOptions,
): Promise<string> {
	const textData = encoding === "Utf8" ? data : undefined;
	const policy = isDirectWritableV8Url(rawPath, textData, options.session);
	if (!policy.allowed) {
		if (policy.denyReason) {
			throw new ToolError(policy.denyReason);
		}
		if (encoding !== "Utf8") {
			throw new ToolError("Binary writes are only supported for local:// URLs.");
		}
		const res = await handleV8ToolCall("write", { path: rawPath, content: data }, options);
		if (isRecord(res) && res.hasError === true) {
			throw new ToolError(typeof res.text === "string" && res.text ? res.text : `Write failed for ${rawPath}`);
		}
		return rawPath;
	}

	const payload = encoding === "Base64" ? Buffer.from(data, "base64") : data;
	const bytes = typeof payload === "string" ? Buffer.byteLength(payload, "utf-8") : payload.byteLength;
	const effectiveMaxWriteBytes =
		policy.maxBytes !== undefined ? Math.min(policy.maxBytes, MAX_V8_DIRECT_WRITE_BYTES) : MAX_V8_DIRECT_WRITE_BYTES;
	if (bytes > effectiveMaxWriteBytes) {
		throw new ToolError(`Write to ${policy.peeled} exceeds ${effectiveMaxWriteBytes} byte limit (${bytes} bytes).`);
	}

	const router = InternalUrlRouter.instance();
	if (policy.via === "file") {
		const resolveCtx = sessionResolveContext(options.session, { signal: options.signal });
		const queueKey = `${path.resolve(options.session.getArtifactsDir?.() ?? options.session.cwd)}::${policy.peeled}`;
		await serializeLocalPathWrite(queueKey, async () => {
			const located = await router.locate(policy.peeled, resolveCtx, { create: true });
			if (!located) {
				throw new ToolError(`Cannot write ${policy.peeled}: no local file backs it`);
			}
			const quotaHandle = reserveLocalWriteQuota(options.session, located, bytes);
			try {
				await writeLocalFileNoFollow(located, payload);
				quotaHandle.commit();
			} catch (error) {
				quotaHandle.rollback();
				throw error;
			}
		});
		options.emitStatus?.({ op: "write", path: policy.peeled, bytes });
		return policy.peeled;
	}

	if (encoding !== "Utf8") {
		throw new ToolError(`Binary writes are not supported for ${policy.peeled}.`);
	}
	if (policy.scope === "reply" && !options.onReply) {
		options.emitStatus?.({ op: "write", path: policy.peeled, error: NO_REPLY_SINK });
		throw new ToolError(NO_REPLY_SINK);
	}
	const writeResult = await router.write(
		policy.peeled,
		data,
		sessionWriteContext(options.session, { signal: options.signal }),
	);
	if (writeResult?.isError) {
		const message = writeResult.content
			.flatMap(block => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
			.join("\n")
			.trim();
		throw new ToolError(message || `Write failed for ${policy.peeled}`);
	}
	if (policy.scope === "reply") {
		options.onReply?.(data);
	}
	options.emitStatus?.({ op: "write", path: policy.peeled, bytes });
	return policy.peeled;
}
