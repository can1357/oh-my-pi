import packageJson from "../package.json" with { type: "json" };
import {
	createWasmInstance,
	disposeWasm,
	getWasmBindings,
	initWasm,
	initWasmSync,
	isWasmLoaded,
} from "./wasm.js";

/**
 * Browser entrypoint for `@oh-my-pi/pi-natives`.
 *
 * Exports the same surface as `native/index.js`, but every native symbol is a
 * live wrapper over the `pi_natives.wasm32-wasip1` WebAssembly bindings. Call
 * `initNativeWasm()` (alias of `initWasm`) before invoking any native export.
 */

export { createWasmInstance, disposeWasm, getWasmBindings, initWasm, initWasmSync, isWasmLoaded };

/** Alias of `initWasm` for callers that distinguish the browser initialization path. */
export const initNativeWasm = initWasm;

const WASM_INIT_HINT =
	"Call `await initNativeWasm()` (alias of `await initWasm()`) before using native exports from @oh-my-pi/pi-natives/browser.";

function wasmInitializationError(symbolName) {
	return new Error(
		`@oh-my-pi/pi-natives: native symbol "${symbolName}" is unavailable because the WebAssembly module has not been initialized. ${WASM_INIT_HINT}`,
	);
}

function wasmUnavailableError(symbolName) {
	return new Error(
		`@oh-my-pi/pi-natives: native symbol "${symbolName}" is not available in the wasm32-wasip1 build (it is native-only or was not compiled into this WebAssembly target).`,
	);
}

function resolveWasmSymbol(symbolName) {
	const bindings = getWasmBindings();
	if (!bindings) throw wasmInitializationError(symbolName);
	const value = bindings[symbolName];
	if (value === undefined || value === null) throw wasmUnavailableError(symbolName);
	return value;
}

function callWasmExport(symbolName, args) {
	const fn = resolveWasmSymbol(symbolName);
	if (typeof fn !== "function") throw wasmUnavailableError(symbolName);
	return Reflect.apply(fn, undefined, args);
}

function lazyWasmClass(symbolName) {
	const target = function LazyNativeClass() {
		return callWasmExport(symbolName, arguments);
	};
	return new Proxy(target, {
		construct(_target, args) {
			const ctor = resolveWasmSymbol(symbolName);
			if (typeof ctor !== "function") throw wasmUnavailableError(symbolName);
			return Reflect.construct(ctor, args);
		},
		apply(_target, thisArg, args) {
			const fn = resolveWasmSymbol(symbolName);
			if (typeof fn !== "function") throw wasmUnavailableError(symbolName);
			return Reflect.apply(fn, thisArg, args);
		},
		get(_target, property, receiver) {
			const value = resolveWasmSymbol(symbolName);
			const member = Reflect.get(value, property, value);
			if (typeof member === "function" && property !== "prototype") return member.bind(value);
			return member;
		},
		has(_target, property) {
			return Reflect.has(resolveWasmSymbol(symbolName), property);
		},
	});
}

/**
 * Identity of the WebAssembly native implementation behind this entrypoint,
 * matching the shape returned by the Node/Bun loader's `nativeAddonStatus()`.
 */
export function nativeAddonStatus() {
	const bindings = getWasmBindings();
	let version = null;
	if (bindings && typeof bindings.__piNativesBuildVersion === "function") {
		try {
			version = bindings.__piNativesBuildVersion();
		} catch {
			version = null;
		}
	}
	const packageVersion = typeof packageJson.version === "string" ? packageJson.version : "";
	return {
		path: "wasm32-wasip1",
		version: typeof version === "string" && version.length > 0 ? version : packageVersion,
		packageVersion,
		stale: false,
		target: "wasm32-wasip1",
	};
}

