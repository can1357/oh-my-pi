const toolStartedErrors = new WeakSet<object>();

export function isRateLimited(error: Error) {
	return /\b429\b|RESOURCE_EXHAUSTED|rate.?limit|quota/i.test(error.message);
}

export function isAuthFailure(error: Error) {
	return /not signed in|authentication failed|unauthenticated|invalid_grant|\b401\b|token.*(?:expired|invalid)/i.test(
		error.message,
	);
}

export function isMissingConversation(error: Error) {
	return /conversation.*not found|not found.*conversation|session with given id not found/i.test(error.message);
}

export function markToolStarted(error: unknown) {
	if (error && typeof error === "object") toolStartedErrors.add(error);
}

export function hasToolStarted(error: unknown) {
	return Boolean(error && typeof error === "object" && toolStartedErrors.has(error));
}
