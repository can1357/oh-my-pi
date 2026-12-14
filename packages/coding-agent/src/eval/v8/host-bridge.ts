import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { ImageContent } from "@oh-my-pi/pi-ai";
import {
	rasterizeSvg,
	readBoundedFileChecked as readBoundedFileCheckedNative,
	writeLocalFileNoFollow as writeLocalFileNoFollowNative,
} from "@oh-my-pi/pi-natives";
import { base64ImageDataFailureReason, isRecord, parseImageMetadata, untilAborted } from "@oh-my-pi/pi-utils";
import { authorizeBridgeSubject } from "../../extensibility/extensions/wrapper";
import { InternalUrlRouter, type ResolveContext, type UrlTarget } from "../../internal-urls";
import { sessionResolveContext } from "../../internal-urls/context";
import { buildDirectoryResource } from "../../internal-urls/filesystem-resource";
import { EVAL_MCP_BRIDGE_NAME } from "../../mcp/eval-namespaces";
import type { ToolSession } from "../../tools";
import {
	approvalRestrictions,
	type ApprovalSubject,
	resolveApprovalFromContext,
	restrictedFolderReason,
} from "../../tools/approval";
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
import { sliceLines } from "../js/shared/helpers";
import { surfaceBridgedToolImages } from "../js/shared/runtime";
import {
	buildBridgeToolContext,
	callSessionTool,
	getTool,
	runSessionTool,
	type SessionToolDispatchPolicy,
	type ToolBridgeOptions,
} from "../js/tool-bridge";
import { EVAL_JUDGMENT_BATCH_BRIDGE_NAME, parseJudgmentBatchRetries } from "../judgment-batch-bridge";
import { EVAL_JUDGMENT_BRIDGE_NAME } from "../judgment-bridge";
import type { EvalDisplayOutput } from "../types";
import { EVAL_WORKPOOL_BRIDGE_NAME } from "../workpool-bridge";
import type { V8ReadOptions, V8WriteEncoding } from "./protocol";
import { isAllowedV8InternalReadUrl, isDirectReadableV8Url, isDirectWritableV8Url } from "./url-policy";

const MAX_V8_DIRECT_READ_BYTES = 4 * 1024 * 1024;
const MAX_V8_DIRECT_WRITE_BYTES = 4 * 1024 * 1024;
const MAX_V8_SESSION_WRITE_BYTES = 32 * 1024 * 1024;
const MAX_V8_SESSION_WRITE_FILES = 128;
export const MAX_V8_MODEL_CALLS_PER_CELL = 1024;
export const MAX_V8_MODEL_CALLS_PER_SESSION = 4096;
const MAX_V8_JUDGMENT_IMAGES = 16;
const MAX_V8_JUDGMENT_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_V8_JUDGMENT_IMAGE_DIM = 8192;
const MAX_V8_JUDGMENT_IMAGE_PIXELS = 16 * 1024 * 1024;
const SVG_JUDGMENT_MAX_EDGE_PX = 2048;

interface LocalWriteQuotaState {
	bytes: number;
	files: Map<string, number>;
}

const sessionLocalWriteQuotas = new WeakMap<ToolSession, LocalWriteQuotaState>();
const sessionModelCallQuotas = new WeakMap<ToolSession, { used: number }>();
const localPathWriteQueues = new Map<string, Promise<void>>();

/** Reset per-session V8 model-call budget when an isolate resets. */
export function clearV8ModelCallBudget(session: ToolSession): void {
	sessionModelCallQuotas.delete(session);
}

async function serializeLocalPathWrite<T>(key: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	const prev = (localPathWriteQueues.get(key) ?? Promise.resolve()).catch(() => undefined);
	const { promise: done, resolve: release } = Promise.withResolvers<void>();
	const queueTail = prev.then(() => done);
	localPathWriteQueues.set(key, queueTail);
	try {
		await untilAborted(signal, () => prev);
		signal?.throwIfAborted();
		return await fn();
	} finally {
		release();
		void queueTail.then(() => {
			if (localPathWriteQueues.get(key) === queueTail) {
				localPathWriteQueues.delete(key);
			}
		});
	}
}

