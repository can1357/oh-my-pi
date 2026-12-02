import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { ensurePersistedRoster, registerPersistedSubagents } from "@oh-my-pi/pi-coding-agent/registry/persisted-agents";
import { ReadTool, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { CURRENT_SESSION_VERSION } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import type { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SqlSessionStorage } from "@oh-my-pi/pi-coding-agent/session/sql-session-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SQL } from "bun";

it("lists a parked SQL transcript without parsing its conversation", async () => {
	using dir = TempDir.createSync("@omp-roster-prefix-");
	const cwd = dir.path();
	const root = path.join(cwd, "root.jsonl");
	const agentDir = root.slice(0, -".jsonl".length);
	const id = "RosterPrefixWorker";
	const child = path.join(agentDir, `${id}.jsonl`);
	const timestamp = "2026-11-25T00:00:00.000Z";
	const header = (sessionId: string) =>
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp, cwd });
	const init = JSON.stringify({
		type: "session_init",
		id: "init",
		parentId: null,
		timestamp,
		systemPrompt: ["Review the change."],
		task: "Review the change.",
		tools: ["read"],
	});
	const body = JSON.stringify({
		type: "message",
		id: "m1",
		parentId: "init",
		timestamp,
		message: { role: "user", content: "body-only-marker".repeat(180_000), timestamp: 1 },
	});
	const journal = `${header(crypto.randomUUID())}\n${init}\n${body}\n`;
	const client = new SQL("sqlite::memory:");
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(root, `${header(crypto.randomUUID())}\n`);
		await storage.writeText(child, journal);
		// Older journals can have their whole body in the head row, not in parts.
		await client`UPDATE omp_session_files SET content = ${journal} WHERE path = ${child}`;
		await client`DELETE FROM omp_session_files_parts WHERE path = ${child}`;
		const tool = new ReadTool({
			cwd,
			hasUI: false,
			getSessionFile: () => root,
			getArtifactsDir: () => agentDir,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			sessionManager: { getStorage: () => storage } as unknown as SessionManager,
		} satisfies ToolSession);
		const parseChunk = Bun.JSONL.parseChunk;
		let parserBytes = 0;
		const parse = spyOn(Bun.JSONL, "parseChunk").mockImplementation(input => {
			parserBytes += typeof input === "string" ? Buffer.byteLength(input) : input.byteLength;
			return parseChunk(input);
		});
		try {
			const result = await tool.execute("sql-roster-prefix", { path: "history://" });
			const text = result.content.find(part => part.type === "text");
			expect(text?.text).toMatch(/\| RosterPrefixWorker \| parked \|/);
			expect(parserBytes).toBeLessThan(16 * 1024);
		} finally {
			parse.mockRestore();
		}
	} finally {
		await client.end();
	}
});

