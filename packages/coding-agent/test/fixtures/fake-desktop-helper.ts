#!/usr/bin/env bun
import * as fs from "node:fs";
import * as readline from "node:readline";
import * as os from "node:os";
import * as path from "node:path";

const capturePath = path.join(os.tmpdir(), "fake-helper-capture.png");
let seq = 0;

function send(message: Record<string, unknown>): void {
	process.stdout.write(`${JSON.stringify({ v: 1, ...message })}\n`);
}

function notify(kind: string, payload: unknown): void {
	send({ op: "notify", kind, session: 1, seq: ++seq, payload });
}

send({ op: "hello", helperVersion: "19.8.11", protocol: 1 });

const lines = readline.createInterface({ input: process.stdin });
lines.on("line", line => {
	if (!line.trim()) return;
	const message = JSON.parse(line) as {
		op?: string;
		id?: number;
		method?: string;
		payload?: unknown[];
	};
	if (message.op === "control") return;
	if (message.op !== "request" || typeof message.id !== "number" || !message.method) return;
	const id = message.id;
	switch (message.method) {
		case "sessionCreate":
			send({
				op: "response",
				id,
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
			notify("escapeStop", { key: "probe", count: 1, epoch: 0 });
			break;
		case "capture":
			fs.writeFileSync(capturePath, Buffer.from([1, 2, 3]));
			send({
				op: "response",
				id,
				ok: true,
				payload: {
					dataPath: capturePath,
					width: 1,
					height: 1,
					sourceWidth: 1,
					sourceHeight: 1,
					coordinateWidth: 1,
					coordinateHeight: 1,
					target: "desktop",
					displays: [],
					backend: "win32",
					displayServer: "windows",
					screenLocked: false,
					covered: false,
				},
			});
			break;
		case "listWindows":
			send({ op: "response", id, ok: true, payload: [] });
			break;
		case "sessionClose":
			send({ op: "response", id, ok: true, payload: null });
			lines.close();
			break;
		default:
			send({ op: "response", id, ok: false, error: { code: "Unsupported", message: message.method } });
	}
});
