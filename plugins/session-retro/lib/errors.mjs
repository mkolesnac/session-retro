/**
 * An error the dispatcher prints as one line (`session-retro: <message>`) and
 * exits with `exitCode`, without a stack: a missing settings file, an invalid key, a
 * command used wrongly. Anything else is a bug and keeps its stack.
 */
export class RetroError extends Error {
  constructor(message, { exitCode = 1, details = [] } = {}) {
    super(message);
    this.name = 'RetroError';
    this.exitCode = exitCode;
    /** Further lines printed under the message (e.g. one per invalid key). */
    this.details = details;
  }
}

/** A command used wrongly: exit 2. */
export class UsageError extends RetroError {
  constructor(message) {
    super(message, { exitCode: 2 });
    this.name = 'UsageError';
  }
}
