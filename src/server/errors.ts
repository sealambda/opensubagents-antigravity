// SPDX-License-Identifier: MPL-2.0
import { Data } from "effect";

export class OpenCodeServiceError extends Data.TaggedError("OpenCodeServiceError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export class InvalidDirectoryError extends Data.TaggedError("InvalidDirectoryError")<{
  readonly directory: string;
  readonly message: string;
}> {}

export class InvalidModelError extends Data.TaggedError("InvalidModelError")<{
  readonly model: string;
  readonly message: string;
}> {}

export class SessionAccessError extends Data.TaggedError("SessionAccessError")<{
  readonly sessionID: string;
  readonly message: string;
}> {}

export class SessionNotFoundError extends Data.TaggedError("SessionNotFoundError")<{
  readonly sessionID: string;
  readonly message: string;
}> {}

export class UnknownTurnError extends Data.TaggedError("UnknownTurnError")<{
  readonly sessionID: string;
  readonly messageID: string;
  readonly message: string;
  /** Another prompt holds the ID, rather than none. */
  readonly replaced?: boolean;
}> {}

export class UnknownToolError extends Data.TaggedError("UnknownToolError")<{
  readonly sessionID: string;
  readonly toolID: string;
  readonly message: string;
}> {}

export class PromptMismatchError extends Data.TaggedError("PromptMismatchError")<{
  readonly sessionID: string;
  readonly messageID: string;
  readonly message: string;
}> {}

export class UpstreamProtocolError extends Data.TaggedError("UpstreamProtocolError")<{
  readonly operation: string;
  readonly message: string;
  readonly cause?: unknown;
}> {}

export type PluginDomainError =
  | OpenCodeServiceError
  | InvalidDirectoryError
  | InvalidModelError
  | SessionAccessError
  | SessionNotFoundError
  | UnknownTurnError
  | UnknownToolError
  | PromptMismatchError
  | UpstreamProtocolError;
