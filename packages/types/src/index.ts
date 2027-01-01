import type { TunnelProtocol } from "@wishtunnel/protocol";

export type { TunnelProtocol };

/** Identity of an established tunnel as seen by the CLI. */
export interface TunnelInfo {
  tunnelId: string;
  subdomain: string;
  url: string;
  protocol: TunnelProtocol;
}

/** One row in the CLI dashboard's live request log. */
export interface RequestLogEntry {
  id: string;
  method: string;
  path: string;
  status: number;
  durationMs: number;
  timestamp: number;
}

/** Shape of ~/.wishtunnel/config.json. */
export interface CliConfig {
  token?: string;
  /** Gets new access tokens without asking the user. */
  refreshToken?: string;
  /** The server that issued `refreshToken`, the only one it may be sent to. */
  refreshServer?: string;
  serverUrl?: string;
}

/** Lifecycle states of the CLI's connection to the server. */
export type ClientState =
  | "idle"
  | "connecting"
  | "registering"
  | "online"
  | "reconnecting"
  | "closed";
