// houston: the deterministic half of Houston. It exposes the facts and
// state of tickets, claims and pull requests, and enforces the two gates a
// skill can't (a claim, a merge), so every session, local or cloud, reads and
// writes them the same way. Skills set the goals; the model makes the calls.

import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";
import * as forge from "./forge.ts";
import { type BlockerCode, byAgent, fingerprint, mergeBlockers, type Status } from "./pr.ts";
import { inCloud } from "./proc.ts";
import { alertsIn } from "./prose.ts";
import {
  CLAIMED_LABEL,
  claimable,
  claimant,
  claimLog,
  closedBy,
  nameBlocker,
  plan,
  HOUSTON_LABELS,
  HUMAN_LABEL,
  INFO_LABEL,
  latestClaim,
  latestReport,
  nextTickets,
  onWayfinderMap,
  phaseOf,
  READY_LABEL,
  report,
  type Report,
  type ReportKind,
  ticketsOfPr,
  undelivered,
  TRIAGE_LABEL,
} from "./tickets.ts";
import {
  enabledTrackers,
  githubRepos,
  normalizeId,
  notATicket,
  repoTracker,
  trackerFor,
} from "./trackers/index.ts";
import { NotFound, type Ticket, type Tracker } from "./trackers/types.ts";

// The folder holding every skill, two levels above this file in skills/houston/scripts/.
const SKILLS_DIR = resolve(import.meta.dirname, "..", "..");
// A claimed ticket or a broken pull request silent this long has lost signal:
// its session has most likely gone.
const LOST_SIGNAL_MS = 3 * 3600_000;
const LOST_SIGNAL = `${LOST_SIGNAL_MS / 3600_000}h`;
// Where /run-skill-generator records how to run the app, for the built-in /run.
const RUN_SKILLS = ".claude/skills";

// A parsed call: `_` holds the command's words, then its positionals, so a
// command reads its first positional at _[2]; `flags` holds each flag given,
// true for a switch.
type Args = { _: string[]; flags: Record<string, string | true> };

const str = (v: string | true | undefined) => (typeof v === "string" ? v : undefined);
const runtime = () => (inCloud() ? "cloud" : "local");

// The session running this command, as a claim names it: a link in the
// cloud, the id `claude --resume` takes on a Mac. `key` tells its own claim
// apart from another session's.
function session(): { name: string; key: string | null } {
  const remote = process.env.CLAUDE_CODE_REMOTE_SESSION_ID;
  if (remote?.startsWith("cse_")) {
    const url = `https://claude.ai/code/session_${remote.slice(4)}`;
    return { name: `[a cloud session](${url})`, key: url };
  }
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  return {
    name: id ? `local session ${id} on ${hostname()}` : `a local session on ${hostname()}`,
    key: id ?? null,
  };
}

class Exit extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

// Wrong arguments: main prints the command's usage line under the message,
// and exits 64.
class Usage extends Error {}

function print(a: Args, data: unknown, human: () => string) {
  console.log(a.flags.json ? JSON.stringify(data, null, 2) : human());
}

// The repository a command is about: --repo, or the clone it runs in.
function repoArg(a: Args): string | null {
  const flag = str(a.flags.repo);
  if (!flag) return forge.currentRepo();
  const repo = forge.parseRepo(flag);
  if (!repo) throw new Usage(`--repo takes owner/name or a GitHub URL, not ${flag}`);
  return repo;
}

// A repository whose instructions name GitHub Issues joins the GitHub tracker.
const trackersIn = (repo: string | null) =>
  enabledTrackers(repo && repoTracker(repo)?.tracker === "github" ? [repo] : []);

function trackersFor(repo: string | null): Tracker[] {
  const trackers = trackersIn(repo);
  if (!trackers.length)
    throw new Exit(
      1,
      "no tracker configured: set LINEAR_API_KEY, or HOUSTON_GITHUB_REPOS for GitHub Issues",
    );
  return trackers;
}

// Asks every tracker at once. A tracker that fails, such as Linear with a dead
// login, is named on stderr and the command goes on with the others; it fails
// only when every tracker fails. A command that asks twice, as stats does,
// names each failed tracker once.
const named = new Set<string>();
async function fromEach<T>(trackers: Tracker[], ask: (t: Tracker) => Promise<T[]>): Promise<T[]> {
  const results = await Promise.all(
    trackers.map((t) =>
      ask(t).then(
        (items) => ({ items, failure: null }),
        (e: Error) => ({ items: [] as T[], failure: { name: t.name, message: e.message } }),
      ),
    ),
  );
  const failed = results.flatMap((r) => (r.failure ? [r.failure] : []));
  if (failed.length === results.length) throw new Error(failed.map((f) => f.message).join("; "));
  for (const f of failed.filter((f) => !named.has(f.name))) {
    named.add(f.name);
    console.error(`houston: skipped ${f.name}, which failed: ${f.message}`);
  }
  return results.flatMap((r) => r.items);
}

const openTickets = (repo: string | null) => fromEach(trackersFor(repo), (t) => t.open());

