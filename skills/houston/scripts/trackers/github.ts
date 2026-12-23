// GitHub Issues adapter, through `gh api` REST on repository-scoped routes so
// it works in cloud sessions, which block GraphQL and cross-repo search.
// An issue's status is its workflow state, as a Linear ticket's is. An issue
// without one reads from its labels and how it closed: an open issue labelled
// in-progress is started, any other open issue is queued.

import { api, comments, type GhPull, paginate, viewer as forgeViewer } from "../forge.ts";
import { CLAIMED_LABEL, HUMAN_LABEL, READY_LABEL, ticketsOfPr } from "../tickets.ts";
import {
  GITHUB_ISSUE,
  GITHUB_ISSUE_URL,
  GITHUB_SHORT_ISSUE,
  githubId,
  issueBranch,
  NotFound,
  type Ticket,
  type TicketComment,
  type TicketRef,
  type TicketState,
  type Tracker,
} from "./types.ts";

export class GithubError extends Error {}

const ISSUE_ID = new RegExp(`^${GITHUB_ISSUE}$`);

export function parseId(id: string): { repo: string; number: number } {
  const [repo, number] = ISSUE_ID.test(id) ? id.split("#") : [];
  if (!repo) throw new GithubError(`not a GitHub issue id (owner/repo#123): ${id}`);
  return { repo: repo.toLowerCase(), number: Number(number) };
}

const BLOCKED_BY_LINE = /^[ \t>*_-]*blocked[ -]by\b[*_]*\s*:?(.*)$/i;
const ISSUE_REF = new RegExp(
  `(?:${GITHUB_ISSUE_URL}|(?<![\\w/])(?:${GITHUB_ISSUE}|${GITHUB_SHORT_ISSUE}))\\b`,
  "g",
);

// A GitHub issue as the REST routes return it, as far as the tracker reads it.
// Optional fields are the ones the tracker already does without.
export type GhIssue = {
  number: number;
  title: string;
  body?: string | null;
  html_url: string;
  repository_url?: string;
  state: "open" | "closed";
  state_reason?: string | null;
  // GitHub's own workflow state. Null on an issue nobody has given one since
  // the repository got statuses, and missing where it has none.
  status?: { name: string; category: string } | null;
  // GitHub's schema allows a label as a bare name too.
  labels?: (string | { name: string })[];
  created_at: string;
  updated_at?: string;
  closed_at?: string | null;
  assignees?: { login: string }[];
  // Present on most hosts: the sub-issues and how many are closed.
  sub_issues_summary?: { total?: number; completed?: number } | null;
  // Present when the issue is a pull request; merged_at is null until it merges.
  pull_request?: { merged_at?: string | null };
};
type GhIssueEvent = { event: string; label?: { name?: string }; created_at: string };

// By category, not by name, as Linear's states read by type. A category missing
// here, which GitHub may add while statuses are in preview, reads as no status.
const STATE: Record<string, TicketState> = {
  backlog: "queued",
  planned: "queued",
  started: "started",
  completed: "done",
  not_planned: "canceled",
  duplicate: "canceled",
};

// Only an issue closed as completed delivered its work: one closed as not
// planned or as a duplicate did not. One closed before GitHub recorded reasons
// has none, and counts as completed.
const closedState = (issue: GhIssue): "done" | "canceled" =>
  (issue.state_reason ?? "completed") === "completed" ? "done" : "canceled";

function stateOf(issue: GhIssue, labels: string[]): Pick<Ticket, "state" | "stateName"> {
  const state = STATE[issue.status?.category ?? ""];
  if (issue.status && state) return { state, stateName: issue.status.name };
  if (issue.state === "closed") return { state: closedState(issue), stateName: "closed" };
  return labels.includes(CLAIMED_LABEL)
    ? { state: "started", stateName: CLAIMED_LABEL }
    : { state: "queued", stateName: "open" };
}

function repoOfUrl(url: string | undefined, fallback: string): string {
  const m = /repos\/([\w.-]+\/[\w.-]+)$/.exec(url ?? "");
  return (m?.[1] ?? fallback).toLowerCase();
}

export function toTicket(
  issue: GhIssue,
  repo: string,
  blockers: TicketRef[] = [],
  me: string | null = null,
): Ticket {
  const labels = (issue.labels ?? []).map((l) =>
    String(typeof l === "string" ? l : l.name).toLowerCase(),
  );
  const closed = issue.state === "closed";
  const subs = issue.sub_issues_summary;
  return {
    id: `${repo}#${issue.number}`,
    tracker: "github",
    title: issue.title,
    body: issue.body ?? "",
    url: issue.html_url,
    ...stateOf(issue, labels),
    labels,
    repo,
    branchName: issueBranch(issue.number, slug(issue.title)),
    priority: 0,
    createdAt: issue.created_at,
    updatedAt: issue.updated_at ?? issue.created_at,
    completedAt: closed ? (issue.closed_at ?? null) : null,
    blockers,
    openChildren: subs ? Math.max(0, (subs.total ?? 0) - (subs.completed ?? 0)) : 0,
    prs: [],
    closes: `Closes #${issue.number}`,
    assignees: (issue.assignees ?? []).map((a) => ({ name: a.login, me: a.login === me })),
  };
}

