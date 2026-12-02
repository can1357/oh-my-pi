import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";

export const TOUCH_IPC_OPTIONS = { framing: "lines", maxFrameBytes: 6 * 1024 * 1024 } as const;
export const TOUCH_MAX_DELIVERIES_PER_OWNER = 64;
export const TOUCH_MAX_ROUTES_PER_OWNER = 256;
export const TOUCH_MAX_STEP_LENGTH = 4096;

const MAX_ID_BYTES = 64;
const MAX_PATH_BYTES = 64 * 1024;
const MAX_BEFORE_BYTES = 4 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil(MAX_BEFORE_BYTES / 3) * 4;

export interface TouchEvent {
	id: string;
	path: string;
	before?: string | null;
}

export function parseTouchFrame(line: string): Record<string, unknown> | undefined {
	try {
		const value: unknown = JSON.parse(line);
		return isRecord(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

export function isTouchSequence(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function isTouchId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= MAX_ID_BYTES && /^[\w-]+$/.test(value);
}

export function isTouchEvent(value: Record<string, unknown>): value is Record<string, unknown> & TouchEvent {
	return (
		isTouchId(value.id) &&
		typeof value.path === "string" &&
		Buffer.byteLength(value.path) <= MAX_PATH_BYTES &&
		!value.path.includes("\0") &&
		path.isAbsolute(value.path) &&
		(value.before === undefined || value.before === null || isPreimage(value.before))
	);
}

function isPreimage(value: unknown): value is string {
	if (typeof value !== "string" || value.length > MAX_BASE64_LENGTH || value.length % 4 !== 0) return false;
	const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
	return (value.length / 4) * 3 - padding <= MAX_BEFORE_BYTES && /^[A-Za-z0-9+/]*={0,2}$/.test(value);
}