// The text a command posts, from --body-file or --body. Every command that
// posts text reads it here before it writes anything, so text with alerts
// stops the command with nothing posted, unless --keep-alerts lets it through.
function bodyArg(a: Args): string {
  const file = str(a.flags["body-file"]);
  const text = file ? readFileSync(file, "utf8") : (str(a.flags.body) ?? "");
  const body = text.trim();
  if (!body) throw new Usage();
  // Lints the body as posted, below the blank lines that the trim took off its
  // top, so each alert names its line in the file.
  const above = text.slice(0, text.indexOf(body)).replace(/[^\n]/g, "");
  const alerts = a.flags["keep-alerts"] ? [] : alertsIn(above + body);
  if (alerts.length)
    throw new Exit(
      3,
      [
        "posted nothing: Vale has alerts on the text, each at its line:column",
        ...alerts.map((alert) => `  ${alert}`),
        "Fix them, or run the command again with --keep-alerts to post the text as it is.",
      ].join("\n"),
    );
  return body;
}

// A report whose title line names the kind the command posts, so the
// plan and the inbox can find it again.
function reportArg(a: Args, kind: ReportKind): string {
  const body = bodyArg(a);
  if (report(body)?.kind !== kind)
    throw new Exit(64, `the report must start with its title line, "${kind} · <subject>"`);
  return body;
}

function statusLines(s: Status): string {
  const checks = [`${s.checks.passing} passing`];
  if (s.checks.failing.length) checks.push(`failing: ${s.checks.failing.join(", ")}`);
  if (s.checks.pending.length) checks.push(`pending: ${s.checks.pending.join(", ")}`);
  const reviews = s.reviews.changesRequested.length
    ? `changes requested by ${s.reviews.changesRequested.join(", ")}`
    : s.reviews.approved
      ? "approved"
      : "no approval yet";
  return [
    `#${s.number} ${s.state}${s.draft ? ", a draft" : ""}  ${s.title}`,
    `  ${s.url}  head ${s.headSha.slice(0, 7)}  ${s.headRef} → ${s.baseRef}`,
    `  conflicts ${s.conflicts === null ? "unknown" : s.conflicts ? "yes" : "no"} · GitHub says ${s.mergeableState}`,
    `  checks ${checks.join(", ")}`,
    `  open review threads ${s.unresolvedThreads ?? "unknown"} · ${reviews}`,
  ].join("\n");
}

// The facts, plus what in them would stop `pr merge`.
async function prStatus(a: Args) {
  const status = await forge.pullStatus(forge.resolvePr(a._[2], repoArg(a)));
  const blockers = mergeBlockers(status).map((b) => b.text);
  const { body: _body, ...shown } = status;
  print(
    a,
    { ...shown, blockers },
    () =>
      `${statusLines(status)}\n  ${blockers.length ? `blocks a merge: ${blockers.join("; ")}` : "nothing blocks a merge"}`,
  );
  return 0;
}

// One line per change, nothing while nothing moves: built for the Monitor
// tool, which turns each line into a wake-up. Ends once the PR is merged or
// closed.
async function prWatch(a: Args) {
  const seconds = Number(str(a.flags.interval) ?? 60);
  if (!Number.isFinite(seconds) || seconds <= 0)
    throw new Usage("--interval takes a number of seconds above zero");
  const ref = forge.resolvePr(a._[2], repoArg(a));
  const interval = seconds * 1000;
  let last = "";
  let failures = 0;
  for (;;) {
    try {
      const status = await forge.pullStatus(ref);
      failures = 0;
      const fp = fingerprint(status);
      if (fp !== last) {
        console.log(`${new Date().toISOString().slice(11, 19)} #${status.number} ${fp}`);
        last = fp;
      }
      if (status.state !== "open") return 0;
      await sleep(interval);
    } catch (e) {
      failures++;
      console.log(`error (${failures}): ${(e as Error).message}`);
      if (failures >= 5) return 1;
      await sleep(Math.min(interval * 2 ** failures, 300_000));
    }
  }
}

function commentArg(a: Args): number {
  const id = Number(str(a.flags.comment));
  if (!Number.isInteger(id) || id <= 0) throw new Usage();
  return id;
}

async function prReply(a: Args) {
  const comment = commentArg(a);
  const body = bodyArg(a);
  const ref = forge.resolvePr(a._[2], repoArg(a));
  forge.replyTo(ref, comment, body);
  const resolve = a.flags.resolve === true;
  if (resolve) forge.resolveThread(ref, comment);
  console.log(
    `replied to comment ${comment} on #${ref.number}${resolve ? " and resolved its thread" : ""}`,
  );
  return 0;
}

async function prResolve(a: Args) {
  const comment = commentArg(a);
  const ref = forge.resolvePr(a._[2], repoArg(a));
  forge.resolveThread(ref, comment);
  console.log(`resolved the thread of comment ${comment} on #${ref.number}`);
  return 0;
}

// Reports on the work go on its pull request. A hand-back also turns the pull
// request back into a draft: the inbox lists drafts as the user's.
async function prReport(a: Args) {
  const body = bodyArg(a);
  const r = report(body);
  if (r?.kind === "Revised")
    throw new Exit(64, "a Revised report goes on the ticket: houston mission revise");
  if (!r)
    throw new Exit(64, `the report must start with its title line, such as "Done · <subject>"`);
  const ref = forge.resolvePr(a._[2], repoArg(a));
  forge.comment(ref, body);
  const draft = r.kind === "Handed back";
  if (draft) forge.convertToDraft(ref);
  console.log(
    `posted the report on #${ref.number}${draft ? ", and turned it into a draft: it needs the user" : ""}`,
  );
  return 0;
}

