// Lints the prose Houston posts, with Vale and the rules the prose-lint mod
// runs over the files Claude writes (mods/prose-lint/hooks/register.tsx).

import { join, resolve } from "node:path";
import { type Ran, run } from "./proc.ts";

// The rules the mod ships, for where neither the project nor the user has a
// config. The path holds in a clone and in the newsroom plugin, which both
// carry the whole repository. A copy of this skill alone lacks the rules, so
// there Vale fails and the text goes unchecked.
const BUNDLED = resolve(import.meta.dirname, "../../../mods/prose-lint/vale/.vale.ini");

// One alert as `vale --output JSON` reports it. Line and Span are 1-based.
type ValeAlert = { Check: string; Line: number; Span: [number, number]; Message: string };

// The alerts in a text, in order, each as "line:column rule: message"; empty
// when it has none. Vale reads the text as a Markdown file in the current
// folder, so it finds the config it finds for the mod: the project's or the
// user's, and where there is neither, the bundled rules.
//
// Never throws: when Vale is missing or fails, it says on standard error that
// nothing checked the text, and why, and returns no alerts, so a broken linter
// never stops the work.
export function alertsIn(text: string): string[] {
  try {
    let ran = vale(text, []);
    // Vale searches for a config itself, and this failure is its only sign
    // that neither the project nor the user has one.
    if (ran.code > 1 && ran.stderr.includes("no config file found"))
      ran = vale(text, ["--config", BUNDLED]);
    // Vale exits 1 on an error-level alert and 2 when it fails, but anything
    // else named vale may exit 1 with no report.
    if (ran.code > 1 || !ran.stdout) throw new Error(ran.stderr.trim() || `exit ${ran.code}`);
    return Object.values(JSON.parse(ran.stdout) as Record<string, ValeAlert[]>)
      .flat()
      .sort((a, b) => a.Line - b.Line || a.Span[0] - b.Span[0])
      .map((a) => `${a.Line}:${a.Span[0]} ${a.Check}: ${a.Message}`);
  } catch (e) {
    console.error(`houston: Vale failed, so nothing checked the text: ${(e as Error).message}`);
    return [];
  }
}

// Vale lints a text in well under a second. The limit, the mod's own, guards
// against a hang, such as a project's rule whose regex backtracks.
const TIMEOUT_MS = 60_000;

// A config's sections match on the file's path, so the text gets one, though
// no such file exists.
const vale = (text: string, config: string[]): Ran => {
  const path = join(process.cwd(), "houston.md");
  return run("vale", [...config, `--path=${path}`, "--output", "JSON"], text, TIMEOUT_MS);
};
