export type BridgeErrorCode =
  | "BUSY"
  | "CAPACITY_EXCEEDED"
  | "LOCK_FAILED"
  | "POLICY_DENIED"
  | "SCOPE_VIOLATION"
  | "UNOWNED_PATH"
  | "WORKSPACE_DIRTY";

export class BridgeError extends Error {
  readonly code: BridgeErrorCode;

  constructor(code: BridgeErrorCode, message: string) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
  }
}

/** The `code` of a Node.js system error or a `BridgeError`. */
export function errorCode(error: unknown): string | undefined {
  return error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}
