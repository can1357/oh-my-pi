import { expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import { TempDir } from "@oh-my-pi/pi-utils";
import { isolatedCliEnv } from "./helpers/Ucodingagen29";

const cliEntry = path.resolve(import.meta.dir, "../src/cli.ts");
const BEARER = "gateway-broken-extension-token";
const LISTENING = /auth-gateway listening on (\S+)/;

/** Reads stdout until the gateway prints its URL; throws when the process ends first. */
async function listeningUrl(stream: ReadableStream<Uint8Array>): Promise<string> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let text = "";
	for (;;) {
		const url = LISTENING.exec(text)?.[1];
		if (url) return url;
		const { done, value } = await reader.read();
		if (done) throw new Error(`the gateway exited before it listened:\n${text}`);
		text += decoder.decode(value, { stream: true });
	}
}

/**
 * Runs `omp auth-gateway serve` with the extension `source` against a broker that holds one `acme` login. `run` gets a
 * function that lists the models of a provider, `acme` by default, that the gateway serves.
 */
async function withGateway(
	dir: TempDir,
	source: string,
	run: (models: (provider?: string) => Promise<string[]>) => Promise<void>,
): Promise<void> {
	const home = dir.join("home");
	fs.mkdirSync(home);
	const extension = dir.join("acme.ts");
	await Bun.write(extension, source);
	const store = await SqliteAuthCredentialStore.open(dir.join("broker.db"));
	const storage = new AuthStorage(store);
	await storage.credentials.set("acme", {
		type: "oauth",
		access: "acme-access",
		refresh: "acme-refresh",
		expires: Date.now() + 3_600_000,
	});
	const broker = startAuthBroker({ storage, bind: "127.0.0.1:0", bearerTokens: [BEARER], disableRefresher: true });
	const env = isolatedCliEnv(
		home,
		"GOOGLE_CLOUD_PROJECT",
		"GCP_PROJECT",
		"GCLOUD_PROJECT",
		"GOOGLE_VERTEX_LOCATION",
		"GOOGLE_CLOUD_LOCATION",
		"VERTEX_LOCATION",
		"OMP_AUTH_BROKER_ACCOUNT_POOL_FILE",
	);
	const proc = Bun.spawn(
		[
			process.execPath,
			cliEntry,
			"auth-gateway",
			"serve",
			"--bind=127.0.0.1:0",
			"--no-auth",
			"--no-extensions",
			"-e",
			extension,
		],
		{
			cwd: dir.path(),
			env: { ...env, OMP_AUTH_BROKER_URL: broker.url, OMP_AUTH_BROKER_TOKEN: BEARER },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
		},
	);
	try {
		const url = await listeningUrl(proc.stdout);
		await run(async (provider = "acme") => {
			const response = await fetch(new URL("/v1/models", url));
			expect(response.status).toBe(200);
			const { data } = (await response.json()) as { data: { id: string }[] };
			return data.map(model => model.id).filter(id => id.startsWith(`${provider}/`));
		});
	} finally {
		proc.kill("SIGKILL");
		await proc.exited;
		await broker.close();
		storage.close();
		store.close();
	}
}

/** Waits until the gateway serves `expected`. */
async function serves(models: () => Promise<string[]>, expected: string[]): Promise<void> {
	const deadline = Date.now() + 8_000;
	let served = await models();
	while (!Bun.deepEquals(served, expected) && Date.now() < deadline) {
		// Real time: the gateway is another process, and it signals no catalog rebuild to wait for.
		await Bun.sleep(50);
		served = await models();
	}
	expect(served).toEqual(expected);
}

test("auth-gateway serve starts without an extension that breaks once the broker holds a login for it", async () => {
	using dir = TempDir.createSync("omp-gateway-broken-ext-");
	const source = `export default pi => pi.registerProvider("acme", {
	baseUrl: "http://127.0.0.1:9/v1",
	api: "openai-completions",
	models: [{ id: "chat" }],
	oauth: {
		name: "Acme",
		login: async () => { throw new Error("no login in tests"); },
		modifyModels: models => models.map(m => (m.provider === "acme" ? m : { ...m, baseUrl: 5 })),
	},
});
`;
	await withGateway(dir, source, async acmeModels => {
		expect(await acmeModels()).toEqual([]);
	});
}, 30_000);