// Opens a pull request from the current branch, in the clone's own
// repository, since the branch goes to origin. With --ticket, the body ends
// with the ticket's closes line, which the merge check reads to find the
// ticket and the tracker reads to close it on merge.
async function prOpen(a: Args) {
  const title = str(a.flags.title);
  if (!title) throw new Usage();
  let body = bodyArg(a);
  const repo = forge.currentRepo();
  if (!repo) throw new Exit(64, "cannot tell which repository: run inside a clone");
  if (a.flags.ticket !== undefined) {
    const ticketFlag = str(a.flags.ticket);
    if (!ticketFlag) throw new Usage();
    const id = normalizeId(ticketFlag, repo);
    const { ticket } = await trackerFor(id).get(id);
    // A closes line names the ticket only within its own repository: a bare
    // #5 would close issue 5 of this one.
    if (ticket.repo && ticket.repo !== repo)
      throw new Exit(
        3,
        `${ticket.id} ships in ${ticket.repo}, not in ${repo}, where the pull request would open`,
      );
    // Only the body counts: a branch named after an issue does not close it.
    if (!closedBy(body, repo).includes(ticket.id)) body = `${body}\n\n${ticket.closes}`;
  }
  const pr = forge.openPr(repo, title, body);
  console.log(`opened #${pr.number} ${pr.url}`);
  return 0;
}

// Merges only a pull request whose facts allow it, at the head it checked,
// then takes Houston's labels off the tickets it names.
async function prMerge(a: Args) {
  const ref = forge.resolvePr(a._[2], repoArg(a));
  const s = await forge.pullStatus(ref);
  const blockers = mergeBlockers(s).map((b) => b.text);
  const named: { id: string; tracker: Tracker }[] = [];
  for (const id of ticketsOfPr(s, ref.repo)) {
    const tracker = trackerFor(id);
    try {
      const none = await notATicket(id);
      if (none) {
        console.log(`${id} names no ticket, so it was not checked: ${none}`);
        continue;
      }
      const { ticket } = await tracker.get(id);
      named.push({ id, tracker });
      if (ticket.labels.includes(HUMAN_LABEL))
        blockers.push(`${id} is handed back (${HUMAN_LABEL})`);
    } catch (e) {
      // A false match, as in "Fixes utf-8 handling", names no ticket. Any other
      // failure leaves a real ticket unchecked, so it blocks the merge.
      if (!(e instanceof NotFound))
        blockers.push(`${id} could not be read: ${(e as Error).message}`);
      else console.log(`${id} names no ticket, so it was not checked: ${e.message}`);
    }
  }
  if (blockers.length) {
    console.log(`refusing to merge #${s.number}:\n${blockers.map((b) => `  - ${b}`).join("\n")}`);
    return 3;
  }
  const method = forge.merge(ref, s.headSha);
  console.log(`merged #${s.number} (${method}) at ${s.headSha.slice(0, 7)}`);
  for (const t of named) {
    await t.tracker.release(t.id);
    console.log(`${t.id}: took off ${READY_LABEL} and ${CLAIMED_LABEL}`);
  }
  return 0;
}

function summary(t: Ticket) {
  return {
    id: t.id,
    tracker: t.tracker,
    title: t.title,
    url: t.url,
    // queued, started, done or canceled, whatever the tracker calls it
    status: t.state,
    state: t.stateName,
    repo: t.repo,
    branchName: t.branchName,
    closes: t.closes,
    labels: t.labels,
    blockers: t.blockers.map(nameBlocker),
  };
}

// Ready tickets, best first. Launching them is the agent's job, with whatever
// its harness offers: a session this command started would miss the app the
// user works in.
async function missionNext(a: Args) {
  const scoped = a.flags.here || a.flags.repo;
  const repo = scoped ? repoArg(a) : null;
  if (scoped && !repo)
    throw new Exit(
      64,
      "cannot tell which repository: pass --repo owner/name or run inside a clone",
    );
  const max = Number(str(a.flags.max) ?? Number.POSITIVE_INFINITY);
  if (!(max > 0)) throw new Usage("--max takes a number of tickets above zero");
  const labelled = (await openTickets(repo)).filter((t) => t.labels.includes(READY_LABEL));
  const { skipped, ...next } = nextTickets(labelled, repo ? { repo } : {});
  const ready = next.ready.slice(0, max);
  print(a, { ready: ready.map(summary), skipped }, () =>
    ready.length
      ? ready.map((t) => `${t.id}  ${t.repo}  ${t.title}`).join("\n")
      : `no ticket is ready${repo ? ` for ${repo}` : ""} (${skipped.length} labelled but waiting)`,
  );
  return 0;
}

function idArg(a: Args): string {
  if (!a._[2]) throw new Usage();
  return normalizeId(a._[2], repoArg(a));
}

