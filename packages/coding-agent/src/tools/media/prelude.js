// The host appends the session's method manifest to this expression.
groups => {
	const media = {};
	for (const name in groups) {
		const group = {};
		for (const method of groups[name]) {
			const op = `${name}.${method}`;
			group[method] = async (...args) => {
				const { text, details, isError } = await globalThis.__omp_prelude__("media", { op, args });
				if (isError) throw new Error(text);
				if (text) globalThis.__omp_log__("log", text);
				return details;
			};
		}
		media[name] = Object.freeze(group);
	}
	globalThis.media = Object.freeze(media);
};
