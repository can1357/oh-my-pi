/** Synchronous admission fence for writes that may retain a filesystem path across an await. */
export class ProjectMoveWriter {
	#active = 0;
	#frozen = false;
	#failed = false;
	readonly #use = {
		[Symbol.dispose]: () => {
			this.#active--;
		},
	};

	assertWritable(): void {
		if (this.#failed) throw new Error("Writer's location is indeterminate; refusing filesystem work");
		if (this.#frozen) throw new Error("Writer is frozen for a project move");
	}

	enter(): Disposable {
		this.assertWritable();
		this.#active++;
		return this.#use;
	}

	freeze(): void {
		if (this.#active) throw new Error("Cannot move project: a filesystem operation is in progress");
		this.#frozen = true;
	}

	/** A local relocation failed to restore the authoritative owner metadata. No thaw can repair it. */
	failClosed(): void {
		this.#failed = true;
	}

	thaw(): void {
		this.#frozen = false;
	}
}