it("lists a parked SQL transcript stored in parts without parsing its conversation", async () => {
	using dir = TempDir.createSync("@omp-roster-parts-prefix-");
	const cwd = dir.path();
	const root = path.join(cwd, "root.jsonl");
	const agentDir = root.slice(0, -".jsonl".length);
	const child = path.join(agentDir, "RosterPartsWorker.jsonl");
	const timestamp = "2026-11-25T00:00:00.000Z";
	const header = (sessionId: string) =>
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp, cwd });
	const init = JSON.stringify({
		type: "session_init",
		id: "init",
		parentId: null,
		timestamp,
		systemPrompt: ["Review the change."],
		task: "Review the change.",
		tools: ["read"],
	});
	// Records of 48 KiB, as tool results are: a 1 MiB first page holds about twenty of them whole.
	const turns = Array.from({ length: 40 }, (_, index) =>
		JSON.stringify({
			type: "message",
			id: `m${index}`,
			parentId: index === 0 ? "init" : `m${index - 1}`,
			timestamp,
			message: { role: "user", content: "parts-body-marker".repeat(2_900), timestamp: index },
		}),
	);
	const client = new SQL("sqlite::memory:");
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(root, `${header(crypto.randomUUID())}\n`);
		// In 1 MiB parts, as the store writes a session today.
		await storage.writeText(child, `${[header(crypto.randomUUID()), init, ...turns].join("\n")}\n`);
		const tool = new ReadTool({
			cwd,
			hasUI: false,
			getSessionFile: () => root,
			getArtifactsDir: () => agentDir,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
			sessionManager: { getStorage: () => storage } as unknown as SessionManager,
		} satisfies ToolSession);
		const parseChunk = Bun.JSONL.parseChunk;
		let parserBytes = 0;
		const parse = spyOn(Bun.JSONL, "parseChunk").mockImplementation(input => {
			parserBytes += typeof input === "string" ? Buffer.byteLength(input) : input.byteLength;
			return parseChunk(input);
		});
		try {
			const result = await tool.execute("sql-roster-parts-prefix", { path: "history://" });
			const text = result.content.find(part => part.type === "text");
			expect(text?.text).toMatch(/\| RosterPartsWorker \| parked \|/);
			expect(parserBytes).toBeLessThan(16 * 1024);
		} finally {
			parse.mockRestore();
		}
	} finally {
		await client.end();
	}
});

it("registers a parked SQL advisor transcript without reading past its header", async () => {
	using dir = TempDir.createSync("@omp-roster-advisor-prefix-");
	const cwd = dir.path();
	const root = path.join(cwd, "root.jsonl");
	const advisorFile = path.join(root.slice(0, -".jsonl".length), "__advisor.jsonl");
	const timestamp = "2026-11-25T00:00:00.000Z";
	const header = (sessionId: string) =>
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp, cwd });
	// What the advisor recorder writes: a header, then messages and no `session_init`.
	// Fewer records than the metadata cap, so a scan that looks for an init reads them all.
	const turns = Array.from({ length: 40 }, (_, index) =>
		JSON.stringify({
			type: "message",
			id: `m${index}`,
			parentId: index === 0 ? null : `m${index - 1}`,
			timestamp,
			message: {
				role: "user",
				content: "advisor-turn-marker".repeat(3_500),
				timestamp: index,
				synthetic: true,
				attribution: "agent",
			},
		}),
	);
	const client = new SQL("sqlite::memory:");
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(root, `${header(crypto.randomUUID())}\n`);
		await storage.writeText(advisorFile, `${[header(crypto.randomUUID()), ...turns].join("\n")}\n`);
		const registry = new AgentRegistry();
		const parseChunk = Bun.JSONL.parseChunk;
		let parserBytes = 0;
		const parse = spyOn(Bun.JSONL, "parseChunk").mockImplementation(input => {
			parserBytes += typeof input === "string" ? Buffer.byteLength(input) : input.byteLength;
			return parseChunk(input);
		});
		try {
			// The scan the persisted roster runs (`ensurePersistedRoster`).
			await registerPersistedSubagents(registry, root, { hydrateHistory: false, storage });
			const advisor = registry.get(`${MAIN_AGENT_ID}/advisor`);
			expect(advisor?.kind).toBe("advisor");
			expect(advisor?.status).toBe("parked");
			expect(advisor?.createdAt).toBe(Date.parse(timestamp));
			expect(parserBytes).toBeLessThan(16 * 1024);
		} finally {
			parse.mockRestore();
		}
	} finally {
		await client.end();
	}
});

