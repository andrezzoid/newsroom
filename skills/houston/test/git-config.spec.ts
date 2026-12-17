// The houston tests make throwaway commits in scratch repositories. Git reads
// the developer's global config for those as for any other commit, and where
// that config signs commits, through 1Password say, each throwaway commit
// would ask the signer, and stall or fail the pre-commit gates while it is
// locked. This runs every other houston spec in a child test run twice, at
// once: under a home whose global config signs every commit over ssh, as
// 1Password does, through a signer that records its call and fails, and under
// a home with no global config.

import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { before, describe, test } from "node:test";
import { expect } from "./expect.ts";

// Every spec but this one, or each child run would start this file again.
const specs = readdirSync(import.meta.dirname)
  .filter((name) => name.endsWith(".spec.ts") && name !== basename(import.meta.filename))
  .map((name) => join(import.meta.dirname, name));

// A child test run of every spec under home as HOME, resolving to its TAP
// report. GIT_CONFIG_GLOBAL and XDG_CONFIG_HOME would point git past that home
// at another global config, and NODE_TEST_CONTEXT would make the child report
// to this run instead of its stdout.
function suite(home: string): Promise<string> {
  const {
    NODE_TEST_CONTEXT: _context,
    GIT_CONFIG_GLOBAL: _global,
    XDG_CONFIG_HOME: _xdg,
    ...env
  } = process.env;
  const p = spawn(process.execPath, ["--test", "--test-reporter=tap", ...specs], {
    env: { ...env, HOME: home },
  });
  let out = "";
  p.stdout.on("data", (d) => (out += d));
  return new Promise((ok) => p.on("close", () => ok(out)));
}

describe("the houston tests ignore the developer's git config", () => {
  const signing = mkdtempSync(join(tmpdir(), "houston-signing-home-"));
  const calls = join(signing, "signer-calls");
  let underSigning = "";
  let underNone = "";

  before(async () => {
    const signer = join(signing, "signer");
    writeFileSync(signer, `#!/bin/sh\necho "$@" >> "${calls}"\nexit 1\n`);
    chmodSync(signer, 0o755);
    writeFileSync(
      join(signing, ".gitconfig"),
      `[user]\n\tname = Dev\n\temail = dev@example.com\n` +
        `\tsigningkey = key::ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHoustonTestKey\n` +
        `[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[gpg "ssh"]\n\tprogram = ${signer}\n`,
    );
    const none = mkdtempSync(join(tmpdir(), "houston-bare-home-"));
    [underSigning, underNone] = await Promise.all([suite(signing), suite(none)]);
  });

  test("they pass where the global config signs every commit through a signer that fails", () => {
    expect(underSigning).toMatch(/^# pass [1-9]/m);
    expect(underSigning).toMatch(/^# fail 0$/m);
  });

  test("they never call the signer that config names", () => {
    expect(existsSync(calls)).toBe(false);
  });

  test("they pass where there is no global config", () => {
    expect(underNone).toMatch(/^# pass [1-9]/m);
    expect(underNone).toMatch(/^# fail 0$/m);
  });
});