// --- generated native exports (do not edit) ---
// classes
export const AudioCapture = lazyWasmClass("AudioCapture");
export const AudioCaptureOpening = lazyWasmClass("AudioCaptureOpening");
export const AudioPlayback = lazyWasmClass("AudioPlayback");
export const ConsoleInputReader = lazyWasmClass("ConsoleInputReader");
export const DesktopFrameFeed = lazyWasmClass("DesktopFrameFeed");
export const DesktopSession = lazyWasmClass("DesktopSession");
export const DiffStream = lazyWasmClass("DiffStream");
export const DirectoryWatcher = lazyWasmClass("DirectoryWatcher");
export const EditSession = lazyWasmClass("EditSession");
export const EditStore = lazyWasmClass("EditStore");
export const FdStream = lazyWasmClass("FdStream");
export const FileLock = lazyWasmClass("FileLock");
export const HighlightStream = lazyWasmClass("HighlightStream");
export const IpcConnection = lazyWasmClass("IpcConnection");
export const IpcServer = lazyWasmClass("IpcServer");
export const LineMatcher = lazyWasmClass("LineMatcher");
export const LiveSocketAudio = lazyWasmClass("LiveSocketAudio");
export const LiveWebRtcPeer = lazyWasmClass("LiveWebRtcPeer");
export const MacAppearanceObserver = lazyWasmClass("MacAppearanceObserver");
export const MacOSFrontApp = lazyWasmClass("MacOSFrontApp");
export const MessageCounter = lazyWasmClass("MessageCounter");
export const NativeOAuthCallback = lazyWasmClass("NativeOAuthCallback");
export const PhononTts = lazyWasmClass("PhononTts");
export const PipeStreams = lazyWasmClass("PipeStreams");
export const PowerAssertion = lazyWasmClass("PowerAssertion");
export const Process = lazyWasmClass("Process");
export const PtySession = lazyWasmClass("PtySession");
export const Reader = lazyWasmClass("Reader");
export const RunTrace = lazyWasmClass("RunTrace");
export const Shell = lazyWasmClass("Shell");
export const ShellDeadline = lazyWasmClass("ShellDeadline");
export const ShellVisualization = lazyWasmClass("ShellVisualization");
export const TextPredictor = lazyWasmClass("TextPredictor");
export const TouchBroker = lazyWasmClass("TouchBroker");
export const TouchOwner = lazyWasmClass("TouchOwner");
export const TouchSession = lazyWasmClass("TouchSession");
export const VcsGitRepo = lazyWasmClass("VcsGitRepo");
export const VcsJjWorkspace = lazyWasmClass("VcsJjWorkspace");
export const VcsRepo = lazyWasmClass("VcsRepo");

