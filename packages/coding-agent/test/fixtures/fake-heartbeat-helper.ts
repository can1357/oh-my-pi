#!/usr/bin/env bun
import * as readline from "node:readline";

let seq = 0;
let heartbeats = 0;

function send(message: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify({ v: 1, ...message })}\n`);
}

send({ op: "hello", helperVersion: "19.8.11", protocol: 1 });

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", line => {
	if (!line.trim()) return;
	const message = JSON.parse(line) as { op?: string; id?: number; method?: string; kind?: string };
	if (message.op === "control" && message.kind === "heartbeat") {
		heartbeats += 1;
		if (heartbeats === 5) {
			send({
				op: "notify",
				kind: "escapeStop",
				session: 1,
				seq: ++seq,
				payload: { key: "probe", count: heartbeats, epoch: 0 },
			});
		}
		return;
	}
	if (message.op !== "request" || typeof message.id !== "number" || !message.method) return;
	switch (message.method) {
		case "sessionCreate":
			send({
				op: "response",
				id: message.id,
				ok: true,
				payload: {
					sessionId: 1,
					capabilities: {
						backend: "win32",
						displayServer: "windows",
						capture: true,
						input: true,
						ax: true,
						backgroundWindowInput: true,
						takeover: true,
						applications: true,
						menus: true,
						heldInput: true,
						spaces: false,
						globalEscape: true,
						secureInput: false,
						capturePermission: "granted",
						inputPermission: "granted",
						axPermission: "granted",
						displayCount: 1,
						screenLocked: false,
						displayAsleep: false,
					},
					screenState: { screenLocked: false, displayAsleep: false },
					controlState: { active: false },
					escapeStops: 0,
				},
			});
			break;
		case "listWindows":
			send({ op: "response", id: message.id, ok: true, payload: [] });
			break;
		case "sessionClose":
			send({ op: "response", id: message.id, ok: true, payload: null });
			lines.close();
			break;
		default:
			send({
				op: "response",
				id: message.id,
				ok: false,
				error: { code: "Unsupported", message: message.method },
			});
	}
});