// An issue as a blocker, done only when it delivered (see closedState). A pull
// request, which a Blocked by line can name as #12 or o/r#12, records no
// reason: it delivered only if it merged.
function toRef(id: string, issue: GhIssue): TicketRef {
  if (issue.state === "open") return { id, title: issue.title, state: "open", stateName: "open" };
  if (issue.pull_request) {
    const merged = Boolean(issue.pull_request.merged_at);
    return {
      id,
      title: issue.title,
      state: merged ? "done" : "canceled",
      stateName: merged ? "merged" : "closed unmerged",
    };
  }
  const reason = issue.state_reason ?? "completed";
  return {
    id,
    title: issue.title,
    state: closedState(issue),
    stateName: `closed as ${reason.replaceAll("_", " ")}`,
  };
}

// Native issue dependencies first; the body covers repositories that do not
// use them, as a "Blocked by: #12, o/r#13" line or a "## Blocked by" section
// (the to-tickets template), with issue URLs too. Returns full ids.
export function blockedByRefs(body: string, repo: string): string[] {
  const out = new Set<string>();
  let section = false;
  for (const line of body.split("\n")) {
    const heading = /^#{1,6}\s+(.*)$/.exec(line.trim());
    if (heading) {
      section = /^blocked[ -]by\b/i.test(heading[1] ?? "");
      continue;
    }
    const text = section ? line : BLOCKED_BY_LINE.exec(line)?.[1];
    for (const [ref] of text?.matchAll(ISSUE_REF) ?? []) out.add(githubId(ref, repo));
  }
  return [...out];
}

// The pull requests, of those given, that close the issue: a closing line in
// the body, or an issue-<n>- branch.
function closing(prs: GhPull[], id: string): string[] {
  const { repo } = parseId(id);
  return prs
    .filter((p) => ticketsOfPr({ body: p.body, headRef: p.head?.ref ?? "" }, repo).includes(id))
    .map((p) => p.html_url);
}

// The branch name a GitHub issue suggests: issue-<n>-<slug>.
export function slug(title: string, max = 40): string {
  return title
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+/, "")
    .slice(0, max)
    .replace(/-+$/, "");
}

export class GithubTracker implements Tracker {
  readonly name = "github" as const;
  readonly repos: string[];
  readonly scope: string;

  constructor(repos: string[]) {
    this.repos = [...new Set(repos.map((r) => r.toLowerCase()))];
    this.scope = `issues in ${this.repos.join(", ")}`;
  }

  private blockers(repo: string, issue: GhIssue): TicketRef[] {
    const refs = new Map<string, TicketRef>();
    try {
      for (const b of api<GhIssue[] | null>(
        `repos/${repo}/issues/${issue.number}/dependencies/blocked_by`,
      ) ?? []) {
        const r = repoOfUrl(b.repository_url, repo);
        refs.set(`${r}#${b.number}`, toRef(`${r}#${b.number}`, b));
      }
    } catch {
      // repositories without issue dependencies fall back to the body
    }
    for (const id of blockedByRefs(issue.body ?? "", repo)) {
      if (refs.has(id)) continue;
      try {
        const ref = parseId(id);
        const b = api<GhIssue>(`repos/${ref.repo}/issues/${ref.number}`);
        refs.set(id, toRef(id, b));
      } catch {
        refs.set(id, { id, title: "(unreadable)", state: "open", stateName: "unreadable" });
      }
    }
    return [...refs.values()];
  }

  // The issue payload carries a sub-issue summary on most hosts; ask the
  // sub-issues route when it does not, since a parent must never read as a slice.
  private full(repo: string, issue: GhIssue): Ticket {
    const t = toTicket(issue, repo, this.blockers(repo, issue), forgeViewer());
    if (!issue.sub_issues_summary) {
      try {
        t.openChildren = (
          api<GhIssue[] | null>(`repos/${repo}/issues/${issue.number}/sub_issues`) ?? []
        ).filter((s) => s.state === "open").length;
      } catch {
        // no sub-issues on this host
      }
    }
    return t;
  }

  private issues(repo: string, query: string): GhIssue[] {
    return paginate<GhIssue>(`repos/${repo}/issues?${query}`).filter((i) => !i.pull_request);
  }

  async open(): Promise<Ticket[]> {
    const me = forgeViewer();
    const out: Ticket[] = [];
    for (const repo of this.repos) {
      const prs = paginate<GhPull>(`repos/${repo}/pulls?state=open`);
      for (const i of this.issues(repo, "state=open")) {
        let t = toTicket(i, repo, [], me);
        if (t.labels.includes(READY_LABEL) && !t.labels.includes(CLAIMED_LABEL))
          t = this.full(repo, i);
        t.prs = closing(prs, t.id);
        out.push(t);
      }
    }
    return out;
  }

