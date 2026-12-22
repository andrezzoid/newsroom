#!/usr/bin/env node
// Stand-in for `vale` in tests: reads the text on standard input and reports
// one warning per line that holds the word below, as `vale --output JSON`
// does. Like Vale, it exits 0 when no alert is an error.

import { readFileSync } from "node:fs";

const alerts = readFileSync(0, "utf8")
  .split("\n")
  .flatMap((line, i) => {
    const at = line.indexOf("really");
    if (at < 0) return [];
    return [
      {
        Check: "Fake.Really",
        Line: i + 1,
        Span: [at + 1, at + 6],
        Message: "Cut 'really'.",
        Severity: "warning",
      },
    ];
  });
console.log(JSON.stringify(alerts.length ? { "stdin.md": alerts } : {}));
