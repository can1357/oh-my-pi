/**
 * Wire definitions for session state snapshots and command results.
 *
 * Fields wrapped in `absentAs` were added after the first protocol release (or
 * are informational); decoders substitute the default when an older server
 * omits them.
 */
import { absentAs, doc, type WireDefs } from "./dsl";

const JSON_OBJECT = "Record<string, unknown>";

export const stateDefs = {
	QueueMode: "'all' | 'one-at-a-time'",
	InterruptMode: "'immediate' | 'wait'",
	StreamingBehavior: "'steer' | 'followUp'",
	QueuedMessageQueue: "'steering' | 'followUp'",
	CacheWarmingMode: "'off' | 'streaming' | 'idle'",
	SleepPreventionMode: doc(
		"'off' | 'idle' | 'display' | 'system'",
		"Sleep omp asks the OS to prevent while a turn runs; each mode includes the ones before it.",
	),
	MessageUpdates: doc(
		"'full' | 'delta'",
		"`set_event_filter` projection: `delta` replaces the accumulated snapshots with the block a start/end event touches.",
	),
	TodoStatus: "'pending' | 'in_progress' | 'completed' | 'abandoned'",
	GoalOp: "'get' | 'create' | 'resume' | 'pause' | 'drop'",
	GoalStatus: "'active' | 'paused' | 'budget-limited' | 'complete' | 'dropped'",
	SlashCommandSource: "'builtin' | 'skill' | 'extension' | 'custom' | 'mcp_prompt' | 'file'",
	SubagentSubscriptionLevel: doc(
		"'off' | 'progress' | 'events'",
		"Forwarded subagent frames: none, lifecycle and progress, or also raw session events.",
	),
	AgentSource: "'bundled' | 'user' | 'project'",
	SubagentStatus: "'pending' | 'running' | 'completed' | 'failed' | 'aborted'",
	AsyncJobStatus: "'running' | 'completed' | 'failed' | 'cancelled'",

	TodoItem: {
		content: "string",
		status: "TodoStatus",
		"details?": "string",
		"notes?": "string[]",
	},
	TodoPhase: { name: "string", tasks: "TodoItem[]" },
	ContextUsage: { tokens: "number.integer", contextWindow: "number.integer", percent: "number" },
	CompactionBoundaries: doc(
		{
			thresholdPercent: doc("number", "Where automatic compaction runs."),
			speculationPercent: doc(
				"number | null",
				"Where omp starts preparing the summary in the background; null when it prepares none.",
			),
		},
		"Automatic compaction positions, in percent (0-100) of the context window.",
	),
	QueuedMessagesState: doc(
		{
			steering: "string[]",
			followUp: "string[]",
			liveSteered: absentAs(
				doc(
					"number.integer",
					"Leading `steering` entries the agent already took (live steering inside the streaming response, or steering on its way into the next request); `remove_queued_message` cannot reach them.",
				),
				0,
			),
		},
		"Displayable queue-chip text for pending user-authored messages; accepted verbatim by `remove_queued_message`. Input the agent already took leads its list until the transcript records it.",
	),
	ToolDescriptor: { name: "string", description: "string", "parameters?": "unknown", "examples?": "unknown[]" },
	Goal: doc(
		{
			id: "string",
			objective: "string",
			status: "GoalStatus",
			"tokenBudget?": "number.integer",
			tokensUsed: "number.integer",
			timeUsedSeconds: "number",
			createdAt: "number.integer",
			updatedAt: "number.integer",
		},
		"A tracked goal: its objective, lifecycle status, and resource accounting.",
	),
	GoalModeState: doc(
		{ enabled: "boolean", mode: "'active' | 'exiting'", "reason?": "'completed'", goal: "Goal" },
		'Session goal mode; `mode` is `"exiting"` while a completed goal unwinds.',
	),
	GoalResult: doc(
		{ goal: "Goal | null", state: "GoalModeState | null" },
		"Outcome of every `goal` op; both fields are null when the session has no goal.",
	),
	LoopIterationsLimit: doc(
		{ kind: "'iterations'", initial: "number.integer", remaining: "number.integer" },
		"A loop bounded by a count of automatic iterations.",
	),
	LoopDurationLimit: doc(
		{ kind: "'duration'", durationMs: "number.integer", deadlineMs: "number.integer" },
		"A loop bounded by time; `deadlineMs` is epoch milliseconds.",
	),
	LoopLimit: doc(
		"LoopIterationsLimit | LoopDurationLimit",
		"A loop's budget, discriminated by `kind`: iterations left, or a deadline.",
	),
	LoopCondition: doc(
		{ command: "string", until: "boolean" },
		"`--while`/`--until` gate: `until` continues while the command fails, otherwise while it succeeds.",
	),
	LoopState: doc(
		{ state: "'waiting' | 'running' | 'paused'", "limit?": "LoopLimit", "condition?": "LoopCondition" },
		"Loop mode: `waiting` for its first prompt, `running` its prompt, or `paused` until the next host prompt.",
	),
	SlowModeScope: doc(
		"'session' | 'global'",
		"Where `/slow` lives: persisted config shared by every session, or this session's flex tier.",
	),
	UsageLimitLowPriority: doc(
		{
			stage: "'low_priority'",
			resetsAtSec: doc("number", "Epoch seconds when the limit that was hit resets."),
			"allowanceLeftPercent?": doc(
				"number.integer",
				"Percent of the low-priority allowance still available, when reported.",
			),
		},
		"Requests are served on the provider's low-priority (slow) lane.",
	),
	UsageLimitWrapUp: doc(
		{
			stage: "'wrap_up'",
			"resetsAtSec?": doc("number", "Epoch seconds when the limit that was hit resets, if reported."),
			extraUsage: doc("boolean", "Whether paid extra usage serves requests once the allowance is spent."),
		},
		"Requests run on a short wrap-up allowance past the limit.",
	),
	UsageLimitState: doc(
		"UsageLimitLowPriority | UsageLimitWrapUp",
		"Provider-neutral state of an account past its usage limit, discriminated by `stage`.",
	),
	AdvisorStatus: doc(
		"'running' | 'paused' | 'quota_exhausted' | 'error' | 'no_model'",
		"`paused`: turned off in the advisor roster (`enabled: false`). The process-wide `/pause` gate is not an advisor status.",
	),
	AdvisorModel: doc(
		{ provider: "string", id: "string" },
		"The model an advisor runs on, by provider and id only; transport fields such as headers are never sent.",
	),
	AdvisorInfo: doc(
		{
			name: "string",
			status: "AdvisorStatus",
			"model?": doc(
				"AdvisorModel",
				"The model that reviews the turns. Present exactly when a live runtime is attached, including while `status` is `error` or `quota_exhausted`, where the advisor cannot review; absent when no runtime is attached.",
			),
			reviewing: absentAs(
				doc(
					"boolean",
					"A review is queued or running, including the wait before a retry. `false` when the advisor ran out of quota or stopped after errors, even with reviews left. `advisor_reviewing_changed` reports each change.",
				),
				false,
			),
		},
		"One configured advisor: its name, runtime status, resolved model, and whether it is reviewing.",
	),
	ModelPresetsState: doc(
		{ names: "string[]", active: "string | null" },
		"Saved model presets (sorted, project-layer presets included) and the active one; `active` is `null` when the session is on none or holds edits of its own.",
	),
	SessionState: {
		"model?": "ModelInfo",
		"thinkingLevel?": "ThinkingLevel",
		"configuredThinkingLevel?": doc(
			"ConfiguredThinkingLevel",
			"The user's thinking selector: `auto` while auto mode picks the effort, else `thinkingLevel`.",
		),
		"thinkingLevels?": doc(
			"ConfiguredThinkingLevel[]",
			"Selectors the active model accepts, as omp's thinking selector lists them: `off`, `auto`, then its efforts.",
		),
		isStreaming: absentAs("boolean", false),
		isCompacting: absentAs("boolean", false),
		steeringMode: absentAs("QueueMode", "one-at-a-time"),
		followUpMode: absentAs("QueueMode", "one-at-a-time"),
		interruptMode: absentAs("InterruptMode", "immediate"),
		"continueShortcuts?": doc(
			"string[]",
			"Texts that, submitted alone, are omp's continue shortcut: clients send `resume` instead of a prompt. Absent from hosts that predate it, where they are `.` and `c`.",
		),
		"sessionFile?": "string",
		sessionId: "string",
		"sessionName?": "string",
		autoCompactionEnabled: absentAs("boolean", false),
		fastModeEnabled: absentAs("boolean", false),
		fastModeActive: absentAs("boolean", false),
		planModeEnabled: absentAs(doc("boolean", "Plan mode is on; `/plan on` and `/plan off` switch it."), false),
		"fastModeSupported?": doc(
			"boolean",
			"Turning Fast on for the active model changes its requests, otherwise `set_fast_mode` refuses to enable it. An Anthropic-compatible host supports it when its resolved compat marks it first-party (`firstPartyProvider`); a model whose compat forces Fast (`fastMode`) sends it on every request, so it reports no support. Turning Fast off does not depend on it: `fastModeEnabled` can stay true on a model without support. Absent from hosts that predate it, where support is unknown.",
		),
		extendedContextEnabled: absentAs(doc("boolean", "Larger context windows are on (`/extended-context`)."), false),
		computerActive: absentAs(doc("boolean", "Computer use is loaded in this session (`/computer`)."), false),
		dictationAvailable: absentAs(
			doc(
				"boolean",
				"`dictation_start` can start: speech-to-text is on (`stt.enabled`) and, in offline mode, a `modelRoles.dictation` model matches the session provider.",
			),
			false,
		),
		"sleepPrevention?": doc(
			"SleepPreventionMode",
			"Configured sleep prevention for running turns (`power.sleepPrevention`), not whether the OS is being kept awake; `set_sleep_prevention` changes it. Absent from hosts that predate it.",
		),
		slowModeSupported: absentAs(doc("boolean", "`/slow` applies to the active model."), false),
		slowModeEnabled: absentAs(
			doc("boolean", "`/slow` is on for the active model; always `false` when `slowModeSupported` is `false`."),
			false,
		),
		"slowModeScope?": doc("SlowModeScope", "Where the active model's `/slow` lives; absent when unsupported."),
		"usageLimit?": doc(
			"UsageLimitState",
			"Usage-limit stage of the active model's account; absent outside wrap-up and low priority.",
		),
		advisorEnabled: absentAs(
			doc("boolean", "The advisor setting is on for this session, even when no advisor model resolved."),
			false,
		),
		advisors: absentAs(
			doc(
				"AdvisorInfo[]",
				"Every configured advisor, including ones without a live runtime; empty while `advisorEnabled` is false.",
			),
			[],
		),
		tokensPerSecond: absentAs("number | null", null),
		messageCount: absentAs("number.integer", 0),
		queuedMessageCount: absentAs("number.integer", 0),
		hasPendingAsyncWork: absentAs(
			doc(
				"boolean",
				"Background jobs, their deliveries, child agents or queued peer messages can still wake the session.",
			),
			false,
		),
		asyncJobCount: absentAs(doc("number.integer", "Running background jobs: the `running` rows of `get_jobs`."), 0),
		isSettled: absentAs(
			doc("boolean", "Idle with nothing queued or pending; same predicate as `session_settled`."),
			false,
		),
		queuedMessages: absentAs("QueuedMessagesState", { steering: [], followUp: [], liveSteered: 0 }),
		todoPhases: absentAs("TodoPhase[]", []),
		systemPrompt: absentAs(doc("string[]", "System prompt sections, for session dumps."), []),
		dumpTools: absentAs("ToolDescriptor[]", []),
		"contextUsage?": "ContextUsage",
		modelPresets: absentAs(
			doc("ModelPresetsState", "Saved model presets and the active one; `active` is `null` when none."),
			{ names: [], active: null },
		),
		compactionBoundaries: absentAs(
			doc(
				"CompactionBoundaries | null",
				"Where automatic compaction runs; null when no automatic compaction would run or the window is unknown.",
			),
			null,
		),
		goal: absentAs(doc("GoalModeState | null", "Current goal mode; null when the session has no goal."), null),
		loop: absentAs(doc("LoopState | null", "Loop mode; null when off. `/loop` switches it."), null),
		paused: absentAs(
			doc(
				"boolean",
				"The user pause is on (`set_paused`): agents start no new model call or tool. What already started runs to its end.",
			),
			false,
		),
	},

	PublishedShellJob: {
		id: "string",
		token: "number.integer",
		label: "string",
		"pid?": "number.integer",
		"deadlineAt?": "number",
		observeOnly: "boolean",
		streams: "boolean",
	},
	BashResult: {
		"backgroundJobs?": doc("PublishedShellJob[]", "Jobs the command left running, independent of its own exit code."),
		output: "string",
		"exitCode?": "number.integer",
		cancelled: "boolean",
		"timedOut?": "boolean",
		"outputIncomplete?": doc(
			"boolean",
			"The shell stopped delivering output before the command's output ended, so `output` lacks its tail; `exitCode` is still the command's own.",
		),
		truncated: "boolean",
		totalLines: "number.integer",
		totalBytes: "number.integer",
		outputLines: "number.integer",
		outputBytes: "number.integer",
		"artifactId?": "string",
		"artifactElidedBytes?": "number.integer",
		"elidedBytes?": doc(
			"number.integer",
			"Bytes dropped from the middle of `output`, which keeps the head and tail.",
		),
		"elidedLines?": doc("number.integer", "Lines dropped from the middle of `output`."),
		"columnDroppedBytes?": doc(
			"number.integer",
			"Bytes the per-line column cap cut from `output`, across all lines.",
		),
		"columnTruncatedLines?": doc(
			"number.integer",
			"Lines of `output` the per-line column cap cut; the artifact holds them whole.",
		),
		"columnTruncatedRange?": doc(
			"LineRange",
			"First and last lines the column cap cut, numbered as in the artifact; absent when the numbering cannot match it.",
		),
		"columnMax?": doc("number.integer", "The per-line column cap in UTF-8 bytes, set when it cut a line."),
		"artifactError?": JSON_OBJECT,
		"minimized?": JSON_OBJECT,
		"workingDir?": "string",
		"movedCwd?": doc(
			"boolean",
			"The command ended in another directory than it started in; the next command starts in its own cwd.",
		),
		"errexit?": doc("boolean", "The command ended with `set -e` on; the next command starts with it off."),
		"exited?": doc(
			"boolean",
			"The command ended through `exit` or `set -e`: the termination path, not a claim about what was left; a trailing `exit` sets it too.",
		),
		"images?": "ImageContent[]",
		"trace?": doc(
			JSON_OBJECT,
			"The embedded shell's final `ShellTrace` of the run; only when the caller asked for one.",
		),
		"fork?": doc(
			"ShellForkOutcome",
			"Set when the command overlapped another one on the session's persistent shell and ran in a fork of it.",
		),
	},
	ShellForkOutcome: {
		carried: doc(
			"boolean",
			"What the command set carried back into the session's shell; `false`: it stayed in the fork.",
		),
		jobs: doc(
			"boolean",
			"It left background jobs running in the fork, where later commands' `jobs`, `wait` and `%N` miss them.",
		),
	},
	LineRange: { first: "number.integer", last: "number.integer" },
	FastModeResult: { enabled: "boolean", active: "boolean" },
	CompactionResult: {
		summary: "string",
		"shortSummary?": "string",
		firstKeptEntryId: "string",
		tokensBefore: "number.integer",
		"details?": "unknown",
		"preserveData?": JSON_OBJECT,
		"providerReplayThroughEntryId?": "string",
	},
	ModelPickerRole: doc(
		{
			role: "string",
			label: doc("string", "The role's display tag."),
			"auto?": doc("boolean", "Auto-selected: the role has no configured model."),
		},
		"A role a model holds, as picker rows chip it.",
	),
	ModelPickerRow: doc(
		{
			provider: "string",
			id: "string",
			name: "string",
			"role?": doc("string", "The quick role this row applies (`@` search); pass it to `set_model`."),
			"roles?": doc("ModelPickerRole[]", "Visible roles the model holds, built-in order first."),
			"thinking?": doc(
				"ConfiguredThinkingLevel[]",
				"Steps of the model's thinking slider, low to high: `auto`, `off`, then its efforts. Absent when it has no effort to pick.",
			),
			"thinkingLevel?": doc(
				"ConfiguredThinkingLevel",
				"Model rows: the session's level as this model would run it (the untouched slider). Quick-role rows: the role's explicit level, which `set_model` should carry.",
			),
			"overContext?": doc("boolean", "The session's context exceeds the model's window."),
			"current?": doc("boolean", "The session runs this row: its model, or under `@` its active quick role."),
		},
		"One row of omp's session model picker.",
	),
	ModelPickerResult: {
		rows: "ModelPickerRow[]",
		recent: doc(
			"number.integer",
			"Leading rows that are recently used or role-held (the picker's Recent block); 0 when there is no such split.",
		),
		total: doc("number.integer", "Matching rows before `limit`."),
	},
	ModelCycleResult: { model: "ModelInfo", "thinkingLevel?": "ThinkingLevel", isScoped: "boolean" },
	ThinkingLevelCycleResult: { level: "Effort" },
	CancellationResult: { cancelled: "boolean" },
	OpenSessionResult: doc(
		{ cancelled: "boolean", resumed: "boolean", sessionId: "string", "sessionFile?": "string" },
		"`open_session` outcome; `resumed` is false when a fresh session was started.",
	),
	RemoveQueuedMessageResult: {
		removed: "boolean",
		"images?": doc("ImageContent[]", "The removed message's images, so the client can restore them with its text."),
		"imagesDropped?": doc(
			"boolean",
			"Only ever `true`: the images exceeded the transport limit and were omitted; the removal still happened.",
		),
	},
	PromoteQueuedMessageResult: { promoted: "boolean" },
	RestoredQueuedMessage: doc(
		{ text: "string", "richText?": "unknown", "images?": "ImageContent[]", "audios?": "AudioContent[]" },
		"Queued user content withdrawn from the queue, as the editor would restore it.",
	),
	AbortAndRestoreQueueResult: doc(
		{
			steering: "RestoredQueuedMessage[]",
			followUp: "RestoredQueuedMessage[]",
			"imagesDropped?": doc(
				"boolean",
				"Only ever `true`: the full result exceeded the transport limit and every `images` was omitted.",
			),
			"truncated?": doc(
				"boolean",
				"Only ever `true`: even the text-only result exceeded the limit, so only an oldest-first prefix is listed.",
			),
		},
		"User-authored queued input withdrawn before the abort, oldest first.",
	),
	BranchMessage: { entryId: "string", text: "string" },
	BranchResult: { text: "string", cancelled: "boolean" },
	NavigateTreeResult: {
		cancelled: "boolean",
		"aborted?": doc("boolean", "Only ever `true`: `abort_branch_summary` stopped the summary; nothing moved."),
		"editorText?": doc(
			"string",
			"The target was a user message: its text, for the editor; the leaf moved to its parent.",
		),
	},
	TokenUsage: {
		input: "number.integer",
		output: "number.integer",
		reasoning: absentAs("number.integer", 0),
		cacheRead: "number.integer",
		cacheWrite: "number.integer",
		total: "number.integer",
	},
	SessionCredits: { cost: "number", committedCost: "number", acuCost: "number" },
	SessionAiu: {
		nano: doc("number", "Reported charge in nano-AIU (1e9 = 1 AI credit)."),
		unknownCalls: doc(
			"number.integer",
			"Calls whose billing frame never arrived; positive makes `nano` a lower bound.",
		),
	},
	SessionStats: {
		"sessionFile?": "string",
		sessionId: "string",
		userMessages: "number.integer",
		assistantMessages: "number.integer",
		toolCalls: "number.integer",
		toolResults: "number.integer",
		totalMessages: "number.integer",
		tokens: "TokenUsage",
		premiumRequests: "number",
		cost: "number",
		"credits?": "SessionCredits",
		"tokensMissingCalls?": doc(
			"number.integer",
			"Calls whose provider reported no token counts: `tokens` and `cost` undercount them.",
		),
		"aiu?": doc("SessionAiu", "Server-reported AI credits of the session and its subagent tree."),
		"routedModels?": "Record<string, number>",
		"editRejections?": doc("Record<string, number>", "Failed edits by the engine's `errorKind`."),
		"contextUsage?": "ContextUsage",
	},
	ForgeItemFilter: "'open' | 'all'",
	ForgeItemKind: doc("'pr' | 'mr' | 'issue'", "`pr` on GitHub, `mr` on GitLab, `issue` on both."),
	ForgeItemState: "'open' | 'closed' | 'merged'",
	Forge: "'github' | 'gitlab'",
	ForgeItem: doc(
		{
			kind: "ForgeItemKind",
			number: "number.integer",
			title: "string",
			state: "ForgeItemState",
			isDraft: "boolean",
			"author?": doc("string", "Login of the author; absent when the forge names none."),
			updatedAt: doc("string", "ISO 8601 time of the last update."),
			url: doc("string", "Web page of the item."),
		},
		"One issue, pull request or merge request.",
	),
	ForgeItemList: doc(
		{
			forge: "Forge",
			repo: doc(
				"string",
				"`[HOST/]OWNER/REPO` on GitHub, `HOST/GROUP/PROJECT` on GitLab: the form `pr://`, `issue://` and `mr://` addresses take.",
			),
			items: doc("ForgeItem[]", "Newest update first."),
		},
		"Issues and pull (or merge) requests of the session's repository.",
	),
	ContextCategory:
		"'system-prompt' | 'instruction-files' | 'skills' | 'built-in-tools' | 'custom-tools' | 'user-messages' | 'assistant-messages' | 'assistant-thinking' | 'tool-calls' | 'tool-output'",
	ContextCategoryUsage: { id: "ContextCategory", label: "string", tokens: "number.integer" },
	ContextCategoryBreakdown: doc(
		{
			contextWindow: "number.integer",
			usedTokens: "number.integer",
			autoCompactBufferTokens: doc("number.integer", "Tokens kept free above the configured compaction threshold."),
			freeTokens: doc("number.integer", "What is left of the window after the used tokens and the buffer."),
			"thresholdTokens?": doc(
				"number.integer",
				"The configured compaction threshold; absent when `compaction.enabled` is off. Automatic compaction also needs a method that works with the active model, or notes-based rollover.",
			),
			categories: doc(
				"ContextCategoryUsage[]",
				"Every category in display order, empty ones included. Their estimates are scaled to add up to `usedTokens`.",
			),
		},
		"Context usage by the categories of the `/context` panel.",
	),
	LocalFile: doc(
		{
			name: doc("string", "Path inside the session's `local://` folder, separated by `/`."),
			url: doc("string", "Its `local://` address, encoded for `resolve_local_file`."),
			size: doc("number.integer", "Bytes."),
			mtimeMs: doc("number", "Last change, in epoch milliseconds."),
		},
		"A file in the session's `local://` folder.",
	),
	MessagesPage: {
		messages: "AgentMessage[]",
		totalMessages: "number.integer",
		"nextCursor?": doc("string", "Opaque cursor for the next page; absent on the last page."),
	},
	SlashCommandInput: { "hint?": "string" },
	SlashSubcommand: { name: "string", "description?": "string", "usage?": "string" },
	AvailableSlashCommand: {
		name: "string",
		"aliases?": "string[]",
		"description?": "string",
		"input?": "SlashCommandInput",
		"subcommands?": "SlashSubcommand[]",
		source: "SlashCommandSource",
	},
	SessionEntries: doc(
		{
			entries: `${JSON_OBJECT}[]`,
			leafId: "string | null",
			"hasMore?": doc("boolean", "Older entries remain before this page; set only on paged reads."),
			"truncated?": doc("boolean", "The page's only entry was too large for one response, so its content was cut."),
		},
		"OMP-native session entries in append order.",
	),
	SessionTree: doc({ tree: `${JSON_OBJECT}[]`, leafId: "string | null" }, "Raw session tree roots."),
	SubagentSnapshot: {
		id: "string",
		index: "number.integer",
		agent: "string",
		agentSource: "AgentSource",
		"description?": "string",
		status: "SubagentStatus",
		"task?": "string",
		"assignment?": "string",
		"sessionFile?": "string",
		lastUpdate: "number.integer",
		"progress?": doc(JSON_OBJECT, "Raw `AgentProgress` record."),
		"compactionBoundaries?": doc(
			"CompactionBoundaries | null",
			"Latest positions from the subagent's progress frames; absent until its session reports.",
		),
		"parentToolCallId?": "string",
	},
	SubagentMessages: doc(
		{
			sessionFile: "string",
			fromByte: "number.integer",
			nextByte: doc("number.integer", "Pass as the next `fromByte` to read incrementally."),
			reset: doc("boolean", "`fromByte` exceeded the file size and reading restarted at zero."),
			entries: `${JSON_OBJECT}[]`,
			messages: "AgentMessage[]",
		},
		"Incremental subagent transcript read.",
	),
	AsyncJobAgent: doc(
		{
			id: "string",
			"parentId?": "string",
		},
		"An agent owning listed jobs, or an ancestor linking one to the session.",
	),
	AsyncJob: doc(
		{
			id: "string",
			type: doc(
				"string",
				"Kind of work: `bash`, `task`, `eval` or `extension` today. Kinds keep being added, so map one you do not know to a generic job.",
			),
			status: "AsyncJobStatus",
			label: "string",
			"intent?": doc("string", "What the model said the call is for; `/jobs` leads its rows with it."),
			"command?": doc("string", "Full command line of a job that runs a process; `label` is cut to 120 characters."),
			"caption?": doc("string", "One line on what a long command does and when it ends, while job widgets are on."),
			"ownerId?": doc("string", "Registry id of the agent that owns the job; a subagent's jobs name the subagent."),
			"agentId?": doc("string", "Subagent a task job runs."),
			"stage?": doc("string", "A running task's current step in its own words, one line."),
			"completionPercent?": doc("number", "A running task's latest completion self-estimate, 0-100."),
			startTime: doc("number", "Epoch ms the job started."),
			"endTime?": doc("number", "Epoch ms the job settled; absent while it runs."),
			elapsedMs: doc("number", "How long the job has run: until `endTime` once settled, else until this snapshot."),
		},
		"A background job as `/jobs` lists it.",
	),
	BtwStatus: doc(
		"'running' | 'complete' | 'cancelled' | 'error' | 'interrupted'",
		"Side-question turn lifecycle; `interrupted` marks a turn whose process died while it ran.",
	),
	BtwHistoryTurn: doc(
		{
			question: "string",
			"images?": doc("ImageContent[]", "Images attached to the question."),
			answer: "string",
			status: "BtwStatus",
			createdAt: "number.integer",
			updatedAt: "number.integer",
			"error?": "string",
		},
		"One question and its answer within a side-question topic.",
	),
	BtwHistoryRecord: doc(
		{
			question: "string",
			"images?": doc("ImageContent[]", "Images attached to the question."),
			answer: "string",
			status: "BtwStatus",
			createdAt: "number.integer",
			updatedAt: "number.integer",
			"error?": "string",
			id: "string",
			leafId: "string | null",
			"followUps?": "BtwHistoryTurn[]",
		},
		"A side-question topic: its first turn's fields plus follow-ups; the latest turn is the last follow-up, else the record.",
	),
	LoginProvider: { id: "string", name: "string", available: "boolean", authenticated: "boolean" },
	LogoutAccount: doc(
		{
			credentialId: "number.integer",
			provider: "string",
			label: "string",
			detail: "string",
			type: "'api_key' | 'oauth'",
			active: "boolean",
			"connection?": doc(
				"LogoutAccountConnection",
				"Present when signing out can also disconnect the account at the provider.",
			),
		},
		"A stored credential `logout` can remove; `active` marks credentials the session may be using.",
	),
	LogoutAccountConnection: {
		disconnectLabel: doc("string", "Label for the action that disconnects the account at the provider."),
		"manage?": doc("LogoutAccountLink", "Provider page where the connection can be managed."),
	},
	LogoutAccountLink: { label: "string", url: "string" },
	HandoffResult: { "savedPath?": "string" },
	PromptAck: doc(
		{ "agentInvoked?": "boolean" },
		"`agentInvoked: false` means the prompt completed locally and no `prompt_result` follows.",
	),
} satisfies WireDefs;