it("reads a parked SQL transcript whose init lies past its first MiB a window at a time", async () => {
	using dir = TempDir.createSync("@omp-roster-window-");
	const cwd = dir.path();
	const root = path.join(cwd, "root.jsonl");
	const child = path.join(root.slice(0, -".jsonl".length), "WindowWorker.jsonl");
	const timestamp = "2026-11-25T00:00:00.000Z";
	const header = (sessionId: string) =>
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp, cwd });
	// A record of more than a MiB before the init, as a large tool output or a seance fork's copied conversation puts one.
	const pad = JSON.stringify({
		type: "custom",
		customType: "pad",
		id: "pad",
		parentId: null,
		timestamp,
		data: "p".repeat(1_536 * 1024),
	});
	const init = JSON.stringify({
		type: "session_init",
		id: "init",
		parentId: "pad",
		timestamp,
		systemPrompt: ["Review the change."],
		task: "Review the change.",
		tools: ["read"],
	});
	const turns = Array.from({ length: 6 }, (_, index) =>
		JSON.stringify({
			type: "message",
			id: `m${index}`,
			parentId: index === 0 ? "init" : `m${index - 1}`,
			timestamp,
			message: { role: "user", content: "after-init-marker".repeat(64 * 1024), timestamp: index },
		}),
	);
	const journal = `${[header(crypto.randomUUID()), pad, init, ...turns].join("\n")}\n`;
	const client = new SQL("sqlite::memory:");
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(root, `${header(crypto.randomUUID())}\n`);
		await storage.writeText(child, journal);
		// The body in the head row, as an older version stored it: a chunked read yields it whole.
		await client`UPDATE omp_session_files SET content = ${journal} WHERE path = ${child}`;
		await client`DELETE FROM omp_session_files_parts WHERE path = ${child}`;
		const registry = new AgentRegistry();
		const parseChunk = Bun.JSONL.parseChunk;
		let parserBytes = 0;
		const parse = spyOn(Bun.JSONL, "parseChunk").mockImplementation(input => {
			parserBytes += typeof input === "string" ? Buffer.byteLength(input) : input.byteLength;
			return parseChunk(input);
		});
		try {
			await registerPersistedSubagents(registry, root, { hydrateHistory: false, storage });
			expect(registry.get("WindowWorker")?.activity).toBe("Review the change.");
			// The header, the pad and the init, not the 6 MiB after the init.
			expect(parserBytes).toBeLessThan(3 * 1024 * 1024);
		} finally {
			parse.mockRestore();
		}
	} finally {
		await client.end();
	}
});

it("lets the next roster call read again a transcript that changed size through every window retry", async () => {
	using dir = TempDir.createSync("@omp-roster-window-raced-");
	const cwd = dir.path();
	const root = path.join(cwd, "root.jsonl");
	const child = path.join(root.slice(0, -".jsonl".length), "WindowWorker.jsonl");
	const timestamp = "2026-11-25T00:00:00.000Z";
	const header = (sessionId: string) =>
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp, cwd });
	// A record longer than the 1 MiB window before the init, so each read of the transcript takes two windows.
	const pad = JSON.stringify({
		type: "custom",
		customType: "pad",
		id: "pad",
		parentId: null,
		timestamp,
		data: "p".repeat(1_536 * 1024),
	});
	const init = JSON.stringify({
		type: "session_init",
		id: "init",
		parentId: "pad",
		timestamp,
		systemPrompt: ["Review the change."],
		task: "Review the change.",
		tools: ["read"],
	});
	const journal = `${[header(crypto.randomUUID()), pad, init].join("\n")}\n`;
	const client = new SQL("sqlite::memory:");
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(root, `${header(crypto.randomUUID())}\n`);
		await storage.writeText(child, journal);
		const readTextFrom = storage.readTextFrom.bind(storage);
		let attempts = 0;
		let windowOfAttempt = 0;
		const windows = spyOn(storage, "readTextFrom").mockImplementation(async (file, offset, maxBytes) => {
			const read = await readTextFrom(file, offset, maxBytes);
			if (file !== child) return read;
			if (offset === 0) {
				attempts++;
				windowOfAttempt = 0;
			}
			windowOfAttempt++;
			// The second window of each of the first four reads sees another size, as a rewrite between two windows does.
			return attempts <= 4 && windowOfAttempt === 2 ? { ...read, size: read.size + 1 } : read;
		});
		try {
			const registry = new AgentRegistry();
			await ensurePersistedRoster(registry, root, storage);
			// The first read and its three retries all met a change.
			expect(attempts).toBe(4);
			// Reads are stable again: the next roster call reads the transcript again instead of keeping the first scan.
			await ensurePersistedRoster(registry, root, storage);
			expect(registry.get("WindowWorker")?.activity).toBe("Review the change.");
		} finally {
			windows.mockRestore();
		}
	} finally {
		await client.end();
	}
});