async function missionShow(a: Args) {
  const id = idArg(a);
  const { ticket, comments } = await trackerFor(id).get(id);
  const open = ticket.repo ? forge.openPrs(ticket.repo, ticket.branchName, ticket.prs) : [];
  const phase = phaseOf(ticket, open);
  const held = ticket.labels.includes(CLAIMED_LABEL) ? latestClaim(comments) : null;
  const parts = plan(ticket, comments);
  const SOURCE = {
    body: "the ticket's body",
    brief: "triage's agent brief",
    revised: "a revision",
  };
  print(
    a,
    {
      ...summary(ticket),
      phase,
      openPrs: open,
      claimedBy: held ? claimant(held) : null,
      plan: parts,
      body: ticket.body,
      comments,
    },
    () =>
      [
        `${ticket.id} ${ticket.title}`,
        `  ${ticket.url}`,
        `  phase ${phase}${open.length ? ` · ${open.join(", ")}` : ""}${held ? ` · claimed by ${claimant(held)}` : ""}`,
        `  state ${ticket.stateName} · repo ${ticket.repo ?? "?"} · branch ${ticket.branchName}`,
        `  labels ${ticket.labels.join(", ") || "none"} · blockers ${summary(ticket).blockers.join(", ") || "none"}`,
        ...parts.map((p) => `\n--- ${SOURCE[p.kind]}, ${p.at.slice(0, 10)}\n${p.text.trim()}`),
      ].join("\n"),
  );
  return 0;
}

// The claim is the in-progress label plus a comment naming this session.
async function missionStart(a: Args) {
  const id = idArg(a);
  const tracker = trackerFor(id);
  const { ticket, comments } = await tracker.get(id);
  const ok = claimable(ticket);
  if (!ok.ready) throw new Exit(3, `cannot claim ${id}: ${ok.reason}`);
  const me = session();
  let replaces: string | null = null;
  if (ticket.labels.includes(CLAIMED_LABEL)) {
    const held = latestClaim(comments);
    if (held && me.key && held.body.includes(me.key)) {
      print(a, summary(ticket), () => `${id} is already claimed by this session`);
      return 0;
    }
    replaces = held
      ? `${claimant(held)}, claimed ${held.createdAt.slice(0, 16).replace("T", " ")}`
      : `whoever labelled it ${CLAIMED_LABEL}`;
    if (a.flags["take-over"] !== true)
      throw new Exit(
        3,
        `${id} is claimed by ${replaces}. If that session is gone, rerun with --take-over.`,
      );
  }
  await tracker.start(ticket);
  await tracker.comment(id, claimLog(me.name, replaces));
  print(
    a,
    summary(ticket),
    () =>
      `claimed ${id}: branch ${ticket.branchName} in ${ticket.repo ?? "?"}, PR body says "${ticket.closes}"`,
  );
  return 0;
}

// A plan change the user agreed in a session, posted where the plan lives.
async function missionRevise(a: Args) {
  const id = idArg(a);
  await trackerFor(id).comment(id, reportArg(a, "Revised"));
  console.log(`posted the revision on ${id}: mission show now reads it as part of the plan`);
  return 0;
}

// A follow-up found while working a ticket or reviewing a pull request: a new
// ticket beside it, with no labels, so the next triage picks it up.
async function missionFollowup(a: Args) {
  const from = str(a.flags.from);
  const title = str(a.flags.title);
  if (!from || !title) throw new Usage();
  const body = bodyArg(a);
  const id = normalizeId(from, repoArg(a));
  console.log(
    `filed ${await trackerFor(id).create(id, title, `${body}\n\nFollow-up of ${id}.`)}, a follow-up of ${id}, for triage`,
  );
  return 0;
}

async function missionHold(a: Args) {
  const id = idArg(a);
  const body = reportArg(a, "Handed back");
  const tracker = trackerFor(id);
  await tracker.comment(id, body);
  const { labelled } = await tracker.handBack(id);
  console.log(
    `handed ${id} back${labelled ? ` (${HUMAN_LABEL})` : `; no ${HUMAN_LABEL} label exists in the tracker, create it`}`,
  );
  return 0;
}

type Item = {
  id: string;
  title: string;
  url: string;
  repo?: string;
  why: string;
  pr?: string;
  session?: string | undefined;
};
type Sorted = { human: Item[]; agent: Item[] };

const lostSignal = (at: string) => Date.now() - Date.parse(at) > LOST_SIGNAL_MS;
const inboxItem = (t: Ticket, why: string, more: Partial<Item> = {}): Item => ({
  id: t.id,
  title: t.title,
  url: t.url,
  ...(t.repo ? { repo: t.repo } : {}),
  why,
  ...more,
});

// The blockers a pull request's own session would fix, had it not gone, as
// the inbox words them and in the order it lists them.
const AGENT_FIXES: Partial<Record<BlockerCode, (s: Status) => string>> = {
  conflicts: () => "conflicts",
  behind: (s) => `is behind ${s.baseRef}`,
  failing: (s) => `fails ${s.checks.failing.join(", ")}`,
  "changes-requested": () => "has changes requested",
};

