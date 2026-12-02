import type { EvalPreludeSource } from "../js/worker-protocol";

export interface V8ErrorPayload {
	name?: string;
	message: string;
	stack?: string;
}

export interface V8ReadOptions {
	offset?: number;
	limit?: number;
}

export type V8WriteEncoding = "Utf8" | "Base64";

export type V8Inbound =
	| {
			type: "Run";
			run_id: string;
			code: string;
			filename: string;
			suppress_final_expr?: boolean;
			emit_completion_value?: boolean;
			preludes?: EvalPreludeSource[];
	  }
	| {
			type: "ToolReply";
			id: string;
			ok: true;
			value?: unknown;
	  }
	| {
			type: "ToolReply";
			id: string;
			ok: false;
			error: V8ErrorPayload;
	  }
	| { type: "Cancel"; run_id: string }
	| { type: "Close" };

export type V8Outbound =
	| { type: "Ready"; protocol_version: number; sandboxed: boolean }
	| { type: "Text"; run_id: string; chunk: string }
	| { type: "Image"; run_id: string; data: string; mime_type: string }
	| { type: "Table"; run_id: string; heads: string[]; rows: string[][] }
	| { type: "JsonView"; run_id: string; text: string; value: unknown }
	| { type: "Status"; run_id: string; op: "log" | "phase"; text: string }
	| { type: "BridgeCall"; id: string; run_id: string; op: "Tool"; name: string; args: unknown }
	| { type: "BridgeCall"; id: string; run_id: string; op: "Read"; path: string; options?: V8ReadOptions }
	| {
			type: "BridgeCall";
			id: string;
			run_id: string;
			op: "Write";
			path: string;
			data: string;
			encoding: V8WriteEncoding;
	  }
	| { type: "BridgeCall"; id: string; run_id: string; op: "LoadModule"; specifier: string; referrer: string }
	| { type: "Result"; run_id: string; ok: true }
	| { type: "Result"; run_id: string; ok: false; error: V8ErrorPayload }
	| { type: "Closed" };
