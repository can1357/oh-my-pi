/** An admission that refuses its `refusing`th call with `refusal` and admits every other, counting its calls. */
export function refusingAdmission(refusal: unknown, refusing = 1) {
	let calls = 0;
	return {
		beforeDispatch: () => {
			if (++calls === refusing) throw refusal;
		},
		calls: () => calls,
	};
}

/** Fresh Error/string/undefined rows, with the same message available for displayed-error assertions. */
export function refusalRows(
	error: Error = new RangeError("publication withdrawn"),
	labels: readonly [string, string, string] = ["an Error", "a string", "undefined"],
): [string, unknown, string][] {
	return [
		[labels[0], error, error.message],
		[labels[1], error.message, error.message],
		[labels[2], undefined, "undefined"],
	];
}

/** Records whether a request rejected and its original error, including `undefined`. */
export function settled(promise: Promise<unknown>): Promise<{ rejected: boolean; error: unknown }> {
	return promise.then(
		() => ({ rejected: false, error: undefined }),
		(error: unknown) => ({ rejected: true, error }),
	);
}
