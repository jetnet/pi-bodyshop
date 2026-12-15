/** A user-facing error from parsing or applying a /body command. */
export class BodyshopError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "BodyshopError";
	}
}