it("reads each byte past a parked SQL transcript's first MiB once", async () => {
	using dir = TempDir.createSync("@omp-roster-window-once-");
	const cwd = dir.path();
	const root = path.join(cwd, "root.jsonl");
	const child = path.join(root.slice(0, -".jsonl".length), "WindowOnceWorker.jsonl");
	const timestamp = "2026-11-25T00:00:00.000Z";
	const header = (sessionId: string) =>
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp, cwd });
	// A record longer than the 1 MiB window before the init: the window read must continue it, not start it again.
	const pad = JSON.stringify({
		type: "custom",
		customType: "pad",
		id: "pad",
		parentId: null,
		timestamp,
		data: "p".repeat(1_536 * 1024),
	});
	const init = JSON.stringify({
		type: "session_init",
		id: "init",
		parentId: "pad",
		timestamp,
		systemPrompt: ["Review the change."],
		task: "Review the change.",
		tools: ["read"],
	});
	const turns = Array.from({ length: 6 }, (_, index) =>
		JSON.stringify({
			type: "message",
			id: `m${index}`,
			parentId: index === 0 ? "init" : `m${index - 1}`,
			timestamp,
			message: { role: "user", content: "after-init-marker".repeat(64 * 1024), timestamp: index },
		}),
	);
	const throughInit = `${[header(crypto.randomUUID()), pad, init].join("\n")}\n`;
	const journal = `${throughInit}${turns.join("\n")}\n`;
	const client = new SQL("sqlite::memory:");
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(root, `${header(crypto.randomUUID())}\n`);
		await storage.writeText(child, journal);
		await client`UPDATE omp_session_files SET content = ${journal} WHERE path = ${child}`;
		await client`DELETE FROM omp_session_files_parts WHERE path = ${child}`;
		const readTextFrom = storage.readTextFrom.bind(storage);
		let windowBytes = 0;
		const windows = spyOn(storage, "readTextFrom").mockImplementation(async (file, offset, maxBytes) => {
			const read = await readTextFrom(file, offset, maxBytes);
			if (file === child) windowBytes += Buffer.byteLength(read.text);
			return read;
		});
		try {
			const registry = new AgentRegistry();
			await registerPersistedSubagents(registry, root, { hydrateHistory: false, storage });
			expect(registry.get("WindowOnceWorker")?.activity).toBe("Review the change.");
			// Each byte through the init once, and at most one 1 MiB window past it.
			expect(windowBytes).toBeLessThan(Buffer.byteLength(throughInit) + 1024 * 1024);
		} finally {
			windows.mockRestore();
		}
	} finally {
		await client.end();
	}
});

