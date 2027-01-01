/** An extension media job stays with the stored account that started it: no real requests. */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { AuthStorage } from "@oh-my-pi/pi-ai";
import { AuthBrokerClient, RemoteAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { MediaContext } from "@oh-my-pi/pi-coding-agent/tools/media-context";
import type { MediaHookOptions } from "@oh-my-pi/pi-coding-agent/tools/media/extension-definition";
import { runMediaJobAction } from "@oh-my-pi/pi-coding-agent/tools/media/job";
import { jobAccounts } from "@oh-my-pi/pi-coding-agent/tools/media/job-account";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

type Hook = "upload" | "submit" | "get" | "cancel";

const refusal = (status: number, message = "") => Object.assign(new Error(message), { status });

/** The account behind a key: OAuth keys look like `<account>:<generation>`. */
const accountOfKey = (key: string) => key.split(":")[0]!;

let dir: TempDir;
let auth: AuthStorage;
let registry: ModelRegistry;
let ctx: MediaContext;
/** Every hook call, with the key it got. */
let calls: { hook: Hook; key: string }[];
/** Errors the next calls of a hook fail with. */
let failures: Partial<Record<Hook, Error[]>>;
/** Statuses the next `get` calls report; afterwards the job has succeeded. */
let pending: ("queued" | "running")[];
/** Who started each job. */
let started: Map<string, string>;
/** Keys the provider no longer takes. */
let expired: Set<string>;

const keysOf = (hook: Hook) => calls.filter(call => call.hook === hook).map(({ key }) => key);

function call(hook: Hook, { apiKey = "" }: MediaHookOptions): string {
	calls.push({ hook, key: apiKey });
	const failure = failures[hook]?.shift();
	if (failure) throw failure;
	if (expired.has(apiKey)) throw refusal(401, "token expired");
	return accountOfKey(apiKey);
}

/** The provider shows a job only to the account that started it. */
function ownJob(hook: Hook, id: string, options: MediaHookOptions): void {
	if (started.get(id) !== call(hook, options)) throw refusal(404, `no job ${id}`);
}

interface Registration {
	name?: string;
	oauth?: boolean;
	apiKey?: string;
	keyless?: boolean;
}

function register({ name = "acme", oauth, apiKey, keyless }: Registration = {}): void {
	registry.registerProvider(
		name,
		{
			...(apiKey && { apiKey }),
			...(oauth && {
				oauth: {
					name: "Acme",
					login: async () => "unused",
					refreshToken: async credentials => ({
						...credentials,
						access: `${accountOfKey(credentials.access)}:fresh`,
						expires: Date.now() + 3_600_000,
					}),
					getApiKey: credentials => credentials.access,
				},
			}),
			mediaJobs: {
				...(keyless && { keyless }),
				models: [
					{
						id: "clip",
						name: "Acme Clip",
						kind: "video",
						inputSchema: {
							type: "object",
							properties: {
								prompt: { type: "string" },
								image_url: { type: "string" },
								end_image_url: { type: "string" },
							},
						},
					},
				],
				upload: async ({ path }, options) => `https://acme.invalid/${call("upload", options)}/${path.at(-5)}`,
				submit: async ({ model }, options) => {
					const id = String(started.size + 1);
					started.set(id, call("submit", options));
					return { id, model, status: "queued" };
				},
				get: async (id, options) => {
					ownJob("get", id, options);
					const status = pending.shift();
					if (status) return { id, model: "clip", status };
					const data = new TextEncoder().encode("clip");
					return { id, model: "clip", status: "succeeded", outputs: [{ data, contentType: "video/mp4" }] };
				},
				cancel: async (id, options) => {
					ownJob("cancel", id, options);
					return { id, model: "clip", status: "cancelled" };
				},
			},
		},
		"ext-acme",
	);
}

const logIn = (...keys: string[]) =>
	auth.credentials.set(
		"acme",
		keys.map(key => ({ type: "api_key" as const, key })),
	);

const logInOAuth = (...accounts: string[]) =>
	auth.credentials.set(
		"acme",
		accounts.map(account => ({
			type: "oauth" as const,
			access: `${account}:old`,
			refresh: `${account}-refresh`,
			expires: Date.now() + 3_600_000,
			accountId: account,
			email: `${account}@example.com`,
		})),
	);

/** Removes the login that `key` came from. */
async function logOut(key: string): Promise<void> {
	const row = auth.credentials
		.list("acme")
		.find(({ credential }) => (credential.type === "api_key" ? credential.key : credential.access) === key);
	await auth.credentials.removeById("acme", row!.id);
}

const submit = async (input: Record<string, unknown> = { prompt: "waves" }, model = "acme/clip") =>
	String((await runMediaJobAction("submit", { model, input }, ctx)).details?.jobId);

const act = (action: "get" | "cancel", id: string, params: Record<string, unknown> = {}) =>
	runMediaJobAction(action, { id, ...params }, ctx);

beforeEach(async () => {
	dir = TempDir.createSync("@omp-media-job-account-");
	auth = createInMemoryAuthStorage();
	registry = new ModelRegistry(auth);
	ctx = {
		sessionManager: SessionManager.inMemory(dir.path()),
		modelRegistry: registry,
		model: undefined,
		settings: Settings.isolated(),
		fetch: async input => {
			throw new Error(`unexpected request to ${String(input)}`);
		},
	};
	calls = [];
	failures = {};
	pending = [];
	started = new Map();
	expired = new Set();
	vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
	await logIn("one", "two");
});

afterEach(() => {
	vi.restoreAllMocks();
	registry.clearSourceRegistrations("ext-acme");
	auth.close();
	dir.removeSync();
});

const REFUSALS = [
	["403", () => refusal(403, "forbidden")],
	["429 without a message", () => refusal(429)],
	["429 about the quota", () => refusal(429, "You have exceeded your current quota")],
] as const;

describe("the account of an extension media job", () => {
	for (const [name, error] of REFUSALS) {
		it(`keeps polling with it after a ${name}, which may pass`, async () => {
			register();
			failures.get = [error(), error()];
			pending = ["running"];
			const { details } = await runMediaJobAction(
				"run",
				{ model: "acme/clip", input: { prompt: "waves" }, output: dir.join("out.mp4") },
				ctx,
			);
			expect(details).toMatchObject({ status: "succeeded" });
			expect(await Bun.file(dir.join("out.mp4")).text()).toBe("clip");
			const [owner] = keysOf("submit");
			expect(keysOf("get")).toEqual(Array(4).fill(owner));
			// Nothing blocked the account for other requests either.
			await submit();
			expect(keysOf("submit")).toEqual([owner, owner]);
		});

		for (const hook of ["get", "cancel"] as const) {
			it(`${hook === "get" ? "downloads" : "cancels"} with it alone after a ${name}`, async () => {
				register();
				const id = await submit();
				failures[hook] = [error()];
				await expect(act(hook, id)).rejects.toThrow("acme: ");
				const { details } = await act(hook, id);
				expect(details?.status).toBe(hook === "get" ? "succeeded" : "cancelled");
				const [owner] = keysOf("submit");
				expect(keysOf(hook)).toEqual([owner!, owner!]);
				await submit();
				expect(keysOf("submit")).toEqual([owner!, owner!]);
			});
		}
	}

	for (const hook of ["poll", "get", "cancel"] as const) {
		it(`refreshes its expired token to ${hook === "get" ? "download" : hook}`, async () => {
			await logInOAuth("one", "two");
			register({ oauth: true });
			const id = await submit();
			const [key] = keysOf("submit");
			expired.add(key!);
			if (hook === "poll") pending = ["queued", "running"];
			const { details } = await act(hook === "cancel" ? "cancel" : "get", id, hook === "poll" ? { wait: true } : {});
			expect(details?.status).toBe(hook === "cancel" ? "cancelled" : "succeeded");
			const keys = keysOf(hook === "cancel" ? "cancel" : "get");
			const fresh = `${accountOfKey(key!)}:fresh`;
			expect(keys).toEqual([key!, ...Array(hook === "poll" ? 3 : 1).fill(fresh)]);
		});

		it(`says that it was logged out, with the job id, on ${hook === "get" ? "download" : hook}`, async () => {
			register();
			const id = await submit();
			const [owner] = keysOf("submit");
			let run: Promise<unknown>;
			if (hook === "poll") {
				pending = ["running", "running"];
				vi.spyOn(scheduler, "wait").mockImplementationOnce(() => logOut(owner!));
				run = act("get", id, { wait: true });
			} else {
				await logOut(owner!);
				run = act(hook, id);
			}
			const message = await run.then(
				() => "ran",
				(error: Error) => error.message,
			);
			expect(message).toContain(`The acme account that started job ${id} is no longer logged in.`);
			expect(message).not.toContain("Lost track");
		});
	}

	it("says so too when no other account is left", async () => {
		await logIn("one");
		register();
		const id = await submit();
		await logOut("one");
		await expect(act("get", id)).rejects.toThrow(`The acme account that started job ${id} is no longer logged in.`);
		await logIn("one");
		expect((await act("get", id)).details?.status).toBe("succeeded");
	});

	it("is the one that took the files the job uses", async () => {
		register();
		await Bun.write(dir.join("a.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUg==", "base64"));
		await Bun.write(dir.join("b.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUg==", "base64"));
		const input = { image_url: dir.join("a.png"), end_image_url: dir.join("b.png") };
		// The first file may go to another account; after that none of them can.
		failures.upload = [refusal(429, "You have exceeded your current quota")];
		await submit(input);
		const [first, second, third] = keysOf("upload");
		expect(second).not.toBe(first!);
		expect(third).toBe(second!);
		expect(keysOf("submit")).toEqual([second!]);

		failures = { submit: [refusal(401, "bad key")] };
		await expect(submit(input)).rejects.toThrow("bad key");
		expect(new Set(keysOf("submit"))).toEqual(new Set([second!]));
	});

	it("is found again when another process started the job", async () => {
		register();
		for (const owner of ["one", "two"]) {
			started.set(owner, owner);
			calls = [];
			expect((await act("get", `acme/${owner}`)).details?.status).toBe("succeeded");
			expect((await act("cancel", `acme/${owner}`)).details?.status).toBe("cancelled");
			expect(keysOf("get").at(-1)).toBe(owner);
			expect(keysOf("cancel")).toEqual([owner]);
		}
		started.set("3", "three");
		await expect(act("get", "acme/3")).rejects.toThrow(
			"No account logged in here can reach job acme/3. If the account that started it was logged out, log in to it again.",
		);
	});

	for (const [name, error] of [...REFUSALS, ["500", () => refusal(500, "oops")]] as const) {
		it(`is the only one a submit that fails with a ${name} goes to`, async () => {
			register();
			failures.submit = [error()];
			await expect(submit()).rejects.toThrow("acme");
			expect(keysOf("submit")).toHaveLength(1);
		});
	}

	/** Where a key can come from. Each sets up one account; `remove` takes it away again. */
	const SOURCES: Record<string, { set(): unknown; remove(): unknown; stored?: boolean }> = {
		"a stored key": {
			set: async () => {
				await logIn("one");
				register();
			},
			remove: () => logOut("one"),
			stored: true,
		},
		"a stored command": {
			set: async () => {
				await logIn("!echo one:1");
				register();
			},
			remove: () => logOut("!echo one:1"),
			stored: true,
		},
		"an OAuth login": {
			set: async () => {
				await logInOAuth("one");
				register({ oauth: true });
			},
			remove: () => logOut("one:old"),
			stored: true,
		},
		"a login of a credential source": {
			set: async () => {
				const credential = { access: "one:old", expires: Date.now() + 3_600_000, email: "one@example.com" };
				await auth.credentials.remove("acme");
				register({ oauth: true });
				auth.credentials.setSource("acme", {
					list: async () => [{ key: "one", credential }],
					fetch: async () => credential,
				});
				await auth.credentials.revalidate();
			},
			remove: () => auth.credentials.removeSource("acme"),
			stored: true,
		},
		"--api-key": {
			set: async () => {
				await auth.credentials.remove("acme");
				register();
				auth.keys.setRuntime("acme", "one");
			},
			remove: () => auth.keys.removeRuntime("acme"),
		},
		"a configured key": {
			set: async () => {
				await auth.credentials.remove("acme");
				register({ apiKey: "one" });
			},
			remove: () => register(),
		},
		"a configured key next to OAuth": {
			set: async () => {
				await auth.credentials.remove("acme");
				register({ oauth: true, apiKey: "one" });
			},
			remove: () => register({ oauth: true }),
		},
		"a configured command": {
			set: async () => {
				await auth.credentials.remove("acme");
				register({ apiKey: "!echo one:1" });
			},
			remove: () => register(),
		},
		"a configured variable": {
			set: async () => {
				await auth.credentials.remove("acme");
				Bun.env.ACME_JOB_KEY = "one";
				register({ apiKey: "ACME_JOB_KEY" });
			},
			remove: () => {
				delete Bun.env.ACME_JOB_KEY;
				register();
			},
		},
		"no key": {
			set: async () => {
				await auth.credentials.remove("acme");
				register({ keyless: true });
			},
			remove: () => {},
		},
	};

	/** What can come before, or next to, the key that submitted. */
	const NEWCOMERS: Record<string, () => unknown> = {
		"--api-key": () => auth.keys.setRuntime("acme", "late"),
		"a configured key": () => auth.keys.setConfig("acme", "late"),
		"another login": () => auth.credentials.upsert("acme", { type: "api_key", key: "late", source: "login" }),
	};

	/** Submits with an upload, and returns the job and the account that started it. */
	async function start(model?: string): Promise<{ id: string; owner: string }> {
		await Bun.write(dir.join("a.png"), Buffer.from("iVBORw0KGgoAAAANSUhEUg==", "base64"));
		const id = await submit({ image_url: dir.join("a.png") }, model);
		expect(keysOf("upload")).toEqual(keysOf("submit"));
		const [key] = keysOf("submit");
		const owner = accountOfKey(key!);
		expect(owner).not.toBe("late");
		calls = [];
		return { id, owner };
	}

	for (const [source, { set, remove, stored }] of Object.entries(SOURCES)) {
		for (const [newcomer, add] of Object.entries(NEWCOMERS)) {
			it(`stays ${source} when ${newcomer} appears`, async () => {
				await set();
				const { id, owner } = await start();
				await add();
				pending = ["running"];
				expect((await act("get", id, { wait: true })).details?.status).toBe("succeeded");
				expect((await act("cancel", id)).details?.status).toBe("cancelled");
				expect(calls.map(({ key }) => accountOfKey(key))).toEqual([owner, owner, owner]);

				// As after a restart.
				if (source === "--api-key" && newcomer === "--api-key") return;
				jobAccounts(auth).clear();
				expect((await act("get", id)).details?.status).toBe("succeeded");
				expect((await act("cancel", id)).details?.status).toBe("cancelled");
				expect(accountOfKey(keysOf("cancel").at(-1)!)).toBe(owner);
			});
		}

		if (source !== "no key") {
			it(`${stored ? "says that" : "still follows the job with"} ${source} ${stored ? "is gone" : "that was removed"}`, async () => {
				await set();
				const { id, owner } = await start();
				await remove();
				for (const action of ["get", "cancel"] as const) {
					if (stored) {
						await expect(act(action, id)).rejects.toThrow(
							`The acme account that started job ${id} is no longer logged in.`,
						);
					} else {
						await act(action, id);
						expect(accountOfKey(keysOf(action)[0]!)).toBe(owner);
					}
				}
				if (stored) expect(calls).toEqual([]);
			});
		}
	}

	it("says that a replaced key is refused, unless the new one is of the same account", async () => {
		await auth.credentials.remove("acme");
		register();
		auth.keys.setRuntime("acme", "one:1");
		const { id } = await start();
		expired.add("one:1");
		// Still set: the refusal can pass.
		await expect(act("get", id)).rejects.toThrow("acme: token expired");
		auth.keys.setRuntime("acme", "other");
		await expect(act("get", id, { wait: true })).rejects.toThrow(
			`The acme key that started job ${id} was replaced or removed, and the provider refuses it.`,
		);
		auth.keys.setRuntime("acme", "one:2");
		expect((await act("cancel", id)).details?.status).toBe("cancelled");
		expect(keysOf("cancel")).toEqual(["one:1", "one:2"]);
	});

	for (const [name, prepare] of [
		["configured", (command: string) => auth.credentials.remove("acme").then(() => register({ apiKey: command }))],
		["stored", (command: string) => logIn(command).then(() => register())],
	] as const) {
		it(`runs a ${name} command again for a new token, though --api-key is set by now`, async () => {
			await Bun.write(dir.join("token"), "one:1");
			await prepare(`!cat ${dir.join("token")}`);
			const { id } = await start();
			await Bun.write(dir.join("token"), "one:2");
			expired.add("one:1");
			auth.keys.setRuntime("acme", "late");
			expect((await act("get", id)).details?.status).toBe("succeeded");
			expect(keysOf("get")).toEqual(["one:1", "one:2"]);
		});
	}

	it("refreshes an OAuth login of a session limited to it while --api-key is set", async () => {
		await logInOAuth("one", "two");
		register({ oauth: true });
		auth.keys.setRuntime("acme", "late");
		auth.sessions.restrict("acme", ctx.sessionManager.getSessionId(), ["account:two"]);
		const { id, owner } = await start();
		expect(owner).toBe("two");
		expired.add("two:old");
		expect((await act("get", id, { wait: true })).details?.status).toBe("succeeded");
		expect(keysOf("get")).toEqual(["two:old", "two:fresh"]);
		jobAccounts(auth).clear();
		started.set("3", "one");
		await expect(act("get", "acme/3")).rejects.toThrow("No account logged in here can reach job acme/3.");
		expect(keysOf("get").slice(2)).toEqual(["two:fresh"]);
	});

	it("is the variable of a built-in provider, though a login comes first by now", async () => {
		const before = Bun.env.GROQ_API_KEY;
		Bun.env.GROQ_API_KEY = "one";
		try {
			register({ name: "groq" });
			const { id } = await start("groq/clip");
			await auth.credentials.upsert("groq", { type: "api_key", key: "late", source: "login" });
			expect((await act("get", id)).details?.status).toBe("succeeded");
			expect(keysOf("get")).toEqual(["one"]);
			jobAccounts(auth).clear();
			expect((await act("cancel", id)).details?.status).toBe("cancelled");
			expect(keysOf("cancel")).toEqual(["late", "one"]);
		} finally {
			if (before === undefined) delete Bun.env.GROQ_API_KEY;
			else Bun.env.GROQ_API_KEY = before;
		}
	});

	it("is the broker's login, which the broker refreshes", async () => {
		const main = auth;
		await logInOAuth("one", "two");
		const broker = startAuthBroker({
			storage: main,
			bind: "127.0.0.1:0",
			bearerTokens: ["token"],
			disableRefresher: true,
		});
		const client = new AuthBrokerClient({ url: broker.url, token: "token" });
		const snapshot = await client.fetchSnapshot();
		if (snapshot.status !== 200) throw new Error("no snapshot");
		const remote = new RemoteAuthCredentialStore({
			client,
			initialSnapshot: snapshot.snapshot,
			streamSnapshots: false,
		});
		auth = new AuthStorage(remote);
		registry = new ModelRegistry(auth);
		ctx = { ...ctx, modelRegistry: registry };
		try {
			await auth.credentials.reload();
			register({ oauth: true });
			const { id, owner } = await start();
			auth.keys.setRuntime("acme", "late");
			expired.add(`${owner}:old`);
			expect((await act("get", id)).details?.status).toBe("succeeded");
			expect((await act("cancel", id)).details?.status).toBe("cancelled");
			expect(calls.map(({ key }) => key)).toEqual([`${owner}:old`, `${owner}:fresh`, `${owner}:fresh`]);
			await logOut(`${owner}:fresh`);
			await expect(act("get", id)).rejects.toThrow(
				`The acme account that started job ${id} is no longer logged in.`,
			);
		} finally {
			await broker.close();
			remote.close();
			main.close();
		}
	});
});
