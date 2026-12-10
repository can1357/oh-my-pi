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
