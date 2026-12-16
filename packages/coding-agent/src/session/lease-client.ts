async function applyControl(control: MoveControl): Promise<void> {
	if (control.phase === "freeze") {
		for (const id of control.ids) {
			if (heldKeys.get(`session:${id}`)?.rawHolders) {
				throw new Error(`Session ${id} has an uncooperative session holder`);
			}
		}
	}
	// Storage loads the move runtime only when a move arrives.
	const { applyMoveControl }: typeof LiveProjectMove = require("./live-project-move");
	await applyMoveControl(control);
}