test("auth-gateway serve follows a second login lent to and withdrawn from a provider that has one", async () => {
	using dir = TempDir.createSync("omp-gateway-second-login-");
	const lent = dir.join("lent");
	// The extension shortens the gateway's 10 s credential check, so the test need not wait for it.
	const source = `import * as fs from "node:fs";
const lent = () => fs.existsSync(${JSON.stringify(lent)});
const every = globalThis.setInterval;
globalThis.setInterval = (run, ms, ...args) => every(run, ms === 10_000 ? 100 : ms, ...args);
export default pi => pi.registerProvider("acme", {
	baseUrl: "http://127.0.0.1:9/v1",
	api: "openai-completions",
	credentials: {
		pollMs: 50,
		list: async () => lent()
			? [{ key: "team", credential: { access: "team-access", expires: Date.now() + 3_600_000, accountId: "team" } }]
			: [],
		fetch: async () => null,
	},
	fetchDynamicModels: async () => (lent() ? [{ id: "chat" }, { id: "team-chat" }] : [{ id: "chat" }]),
});
`;
	await withGateway(dir, source, async acmeModels => {
		await serves(acmeModels, ["acme/chat"]);
		fs.writeFileSync(lent, "");
		await serves(acmeModels, ["acme/chat", "acme/team-chat"]);
		fs.rmSync(lent);
		await serves(acmeModels, ["acme/chat"]);
	});
}, 40_000);

/** Lends one login under a fixed key. `login` holds its account and token; `discovered` logs each token discovery saw. */
const lendingSource = (
	login: string,
	discovered: string,
	provider = "acme",
	email?: string,
) => `import * as fs from "node:fs";
const read = () => fs.readFileSync(${JSON.stringify(login)}, "utf8").split(" ");
const every = globalThis.setInterval;
globalThis.setInterval = (run, ms, ...args) => every(run, ms === 10_000 ? 100 : ms, ...args);
export default pi => pi.registerProvider(${JSON.stringify(provider)}, {
	baseUrl: "http://127.0.0.1:9/v1",
	api: "openai-completions",
	credentials: {
		pollMs: 50,
		list: async () => {
			const [accountId, access] = read();
			return [{ key: "current", credential: { access, expires: Date.now() + 3_600_000, accountId, email: ${JSON.stringify(email)} } }];
		},
		fetch: async () => null,
	},
	fetchDynamicModels: async () => {
		const [accountId, access] = read();
		fs.appendFileSync(${JSON.stringify(discovered)}, access + "\\n");
		return [{ id: accountId + "-chat" }];
	},
});
`;

test.each([
	{ provider: "acme", email: undefined },
	// Its identity key is the email alone while the login names no organization.
	{ provider: "openai-codex", email: "a@example.com" },
])(
	"auth-gateway serve lists the models of an account that replaces another under the same lent $provider key",
	async ({ provider, email }) => {
		using dir = TempDir.createSync("omp-gateway-replaced-account-");
		const login = dir.join("login");
		fs.writeFileSync(login, "a token-a");
		await withGateway(dir, lendingSource(login, dir.join("discovered"), provider, email), async models => {
			// Without the bundled models of openai-codex.
			const discovered = async () => (await models(provider)).filter(id => id.endsWith("-chat"));
			await serves(discovered, [`${provider}/a-chat`]);
			// Past the rebuild for the first listing, so only the replaced account can cause the next one.
			await Bun.sleep(1_000);
			fs.writeFileSync(login, "b token-b");
			await serves(discovered, [`${provider}/b-chat`]);
		});
	},
	30_000,
);

test("auth-gateway serve does not discover models again when a lent login only gets a new token", async () => {
	using dir = TempDir.createSync("omp-gateway-new-token-");
	const [login, discovered] = [dir.join("login"), dir.join("discovered")];
	fs.writeFileSync(login, "a token-1");
	await withGateway(dir, lendingSource(login, discovered), async acmeModels => {
		await serves(acmeModels, ["acme/a-chat"]);
		await Bun.sleep(1_000);
		fs.writeFileSync(login, "a token-2");
		// Ten credential checks and twenty listings.
		await Bun.sleep(1_000);
		expect(fs.readFileSync(discovered, "utf8")).not.toContain("token-2");
	});
}, 30_000);
