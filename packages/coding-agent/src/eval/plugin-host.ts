import type { ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import { rasterizeSvg, readBoundedFileChecked, writeLocalFileNoFollow } from "@oh-my-pi/pi-natives";
import {
	base64ImageDataFailureReason,
	isRecord,
	logger,
	parseImageMetadata,
	readLines,
	Snowflake,
	untilAborted,
	withTimeout,
} from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { registerOnBoard } from "../daemon/client";
import { authorizeBridgeSubject } from "../extensibility/extensions/wrapper";
import { extractUriScheme, InternalUrlRouter } from "../internal-urls";
import { sessionResolveContext } from "../internal-urls/context";
import { buildDirectoryResource } from "../internal-urls/filesystem-resource";
import { splitUrlScheme } from "../internal-urls/url-scheme";
import { EVAL_MCP_BRIDGE_NAME } from "../mcp/eval-namespaces";
import type { ToolSession } from "../tools";
import {
	type ApprovalMode,
	approvalRestrictions,
	normalizeApprovalDecision,
	resolveApprovalFromContext,
	restrictedFolderReason,
} from "../tools/approval";
import { formatTimeoutNotice } from "../tools/details/bash";
import {
	resolveOutputMaxColumns,
	resolveOutputSinkArtifactMaxBytes,
	resolveOutputSinkHeadBytes,
} from "../tools/output-meta";
import { resolveReadPath } from "../tools/path-utils";
import { parseSel, resolveTailSelector } from "../tools/read-selector";
import { containsFnMarker } from "../tools/run-code";
import { cfgToolsApproval, cfgToolsApprovalMode } from "../tools/settings";
import { DEFAULT_MAX_BYTES, OutputSink } from "../tools/streaming-output";
import { ToolError } from "../tools/tool-errors";
import { loadInMemoryImageInput } from "../utils/image-loading";
import { readImageHeaderDimensions } from "../utils/image-resize";
import { truncateToWidth } from "../utils/text-width";
import { EVAL_AGENT_BRIDGE_NAME } from "./agent-bridge";
import type { BackendAvailability, ExecutorBackendExecOptions, ExecutorBackendResult } from "./backend";
import { namespaceSessionId, toExecutorBackendResult } from "./backend-helpers";
import { isEvalTimeoutControlEvent, withBridgeTimeoutPause } from "./bridge-timeout";
import { EVAL_BUDGET_BRIDGE_NAME } from "./budget-bridge";
import { EVAL_COMPLETION_BRIDGE_NAME } from "./completion-bridge";
import {
	abortReasonError,
	attachSessionOwner,
	createBridgeStatusEmitter,
	DisplayOutputCollector,
	disposeRetainedSessionsByOwner,
	finishBridgeCall,
	formatKernelRestartNotice,
	killLostRetainedSession,
	markRetainedSessionAlive,
	resetRetainedSession,
	settlePendingRun,
	settleSessionReset,
} from "./executor-base";
import { EVAL_CANCEL_BRIDGE_NAME, EVAL_STATUS_BRIDGE_NAME, EVAL_WAIT_BRIDGE_NAME } from "./handle-bridge";
import type { PreparedEvalSource } from "./input";
import { formatCellError } from "./js/error-text";
import { sliceLines } from "./js/shared/helpers";
import { JAVASCRIPT_ORCHESTRATION_EXPORTS, JAVASCRIPT_ORCHESTRATION_PRELUDE } from "./js/shared/prelude";
import {
	assertValidSandboxedModuleSyntax,
	diagnoseCellSyntaxError,
	ensureBunNoMacroSupported,
	stripTypeScriptSyntax,
	transformModuleSourceSpecifiers,
	wrapSandboxedCellCode,
} from "./js/shared/rewrite-imports";
import { NUMERIC_CELL_RE, surfaceBridgedToolImages, unquoteCell } from "./js/shared/runtime";
import { buildBridgeToolContext, callSessionTool, getTool, runSessionTool } from "./js/tool-bridge";
import { EVAL_JUDGMENT_BATCH_BRIDGE_NAME, parseJudgmentBatchRetries } from "./judgment-batch-bridge";
import { EVAL_JUDGMENT_BRIDGE_NAME } from "./judgment-bridge";
import { isTimeoutReason } from "./kernel-base";
import type { EvalHighlightLang } from "./language-meta";
import { samePreludeSnippet } from "./prelude-sync";
import { javascriptPreludeSources } from "./preludes";
import type { BackendProbeOptions } from "./probe";
import { type IsolatedKernelIdentitySource, resolveIsolatedSessionId } from "./session-id";
import { updateEvalState } from "./state";
import { EVAL_WORKPOOL_BRIDGE_NAME } from "./workpool-bridge";

/** Accepted shape of an eval backend id: lowercase letters, digits, `_`, `-`, starting with a letter. */
export const EVAL_BACKEND_ID_PATTERN = /^[a-z][a-z0-9_-]*$/;
/** Ids owned by omp's built-in eval runtimes; plugins cannot claim them. */
export const RESERVED_EVAL_BACKEND_IDS: ReadonlySet<string> = new Set(["py", "python", "js", "javascript"]);

/** Approval decisions captured at registration, after validation; the plugin's own `approval` may be mutated later. */
const validatedBackendApprovals = new WeakMap<EvalBackendDefinition, ToolApprovalDecision | undefined>();

/** Record `definition`'s validated approval as an immutable snapshot that {@link getValidatedEvalBackendApproval} returns. */
export function recordValidatedEvalBackendApproval(
	definition: EvalBackendDefinition,
	approval: ToolApprovalDecision | undefined,
): void {
	validatedBackendApprovals.set(
		definition,
		typeof approval === "object" && approval !== null ? Object.freeze({ ...approval }) : approval,
	);
}

/** The approval snapshot recorded when `definition` was registered; `undefined` when it declared none. */
export function getValidatedEvalBackendApproval(definition: EvalBackendDefinition): ToolApprovalDecision | undefined {
	return validatedBackendApprovals.get(definition);
}

/** Context passed to plugin eval backend prompt callbacks. */
export interface EvalBackendPromptContext {
	readonly py: boolean;
	readonly js: boolean;
	readonly evalTools: boolean;
	readonly spawns: boolean;
	readonly maxTimeout?: number;
}

/** Host capability facade handed to extension-registered eval backends so plugins avoid runtime `@oh-my-pi/*` imports. */
export interface EvalBackendHost {
	readonly tools: {
		readonly getTool: typeof getTool;
		readonly runSessionTool: typeof runSessionTool;
		readonly callSessionTool: typeof callSessionTool;
		readonly buildBridgeToolContext: typeof buildBridgeToolContext;
		readonly authorizeBridgeSubject: typeof authorizeBridgeSubject;
		readonly approvalRestrictions: typeof approvalRestrictions;
		readonly resolveApprovalFromContext: typeof resolveApprovalFromContext;
		readonly restrictedFolderReason: typeof restrictedFolderReason;
		readonly normalizeApprovalDecision: typeof normalizeApprovalDecision;
		readonly getApprovalSettings: (settings: Settings) => {
			readonly approval: Readonly<Record<string, unknown>>;
			readonly approvalMode: ApprovalMode;
		};
		readonly containsFnMarker: typeof containsFnMarker;
		readonly ToolError: typeof ToolError;
	};
	readonly urls: {
		readonly router: InternalUrlRouter;
		readonly extractUriScheme: typeof extractUriScheme;
		readonly splitUrlScheme: typeof splitUrlScheme;
		readonly sessionResolveContext: typeof sessionResolveContext;
		readonly buildDirectoryResource: typeof buildDirectoryResource;
		readonly resolveReadPath: typeof resolveReadPath;
		readonly parseSel: typeof parseSel;
		readonly resolveTailSelector: typeof resolveTailSelector;
		readonly sliceLines: typeof sliceLines;
	};
	readonly fs: {
		readonly readBoundedFileChecked: typeof readBoundedFileChecked;
		readonly writeLocalFileNoFollow: typeof writeLocalFileNoFollow;
	};
	readonly eval: {
		readonly javascriptOrchestrationPrelude: typeof JAVASCRIPT_ORCHESTRATION_PRELUDE;
		readonly javascriptOrchestrationExports: readonly (typeof JAVASCRIPT_ORCHESTRATION_EXPORTS)[number][];
		readonly javascriptPreludeSources: typeof javascriptPreludeSources;
		readonly samePreludeSnippet: typeof samePreludeSnippet;
		readonly bridgeNames: {
			readonly mcp: typeof EVAL_MCP_BRIDGE_NAME;
			readonly agent: typeof EVAL_AGENT_BRIDGE_NAME;
			readonly budget: typeof EVAL_BUDGET_BRIDGE_NAME;
			readonly cancel: typeof EVAL_CANCEL_BRIDGE_NAME;
			readonly completion: typeof EVAL_COMPLETION_BRIDGE_NAME;
			readonly judge: typeof EVAL_JUDGMENT_BRIDGE_NAME;
			readonly judgeBatch: typeof EVAL_JUDGMENT_BATCH_BRIDGE_NAME;
			readonly status: typeof EVAL_STATUS_BRIDGE_NAME;
			readonly wait: typeof EVAL_WAIT_BRIDGE_NAME;
			readonly workpool: typeof EVAL_WORKPOOL_BRIDGE_NAME;
		};
		readonly parseJudgmentBatchRetries: typeof parseJudgmentBatchRetries;
		readonly withBridgeTimeoutPause: typeof withBridgeTimeoutPause;
		readonly isEvalTimeoutControlEvent: typeof isEvalTimeoutControlEvent;
		readonly surfaceBridgedToolImages: typeof surfaceBridgedToolImages;
		readonly formatCellError: typeof formatCellError;
		readonly transform: {
			readonly wrapSandboxedCellCode: typeof wrapSandboxedCellCode;
			readonly diagnoseCellSyntaxError: typeof diagnoseCellSyntaxError;
			readonly assertValidSandboxedModuleSyntax: typeof assertValidSandboxedModuleSyntax;
			readonly ensureBunNoMacroSupported: typeof ensureBunNoMacroSupported;
			readonly stripTypeScriptSyntax: typeof stripTypeScriptSyntax;
			readonly transformModuleSourceSpecifiers: typeof transformModuleSourceSpecifiers;
		};
		readonly tableHelpers: {
			readonly NUMERIC_CELL_RE: typeof NUMERIC_CELL_RE;
			readonly unquoteCell: typeof unquoteCell;
			readonly truncateToWidth: typeof truncateToWidth;
		};
	};
	readonly output: {
		readonly createOutputSink: (settings: Settings, onChunk: (chunk: string) => void) => OutputSink;
		readonly DisplayOutputCollector: typeof DisplayOutputCollector;
		readonly toExecutorBackendResult: typeof toExecutorBackendResult;
		readonly formatTimeoutNotice: typeof formatTimeoutNotice;
		readonly isTimeoutReason: typeof isTimeoutReason;
	};
	readonly lifecycle: {
		readonly attachSessionOwner: typeof attachSessionOwner;
		readonly disposeRetainedSessionsByOwner: typeof disposeRetainedSessionsByOwner;
		readonly resetRetainedSession: typeof resetRetainedSession;
		readonly killLostRetainedSession: typeof killLostRetainedSession;
		readonly markRetainedSessionAlive: typeof markRetainedSessionAlive;
		readonly settlePendingRun: typeof settlePendingRun;
		readonly settleSessionReset: typeof settleSessionReset;
		readonly finishBridgeCall: typeof finishBridgeCall;
		readonly createBridgeStatusEmitter: typeof createBridgeStatusEmitter;
		readonly abortReasonError: typeof abortReasonError;
		readonly formatKernelRestartNotice: typeof formatKernelRestartNotice;
		readonly resolveIsolatedSessionId: typeof resolveIsolatedSessionId;
		readonly namespaceSessionId: typeof namespaceSessionId;
		readonly updateEvalState: typeof updateEvalState;
	};
	readonly daemon: {
		readonly registerOnBoard: typeof registerOnBoard;
	};
	readonly images: {
		readonly rasterizeSvg: typeof rasterizeSvg;
		readonly loadInMemoryImageInput: typeof loadInMemoryImageInput;
		readonly readImageHeaderDimensions: typeof readImageHeaderDimensions;
		readonly base64ImageDataFailureReason: typeof base64ImageDataFailureReason;
		readonly parseImageMetadata: typeof parseImageMetadata;
	};
	readonly utils: {
		readonly readLines: typeof readLines;
		readonly isRecord: typeof isRecord;
		readonly Snowflake: typeof Snowflake;
		readonly untilAborted: typeof untilAborted;
		readonly withTimeout: typeof withTimeout;
		readonly logger: typeof logger;
	};
}

/** Definition registered via `pi.registerEvalBackend(...)`. */
export interface EvalBackendDefinition {
	/** Language token accepted by `eval({ language })`: lowercase `[a-z][a-z0-9_-]*` (`py`/`python`/`js`/`javascript` reserved). */
	readonly id: string;
	/** Human-readable backend name shown in summaries, errors, and state context. */
	readonly label: string;
	/** Schema description fragment for this language token (defaults to `"<id>": <label>`). */
	readonly runtimeDescription?: string;
	/** Label used in approval details and intent text (defaults to `label`). */
	readonly inputLabel?: string;
	/** Syntax highlighter language for cell code display and formatting. */
	readonly highlightLang: EvalHighlightLang;
	/** Which built-in prelude flavor to associate with calls to this backend (defaults to `"js"`). */
	readonly preludeFlavor?: "js" | "py";
	/** Tool approval tier for cells targeting this backend (defaults to `"exec"`). */
	readonly approval?: ToolApprovalDecision;
	/** Whether cells targeting this backend count as touching the host filesystem during approval restriction checks (defaults to `true`). */
	readonly approvalTouchesFilesystem?: boolean;
	/** When true, `timeout: 0` clamps to the eval ceiling instead of disabling the cell deadline. */
	readonly boundedTimeout?: boolean;
	/** When true, returned images are decode-verified before attaching to tool results. */
	readonly verifyDecodedImages?: boolean;
	/** Optional prompt section appended to the `eval` tool description when this backend is advertised. */
	readonly promptDescription?: (ctx: EvalBackendPromptContext) => string | undefined;
	/** Optional `<prelude>` snippet shown when no built-in (`py` or `js`) backend is enabled alongside this backend. */
	readonly standalonePrelude?: string;
	/** Optional `<critical>` guidance lines appended to `eval` prompt critical section. */
	readonly criticalGuidance?: (ctx: EvalBackendPromptContext) => string | undefined;
	/** Dynamic advertisement predicate (defaults to `true`). */
	readonly isAdvertised?: (session: ToolSession) => boolean;
	/** Availability probe run when a cell targets this backend. */
	readonly checkAvailability: (session: ToolSession, opts?: BackendProbeOptions) => Promise<BackendAvailability>;
	/**
	 * Optional source preprocessor (e.g. handling `%load`). If omitted, core `prepareEvalSource` is used only when
	 * `approvalTouchesFilesystem !== false`; otherwise `%load` is rejected with a `ToolError`.
	 */
	readonly prepareSource?: (
		input: { language: string; code: string },
		session: ToolSession,
		signal: AbortSignal | undefined,
		host: EvalBackendHost,
	) => Promise<PreparedEvalSource>;
	/** Execute one eval cell against this backend. */
	readonly execute: (
		code: string,
		opts: ExecutorBackendExecOptions,
		host: EvalBackendHost,
	) => Promise<ExecutorBackendResult>;
	/**
	 * Optional retained-kernel cleanup hook invoked on session dispose / stale kernel release. Choose the kernels to
	 * release synchronously, before the first `await`; each call is bounded (about 2 s) and may be called for a suspended extension.
	 */
	readonly disposeByOwner?: (
		ownerId: string,
		options: { keepSession?: IsolatedKernelIdentitySource } | undefined,
		host: EvalBackendHost,
	) => Promise<void>;
}

let cachedHost: EvalBackendHost | undefined;

/** Freezes the host and its namespaces so one plugin cannot replace methods another plugin calls. */
function freezeEvalBackendHost(host: EvalBackendHost): EvalBackendHost {
	Object.freeze(host.eval.bridgeNames);
	Object.freeze(host.eval.transform);
	Object.freeze(host.eval.tableHelpers);
	for (const namespace of [
		host.tools,
		host.urls,
		host.fs,
		host.eval,
		host.output,
		host.lifecycle,
		host.daemon,
		host.images,
		host.utils,
	]) {
		Object.freeze(namespace);
	}
	return Object.freeze(host);
}

/** Returns the singleton host capability facade passed to plugin eval backends; the facade and its namespaces are frozen. */
export function getEvalBackendHost(): EvalBackendHost {
	if (cachedHost) return cachedHost;
	const host: EvalBackendHost = {
		tools: {
			getTool,
			runSessionTool,
			callSessionTool,
			buildBridgeToolContext,
			authorizeBridgeSubject,
			approvalRestrictions,
			resolveApprovalFromContext,
			restrictedFolderReason,
			normalizeApprovalDecision,
			getApprovalSettings: settings => ({
				approval: cfgToolsApproval.get(settings),
				approvalMode: cfgToolsApprovalMode.get(settings),
			}),
			containsFnMarker,
			ToolError,
		},
		urls: {
			get router() {
				return InternalUrlRouter.instance();
			},
			extractUriScheme,
			splitUrlScheme,
			sessionResolveContext,
			buildDirectoryResource,
			resolveReadPath,
			parseSel,
			resolveTailSelector,
			sliceLines,
		},
		fs: {
			readBoundedFileChecked,
			writeLocalFileNoFollow,
		},
		eval: {
			javascriptOrchestrationPrelude: JAVASCRIPT_ORCHESTRATION_PRELUDE,
			javascriptOrchestrationExports: Object.freeze([...JAVASCRIPT_ORCHESTRATION_EXPORTS]),
			javascriptPreludeSources,
			samePreludeSnippet,
			bridgeNames: {
				mcp: EVAL_MCP_BRIDGE_NAME,
				agent: EVAL_AGENT_BRIDGE_NAME,
				budget: EVAL_BUDGET_BRIDGE_NAME,
				cancel: EVAL_CANCEL_BRIDGE_NAME,
				completion: EVAL_COMPLETION_BRIDGE_NAME,
				judge: EVAL_JUDGMENT_BRIDGE_NAME,
				judgeBatch: EVAL_JUDGMENT_BATCH_BRIDGE_NAME,
				status: EVAL_STATUS_BRIDGE_NAME,
				wait: EVAL_WAIT_BRIDGE_NAME,
				workpool: EVAL_WORKPOOL_BRIDGE_NAME,
			},
			parseJudgmentBatchRetries,
			withBridgeTimeoutPause,
			isEvalTimeoutControlEvent,
			surfaceBridgedToolImages,
			formatCellError,
			transform: {
				wrapSandboxedCellCode,
				diagnoseCellSyntaxError,
				assertValidSandboxedModuleSyntax,
				ensureBunNoMacroSupported,
				stripTypeScriptSyntax,
				transformModuleSourceSpecifiers,
			},
			tableHelpers: {
				NUMERIC_CELL_RE,
				unquoteCell,
				truncateToWidth,
			},
		},
		output: {
			createOutputSink: (settings, onChunk) =>
				new OutputSink({
					spillThreshold: DEFAULT_MAX_BYTES,
					headBytes: resolveOutputSinkHeadBytes(settings),
					artifactMaxBytes: resolveOutputSinkArtifactMaxBytes(settings),
					maxColumns: resolveOutputMaxColumns(settings),
					onChunk,
				}),
			DisplayOutputCollector,
			toExecutorBackendResult,
			formatTimeoutNotice,
			isTimeoutReason,
		},
		lifecycle: {
			attachSessionOwner,
			disposeRetainedSessionsByOwner,
			resetRetainedSession,
			killLostRetainedSession,
			markRetainedSessionAlive,
			settlePendingRun,
			settleSessionReset,
			finishBridgeCall,
			createBridgeStatusEmitter,
			abortReasonError,
			formatKernelRestartNotice,
			resolveIsolatedSessionId,
			namespaceSessionId,
			updateEvalState,
		},
		daemon: {
			registerOnBoard,
		},
		images: {
			rasterizeSvg,
			loadInMemoryImageInput,
			readImageHeaderDimensions,
			base64ImageDataFailureReason,
			parseImageMetadata,
		},
		utils: {
			readLines,
			isRecord,
			Snowflake,
			untilAborted,
			withTimeout,
			logger,
		},
	};
	cachedHost = freezeEvalBackendHost(host);
	return cachedHost;
}