// Where a claimed ticket's open pull request goes, if anywhere. The comments
// and the last word depend on the status, so they come after it.
async function sortPr(t: Ticket, url: string, session: string | undefined): Promise<Sorted> {
  const item = (why: string) => [inboxItem(t, why, { pr: url, session })];
  const ref = forge.parsePrUrl(url);
  if (!ref) return { human: [], agent: [] };
  const s = await forge.pullStatus(ref);
  if (s.draft) {
    const last = latestReport(forge.comments(ref));
    return {
      human: item(last ? `a draft pull request: ${last.title}` : "a draft pull request"),
      agent: [],
    };
  }
  const blockers = mergeBlockers(s);
  if (!blockers.length) return { human: item("ready to merge"), agent: [] };
  // Babysit leaves open the threads that wait on someone else, so a thread
  // counts only when someone other than an agent spoke last.
  const codes = new Set(blockers.map((b) => b.code));
  const broken = Object.entries(AGENT_FIXES).flatMap(([code, word]) =>
    codes.has(code as BlockerCode) ? word(s) : [],
  );
  const lost = lostSignal(s.updatedAt);
  if (lost && (s.unresolvedThreads ?? 0) > 0 && !byAgent(forge.lastWord(ref) ?? ""))
    broken.push(`has ${s.unresolvedThreads} open thread(s) waiting on an answer`);
  if (broken.length && lost)
    return {
      human: [],
      agent: item(`its pull request ${broken.join(", ")}, no signal for over ${LOST_SIGNAL}`),
    };
  if (!broken.length && blockers.some((b) => b.code === "protected"))
    return { human: item("its pull request waits on a required review"), agent: [] };
  return { human: [], agent: [] };
}

// Sorts one ticket into the list for the user, the list for agents, or neither.
async function sortTicket(t: Ticket): Promise<Sorted> {
  if (onWayfinderMap(t)) return { human: [], agent: [] };
  const claimed = t.labels.includes(CLAIMED_LABEL);
  if (!t.labels.includes(HUMAN_LABEL) && !claimed) {
    if (t.labels.includes(INFO_LABEL))
      return { human: [inboxItem(t, "waiting on more information")], agent: [] };
    if (t.labels.includes(TRIAGE_LABEL) || !t.labels.some((l) => HOUSTON_LABELS.includes(l)))
      return { human: [inboxItem(t, "new, needs triage")], agent: [] };
    // claimable() keeps it from agents too.
    const gone = t.labels.includes(READY_LABEL) ? undelivered(t) : [];
    if (gone.length)
      return {
        human: [
          inboxItem(
            t,
            `blocked by ${gone.map(nameBlocker).join(", ")}: close this ticket or drop the blocker`,
          ),
        ],
        agent: [],
      };
    return { human: [], agent: [] };
  }
  const comments = await trackerFor(t.id).comments(t.id);
  const held = latestClaim(comments);
  const session = held ? claimant(held) : undefined;
  if (t.labels.includes(HUMAN_LABEL)) {
    const last = latestReport(comments);
    return {
      human: [
        inboxItem(
          t,
          last ? `waiting on your decision: ${last.title}` : "waiting on your decision",
          { session },
        ),
      ],
      agent: [],
    };
  }
  const prs = t.repo ? forge.openPrs(t.repo, t.branchName, t.prs) : [];
  const lost =
    !prs.length && lostSignal(t.updatedAt)
      ? [
          inboxItem(t, `claimed, but no pull request and no signal for over ${LOST_SIGNAL}`, {
            session,
          }),
        ]
      : [];
  const each = await Promise.all(prs.map((url) => sortPr(t, url, session)));
  return {
    human: [...lost, ...each.flatMap((e) => e.human)],
    agent: each.flatMap((e) => e.agent),
  };
}

// What waits on the user, and what an agent can pick up now. A line names the
// session behind it, so the user can open that session and steer it. Tickets
// are read in parallel; the lists keep the order open() returned.
async function inbox(a: Args) {
  const tickets = await openTickets(repoArg(a));
  const sorted = await Promise.all(tickets.map(sortTicket));
  const human = sorted.flatMap((s) => s.human);
  const agent = sorted.flatMap((s) => s.agent);
  // Work already claimed comes first: finish before starting.
  const { ready } = nextTickets(tickets.filter((t) => t.labels.includes(READY_LABEL)));
  agent.push(...ready.map((t) => inboxItem(t, "ready to build")));
  const both = !a.flags.human && !a.flags.agent;
  const data = {
    ...(both || a.flags.human ? { human } : {}),
    ...(both || a.flags.agent ? { agent } : {}),
  };
  print(a, data, () => {
    const lines = (items: Item[]) =>
      items.length
        ? items.map(
            (i) =>
              `- ${i.id} ${i.title}: ${i.why}${i.pr ? ` · ${i.pr}` : ""}${i.session ? ` · ${i.session}` : ""}`,
          )
        : ["- nothing"];
    return [
      ...(data.human ? ["## Needs you", ...lines(human)] : []),
      ...(data.agent ? ["## For agents", ...lines(agent)] : []),
    ].join("\n");
  });
  return 0;
}

function sinceArg(a: Args): string {
  const v = str(a.flags.since) ?? "7d";
  const m = /^(\d+)([dh])$/.exec(v);
  if (m)
    return new Date(Date.now() - Number(m[1]) * (m[2] === "d" ? 864e5 : 3600_000)).toISOString();
  if (!Number.isNaN(Date.parse(v))) return new Date(v).toISOString();
  throw new Usage("--since takes 7d, 48h or a date such as 2026-10-01");
}

