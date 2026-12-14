import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, isEnoent, isRecord, withFileLock } from "@oh-my-pi/pi-utils";
import { writeFileAtomically } from "@oh-my-pi/pi-utils/atomic-file";
import * as AIError from "../../error";
import type { OAuthCredentials } from "./types";

const STATE_FILENAME = "openai-chatgpt-state.json";
const HOST_ID = /^urn:uuid:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
// Allow for logout's 10 s refresh-lease wait plus the locked state write.
const ACCOUNT_MUTATION_LOCK_OPTIONS = { retries: 201, retryDelayMs: 100 };

export interface ChatGPTRegistration {
	clientId: string;
	issuer: string;
	subject: string;
	email?: string;
	createdAt: number;
	label: string;
}

interface ChatGPTState {
	version: 1;
	hostId: string;
	registrations: ChatGPTRegistration[];
	activeClientId?: string;
}

type RegistrationIdentity = Pick<ChatGPTRegistration, "clientId" | "issuer" | "subject" | "email">;

function nonemptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

function registration(value: unknown): ChatGPTRegistration | undefined {
	if (!isRecord(value)) return undefined;
	const candidate = value;
	if (
		!nonemptyString(candidate.clientId) ||
		!nonemptyString(candidate.issuer) ||
		!nonemptyString(candidate.subject) ||
		!nonemptyString(candidate.label) ||
		typeof candidate.createdAt !== "number" ||
		!Number.isFinite(candidate.createdAt) ||
		candidate.createdAt < 0 ||
		(candidate.email !== undefined && !nonemptyString(candidate.email))
	) {
		return undefined;
	}
	return {
		clientId: candidate.clientId,
		issuer: candidate.issuer,
		subject: candidate.subject,
		...(candidate.email === undefined ? {} : { email: candidate.email }),
		createdAt: candidate.createdAt,
		label: candidate.label,
	};
}

function emptyState(): ChatGPTState {
	return { version: 1, hostId: `urn:uuid:${randomUUID()}`, registrations: [] };
}

function parseState(value: unknown): ChatGPTState {
	if (
		isRecord(value) &&
		value.version === 1 &&
		typeof value.hostId === "string" &&
		HOST_ID.test(value.hostId) &&
		Array.isArray(value.registrations) &&
		(value.activeClientId === undefined || nonemptyString(value.activeClientId))
	) {
		const registrations = value.registrations.map(registration);
		if (registrations.every(entry => entry !== undefined)) {
			return { version: 1, hostId: value.hostId, registrations, activeClientId: value.activeClientId };
		}
	}
	throw new AIError.ConfigurationError(
		"Saved ChatGPT registration metadata is invalid; no new registration was created.",
	);
}

async function readState(file: string): Promise<ChatGPTState | undefined> {
	try {
		return parseState(await Bun.file(file).json());
	} catch (error) {
		if (isEnoent(error)) return undefined;
		if (error instanceof SyntaxError) {
			throw new AIError.ConfigurationError(
				"Saved ChatGPT registration metadata is invalid; no new registration was created.",
			);
		}
		throw error;
	}
}

async function updateState(
	update?: (state: ChatGPTState) => void,
	agentDir: string = getAgentDir(),
): Promise<ChatGPTState> {
	const file = path.join(agentDir, STATE_FILENAME);
	await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
	return withFileLock(file, async () => {
		const previous = await readState(file);
		const state = previous ?? emptyState();
		update?.(state);
		if (!previous || update) await writeFileAtomically(file, JSON.stringify(state));
		return state;
	});
}

/** Order credential and selection writes across processes, without holding a lock during network I/O. */
export async function withChatGPTAccountMutation<T>(
	mutate: () => Promise<T>,
	agentDir: string = getAgentDir(),
): Promise<T> {
	await fs.promises.mkdir(agentDir, { recursive: true, mode: 0o700 });
	return withFileLock(path.join(agentDir, "openai-chatgpt-account"), mutate, ACCOUNT_MUTATION_LOCK_OPTIONS);
}

/** Gets this installation's stable OpenAI host identifier and registered dynamic clients. */
export async function loadOrCreateHostId(agentDir?: string): Promise<ChatGPTState> {
	return updateState(undefined, agentDir);
}

function labelFor(identity: RegistrationIdentity, registrations: readonly ChatGPTRegistration[]): string {
	const base = identity.email ?? identity.subject;
	const labels = new Set(registrations.map(entry => entry.label));
	if (!labels.has(base)) return base;
	for (let number = 2; ; number++) {
		const label = `${base} (${number})`;
		if (!labels.has(label)) return label;
	}
}

/** Stores only public ChatGPT dynamic-client identity metadata; OAuth tokens never enter this state file. */
export async function saveChatGPTRegistration(identity: RegistrationIdentity, agentDir?: string): Promise<void> {
	await updateState(state => {
		const existing = state.registrations.find(
			entry => entry.clientId === identity.clientId && entry.issuer === identity.issuer,
		);
		if (existing) {
			if (existing.subject !== identity.subject) {
				throw new AIError.ConfigurationError("ChatGPT registration belongs to a different account.");
			}
			if (identity.email === undefined) delete existing.email;
			else existing.email = identity.email;
			return;
		}
		state.registrations.push({
			clientId: identity.clientId,
			issuer: identity.issuer,
			subject: identity.subject,
			...(identity.email === undefined ? {} : { email: identity.email }),
			createdAt: Date.now(),
			label: labelFor(identity, state.registrations),
		});
	}, agentDir);
}

/** Set the inference account only after the native dispatcher durably stores its validated grant. */
export async function selectChatGPTRegistration(credential: OAuthCredentials, agentDir?: string): Promise<void> {
	await updateState(state => {
		const existing = state.registrations.find(
			entry =>
				entry.clientId === credential.clientId &&
				entry.issuer === credential.issuer &&
				entry.subject === credential.subject,
		);
		if (!existing) throw new AIError.ConfigurationError("ChatGPT registration metadata was not saved.");
		state.activeClientId = existing.clientId;
	}, agentDir);
}

/** Stop selecting this account before revocation; never fall back to another registration. */
export async function clearChatGPTRegistration(credential: OAuthCredentials, agentDir?: string): Promise<void> {
	await updateState(state => {
		if (state.activeClientId === credential.clientId) delete state.activeClientId;
	}, agentDir);
}

let cached: { file: string; modified: bigint; inode: bigint; registration?: ChatGPTRegistration } | undefined;

/** Recheck the atomic metadata file across processes without parsing it on every credential lookup. */
export function activeChatGPTRegistration(agentDir: string = getAgentDir()): ChatGPTRegistration | undefined {
	const file = path.join(agentDir, STATE_FILENAME);
	try {
		const stat = fs.statSync(file, { bigint: true });
		if (cached?.file === file && cached.modified === stat.mtimeNs && cached.inode === stat.ino) {
			return cached.registration;
		}
		const state = parseState(JSON.parse(fs.readFileSync(file, "utf8")));
		const registration = state.registrations.find(entry => entry.clientId === state.activeClientId);
		cached = { file, modified: stat.mtimeNs, inode: stat.ino, registration };
		return registration;
	} catch {
		// Missing, unreadable or corrupt metadata cannot authorize a fallback account.
		cached = undefined;
		return undefined;
	}
}