it("assembles an init that a window read cuts inside a character", async () => {
	using dir = TempDir.createSync("@omp-roster-window-cut-");
	const cwd = dir.path();
	const root = path.join(cwd, "root.jsonl");
	const child = path.join(root.slice(0, -".jsonl".length), "WindowCutWorker.jsonl");
	const timestamp = "2026-11-25T00:00:00.000Z";
	const header = (sessionId: string) =>
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp, cwd });
	const task = `Review the change: ${"€".repeat(4_000)}`;
	const init = JSON.stringify({
		type: "session_init",
		id: "init",
		parentId: "pad",
		timestamp,
		systemPrompt: ["Review the change."],
		task,
		tools: ["read"],
	});
	const pad = (bytes: number) =>
		JSON.stringify({
			type: "custom",
			customType: "pad",
			id: "pad",
			parentId: null,
			timestamp,
			data: "p".repeat(bytes),
		});
	const turn = JSON.stringify({
		type: "message",
		id: "m0",
		parentId: "init",
		timestamp,
		message: { role: "user", content: "after-init-marker".repeat(64 * 1024), timestamp: 0 },
	});
	const head = `${header(crypto.randomUUID())}\n`;
	// The bytes before the task's first "€" with an empty pad.
	const fixed = Buffer.byteLength(`${head}${pad(0)}\n${init.slice(0, init.indexOf("€"))}`);
	// The first 1 MiB window ends one byte into the task's 501st "€" (3 bytes): the init line and that character span two reads.
	const journal = `${head}${pad(1024 * 1024 - 1_501 - fixed)}\n${init}\n${turn}\n`;
	const client = new SQL("sqlite::memory:");
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(root, `${header(crypto.randomUUID())}\n`);
		await storage.writeText(child, journal);
		await client`UPDATE omp_session_files SET content = ${journal} WHERE path = ${child}`;
		await client`DELETE FROM omp_session_files_parts WHERE path = ${child}`;
		const registry = new AgentRegistry();
		await registerPersistedSubagents(registry, root, { hydrateHistory: false, storage });
		// A lost line start leaves no init; a character read twice or not at all puts U+FFFD in the task.
		expect(registry.get("WindowCutWorker")?.activity).toBe(task.slice(0, 1_000));
	} finally {
		await client.end();
	}
});

it("keeps a U+FEFF of the transcript that a window read starts at", async () => {
	using dir = TempDir.createSync("@omp-roster-window-bom-");
	const cwd = dir.path();
	const root = path.join(cwd, "root.jsonl");
	const child = path.join(root.slice(0, -".jsonl".length), "WindowBomWorker.jsonl");
	const timestamp = "2026-11-25T00:00:00.000Z";
	const header = (sessionId: string) =>
		JSON.stringify({ type: "session", version: CURRENT_SESSION_VERSION, id: sessionId, timestamp, cwd });
	// A U+FEFF inside the text, as a file saved with a byte order mark leaves one in a tool output.
	const task = `Review the change: ${"€".repeat(500)}\uFEFF${"€".repeat(500)}`;
	const init = JSON.stringify({
		type: "session_init",
		id: "init",
		parentId: "pad",
		timestamp,
		systemPrompt: ["Review the change."],
		task,
		tools: ["read"],
	});
	const pad = (bytes: number) =>
		JSON.stringify({
			type: "custom",
			customType: "pad",
			id: "pad",
			parentId: null,
			timestamp,
			data: "p".repeat(bytes),
		});
	const turn = JSON.stringify({
		type: "message",
		id: "m0",
		parentId: "init",
		timestamp,
		message: { role: "user", content: "after-init-marker".repeat(64 * 1024), timestamp: 0 },
	});
	const head = `${header(crypto.randomUUID())}\n`;
	// The bytes before the task's U+FEFF with an empty pad.
	const fixed = Buffer.byteLength(`${head}${pad(0)}\n${init.slice(0, init.indexOf("\uFEFF"))}`);
	// The first 1 MiB window ends just before the U+FEFF, so the second one starts at it.
	const journal = `${head}${pad(1024 * 1024 - fixed)}\n${init}\n${turn}\n`;
	const client = new SQL("sqlite::memory:");
	try {
		const storage = await SqlSessionStorage.create({ client });
		await storage.writeText(root, `${header(crypto.randomUUID())}\n`);
		await storage.writeText(child, journal);
		await client`UPDATE omp_session_files SET content = ${journal} WHERE path = ${child}`;
		await client`DELETE FROM omp_session_files_parts WHERE path = ${child}`;
		const registry = new AgentRegistry();
		await registerPersistedSubagents(registry, root, { hydrateHistory: false, storage });
		// The summary turns the U+FEFF, white space to it, into a space; a read that takes it for a byte order mark drops it.
		expect(registry.get("WindowBomWorker")?.activity).toBe(task.replace("\uFEFF", " ").slice(0, 1_000));
	} finally {
		await client.end();
	}
});
