import { accessSync, constants, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { accountOf, type JwtClaims } from "./auth";

/**
 * When each account last signed out everywhere. Tokens are not stored on the
 * server, so a stolen one can only be refused by its age.
 *
 * Entries are kept for good: one short line per account that ever signed out.
 */
export class Revocations {
  /** Account to the time it signed out, in seconds since epoch. */
  private readonly signedOutAt = new Map<string, number>();

  /** Without a file, sign-outs are forgotten when the process ends. */
  constructor(private readonly file?: string) {
    if (!file) return;
    let text: string;
    try {
      text = readFileSync(file, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    // A damaged file stops the server: ignoring it would quietly bring every
    // revoked token back to life.
    const saved: unknown = JSON.parse(text);
    if (typeof saved !== "object" || saved === null || Array.isArray(saved)) {
      throw new Error(`${file} is not a list of sign-outs`);
    }
    for (const [account, at] of Object.entries(saved)) {
      if (typeof at !== "number") throw new Error(`${file} has no valid time for ${account}`);
      this.signedOutAt.set(account, at);
    }
  }

  /** Refuse every token issued to this account until now. Throws if it cannot be saved. */
  signOut(account: string, atSec: number): void {
    this.signedOutAt.set(account, Math.max(atSec, this.signedOutAt.get(account) ?? 0));
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.tmp`;
    writeFileSync(temporary, JSON.stringify(Object.fromEntries(this.signedOutAt)), {
      mode: 0o600,
      flush: true,
    });
    renameSync(temporary, this.file);
  }

  /** Find out at startup, not when the first user needs it. Throws if saving cannot work. */
  checkWritable(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    accessSync(dirname(this.file), constants.W_OK);
  }

  /** The earliest `iat`, in seconds, that a new token for this account may carry. */
  earliestIssue(claims: JwtClaims): number {
    const at = this.signedOutAt.get(accountOf(claims) ?? "");
    return at === undefined ? 0 : at + 1;
  }

  isRevoked(claims: JwtClaims | undefined): boolean {
    const account = accountOf(claims);
    const at = account === undefined ? undefined : this.signedOutAt.get(account);
    if (at === undefined) return false;
    return typeof claims?.iat !== "number" || claims.iat <= at;
  }
}
