import { expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";

test("MiniMax relogin stores each distinct API key once and logout removes one", async () => {
	const authStorage = await AuthStorage.create(":memory:");
	try {
		let currentApiKey = "sk-old";
		const login = () =>
			authStorage.oauth.login("minimax-code", {
				onAuth: () => {},
				onPrompt: async () => currentApiKey,
				fetch: async () => new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } }),
			});
		const rows = () => authStorage.credentials.list("minimax-code");
		const storedApiKeys = () =>
			rows()
				.flatMap(row => (row.credential.type === "api_key" ? [row.credential.key] : []))
				.sort();

		await login();
		await login();
		expect(storedApiKeys()).toEqual(["sk-old"]);
		currentApiKey = "sk-new";
		await login();
		expect(storedApiKeys()).toEqual(["sk-new", "sk-old"]);

		const oldRow = rows().find(row => row.credential.type === "api_key" && row.credential.key === "sk-old");
		expect(await authStorage.credentials.removeById("minimax-code", oldRow!.id)).toBe(true);
		expect(storedApiKeys()).toEqual(["sk-new"]);
	} finally {
		authStorage.close();
	}
});
