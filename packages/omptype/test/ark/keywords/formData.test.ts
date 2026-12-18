import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype/ark";

it("FormData.parse", () => {
	const parseUserForm = type("FormData.parse").pipe(
		type({ email: "string.email", file: "File", tags: "Array.liftFrom<string>" }),
	);
	const file = new File([], "");
	const data = new FormData();
	data.append("email", "david@arktype.io");
	data.append("file", file);
	data.append("tags", "typescript");
	data.append("tags", "arktype");
	expect(parseUserForm(data)).toEqual({ email: "david@arktype.io", file, tags: ["typescript", "arktype"] });

	data.set("email", "david");
	data.set("file", "");
	data.append("tags", file);
	expect(String(parseUserForm(data))).toBe(`email must be an email address (was "david")
file must be a File instance (was a string)
tags[2] must be a string (was Blob)`);
});
