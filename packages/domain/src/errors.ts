/**
 * Base of the domain's typed errors. `code` is stable and is what the API maps to a Problem
 * Details type (tech spec §3); messages are for people.
 */
export class DomainError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = new.target.name;
    this.code = code;
  }
}
