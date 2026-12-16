import type { CollabFrame } from "@oh-my-pi/pi-coding-agent/collab/protocol";

/** `PENDING_SEND_OVERHEAD_BYTES` in relay-client.ts. */
const SEND_OVERHEAD = 1024;

/** An error frame whose pending-send accounting charges exactly `bytes`. */
export function exactChargeErrorFrame(bytes: number): CollabFrame {
	const wrapper = Buffer.byteLength(JSON.stringify({ t: "error", message: "" }));
	return { t: "error", message: "x".repeat(bytes - SEND_OVERHEAD - wrapper) };
}
