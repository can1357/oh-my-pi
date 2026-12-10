import { randomBytes } from "node:crypto";
import { sanitizeText, untilAborted } from "@oh-my-pi/pi-utils";
import * as AIError from "../../error";
import { type ChatGPTRegistration, loadOrCreateHostId, saveChatGPTRegistration } from "./openai-chatgpt-state";
import {
	AUTH_ISSUER,
	type ChatGPTCredentials,
	DYNAMIC_CLIENT_ID,
	exchangeAuthorizationCode,
	PROVIDER_ID,
	REQUESTED_SCOPE,
	RESOURCE,
	revokeChatGPTToken,
} from "./openai-chatgpt-tokens";
import { generatePKCE } from "./pkce";
import type { OAuthController, OAuthCredentials } from "./types";

export { refreshOpenAIChatGPTToken } from "./openai-chatgpt-tokens";

const AUTHORIZE_URL = `${AUTH_ISSUER}/api/accounts/authorize`;
const CALLBACK_PATH = "/auth/callback";
const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_TIMEOUT_MS = 300_000;
const CALLBACK_HEADERS = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

type Callback = { code: string; clientId: string };
type AuthorizationAttempt = { state: string; nonce: string; challenge: string };
type LoginOptions = { activeCredentials?: readonly OAuthCredentials[]; callbackTimeoutMs?: number };
export type ChatGPTLoginController = OAuthController & { chatGPTActiveCredentials?: readonly OAuthCredentials[] };

function buildAuthorizationUrl(
	attempt: AuthorizationAttempt,
	redirectUri: string,
	hostId: string,
	clientId?: string,
	idTokenHint?: string,
): string {
	const url = new URL(AUTHORIZE_URL);
	url.search = new URLSearchParams({
		client_id: clientId ?? DYNAMIC_CLIENT_ID,
		ext_agent_host_id: hostId,
		response_type: "code",
		redirect_uri: redirectUri,
		scope: REQUESTED_SCOPE,
		resource: RESOURCE,
		state: attempt.state,
		nonce: attempt.nonce,
		code_challenge_method: "S256",
		code_challenge: attempt.challenge,
	}).toString();
	if (!clientId) url.searchParams.set("agent_name_hint", "Oh My Pi");
	if (idTokenHint) url.searchParams.set("id_token_hint", idTokenHint);
	return url.href;
}

function invalidCallback(message: string): AIError.OAuthError {
	return new AIError.OAuthError(message, { provider: PROVIDER_ID, kind: "validation" });
}

function matchesState(url: URL, state: string): boolean {
	const values = url.searchParams.getAll("state");
	return values.length === 1 && values[0] === state;
}

function parseAuthorizationCallback(input: string, redirectUri: string, state: string, clientId?: string): Callback {
	const url = URL.parse(input.trim());
	const redirect = new URL(redirectUri);
	if (
		!url ||
		url.origin !== redirect.origin ||
		url.pathname !== redirect.pathname ||
		url.username ||
		url.password ||
		url.hash
	) {
		throw invalidCallback("Expected the full ChatGPT loopback callback URL.");
	}
	if (!matchesState(url, state)) throw invalidCallback("ChatGPT authorization state did not match.");
	for (const parameter of ["error", "code", "client_id"]) {
		if (url.searchParams.getAll(parameter).length > 1)
			throw invalidCallback("Ambiguous ChatGPT authorization callback.");
	}
	if (url.searchParams.has("error")) {
		if (url.searchParams.get("error") === "access_denied") {
			throw new AIError.LoginCancelledError("ChatGPT authorization was denied.");
		}
		throw new AIError.OAuthError("ChatGPT authorization failed.", { provider: PROVIDER_ID, kind: "device-auth" });
	}
	const code = url.searchParams.get("code");
	if (!code?.trim()) throw invalidCallback("ChatGPT authorization did not return a code.");
	const returnedId = url.searchParams.get("client_id");
	if (clientId && returnedId !== null && returnedId !== clientId) {
		throw invalidCallback("ChatGPT returned a different registration than the selected account.");
	}
	const issuedId = clientId ?? returnedId;
	if (!issuedId?.trim() || issuedId.trim() !== issuedId || issuedId === DYNAMIC_CLIENT_ID) {
		throw invalidCallback("ChatGPT authorization did not return an issued client ID.");
	}
	return { code, clientId: issuedId };
}

