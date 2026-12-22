// Where the CLI meets its host: the one place it starts processes, and
// whether it runs in a cloud session.

import { spawnSync } from "node:child_process";

export type Ran = { code: number; stdout: string; stderr: string };

// Runs a command to its end, or until timeoutMs passes when given. Code 127
// means it never ran or never finished, with the reason in stderr.
export function run(cmd: string, args: string[], input?: string, timeoutMs?: number): Ran {
  const p = spawnSync(cmd, args, {
    input,
    timeout: timeoutMs,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  // A command that exits before it reads all its input also sets an error, but
  // it ran, and its status and output say how it went.
  if (p.error && p.status === null) return { code: 127, stdout: "", stderr: p.error.message };
  return { code: p.status ?? 1, stdout: p.stdout ?? "", stderr: p.stderr ?? "" };
}

export function git(args: string[]): string | null {
  const r = run("git", args);
  return r.code === 0 ? r.stdout.trim() : null;
}

export const inCloud = (): boolean => process.env.CLAUDE_CODE_REMOTE === "true";
