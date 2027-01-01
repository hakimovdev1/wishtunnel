import { spawn } from "node:child_process";
import { platform } from "node:os";

function pipeTo(command: string, args: string[], text: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] });
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
    child.stdin.on("error", () => {});
    child.stdin.end(text);
  });
}

/** Put text on the clipboard with whatever this system offers. Never throws. */
export async function copyToClipboard(text: string): Promise<void> {
  const candidates: [string, string[]][] =
    platform() === "darwin"
      ? [["pbcopy", []]]
      : platform() === "win32"
        ? [["clip", []]]
        : [
            ...(process.env.WAYLAND_DISPLAY ? [["wl-copy", []] as [string, string[]]] : []),
            ...(process.env.DISPLAY
              ? [["xclip", ["-selection", "clipboard"]] as [string, string[]]]
              : []),
          ];
  for (const [command, args] of candidates) {
    if (await pipeTo(command, args, text)) return;
  }
  // Ask the terminal itself (OSC 52), which also works over SSH.
  process.stdout.write(`\x1b]52;c;${Buffer.from(text).toString("base64")}\x07`);
}