// The week's facts for the Upkeep review: what got done, what went wrong, and
// what is still open. Which mistakes repeat, and why a ticket is stuck, is the
// model's call.
async function stats(a: Args) {
  const since = sinceArg(a);
  const repo = repoArg(a);
  const trackers = trackersFor(repo);
  const done = await fromEach(trackers, (t) => t.done(since));
  const open = await openTickets(repo);
  const recent = (at: string) => Date.parse(at) >= Date.parse(since);
  const repos = new Set([
    ...githubRepos(repo ? [repo] : []),
    ...[...done.map((d) => d.ticket), ...open].map((t) => t.repo).filter((r) => r !== null),
  ]);
  const merged = [...repos].flatMap((r) => {
    try {
      return forge.mergedSince(r, since);
    } catch {
      return [];
    }
  });
  const reports: (Report & { where: string; url: string; at: string })[] = [];
  for (const t of [...done.map((d) => d.ticket), ...open.filter((t) => recent(t.updatedAt))]) {
    for (const c of (await trackerFor(t.id).get(t.id)).comments) {
      const r = report(c.body);
      if (r && recent(c.createdAt))
        reports.push({ where: t.id, url: t.url, at: c.createdAt, ...r });
    }
  }
  for (const p of merged) {
    for (const c of forge.comments(p)) {
      const r = report(c.body);
      if (r && recent(c.createdAt))
        reports.push({ where: `${p.repo}#${p.number}`, url: p.url, at: c.createdAt, ...r });
    }
  }
  const hours = (from: string, to: string) =>
    Math.round((Date.parse(to) - Date.parse(from)) / 3600_000);
  const tickets = done.map(({ ticket: t, readyAt }) => ({
    id: t.id,
    title: t.title,
    url: t.url,
    readyAt,
    doneAt: t.completedAt,
    readyToDoneHours: readyAt && t.completedAt ? hours(readyAt, t.completedAt) : null,
  }));
  const data = {
    since,
    done: { tickets, merged },
    wrong: {
      handBacks: reports.filter((r) => r.kind === "Handed back"),
      needsYou: reports.filter((r) => r.needsYou),
      reverts: merged.filter((p) => /^revert\b/i.test(p.title)),
      reviewComments: merged.flatMap((p) =>
        forge.reviewComments(p).map((c) => ({ pr: `${p.repo}#${p.number}`, ...c })),
      ),
    },
    // Only the user's tickets and unassigned ones count, since a colleague accounts for their own.
    open: open
      .filter((t) => !t.assignees.length || t.assignees.some((x) => x.me))
      .map((t) => ({
        id: t.id,
        title: t.title,
        url: t.url,
        labels: t.labels,
        ageDays: Math.floor((Date.now() - Date.parse(t.createdAt)) / 864e5),
      }))
      .sort((x, y) => y.ageDays - x.ageDays),
  };
  print(a, data, () => {
    const lead = tickets
      .map((t) => t.readyToDoneHours)
      .filter((h) => h !== null)
      .sort((x, y) => x - y);
    const w = data.wrong;
    return [
      `## Done since ${since.slice(0, 10)}: ${tickets.length} ticket(s), ${merged.length} pull request(s) merged`,
      ...tickets.map(
        (t) =>
          `- ${t.id} ${t.title}: ${t.readyToDoneHours === null ? "never labelled ready-for-agent" : `ready to done in ${t.readyToDoneHours}h`}`,
      ),
      ...merged.map((p) => `- ${p.repo}#${p.number} ${p.title}`),
      ...(lead.length ? [`Median ready to done: ${lead[Math.floor(lead.length / 2)]}h`] : []),
      `## Went wrong`,
      ...w.handBacks.map((r) => `- hand-back on ${r.where}: ${r.title}`),
      ...w.needsYou.map((r) => `- needed you on ${r.where}: ${r.title}`),
      ...w.reverts.map((p) => `- revert ${p.repo}#${p.number}: ${p.title}`),
      ...w.reviewComments.map(
        (c) => `- review comment on ${c.pr} ${c.path} (${c.author}): ${c.text}`,
      ),
      `## Open (${data.open.length}, oldest first)`,
      ...data.open.map(
        (t) => `- ${t.id} ${t.title}: ${t.ageDays} day(s), ${t.labels.join(", ") || "no labels"}`,
      ),
    ].join("\n");
  });
  return 0;
}

type Check = { name: string; level: "ok" | "warn" | "fail"; detail: string };

// The skill folders next to this one, each of which preflight expects installed.
export function expectedSkills(skillsDir = SKILLS_DIR): string[] {
  return readdirSync(skillsDir, { withFileTypes: true })
    .filter(
      (d) =>
        (d.isDirectory() || d.isSymbolicLink()) && existsSync(join(skillsDir, d.name, "SKILL.md")),
    )
    .map((d) => d.name);
}

// The skills/ folder of each copy of houston's own plugin in a skills folder,
// as when newsroom is installed whole. Claude Code loads an entry there that
// holds .claude-plugin/ as a plugin named by its manifest, not by the entry,
// so the manifest's name tells houston's plugin from another one that ships
// skills of the same names. A plugin's skills sit under skills/ unless its
// manifest points elsewhere, which this doesn't follow. None when the folder
// can't be read or houston ships in no plugin.
function ownPluginSkillDirs(skillsDir: string): string[] {
  const own = pluginName(resolve(SKILLS_DIR, ".."));
  if (!own) return [];
  let entries: string[];
  try {
    entries = readdirSync(skillsDir);
  } catch {
    return []; // absent, a file or unreadable: it holds no plugin
  }
  return entries
    .filter((n) => pluginName(join(skillsDir, n)) === own)
    .map((n) => join(skillsDir, n, "skills"));
}

// The name in a folder's plugin manifest, or undefined when it has no readable one.
function pluginName(dir: string): string | undefined {
  try {
    const manifest = readFileSync(join(dir, ".claude-plugin", "plugin.json"), "utf8");
    return (JSON.parse(manifest) as { name?: string }).name;
  } catch {
    return undefined;
  }
}