// functions
export const __ompInstallTokioRuntime = (...args) => callWasmExport("__ompInstallTokioRuntime", args);
export const __ompSetGrammarDir = (...args) => callWasmExport("__ompSetGrammarDir", args);
export const __piNativesBuildVersion = (...args) => callWasmExport("__piNativesBuildVersion", args);
export const agentCursorArt = (...args) => callWasmExport("agentCursorArt", args);
export const analyzeBashApproval = (...args) => callWasmExport("analyzeBashApproval", args);
export const appleFmAvailability = (...args) => callWasmExport("appleFmAvailability", args);
export const appleFmCancel = (...args) => callWasmExport("appleFmCancel", args);
export const appleFmGenerate = (...args) => callWasmExport("appleFmGenerate", args);
export const applyBinaryPatch = (...args) => callWasmExport("applyBinaryPatch", args);
export const astEdit = (...args) => callWasmExport("astEdit", args);
export const astGrep = (...args) => callWasmExport("astGrep", args);
export const astMatch = (...args) => callWasmExport("astMatch", args);
export const blockRangeAt = (...args) => callWasmExport("blockRangeAt", args);
export const chromiumDeviceId = (...args) => callWasmExport("chromiumDeviceId", args);
export const chromiumExit = (...args) => callWasmExport("chromiumExit", args);
export const chromiumProcesses = (...args) => callWasmExport("chromiumProcesses", args);
export const classifyLeadingCdHoist = (...args) => callWasmExport("classifyLeadingCdHoist", args);
export const closeDesktopEventTaps = (...args) => callWasmExport("closeDesktopEventTaps", args);
export const copyToClipboard = (...args) => callWasmExport("copyToClipboard", args);
export const cosineSimilarityPairs = (...args) => callWasmExport("cosineSimilarityPairs", args);
export const countTokens = (...args) => callWasmExport("countTokens", args);
export const decodeSixelToPng = (...args) => callWasmExport("decodeSixelToPng", args);
export const decodeSixelToPngAsync = (...args) => callWasmExport("decodeSixelToPngAsync", args);
export const desktopEscapeStops = (...args) => callWasmExport("desktopEscapeStops", args);
export const desktopWindowRoster = (...args) => callWasmExport("desktopWindowRoster", args);
export const detectMacOSAppearance = (...args) => callWasmExport("detectMacOSAppearance", args);
export const deviceCheckGenerateToken = (...args) => callWasmExport("deviceCheckGenerateToken", args);
export const diffLineRuns = (...args) => callWasmExport("diffLineRuns", args);
export const diffLineRunsWithin = (...args) => callWasmExport("diffLineRunsWithin", args);
export const diffLines = (...args) => callWasmExport("diffLines", args);
export const diffWords = (...args) => callWasmExport("diffWords", args);
export const editAutoGeneratedMessage = (...args) => callWasmExport("editAutoGeneratedMessage", args);
export const editDescription = (...args) => callWasmExport("editDescription", args);
export const editDiffPreview = (...args) => callWasmExport("editDiffPreview", args);
export const editDiffString = (...args) => callWasmExport("editDiffString", args);
export const editErrorKinds = (...args) => callWasmExport("editErrorKinds", args);
export const editGrammar = (...args) => callWasmExport("editGrammar", args);
export const editInspect = (...args) => callWasmExport("editInspect", args);
export const enableConsoleVtInput = (...args) => callWasmExport("enableConsoleVtInput", args);
export const enclosingBlockBoundaries = (...args) => callWasmExport("enclosingBlockBoundaries", args);
export const encodeSixel = (...args) => callWasmExport("encodeSixel", args);
export const encodeSixelAsync = (...args) => callWasmExport("encodeSixelAsync", args);
export const execReplace = (...args) => callWasmExport("execReplace", args);
export const executeShell = (...args) => callWasmExport("executeShell", args);
export const expandWindowsLongPath = (...args) => callWasmExport("expandWindowsLongPath", args);
export const extractInlineSloppyRegions = (...args) => callWasmExport("extractInlineSloppyRegions", args);
export const extractSegments = (...args) => callWasmExport("extractSegments", args);
export const forgetDesktopEscapeStops = (...args) => callWasmExport("forgetDesktopEscapeStops", args);
export const fuzzyFind = (...args) => callWasmExport("fuzzyFind", args);
export const getSupportedLanguages = (...args) => callWasmExport("getSupportedLanguages", args);
export const getWindowsShortPath = (...args) => callWasmExport("getWindowsShortPath", args);
export const getWorkProfile = (...args) => callWasmExport("getWorkProfile", args);
export const glob = (...args) => callWasmExport("glob", args);
export const grep = (...args) => callWasmExport("grep", args);
export const hashlineCountOps = (...args) => callWasmExport("hashlineCountOps", args);
export const hashlineFileHash = (...args) => callWasmExport("hashlineFileHash", args);
export const hashlineFormatHeader = (...args) => callWasmExport("hashlineFormatHeader", args);
export const hashlineFormatNumberedLines = (...args) => callWasmExport("hashlineFormatNumberedLines", args);
export const hashlineIsReadTruncationNotice = (...args) => callWasmExport("hashlineIsReadTruncationNotice", args);
export const hashlineStripPrefixes = (...args) => callWasmExport("hashlineStripPrefixes", args);
export const hasMatch = (...args) => callWasmExport("hasMatch", args);
export const hasSeccompTracking = (...args) => callWasmExport("hasSeccompTracking", args);
export const heldFileKind = (...args) => callWasmExport("heldFileKind", args);
export const highlightCode = (...args) => callWasmExport("highlightCode", args);
export const installSqliteLockShim = (...args) => callWasmExport("installSqliteLockShim", args);
export const ipcEndpoint = (...args) => callWasmExport("ipcEndpoint", args);
export const isCredentialFileName = (...args) => callWasmExport("isCredentialFileName", args);
export const isoBackend = (...args) => callWasmExport("isoBackend", args);
export const isoDiff = (...args) => callWasmExport("isoDiff", args);
export const isoIsUnavailableError = (...args) => callWasmExport("isoIsUnavailableError", args);
export const isolateThreadStartsFromConsole = (...args) => callWasmExport("isolateThreadStartsFromConsole", args);
export const isoProbe = (...args) => callWasmExport("isoProbe", args);
export const isoResolve = (...args) => callWasmExport("isoResolve", args);
export const isoStart = (...args) => callWasmExport("isoStart", args);
export const isoStop = (...args) => callWasmExport("isoStop", args);
export const killProcessFamily = (...args) => callWasmExport("killProcessFamily", args);
export const linuxKeyringState = (...args) => callWasmExport("linuxKeyringState", args);
export const listAudioDevices = (...args) => callWasmExport("listAudioDevices", args);
export const listProcessesWithEnvPrefix = (...args) => callWasmExport("listProcessesWithEnvPrefix", args);
export const listWorkspace = (...args) => callWasmExport("listWorkspace", args);
export const macOSAutocorrectWord = (...args) => callWasmExport("macOSAutocorrectWord", args);
export const macOSCheckSpelling = (...args) => callWasmExport("macOSCheckSpelling", args);
export const macOSFrontApp = (...args) => callWasmExport("macOSFrontApp", args);
export const macOSSpellCheckerAvailable = (...args) => callWasmExport("macOSSpellCheckerAvailable", args);
export const macOSSpellingGuesses = (...args) => callWasmExport("macOSSpellingGuesses", args);
export const matchesKey = (...args) => callWasmExport("matchesKey", args);
export const matchesKittySequence = (...args) => callWasmExport("matchesKittySequence", args);
export const matchesLegacySequence = (...args) => callWasmExport("matchesLegacySequence", args);
export const mmrRerankIndices = (...args) => callWasmExport("mmrRerankIndices", args);
export const msysTmpAlias = (...args) => callWasmExport("msysTmpAlias", args);
export const nodeChainAt = (...args) => callWasmExport("nodeChainAt", args);
export const normalizePtyDimensions = (...args) => callWasmExport("normalizePtyDimensions", args);
export const notebookToEditableText = (...args) => callWasmExport("notebookToEditableText", args);
export const parseCodeStatus = (...args) => callWasmExport("parseCodeStatus", args);
export const parseKey = (...args) => callWasmExport("parseKey", args);
export const parseKittySequence = (...args) => callWasmExport("parseKittySequence", args);
export const pdfToMarkdown = (...args) => callWasmExport("pdfToMarkdown", args);
export const processInfo = (...args) => callWasmExport("processInfo", args);
export const processOutputFiles = (...args) => callWasmExport("processOutputFiles", args);
export const rasterizeSvg = (...args) => callWasmExport("rasterizeSvg", args);
export const readImageFromClipboard = (...args) => callWasmExport("readImageFromClipboard", args);
export const readMacFileUrlsFromClipboard = (...args) => callWasmExport("readMacFileUrlsFromClipboard", args);
export const readTextFromClipboard = (...args) => callWasmExport("readTextFromClipboard", args);
export const reapChild = (...args) => callWasmExport("reapChild", args);
export const renderHtml = (...args) => callWasmExport("renderHtml", args);
export const renderMermaidAscii = (...args) => callWasmExport("renderMermaidAscii", args);
export const renderPdfPage = (...args) => callWasmExport("renderPdfPage", args);
export const renderSnapcompactPng = (...args) => callWasmExport("renderSnapcompactPng", args);
export const repairHeredocContinuations = (...args) => callWasmExport("repairHeredocContinuations", args);
export const resolveSnapcompactFont = (...args) => callWasmExport("resolveSnapcompactFont", args);
export const restoreConsoleInputMode = (...args) => callWasmExport("restoreConsoleInputMode", args);
export const runShellMain = (...args) => callWasmExport("runShellMain", args);
export const search = (...args) => callWasmExport("search", args);
export const setHangulCompatJamoWidthOverride = (...args) => callWasmExport("setHangulCompatJamoWidthOverride", args);
export const shellBuiltins = (...args) => callWasmExport("shellBuiltins", args);
export const shellReservedCommandNames = (...args) => callWasmExport("shellReservedCommandNames", args);
export const sliceWithWidth = (...args) => callWasmExport("sliceWithWidth", args);
export const spawnBreakaway = (...args) => callWasmExport("spawnBreakaway", args);
export const spawnRaw = (...args) => callWasmExport("spawnRaw", args);
export const startConsoleInputReader = (...args) => callWasmExport("startConsoleInputReader", args);
export const structuredPatchHunks = (...args) => callWasmExport("structuredPatchHunks", args);
export const summarizeCode = (...args) => callWasmExport("summarizeCode", args);
export const summarizeCodeAsync = (...args) => callWasmExport("summarizeCodeAsync", args);
export const supportsLanguage = (...args) => callWasmExport("supportsLanguage", args);
export const transcriptCalls = (...args) => callWasmExport("transcriptCalls", args);
export const transcriptGrep = (...args) => callWasmExport("transcriptGrep", args);
export const transcriptMessages = (...args) => callWasmExport("transcriptMessages", args);
export const transcriptStats = (...args) => callWasmExport("transcriptStats", args);
export const translateWindowsAltGrSequence = (...args) => callWasmExport("translateWindowsAltGrSequence", args);
export const truncateToTokens = (...args) => callWasmExport("truncateToTokens", args);
export const truncateToWidth = (...args) => callWasmExport("truncateToWidth", args);
export const vcsDetachGitDir = (...args) => callWasmExport("vcsDetachGitDir", args);
export const vcsDiscover = (...args) => callWasmExport("vcsDiscover", args);
export const vcsDiscoverForDisplay = (...args) => callWasmExport("vcsDiscoverForDisplay", args);
export const vcsGitClone = (...args) => callWasmExport("vcsGitClone", args);
export const vcsGitDiscover = (...args) => callWasmExport("vcsGitDiscover", args);
export const vcsGitRepoInfo = (...args) => callWasmExport("vcsGitRepoInfo", args);
export const vcsIsPureJj = (...args) => callWasmExport("vcsIsPureJj", args);
export const vcsJjDiscover = (...args) => callWasmExport("vcsJjDiscover", args);
export const vcsJoinPatches = (...args) => callWasmExport("vcsJoinPatches", args);
export const vcsValidateHunkSelections = (...args) => callWasmExport("vcsValidateHunkSelections", args);
export const vectorIndexTopK = (...args) => callWasmExport("vectorIndexTopK", args);
export const visibleWidth = (...args) => callWasmExport("visibleWidth", args);
export const warmBlockParse = (...args) => callWasmExport("warmBlockParse", args);
export const warmHighlighter = (...args) => callWasmExport("warmHighlighter", args);
export const wasmGrammarFor = (...args) => callWasmExport("wasmGrammarFor", args);
export const wrapTextWithAnsi = (...args) => callWasmExport("wrapTextWithAnsi", args);

