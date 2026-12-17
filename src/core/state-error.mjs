// Shared by the local JSON and SQLite stores and their callers.
export class StateError extends Error {
  constructor(message, kind) { super(message); this.kind = kind; }
}
