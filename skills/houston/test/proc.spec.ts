import { test } from "node:test";
import { run } from "../scripts/proc.ts";
import { expect } from "./expect.ts";

test("run stops a command at its time limit and reports that it never finished", () => {
  const r = run("sleep", ["5"], undefined, 100);
  expect(r.code).toBe(127);
  expect(r.stderr).toContain("ETIMEDOUT");
});