// string/numeric enums (napi-rs string_enum produces TS-only const enum)
export const AstMatchStrictness = {
	Cst: "cst",
	Smart: "smart",
	Ast: "ast",
	Relaxed: "relaxed",
	Signature: "signature",
	Template: "template",
};
export const DesktopKeyboardReturn = {
	HandedBack: "handedBack",
	LeftAsChosen: "leftAsChosen",
	Kept: "kept",
	FrontOnly: "frontOnly",
	NotSent: "notSent",
};
export const DiffSide = {
	Old: "Old",
	New: "New",
};
export const DirectoryChangeAction = {
	Added: "added",
	Removed: "removed",
	Modified: "modified",
	RenamedFrom: "renamedFrom",
	RenamedTo: "renamedTo",
};
export const Ellipsis = {
	Unicode: 0,
	Ascii: 1,
	Omit: 2,
};
export const Encoding = {
	O200kBase: "O200kBase",
	Cl100kBase: "Cl100kBase",
	ClaudeV3: "ClaudeV3",
	ClaudeV47: "ClaudeV47",
	ClaudeV5: "ClaudeV5",
	ClaudeV5Sonnet: "ClaudeV5Sonnet",
	Qwen3: "Qwen3",
	DeepSeekV3: "DeepSeekV3",
	KimiK2: "KimiK2",
	Glm5: "Glm5",
	Qwen2: "Qwen2",
	MiniMax: "MiniMax",
	Llama4: "Llama4",
	Gemma3: "Gemma3",
	Gemma4: "Gemma4",
	Gemini4: "Gemini4",
	Jev: "Jev",
};
export const FileType = {
	File: 1,
	Dir: 2,
	Symlink: 3,
};
export const GrepOutputMode = {
	Content: "content",
	Count: "count",
	FilesWithMatches: "filesWithMatches",
};
export const HeldFileKind = {
	Database: "database",
	WalIndex: "wal-index",
	Locked: "locked",
};
export const IsoBackendKind = {
	Apfs: 0,
	Btrfs: 1,
	Zfs: 2,
	LinuxReflink: 3,
	Overlayfs: 4,
	WindowsBlockClone: 5,
	Projfs: 6,
	Rcopy: 7,
};
export const IsoChangeKind = {
	Added: 0,
	Modified: 1,
	Removed: 2,
};
export const KeyEventType = {
	Press: 1,
	Repeat: 2,
	Release: 3,
};
export const LinuxKeyringState = {
	Ready: "ready",
	Locked: "locked",
	Unavailable: "unavailable",
};
export const MacOSAppearance = {
	Dark: "dark",
	Light: "light",
};
export const ProcessStatus = {
	Running: "running",
	Exited: "exited",
};
export const ShellAccess = {
	Read: "read",
	Write: "write",
	Execute: "execute",
};
export const ShellFsFileType = {
	File: "file",
	Dir: "dir",
	Symlink: "symlink",
	Fifo: "fifo",
	Socket: "socket",
	Char: "char",
	Block: "block",
};
export const ShellFsMissing = {
	Existing: "existing",
	Normal: "normal",
	Missing: "missing",
};
export const ShellFsOp = {
	Metadata: "metadata",
	SymlinkMetadata: "symlinkMetadata",
	ReadDir: "readDir",
	Canonicalize: "canonicalize",
	BackingPath: "backingPath",
	ReadLink: "readLink",
	Access: "access",
	Open: "open",
	Read: "read",
	Write: "write",
	Flush: "flush",
	Close: "close",
	FileMetadata: "fileMetadata",
	IsLocked: "isLocked",
	SetLen: "setLen",
	FileSetTimes: "fileSetTimes",
	FileSetPermissions: "fileSetPermissions",
	Sync: "sync",
	CreateDir: "createDir",
	RemoveFile: "removeFile",
	RemoveDir: "removeDir",
	RemoveDirAll: "removeDirAll",
	Rename: "rename",
	HardLink: "hardLink",
	Symlink: "symlink",
	SetPermissions: "setPermissions",
	SetTimes: "setTimes",
	Chown: "chown",
	StatFs: "statFs",
	GetXattr: "getXattr",
	SetXattr: "setXattr",
	ListXattr: "listXattr",
	RemoveXattr: "removeXattr",
	Mknod: "mknod",
};
export const ShellFsResolve = {
	Physical: "physical",
	Logical: "logical",
	None: "none",
};
export const ShellSpeechOp = {
	Voices: "voices",
	Speak: "speak",
	Cancel: "cancel",
};
export const ThinkingReplay = {
	Native: 0,
	Text: 1,
	Dropped: 2,
	Demoted: 3,
	SignatureGated: 4,
};
export const TranscriptRecordKind = {
	User: "user",
	Assistant: "assistant",
	Thinking: "thinking",
	Call: "call",
	Result: "result",
};
export const TranscriptSource = {
	User: "user",
	Assistant: "assistant",
	Thinking: "thinking",
	Args: "args",
	Result: "result",
};
export const TranscriptStatsKey = {
	Tool: "tool",
	Model: "model",
	Version: "version",
	Day: "day",
	PerTranscript: "none",
};
export const VcsTreeNodeKind = {
	Blob: "blob",
	Tree: "tree",
	Symlink: "symlink",
	Submodule: "submodule",
};
// --- end generated native exports ---