async function preflight(a: Args) {
  const checks: Check[] = [];
  const add = (name: string, level: Check["level"], detail: string) =>
    checks.push({ name, level, detail });
  add("runtime", "ok", `${runtime()}, node ${process.version}`);
  const login = forge.viewer();
  add(
    "gh",
    login ? "ok" : "fail",
    login
      ? `gh authenticated as ${login}`
      : "gh cannot reach GitHub: run `gh auth login` locally; in the cloud, connect GitHub to the session",
  );

  const repo = forge.currentRepo();
  const trackers = trackersIn(repo);
  if (!trackers.length)
    add(
      "trackers",
      "fail",
      "none: set LINEAR_API_KEY for Linear, HOUSTON_GITHUB_REPOS=owner/a,owner/b for GitHub Issues",
    );
  const failed: { name: string; message: string }[] = [];
  for (const t of trackers) {
    try {
      const who = await t.viewer();
      add(t.name, "ok", `${t.scope} as ${who}`);
    } catch (e) {
      failed.push({ name: t.name, message: (e as Error).message });
    }
  }
  // Commands go on without a failing tracker while another one works.
  for (const f of failed) add(f.name, failed.length < trackers.length ? "warn" : "fail", f.message);

  // A skill counts as installed when it is linked on its own into the user's
  // skills, as scripts/cloud-setup.sh does, or into the clone's own
  // .claude/skills, where a cloud session on this repo finds it; or when it
  // is in houston's own plugin linked into the user's skills.
  const root = forge.repoRoot();
  const userSkills = join(homedir(), ".claude", "skills");
  const skillDirs = [userSkills, ...(root ? [join(root, ".claude", "skills")] : [])];
  const searched = [...skillDirs, ...ownPluginSkillDirs(userSkills)];
  const expected = expectedSkills();
  const missing = expected.filter((s) => !searched.some((d) => existsSync(join(d, s, "SKILL.md"))));
  add(
    "skills",
    missing.length ? "fail" : "ok",
    missing.length
      ? `missing in ${skillDirs.join(" and ")}, and from houston's plugin in ${userSkills}: ${missing.join(", ")}`
      : `all ${expected.length} installed`,
  );

  if (repo && root) {
    const named = repoTracker(repo);
    add(
      "tracker",
      named ? "ok" : "warn",
      named
        ? `${named.file} names ${named.tracker}`
        : "no Tracker line in an ## Agent skills block of CLAUDE.md or AGENTS.md: run /houston setup",
    );
    const dir = join(root, RUN_SKILLS);
    const runSkill = existsSync(dir)
      ? readdirSync(dir).find((n) => n.startsWith("run-") && existsSync(join(dir, n, "SKILL.md")))
      : undefined;
    add(
      "run-skill",
      runSkill ? "ok" : "warn",
      runSkill
        ? `${RUN_SKILLS}/${runSkill}`
        : "no run skill, so agents cannot see the app run: run /run-skill-generator",
    );
  } else {
    add("repo", "warn", "not inside a GitHub clone: repo checks skipped");
  }

  print(a, checks, () =>
    checks.map((c) => `${c.level.padEnd(4)}  ${c.name.padEnd(12)}  ${c.detail}`).join("\n"),
  );
  return checks.some((c) => c.level === "fail") ? 1 : 0;
}

type Command = { usage: string; about: string; run: (a: Args) => Promise<number> };

// What bodyArg reads, in the usage line of every command that posts text.
const BODY = "(--body TEXT | --body-file F) [--keep-alerts]";

// Every command, its usage line and what it does. The help, the usage a
// wrong call prints, the flags each command takes and the flags that take no
// value all come from here.
const COMMANDS: Record<string, Command> = {
  preflight: {
    usage: "preflight [--json]",
    about: "check gh, trackers, skills, the repo's tracker and run skill",
    run: preflight,
  },
  inbox: {
    usage: "inbox [--repo o/r] [--human | --agent] [--json]",
    about: "what waits on you, and what an agent can pick up now",
    run: inbox,
  },
  stats: {
    usage: "stats [--repo o/r] [--since 7d] [--json]",
    about: "what got done, what went wrong, what is still open",
    run: stats,
  },
  "mission next": {
    usage: "mission next [--repo o/r | --here] [--max N] [--json]",
    about: `tickets labelled ${READY_LABEL} whose blockers are done, best first`,
    run: missionNext,
  },
  "mission show": {
    usage: "mission show <ID> [--repo o/r] [--json]",
    about: "the ticket, its phase, its claim and its plan",
    run: missionShow,
  },
  "mission start": {
    usage: "mission start <ID> [--repo o/r] [--take-over]",
    about: `claim it: label it ${CLAIMED_LABEL} for this session; exit 3 if another session holds it, or it is blocked or not ${READY_LABEL}`,
    run: missionStart,
  },
  "mission followup": {
    usage: `mission followup --from <ID> [--repo o/r] --title T ${BODY}`,
    about: "file a follow-up beside the ticket or pull request, unlabelled, for triage",
    run: missionFollowup,
  },
  "mission revise": {
    usage: `mission revise <ID> [--repo o/r] ${BODY}`,
    about: 'post a "Revised ·" report, which joins the plan',
    run: missionRevise,
  },
  "mission hold": {
    usage: `mission hold <ID> [--repo o/r] ${BODY}`,
    about: `hand it back: post a "Handed back ·" report and relabel it ${HUMAN_LABEL}`,
    run: missionHold,
  },
  "pr status": {
    usage: "pr status [PR] [--repo o/r] [--json]",
    about: "conflicts, checks, reviews and open threads",
    run: prStatus,
  },
  "pr watch": {
    usage: "pr watch [PR] [--repo o/r] [--interval 60]",
    about: "one line per change until merged or closed",
    run: prWatch,
  },
  "pr reply": {
    usage: `pr reply [PR] [--repo o/r] --comment ID ${BODY} [--resolve]`,
    about:
      "reply in a review comment's thread, with the Claude Code footer; --resolve also resolves the thread",
    run: prReply,
  },
  "pr resolve": {
    usage: "pr resolve [PR] [--repo o/r] --comment ID",
    about: "resolve the review thread holding the comment",
    run: prResolve,
  },
  "pr open": {
    usage: `pr open [--ticket <ticket or issue ID>] --title T ${BODY}`,
    about:
      "push the branch and open a pull request to the default branch; --ticket ends the body with the ticket's closes line",
    run: prOpen,
  },
  "pr report": {
    usage: `pr report [PR] [--repo o/r] ${BODY}`,
    about: "post a report on the pull request; a hand-back turns it into a draft",
    run: prReport,
  },
  "pr merge": {
    usage: "pr merge [PR] [--repo o/r]",
    about: "merge if nothing blocks it, else exit 3 with what does",
    run: prMerge,
  },
};

