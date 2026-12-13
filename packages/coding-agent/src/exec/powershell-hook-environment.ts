import { AsyncLocalStorage } from "node:async_hooks";

interface SessionStartEnvironmentFileScope {
	readonly filePath: string;
	active: boolean;
}

const sessionStartEnvironmentFileScope = new AsyncLocalStorage<SessionStartEnvironmentFileScope>();

export async function withSessionStartEnvironmentFile<T>(filePath: string, callback: () => Promise<T>): Promise<T> {
	const scope: SessionStartEnvironmentFileScope = { filePath, active: true };
	try {
		return await sessionStartEnvironmentFileScope.run(scope, callback);
	} finally {
		scope.active = false;
	}
}

export function sessionStartEnvironmentFileChildEnv<TEnv extends object>(
	env: TEnv | undefined,
): (TEnv & { OMP_ENV_FILE: string }) | undefined {
	const scope = sessionStartEnvironmentFileScope.getStore();
	if (!scope?.active) return undefined;
	return { ...(env ?? process.env), OMP_ENV_FILE: scope.filePath } as TEnv & { OMP_ENV_FILE: string };
}
