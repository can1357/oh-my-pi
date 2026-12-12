import { authPolicyFor } from "@oh-my-pi/pi-catalog/compat/auth";
import type { OAuthCredentials, OAuthLoginCallbacks } from "../oauth/types";
import type { ChatGPTLoginController } from "../oauth/openai-chatgpt";
import {
	activeChatGPTRegistration,
	clearChatGPTRegistration,
	selectChatGPTRegistration,
	withChatGPTAccountMutation,
} from "../oauth/openai-chatgpt-state";

export interface RegistrationHook {
	matchesSelected(credential: OAuthCredentials): boolean;
	loginController(controller: OAuthLoginCallbacks, credentials: readonly OAuthCredentials[]): OAuthLoginCallbacks;
	mutate<T>(operation: () => Promise<T>): Promise<T>;
	select(credential: OAuthCredentials): Promise<void>;
	clear(credential: OAuthCredentials): Promise<void>;
}

const hooks: Record<string, RegistrationHook> = {
	"openai-chatgpt": {
		matchesSelected(credential) {
			const selected = activeChatGPTRegistration();
			return (
				selected !== undefined &&
				credential.clientId === selected.clientId &&
				credential.issuer === selected.issuer &&
				credential.subject === selected.subject
			);
		},
		loginController(controller, credentials): OAuthLoginCallbacks & ChatGPTLoginController {
			return { ...controller, chatGPTActiveCredentials: credentials };
		},
		mutate: withChatGPTAccountMutation,
		select: selectChatGPTRegistration,
		clear: clearChatGPTRegistration,
	},
};

export function registrationHookFor(provider: string): RegistrationHook | undefined {
	const name = authPolicyFor(provider)?.registrationHook;
	if (name === undefined) return undefined;
	const hook = hooks[name];
	if (!hook) throw new Error(`Unknown registration hook: ${name}`);
	return hook;
}