  // An issue or a pull request, as the issues route serves both.
  private issue(repo: string, number: number): GhIssue {
    try {
      return api<GhIssue>(`repos/${repo}/issues/${number}`);
    } catch (e) {
      throw /HTTP 404\b/.test((e as Error).message)
        ? new NotFound(`no GitHub issue or pull request ${repo}#${number}`)
        : e;
    }
  }

  async get(id: string): Promise<{ ticket: Ticket; comments: TicketComment[] }> {
    const { repo, number } = parseId(id);
    const issue = this.issue(repo, number);
    if (issue.pull_request) throw new NotFound(`${id} is a pull request, not an issue`);
    const ticket = this.full(repo, issue);
    ticket.prs = closing(paginate<GhPull>(`repos/${repo}/pulls?state=open`), ticket.id);
    return { ticket, comments: comments({ repo, number }) };
  }

  async comments(id: string): Promise<TicketComment[]> {
    return comments(parseId(id));
  }

  async start(t: Ticket): Promise<void> {
    const { repo, number } = parseId(t.id);
    if (t.assignees.length === 0)
      api(`repos/${repo}/issues/${number}/assignees`, {
        method: "POST",
        body: { assignees: [await this.viewer()] },
      });
    if (!t.labels.includes(CLAIMED_LABEL))
      api(`repos/${repo}/issues/${number}/labels`, {
        method: "POST",
        body: { labels: [CLAIMED_LABEL] },
      });
    this.moveTo(t.id, "In progress");
  }

  // Moves an issue to a status, unless its status already means the same: one In
  // review stays there when a session takes it over. The issue is read afresh,
  // because assigning someone can change its status, and a claimed one without
  // any status reads as started from its label. A closed issue stays as it is,
  // since GitHub reopens it when it gets an open status. A failure is only named
  // on stderr: the labels hold the claim and the hand-back, so a status that
  // GitHub refuses must stop neither. Where a repository has no statuses, GitHub
  // ignores the change.
  private moveTo(id: string, status: "In progress" | "Todo"): void {
    const { repo, number } = parseId(id);
    const category = status === "Todo" ? "planned" : "started";
    try {
      const now = this.issue(repo, number);
      if (now.state === "closed" || now.status?.category === category) return;
      api(`repos/${repo}/issues/${number}`, { method: "PATCH", body: { status } });
    } catch (e) {
      console.error(`houston: ${id} did not move to ${status}: ${(e as Error).message}`);
    }
  }

  async comment(id: string, body: string): Promise<void> {
    const { repo, number } = parseId(id);
    api(`repos/${repo}/issues/${number}/comments`, { method: "POST", body: { body } });
  }

  // Reads `from` on the issues route, which serves pull requests too, so
  // either one is a source; get() is the read that refuses a pull request.
  async create(from: string, title: string, body: string): Promise<string> {
    const { repo, number } = parseId(from);
    this.issue(repo, number);
    return `${repo}#${api<GhIssue>(`repos/${repo}/issues`, { method: "POST", body: { title, body } }).number}`;
  }

  async handBack(id: string): Promise<{ labelled: boolean }> {
    await this.release(id);
    const { repo, number } = parseId(id);
    api(`repos/${repo}/issues/${number}/labels`, {
      method: "POST",
      body: { labels: [HUMAN_LABEL] },
    });
    this.moveTo(id, "Todo");
    return { labelled: true };
  }

  async release(id: string): Promise<void> {
    const { repo, number } = parseId(id);
    for (const label of [READY_LABEL, CLAIMED_LABEL]) {
      try {
        api(`repos/${repo}/issues/${number}/labels/${label}`, { method: "DELETE" });
      } catch {
        // not on the issue
      }
    }
  }

  async done(since: string): Promise<{ ticket: Ticket; readyAt: string | null }[]> {
    const me = forgeViewer();
    const out: { ticket: Ticket; readyAt: string | null }[] = [];
    for (const repo of this.repos) {
      for (const i of this.issues(repo, `state=closed&since=${since}`)) {
        const ticket = toTicket(i, repo, [], me);
        if (ticket.state !== "done" || Date.parse(i.closed_at ?? "") < Date.parse(since)) continue;
        const labelled = paginate<GhIssueEvent>(`repos/${repo}/issues/${i.number}/events`).filter(
          (e) => e.event === "labeled" && e.label?.name?.toLowerCase() === READY_LABEL,
        );
        out.push({
          ticket,
          readyAt: labelled.at(-1)?.created_at ?? null,
        });
      }
    }
    return out;
  }

  async viewer(): Promise<string> {
    const login = forgeViewer();
    if (!login) throw new GithubError("gh cannot tell who is signed in: run `gh auth login`");
    return login;
  }
}
