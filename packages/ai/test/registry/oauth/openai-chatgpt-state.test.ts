import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { loadOrCreateHostId, saveChatGPTRegistration } from "@oh-my-pi/pi-ai/oauth/openai-chatgpt-state";
import * as piUtils from "@oh-my-pi/pi-utils";

const STATE_FILENAME = "openai-chatgpt-state.json";

let originalAgentDir: string;
let stateDir: piUtils.TempDir;

beforeEach(() => {
	originalAgentDir = piUtils.getAgentDir();
	stateDir = piUtils.TempDir.createSync("@pi-openai-chatgpt-state-");
	piUtils.setAgentDir(stateDir.path());
});

afterEach(() => {
	piUtils.setAgentDir(originalAgentDir);
	stateDir.removeSync();
});

function statePath(): string {
	return path.join(stateDir.path(), STATE_FILENAME);
}

test("persists one stable host id across reads and registrations", async () => {
	const initial = await loadOrCreateHostId();
	await saveChatGPTRegistration({
		clientId: "client-one",
		issuer: "https://auth.openai.com",
		subject: "subject-one",
		email: "one@example.test",
	});

	const persisted = JSON.parse(await fs.readFile(statePath(), "utf8"));
	const reloaded = await loadOrCreateHostId();

	expect(reloaded.hostId).toBe(initial.hostId);
	expect(reloaded.hostId).toMatch(/^urn:uuid:/);
	expect(persisted.hostId).toBe(initial.hostId);
	expect(reloaded.registrations).toEqual([
		expect.objectContaining({
			clientId: "client-one",
			issuer: "https://auth.openai.com",
			subject: "subject-one",
			email: "one@example.test",
			label: "one@example.test",
		}),
	]);
	expect((await fs.stat(statePath())).mode & 0o777).toBe(0o600);
});

test("serializes concurrent registrations and gives shared emails stable distinct labels", async () => {
	await Promise.all(
		Array.from({ length: 8 }, (_, index) =>
			saveChatGPTRegistration({
				clientId: `client-${index}`,
				issuer: "https://auth.openai.com",
				subject: "shared-subject",
				email: "shared@example.test",
			}),
		),
	);

	const state = await loadOrCreateHostId();
	expect(state.registrations).toHaveLength(8);
	expect(new Set(state.registrations.map(entry => entry.clientId)).size).toBe(8);
	expect(new Set(state.registrations.map(entry => entry.label)).size).toBe(8);
	expect(state.registrations.every(entry => entry.subject === "shared-subject")).toBe(true);
});

test("updates identity metadata without changing registration age or writing tokens", async () => {
	await saveChatGPTRegistration({
		clientId: "client-one",
		issuer: "https://auth.openai.com",
		subject: "subject-one",
		email: "old@example.test",
	});
	const createdAt = (await loadOrCreateHostId()).registrations[0]?.createdAt;

	const renewed = {
		clientId: "client-one",
		issuer: "https://auth.openai.com",
		subject: "subject-one",
		email: "new@example.test",
		access: "new access secret",
		refresh: "new refresh secret",
		idToken: "new identity secret",
	};
	await saveChatGPTRegistration(renewed);

	const state = await loadOrCreateHostId();
	expect(state.registrations).toEqual([
		expect.objectContaining({
			clientId: "client-one",
			subject: "subject-one",
			email: "new@example.test",
			createdAt,
			label: "old@example.test",
		}),
	]);
	expect(await fs.readFile(statePath(), "utf8")).not.toContain("secret");
});

test("refuses to overwrite malformed registration metadata with a new host identity", async () => {
	await fs.writeFile(statePath(), "not json");

	await expect(loadOrCreateHostId()).rejects.toThrow("registration metadata is invalid");
	expect(await fs.readFile(statePath(), "utf8")).toBe("not json");
});
