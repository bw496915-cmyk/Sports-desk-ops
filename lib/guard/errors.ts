/** Typed failures for the declarative guard configuration boundary. */

export class GuardConfigError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GuardConfigError";
  }
}

export class GuardPlistError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GuardPlistError";
  }
}
