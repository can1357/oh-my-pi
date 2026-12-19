/** OpenAI's verdict on the prompt itself: every credential, transport and replay is refused alike. */
const PROMPT_POLICY_REFUSAL_PATTERN = /\byour prompt was flagged as potentially violating our usage policy\b/i;

/** Whether error text (or a raw response body) carries a provider usage-policy refusal of the prompt. */
export function isPromptPolicyRefusal(text: string): boolean {
	return PROMPT_POLICY_REFUSAL_PATTERN.test(text);
}