async function authorize(
	ctrl: OAuthController,
	hostId: string,
	clientId: string | undefined,
	idTokenHint: string | undefined,
	timeoutMs: number,
): Promise<Callback & { redirectUri: string; verifier: string; nonce: string }> {
	const state = randomBytes(32).toString("base64url");
	const nonce = randomBytes(32).toString("base64url");
	const { verifier, challenge } = await generatePKCE();
	const launchPath = `/launch/${randomBytes(32).toString("base64url")}`;
	if (ctrl.signal?.aborted) throw new AIError.LoginCancelledError();
	const callback = Promise.withResolvers<Callback>();
	const attemptAbort = new AbortController();
	const timeout = AbortSignal.timeout(timeoutMs);
	const signal = AbortSignal.any(
		ctrl.signal ? [ctrl.signal, timeout, attemptAbort.signal] : [timeout, attemptAbort.signal],
	);
	let origin: string;
	let redirectUri: string;
	let authUrl: string;
	const serve = (port: number) =>
		Bun.serve({
			port,
			hostname: CALLBACK_HOST,
			reusePort: false,
			fetch(request) {
				const url = new URL(request.url);
				if (request.method !== "GET" || url.origin !== origin) {
					return new Response(null, { status: 404, headers: CALLBACK_HEADERS });
				}
				if (url.pathname === launchPath) {
					return new Response(null, { status: 302, headers: { ...CALLBACK_HEADERS, Location: authUrl } });
				}
				if (url.pathname !== CALLBACK_PATH) return new Response(null, { status: 404, headers: CALLBACK_HEADERS });
				// A forged local request must not be able to cancel a legitimate attempt.
				if (!matchesState(url, state))
					return new Response("Invalid sign-in state.", { status: 400, headers: CALLBACK_HEADERS });
				try {
					callback.resolve(parseAuthorizationCallback(url.href, redirectUri, state, clientId));
					return new Response("Authorization received. Return to Oh My Pi to finish sign-in.", {
						headers: CALLBACK_HEADERS,
					});
				} catch (error) {
					callback.reject(error);
					return new Response("Authorization failed. Return to Oh My Pi.", {
						status: 400,
						headers: CALLBACK_HEADERS,
					});
				}
			},
		});
	let server: Bun.Server<undefined>;
	try {
		server = serve(1455);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EADDRINUSE")) throw error;
		server = serve(0);
	}
	try {
		origin = `http://${CALLBACK_HOST}:${server.port}`;
		redirectUri = `${origin}${CALLBACK_PATH}`;
		authUrl = buildAuthorizationUrl({ state, nonce, challenge }, redirectUri, hostId, clientId, idTokenHint);
		const launchUrl = `${origin}${launchPath}`;
		// Keep ID tokens out of terminal and RPC authorization transcripts.
		ctrl.onAuth?.({ url: idTokenHint ? launchUrl : authUrl, launchUrl });
		const requestManual = ctrl.onManualCodeInput;
		const pending = requestManual
			? Promise.race([
					callback.promise,
					untilAborted(signal, () => requestManual(signal)).then(input =>
						parseAuthorizationCallback(input, redirectUri, state, clientId),
					),
				])
			: callback.promise;
		const result = await untilAborted(signal, pending);
		return { ...result, redirectUri, verifier, nonce };
	} catch (error) {
		if (ctrl.signal?.aborted) throw new AIError.LoginCancelledError();
		if (timeout.aborted) {
			throw new AIError.OAuthError("ChatGPT authorization timed out.", { provider: PROVIDER_ID, kind: "timeout" });
		}
		throw error;
	} finally {
		attemptAbort.abort();
		await server.stop();
	}
}

