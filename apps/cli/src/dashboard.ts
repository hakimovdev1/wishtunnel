import chalk from "chalk";
import Table from "cli-table3";
import type { RequestLogEntry, TunnelInfo } from "@wishtunnel/types";
import { CLI_VERSION } from "./client";

const MAX_ROWS = 10;
const RENDER_THROTTLE_MS = 80;

export type DashboardStatus = "online" | "reconnecting" | "offline";

/**
 * The live terminal dashboard shown while a tunnel is up. Falls back to
 * plain line logging when stdout is not a TTY (CI, pipes).
 */
export class Dashboard {
  private entries: RequestLogEntry[] = [];
  private status: DashboardStatus = "online";
  private statusDetail = "";
  private info?: TunnelInfo;
  private forwardingTarget = "";
  private renderTimer?: NodeJS.Timeout;
  private startedAt = 0;
  private totalRequests = 0;
  private totalDurationMs = 0;
  private readonly isTty = process.stdout.isTTY === true;

  start(info: TunnelInfo, forwardingTarget: string): void {
    this.info = info;
    this.forwardingTarget = forwardingTarget;
    this.status = "online";
    if (this.startedAt === 0) this.startedAt = Date.now();
    this.render(true);
  }

  setStatus(status: DashboardStatus, detail = ""): void {
    this.status = status;
    this.statusDetail = detail;
    this.render(true);
  }

  addRequest(entry: RequestLogEntry): void {
    this.totalRequests += 1;
    this.totalDurationMs += entry.durationMs;
    this.entries.unshift(entry);
    if (this.entries.length > MAX_ROWS) this.entries.length = MAX_ROWS;
    if (this.isTty) {
      this.render();
    } else {
      console.log(
        `${entry.method} ${entry.path} -> ${entry.status} (${entry.durationMs}ms)`,
      );
    }
  }

  stop(): void {
    if (this.renderTimer) clearTimeout(this.renderTimer);
  }

  private render(immediate = false): void {
    if (!this.isTty) {
      if (immediate) this.renderPlain();
      return;
    }
    if (this.renderTimer) return;
    this.renderTimer = setTimeout(
      () => {
        this.renderTimer = undefined;
        this.paint();
      },
      immediate ? 0 : RENDER_THROTTLE_MS,
    );
  }

  private renderPlain(): void {
    if (this.status === "online" && this.info) {
      console.log(`wishtunnel online: ${this.info.url} -> ${this.forwardingTarget}`);
    } else {
      console.log(`wishtunnel ${this.status}${this.statusDetail ? `: ${this.statusDetail}` : ""}`);
    }
  }

  private paint(): void {
    const out: string[] = [];

    out.push(chalk.bold.magenta("  wishtunnel") + chalk.dim("  — secure tunnels to localhost"));
    out.push("");

    const statusText =
      this.status === "online"
        ? chalk.green("● Online")
        : this.status === "reconnecting"
          ? chalk.yellow(`● Reconnecting${this.statusDetail ? ` (${this.statusDetail})` : ""}`)
          : chalk.red("● Offline");

    out.push(`  ${chalk.dim("Status:")}      ${statusText}`);
    out.push(`  ${chalk.dim("Version:")}     v${CLI_VERSION}`);
    if (this.info) {
      out.push(
        `  ${chalk.dim("Forwarding:")}  ${chalk.cyan(this.info.url)} ${chalk.dim("->")} ${this.forwardingTarget}`,
      );
      out.push(`  ${chalk.dim("Tunnel ID:")}   ${chalk.dim(this.info.tunnelId)}`);
    }
    out.push(`  ${chalk.dim("Uptime:")}      ${formatUptime(Date.now() - this.startedAt)}`);
    out.push(
      `  ${chalk.dim("Requests:")}    ${this.totalRequests}${
        this.totalRequests > 0
          ? chalk.dim(` (avg ${Math.round(this.totalDurationMs / this.totalRequests)} ms)`)
          : ""
      }`,
    );
    out.push("");
    out.push(chalk.bold(`  Connections ${chalk.dim(`(last ${MAX_ROWS})`)}`));

    const table = new Table({
      head: ["Method", "Path", "Status", "Latency"].map((h) => chalk.dim(h)),
      style: { head: [], border: [] },
      colWidths: [9, 42, 8, 10],
      truncate: "…",
    });

    if (this.entries.length === 0) {
      table.push([chalk.dim("—"), chalk.dim("waiting for requests..."), "", ""]);
    }
    for (const entry of this.entries) {
      table.push([
        colorMethod(entry.method),
        entry.path,
        colorStatus(entry.status),
        `${entry.durationMs} ms`,
      ]);
    }
    out.push(table.toString());
    out.push("");
    out.push(chalk.dim("  Press Ctrl+C to stop the tunnel."));

    // Clear screen + scrollback, repaint from the top-left.
    process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
    process.stdout.write(`${out.join("\n")}\n`);
  }
}

/** `3661000` -> `1h 1m 1s`; hours are omitted until the first full hour. */
export function formatUptime(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  return hours > 0 ? `${hours}h ${minutes}m ${seconds}s` : `${minutes}m ${seconds}s`;
}

function colorMethod(method: string): string {
  switch (method.toUpperCase()) {
    case "GET":
      return chalk.green(method);
    case "POST":
      return chalk.blue(method);
    case "PUT":
    case "PATCH":
      return chalk.yellow(method);
    case "DELETE":
      return chalk.red(method);
    default:
      return chalk.white(method);
  }
}

function colorStatus(status: number): string {
  if (status < 300) return chalk.green(String(status));
  if (status < 400) return chalk.cyan(String(status));
  if (status < 500) return chalk.yellow(String(status));
  return chalk.red(String(status));
}
