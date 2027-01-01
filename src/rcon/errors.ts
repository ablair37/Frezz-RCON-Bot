/** Base error for all RCON client failures. */
export class RconError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RconError';
  }
}

/** Thrown when the RCON server rejects authentication (bad password). */
export class RconAuthError extends RconError {
  constructor(message = 'RCON authentication failed') {
    super(message);
    this.name = 'RconAuthError';
  }
}

/** Thrown when connecting, authenticating, or waiting for a command reply times out. */
export class RconTimeoutError extends RconError {
  constructor(message: string) {
    super(message);
    this.name = 'RconTimeoutError';
  }
}

/** Thrown when a command is sent while disconnected or rejected because the socket dropped. */
export class RconDisconnectedError extends RconError {
  constructor(message = 'RCON client is not connected') {
    super(message);
    this.name = 'RconDisconnectedError';
  }
}

export class RconPunishmentUnconfirmedError extends RconError {
  constructor() {
    super('The server did not explicitly confirm the punishment; check before retrying');
    this.name = 'RconPunishmentUnconfirmedError';
  }
}

/** Thrown when the remote peer sends a malformed or oversized RCON frame, or a command violates wire constraints. */
export class RconProtocolError extends RconError {
  constructor(message: string) {
    super(message);
    this.name = 'RconProtocolError';
  }
}

/** Thrown when the outbound RCON command queue has reached its configured capacity. */
export class RconQueueFullError extends RconError {
  constructor(maxQueue: number) {
    super(`RCON command queue is full (max ${maxQueue})`);
    this.name = 'RconQueueFullError';
  }
}
