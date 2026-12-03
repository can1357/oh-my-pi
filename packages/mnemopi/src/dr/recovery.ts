export interface RotateBackupsResult {
	readonly total_backups: number;
	readonly kept: number;
	readonly deleted: number;
	readonly deleted_files: string[];
}

export interface HealthCheckResult {
	readonly database: {
		readonly exists: boolean;
		readonly valid: boolean;
		readonly path: string;
		readonly message: string;
	};
	readonly backups: {
		readonly total: number;
		readonly latest: string | null;
		readonly directory: string;
	};
	readonly status: "healthy" | "unhealthy";
}

export function resetRecoveryForTests(): void {
	// Recovery has no module state; exported for test harness symmetry.
}