async function selectRegistration(ctrl: OAuthController, registrations: readonly ChatGPTRegistration[]) {
	if (!registrations.length) return undefined;
	if (!ctrl.onPrompt)
		throw new AIError.ConfigurationError("ChatGPT sign-in requires an interactive registration selection.");
	const choices = registrations.map(({ label }, index) => `${index + 1}. ${sanitizeText(label).replace(/\s+/g, " ")}`);
	choices.push(`${registrations.length + 1}. Register another account`);
	const answer = await ctrl.onPrompt({
		message: `Select a ChatGPT registration (enter a number):\n${choices.join("\n")}`,
	});
	const index = Number(answer.trim()) - 1;
	if (!/^\d+$/.test(answer.trim()) || index < 0 || index > registrations.length) {
		throw new AIError.ConfigurationError("Select a listed ChatGPT registration.");
	}
	return registrations[index];
}

export async function loginOpenAIChatGPT(
	ctrl: ChatGPTLoginController,
	options: LoginOptions = {},
): Promise<ChatGPTCredentials> {
	if (!ctrl.onAuth) throw new AIError.ConfigurationError("ChatGPT sign-in requires a browser authorization callback.");
	if (ctrl.signal?.aborted) throw new AIError.LoginCancelledError();
	const { hostId, registrations } = await loadOrCreateHostId();
	const selected = await untilAborted(ctrl.signal, () => selectRegistration(ctrl, registrations));
	const hint =
		selected &&
		(options.activeCredentials ?? ctrl.chatGPTActiveCredentials)?.find(
			credential =>
				credential.clientId === selected.clientId &&
				credential.issuer === selected.issuer &&
				credential.subject === selected.subject,
		)?.idToken;
	let clientId = selected?.clientId;
	for (let attempt = 0; ; attempt++) {
		const callback = await authorize(ctrl, hostId, clientId, hint, options.callbackTimeoutMs ?? CALLBACK_TIMEOUT_MS);
		clientId = callback.clientId;
		let credential: ChatGPTCredentials;
		try {
			credential = await exchangeAuthorizationCode(callback, ctrl);
		} catch (error) {
			if (attempt === 0 && error instanceof AIError.OAuthError && error.code === "invalid_grant") continue;
			throw error;
		}
		if (selected && (selected.issuer !== credential.issuer || selected.subject !== credential.subject)) {
			throw invalidCallback("ChatGPT signed in as a different account than the selected registration.");
		}
		if (ctrl.signal?.aborted) throw new AIError.LoginCancelledError();
		await saveChatGPTRegistration(credential);
		return credential;
	}
}

export async function signOutOpenAIChatGPT(
	credentials: OAuthCredentials,
	options: Pick<OAuthController, "signal" | "fetch"> = {},
): Promise<void> {
	const { clientId, issuer, subject, email } = credentials;
	if (!clientId || issuer !== AUTH_ISSUER || !subject) {
		throw new AIError.ConfigurationError(
			"ChatGPT remote revocation could not be confirmed: missing registration identity.",
		);
	}
	const results = await Promise.allSettled([
		saveChatGPTRegistration({ clientId, issuer, subject, email }),
		revokeChatGPTToken(credentials, options),
	]);
	const failures = [
		results[0]?.status === "rejected" && "ChatGPT registration metadata could not be saved.",
		results[1]?.status === "rejected" &&
			"ChatGPT remote revocation could not be confirmed. Disconnect Oh My Pi in ChatGPT Settings.",
	].filter(Boolean);
	if (failures.length) throw new AIError.OAuthError(failures.join(" "), { provider: PROVIDER_ID });
}
