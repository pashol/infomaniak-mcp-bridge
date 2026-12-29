/** A failure whose message is safe and useful to show to the caller (never contains file content). */
export class FileError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "FileError";
    }
}