function reserveLocalWriteQuota(
	session: ToolSession,
	targetPath: string,
	bytes: number,
): { commit: () => void; rollback: () => void } {
	let quota = sessionLocalWriteQuotas.get(session);
	if (!quota) {
		quota = { bytes: 0, files: new Map() };
		sessionLocalWriteQuotas.set(session, quota);
	}
	const prev = quota.files.get(targetPath);
	if (prev === undefined && quota.files.size >= MAX_V8_SESSION_WRITE_FILES) {
		throw new ToolError(`Session local:// write limit exceeded (${MAX_V8_SESSION_WRITE_FILES} files).`);
	}
	const prevBytes = prev ?? 0;
	const reserved = Math.max(prevBytes, bytes);
	const delta = reserved - prevBytes;
	if (quota.bytes + delta > MAX_V8_SESSION_WRITE_BYTES) {
		throw new ToolError(`Session local:// write quota exceeded (${MAX_V8_SESSION_WRITE_BYTES} bytes).`);
	}
	quota.files.set(targetPath, reserved);
	quota.bytes += delta;
	return {
		commit: () => {
			quota.files.set(targetPath, bytes);
			quota.bytes = Math.max(0, quota.bytes + (bytes - reserved));
		},
		rollback: () => {
			if (prev === undefined) quota.files.delete(targetPath);
			else quota.files.set(targetPath, prev);
			quota.bytes = Math.max(0, quota.bytes - delta);
		},
	};
}

