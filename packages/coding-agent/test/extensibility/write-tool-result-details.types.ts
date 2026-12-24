import type {
	ToolResultEvent as ExtensionToolResultEvent,
	WriteToolResultEvent as ExtensionWriteToolResultEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type {
	ToolResultEvent as HookToolResultEvent,
	WriteToolResultEvent as HookWriteToolResultEvent,
} from "@oh-my-pi/pi-coding-agent/extensibility/hooks/types";
import type { WriteToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/write";

type Assert<T extends true> = T;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : { left: A; right: B }) : { left: A; right: B };
type AllTrue<T> = [T[keyof T]] extends [true] ? true : { [K in keyof T as T[K] extends true ? never : K]: T[K] };

type WriteEventOf<TEvent extends { toolName: string }> = Extract<TEvent, { toolName: "write" }>;

export type WriteToolResultDetails = Assert<
	AllTrue<{
		extensionNarrowed: Same<WriteEventOf<ExtensionToolResultEvent>["details"], WriteToolDetails | undefined>;
		extensionNamed: Same<ExtensionWriteToolResultEvent["details"], WriteToolDetails | undefined>;
		hookNarrowed: Same<WriteEventOf<HookToolResultEvent>["details"], WriteToolDetails | undefined>;
		hookNamed: Same<HookWriteToolResultEvent["details"], WriteToolDetails | undefined>;
	}>
>;