// The flags a command takes, read from its usage line: a flag takes a value
// when its usage line follows it with a space and a value, as in "--max N";
// any other flag is a switch, so `start --take-over ENG-1` keeps ENG-1 as the
// ticket. Node's parser refuses any other flag, a value given to a switch and
// a valued flag given none.
const optionsOf = (c: Command): ParseArgsOptionsConfig =>
  Object.fromEntries(
    [...c.usage.matchAll(/--([a-z-]+)( [^[(|-])?/g)].map((m) => [
      m[1] ?? "",
      { type: m[2] === undefined ? "boolean" : "string" },
    ]),
  );

const ABOUT_AT = 48;
const ABOUT_WIDTH = 62;

function helpEntry(c: Command): string {
  const lines: string[] = [];
  for (const word of c.about.split(" ")) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + word.length < ABOUT_WIDTH)
      lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  const usage = `  houston ${c.usage}`;
  const indent = " ".repeat(ABOUT_AT);
  const [first = "", ...rest] = lines;
  const head = usage.length < ABOUT_AT ? [usage.padEnd(ABOUT_AT) + first] : [usage, indent + first];
  return [...head, ...rest.map((l) => indent + l)].join("\n");
}

const HELP = `houston: the facts and gates that fly a ticket to a merged pull request

A mission is a ticket: ENG-123 (Linear), owner/repo#123 (GitHub Issues), or #123 inside a clone.

${Object.values(COMMANDS).map(helpEntry).join("\n")}

Alerts: Vale lints the text before a command posts it. On any alert the command posts nothing
and exits 3; --keep-alerts posts the text as it is.

Trackers: Linear when LINEAR_API_KEY is set (or \`linear auth login\` locally); GitHub Issues for
the repos in HOUSTON_GITHUB_REPOS, and for a repo whose CLAUDE.md or AGENTS.md says
"Tracker: GitHub Issues" in its "## Agent skills" block.`;

// The call's flags and positionals, after the command's words. A flag the
// command does not take is a usage error, as is a switch given a value or a
// valued flag given none.
function parseCall(args: string[], c: Command): Args {
  try {
    const { values, positionals } = parseArgs({
      args,
      options: optionsOf(c),
      strict: true,
      allowPositionals: true,
    });
    // A switch parses to true, a valued flag to its string: nothing else, as
    // optionsOf declares neither negation nor repeats.
    return { _: positionals, flags: values as Args["flags"] };
  } catch (e) {
    if ((e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS_"))
      throw new Usage((e as Error).message);
    throw e;
  }
}

export async function main(argv: string[]): Promise<number> {
  // The command is the first word or two, ahead of its flags and positionals.
  const [group, sub] = argv;
  // Own keys only, so `houston constructor` is no command.
  const name = [`${group} ${sub}`, group ?? ""].find((n) => Object.hasOwn(COMMANDS, n));
  const command = name ? COMMANDS[name] : undefined;
  const help = argv.includes("--help");
  if (!name || !command || help) {
    console.log(HELP);
    return group && !help ? 64 : 0;
  }
  try {
    const words = name === group ? 1 : 2;
    const a = parseCall(argv.slice(words), command);
    return await command.run({ ...a, _: [...name.split(" "), ...a._] });
  } catch (e) {
    if (e instanceof Usage) {
      console.error(`${e.message ? `${e.message}\n` : ""}usage: houston ${command.usage}`);
      return 64;
    }
    if (e instanceof Exit) {
      console.error(e.message);
      return e.code;
    }
    console.error(`houston: ${(e as Error).message}`);
    return 1;
  }
}

// Compare real paths: Node resolves symlinks for import.meta.url but not for
// argv[1], and stow installs every skill behind a symlink.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  process.exitCode = await main(process.argv.slice(2));