async function writeLocalFileNoFollow(filePath: string, payload: string | Buffer): Promise<void> {
	const buf = typeof payload === "string" ? Buffer.from(payload, "utf-8") : payload;
	try {
		await writeLocalFileNoFollowNative(filePath, buf);
	} catch (error) {
		throw new ToolError(error instanceof Error ? error.message : String(error));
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

export type BoundedFileReadResult = { ok: true; data: Buffer } | { ok: false; reason: "too-large" | "directory" };

/**
 * Safely read a regular file up to `maxBytes` using `O_NONBLOCK` to avoid
 * blocking on FIFOs/devices.
 */
export async function readBoundedRegularFile(
	filePath: string,
	label: string,
	maxBytes: number,
	signal?: AbortSignal,
	options?: { allowDirectory?: boolean },
): Promise<BoundedFileReadResult> {
	signal?.throwIfAborted();
	const checked = await readBoundedFileCheckedNative(filePath, maxBytes);
	signal?.throwIfAborted();
	switch (checked.status) {
		case "symlink":
			throw new ToolError(`Cannot read ${label}: symbolic links are not permitted`);
		case "directory":
			if (options?.allowDirectory) {
				return { ok: false, reason: "directory" };
			}
			throw new ToolError(`Cannot read ${label}: target is not a regular file`);
		case "not-regular":
			throw new ToolError(`Cannot read ${label}: target is not a regular file`);
		case "too-large":
			return { ok: false, reason: "too-large" };
		case "ok":
			return checked.data != null ? { ok: true, data: checked.data } : { ok: false, reason: "too-large" };
		default:
			throw new ToolError(`Cannot read ${label}: unexpected file read status ${checked.status}`);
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

interface RevisionFieldSpec {
	key: string;
	target?: string;
	type: "string" | "boolean";
	deleteOnUndefined?: boolean;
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

function pickApprovalFields(
	record: Record<string, unknown>,
	fields: readonly RevisionFieldSpec[],
): Record<string, unknown> {
	const result: Record<string, unknown> = {};
	for (const field of fields) {
		const value = record[field.target ?? field.key];
		if (typeof value === field.type) {
			result[field.key] = value;
		}
	}
	return result;
}

function buildSubagentApprovalParams(kind: "agent" | "workpool", args: unknown): Record<string, unknown> {
	const record = isRecord(args) ? args : {};
	if (kind === "agent") {
		return {
			...pickApprovalFields(record, AGENT_REVISION_FIELDS),
			...(typeof record.prompt === "string" ? { task: record.prompt } : {}),
		};
	}
	if (record.op === "push") {
		const items = Array.isArray(record.items)
			? record.items.filter((item): item is string => typeof item === "string")
			: [];
		return {
			...pickApprovalFields(record, WORKPOOL_PUSH_REVISION_FIELDS),
			tasks: items.map(task => ({ task })),
		};
	}
	return {
		...pickApprovalFields(record, WORKPOOL_CREATE_REVISION_FIELDS),
		task: `Create workpool ${typeof record.name === "string" ? record.name : typeof record.agent === "string" ? record.agent : "worker"}`,
	};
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

export async function authorizeV8BridgeSubject(
	subject: AgentTool | ApprovalSubject,
	params: unknown,
	options: V8HostBridgeOptions,
	meta: {
		idPrefix: string;
		label: string;
		wrapWithRunner?: boolean;
	},
): Promise<unknown> {
	const context = buildBridgeToolContext(options);
	return await withBridgeTimeoutPause(options.emitStatus, async () =>
		authorizeBridgeSubject(subject, params, {
			session: options.session,
			toolCallId: `v8-${meta.idPrefix}-${crypto.randomUUID()}`,
			label: meta.label,
			signal: options.signal,
			context,
			...(meta.wrapWithRunner ? { wrapWithRunner: true } : {}),
		}),
	);
}

function hasExplicitDenyOrPromptPolicy(session: ToolSession, toolName: "read" | "write"): boolean {
	const { userPolicies } = resolveApprovalFromContext(session.settings ? { settings: session.settings } : undefined);
	const raw = userPolicies[toolName];
	const normalized = typeof raw === "string" ? raw.trim().toLowerCase() : undefined;
	return normalized === "deny" || normalized === "prompt";
}

async function authorizeRestrictedV8FileTarget(
	op: "read" | "write",
	displayUrl: string,
	resolvedFsPath: string,
	options: V8HostBridgeOptions,
): Promise<boolean> {
	const restrictions = approvalRestrictions(options.session.settings, options.session.cwd);
	if (!restrictions) return false;
	const subject: ApprovalSubject = {
		name: op,
		approval: "read",
		approvalCacheTargets: () => [resolvedFsPath],
		formatApprovalDetails: () => [`Path: ${displayUrl}`],
	};
	if (restrictedFolderReason(subject, undefined, restrictions) === undefined) return false;
	await authorizeV8BridgeSubject(subject, { path: displayUrl }, options, {
		idPrefix: op,
		label: `${op === "read" ? "Read" : "Write"} (${displayUrl})`,
		wrapWithRunner: true,
	});
	return true;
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
	const effectiveParams = await authorizeV8BridgeSubject(taskTool, approvalParams, options, {
		idPrefix: kind,
		label: `Subagent spawn (${kind})`,
	});
	return applySubagentRevision(kind, args, approvalParams, effectiveParams);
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
	let imageBytes: Uint8Array;
	let mimeType: string;
	let textNotePrefix: string;
	let sourceMimeType: string | undefined;
	if (ext === ".svg" || ext === ".svgz") {
		try {
			imageBytes = await rasterizeSvg(bytes, SVG_JUDGMENT_MAX_EDGE_PX, SVG_JUDGMENT_MAX_EDGE_PX);
		} catch (error) {
			throw new ToolError(`Could not rasterize SVG: ${error instanceof Error ? error.message : String(error)}`);
		}
		mimeType = "image/png";
		textNotePrefix = "Read SVG file";
		sourceMimeType = "image/svg+xml";
	} else {
		const meta = parseImageMetadata(bytes);
		if (!meta?.mimeType) return null;
		if (!isValidBoundedV8ImageHeader(bytes, undefined, meta)) {
			throw new ToolError("Judgment image dimensions exceed V8 sandbox pixel limit.");
		}
		imageBytes = bytes;
		mimeType = meta.mimeType;
		textNotePrefix = "Read image file";
	}
	const loaded = await loadInMemoryImageInput({
		image: { type: "image", data: imageBytes.toBase64(), mimeType },
		bytes: imageBytes,
		resolvedPath,
		textNotePrefix,
		...(sourceMimeType !== undefined ? { sourceMimeType } : {}),
		autoResize: false,
		maxBytes,
		excludeWebP: undefined,
	});
	return { type: "image", data: loaded.data, mimeType: loaded.mimeType };
}

async function resolveAuthorizedDirectV8Read(
	rawPath: string,
	options: V8HostBridgeOptions,
): Promise<
	| {
			direct: true;
			normalizedPath: string;
			target: UrlTarget;
			router: InternalUrlRouter;
			resolveCtx: ResolveContext;
	  }
	| { direct: false }
> {
	const policy = isDirectReadableV8Url(rawPath, options.session);
	const router = InternalUrlRouter.instance();
	const resolveCtx = sessionResolveContext(options.session, { signal: options.signal });
	if (policy.allowed) {
		const target = await router.target(policy.normalized, resolveCtx);
		if (!target) return { direct: false };
		if (target.kind === "file") {
			await authorizeRestrictedV8FileTarget("read", policy.normalized, target.path, options);
		}
		return { direct: true, normalizedPath: policy.normalized, target, router, resolveCtx };
	}
	const allowedUrl = isAllowedV8InternalReadUrl(rawPath);
	if (
		!allowedUrl.allowed ||
		hasExplicitDenyOrPromptPolicy(options.session, "read") ||
		!approvalRestrictions(options.session.settings, options.session.cwd)
	) {
		return { direct: false };
	}
	const target = await router.target(allowedUrl.normalized, resolveCtx);
	if (target?.kind !== "file") return { direct: false };
	const restrictionAuthorized = await authorizeRestrictedV8FileTarget(
		"read",
		allowedUrl.normalized,
		target.path,
		options,
	);
	const hasToolCallHook = Boolean(
		options.session.getExtensionRunner?.()?.hasHandlers("tool_call") && options.session.getToolByName?.("read"),
	);
	if (!restrictionAuthorized || hasToolCallHook) {
		return { direct: false };
	}
	return { direct: true, normalizedPath: allowedUrl.normalized, target, router, resolveCtx };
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
	options.signal?.throwIfAborted();
	const resolved = await resolveAuthorizedDirectV8Read(source, options);
	if (resolved.direct && resolved.target.kind === "file") {
		const bounded = await readBoundedRegularFile(
			resolved.target.path,
			resolved.normalizedPath,
			perImageMax,
			options.signal,
		);
		if (!bounded.ok) {
			throw new ToolError(
				`Cannot read judgment image ${resolved.normalizedPath}: exceeds ${perImageMax} byte limit`,
			);
		}
		const image = await decodeBoundedImageBuffer(bounded.data, resolved.target.path, perImageMax);
		if (!image) {
			throw new ToolError(`invalid judgment image source: ${JSON.stringify(source)} is not a supported image`);
		}
		chargeJudgmentImageBudget(budget, Buffer.byteLength(image.data, "base64"));
		return image;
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
			const base64Failure = base64ImageDataFailureReason(normalizedBase64);
			if (base64Failure) {
				throw new ToolError(`invalid judgment image source: ${base64Failure}`);
			}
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
			sanitized.push(normalizedBase64 === entry.data ? entry : { ...entry, data: normalizedBase64 });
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
		if (!Array.isArray(args.items) || args.items.length === 0) return 0;
		const retries = parseJudgmentBatchRetries(args.retries);
		return args.items.length * (1 + retries);
	}
	return 0;
}

async function authorizeV8SyntheticHelper(
	helperName: string,
	args: unknown,
	options: V8HostBridgeOptions,
): Promise<unknown> {
	const subject: ApprovalSubject = {
		name: helperName,
		approval: "exec",
		approvalTouchesFilesystem: () => false,
	};
	return await authorizeV8BridgeSubject(subject, isRecord(args) ? args : {}, options, {
		idPrefix: helperName,
		label: `V8 ${helperName}()`,
		wrapWithRunner: true,
	});
}

function reserveModelCallBudget(
	session: ToolSession,
	cellBudget: { used: number } | undefined,
	name: string,
	initialCost: number,
): { adjust: (nextCost: number) => void; rollback: () => void } {
	if (cellBudget && cellBudget.used + initialCost > MAX_V8_MODEL_CALLS_PER_CELL) {
		throw new ToolError(
			`V8 cell exceeded ${MAX_V8_MODEL_CALLS_PER_CELL} model-call limit (${name}, requested ${initialCost}, used ${cellBudget.used}).`,
		);
	}
	let sessionQuota = sessionModelCallQuotas.get(session);
	if (!sessionQuota) {
		sessionQuota = { used: 0 };
		sessionModelCallQuotas.set(session, sessionQuota);
	}
	if (sessionQuota.used + initialCost > MAX_V8_MODEL_CALLS_PER_SESSION) {
		throw new ToolError(
			`V8 session exceeded ${MAX_V8_MODEL_CALLS_PER_SESSION} model-call limit (${name}, requested ${initialCost}, used ${sessionQuota.used}).`,
		);
	}
	if (cellBudget) cellBudget.used += initialCost;
	sessionQuota.used += initialCost;
	let reserved = initialCost;
	return {
		adjust: (nextCost: number) => {
			const diff = nextCost - reserved;
			if (diff > 0) {
				if (
					(cellBudget && cellBudget.used + diff > MAX_V8_MODEL_CALLS_PER_CELL) ||
					sessionQuota.used + diff > MAX_V8_MODEL_CALLS_PER_SESSION
				) {
					throw new ToolError("V8 model-call budget exceeded after hook parameter rewrite.");
				}
				if (cellBudget) cellBudget.used += diff;
				sessionQuota.used += diff;
			} else if (diff < 0) {
				const refund = -diff;
				if (cellBudget) cellBudget.used = Math.max(0, cellBudget.used - refund);
				sessionQuota.used = Math.max(0, sessionQuota.used - refund);
			}
			reserved = nextCost;
		},
		rollback: () => {
			if (reserved === 0) return;
			if (cellBudget) cellBudget.used = Math.max(0, cellBudget.used - reserved);
			sessionQuota.used = Math.max(0, sessionQuota.used - reserved);
			reserved = 0;
		},
	};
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
	const initialCost = estimateModelCallCost(name, args);
	const budgetReservation =
		initialCost > 0 ? reserveModelCallBudget(options.session, options.modelCallBudget, name, initialCost) : undefined;
	let effectiveArgs = args;
	if (budgetReservation) {
		const helperName =
			name === EVAL_COMPLETION_BRIDGE_NAME
				? "completion"
				: name === EVAL_JUDGMENT_BRIDGE_NAME
					? "judge"
					: "judge_batch";
		try {
			effectiveArgs = await authorizeV8SyntheticHelper(helperName, args, options);
			budgetReservation.adjust(estimateModelCallCost(name, effectiveArgs));
		} catch (error) {
			budgetReservation.rollback();
			throw error;
		}
	}
	if (name === EVAL_CANCEL_BRIDGE_NAME) {
		effectiveArgs = await authorizeV8SyntheticHelper("cancel", effectiveArgs, options);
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
		budgetReservation?.rollback();
		throw error;
	}
}
export async function handleV8UrlRead(
	rawPath: string,
	readOptions: V8ReadOptions | undefined,
	options: V8HostBridgeOptions,
	maxBytes?: number,
): Promise<string> {
	options.signal?.throwIfAborted();
	const effectiveMaxBytes =
		maxBytes !== undefined ? Math.min(MAX_V8_DIRECT_READ_BYTES, maxBytes) : MAX_V8_DIRECT_READ_BYTES;
	const resolved = await resolveAuthorizedDirectV8Read(rawPath, options);
	if (!resolved.direct) {
		return await delegateRead(rawPath, readOptions, options, effectiveMaxBytes);
	}
	const { normalizedPath, target, router, resolveCtx } = resolved;

	let text: string;
	if (target.kind === "file") {
		try {
			const bounded = await readBoundedRegularFile(target.path, normalizedPath, effectiveMaxBytes, options.signal, {
				allowDirectory: true,
			});
			if (!bounded.ok) {
				if (bounded.reason === "directory") {
					if (options.rejectDirectory) {
						throw new ToolError(`EISDIR: ${normalizedPath} is a directory`);
					}
					const listing = await buildDirectoryResource(target.url.href, target.path);
					text = listing.content;
				} else {
					throw new ToolError(`Cannot read ${normalizedPath}: exceeds ${effectiveMaxBytes} byte limit`);
				}
			} else {
				if (bounded.data.subarray(0, 8192).includes(0)) {
					return await delegateRead(rawPath, readOptions, options, effectiveMaxBytes);
				}
				text = bounded.data.toString("utf-8");
			}
		} catch (error) {
			if (error instanceof ToolError) throw error;
			throw new ToolError(
				`Cannot read ${normalizedPath}: ${error instanceof Error ? error.message : String(error)}`,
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
		throw new ToolError(`Cannot read ${normalizedPath}: exceeds ${effectiveMaxBytes} byte limit`);
	}
	options.emitStatus?.({ op: "read", path: normalizedPath, chars: sliced.length });
	return sliced;
}

export async function handleV8UrlWrite(
	rawPath: string,
	data: string,
	encoding: V8WriteEncoding,
	options: V8HostBridgeOptions,
): Promise<string> {
	options.signal?.throwIfAborted();
	const textData = encoding === "Utf8" ? data : undefined;
	const policy = isDirectWritableV8Url(rawPath, textData, options.session);
	const router = InternalUrlRouter.instance();
	const resolveCtx = sessionResolveContext(options.session, { signal: options.signal });
	let peeledPath: string;
	let alreadyRestrictedAuthorized = false;
	if (!policy.allowed) {
		if (policy.denyReason) {
			throw new ToolError(policy.denyReason);
		}
		if (encoding !== "Utf8") {
			throw new ToolError("Binary writes are only supported for local:// URLs.");
		}
		const normalized = router.normalize(rawPath);
		const target = router.writeTarget(normalized);
		const candidatePeeled =
			target?.spec.write?.scope === "sandbox" && target.spec.write.via === "file" && !target.spec.immutable
				? router.peelWriteSelector(normalized, "write")
				: undefined;
		if (
			candidatePeeled !== undefined &&
			!hasExplicitDenyOrPromptPolicy(options.session, "write") &&
			approvalRestrictions(options.session.settings, options.session.cwd)
		) {
			const candidateLocated = await router.locate(candidatePeeled, resolveCtx, { create: true });
			if (candidateLocated) {
				const restrictionAuthorized = await authorizeRestrictedV8FileTarget(
					"write",
					candidatePeeled,
					candidateLocated,
					options,
				);
				const hasToolCallHook = Boolean(
					options.session.getExtensionRunner?.()?.hasHandlers("tool_call") &&
					options.session.getToolByName?.("write"),
				);
				if (restrictionAuthorized && !hasToolCallHook) {
					peeledPath = candidatePeeled;
					alreadyRestrictedAuthorized = true;
				} else {
					const res = await handleV8ToolCall("write", { path: rawPath, content: data }, options);
					if (isRecord(res) && res.hasError === true) {
						throw new ToolError(
							typeof res.text === "string" && res.text ? res.text : `Write failed for ${rawPath}`,
						);
					}
					return rawPath;
				}
			} else {
				const res = await handleV8ToolCall("write", { path: rawPath, content: data }, options);
				if (isRecord(res) && res.hasError === true) {
					throw new ToolError(typeof res.text === "string" && res.text ? res.text : `Write failed for ${rawPath}`);
				}
				return rawPath;
			}
		} else {
			const res = await handleV8ToolCall("write", { path: rawPath, content: data }, options);
			if (isRecord(res) && res.hasError === true) {
				throw new ToolError(typeof res.text === "string" && res.text ? res.text : `Write failed for ${rawPath}`);
			}
			return rawPath;
		}
	} else {
		peeledPath = policy.peeled;
	}

	const payload = encoding === "Base64" ? Buffer.from(data, "base64") : data;
	const bytes = typeof payload === "string" ? Buffer.byteLength(payload, "utf-8") : payload.byteLength;
	if (bytes > MAX_V8_DIRECT_WRITE_BYTES) {
		throw new ToolError(`Write to ${peeledPath} exceeds ${MAX_V8_DIRECT_WRITE_BYTES} byte limit (${bytes} bytes).`);
	}

	options.signal?.throwIfAborted();
	const located = await router.locate(peeledPath, resolveCtx, { create: true });
	if (!located) {
		throw new ToolError(`Cannot write ${peeledPath}: no local file backs it`);
	}
	if (!alreadyRestrictedAuthorized) {
		await authorizeRestrictedV8FileTarget("write", peeledPath, located, options);
	}
	await serializeLocalPathWrite(
		located,
		async () => {
			options.signal?.throwIfAborted();
			const quotaHandle = reserveLocalWriteQuota(options.session, located, bytes);
			try {
				await writeLocalFileNoFollow(located, payload);
				quotaHandle.commit();
			} catch (error) {
				quotaHandle.rollback();
				throw error;
			}
		},
		options.signal,
	);
	options.emitStatus?.({ op: "write", path: peeledPath, bytes });
	return peeledPath;
}
