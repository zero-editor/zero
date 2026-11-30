import type { Agent, LinearIssue, LinearPr } from "./api";

/**
 * The board: every workstream in a project as one row, sorted by what it
 * needs from you.
 *
 * Three things already know a piece of this and none of them knows the others.
 * Linear knows the ticket and its pull request; git knows the branch and the
 * worktree; the terminals know which agent is mid-task and which has stopped
 * to wait. A person running six sessions over a dozen tickets holds the join
 * in their head, and the symptom of that is asking an agent to write the
 * overview. This is the join, done once, as a pure function of the three.
 *
 * Nothing here fetches or renders — the view owns both — which is what lets
 * the part that can be wrong (which pane is on which ticket) be tested against
 * the text of real statuslines.
 */

export type PaneState = "working" | "done" | "seen";

/** one terminal holding an agent, as the board needs it */
export interface BoardPane {
  id: string;
  /** what the session calls itself, or the agent's name when it says nothing */
  name: string;
  agent: Agent | null;
  /** `done` is finished and unread, `seen` is finished and looked at — both
   *  are an agent waiting on you, and the difference is only how loudly */
  state: PaneState;
  /** the bottom rows of its screen: the statusline, where an agent says which
   *  checkout, branch and pull request it is on */
  tail: string;
  /** where its conversation lives, when the daemon could tell */
  cwd: string | null;
}

export type Bucket = "you" | "running" | "review" | "waiting" | "blocked" | "ready";

export const BUCKETS: { id: Bucket; title: string }[] = [
  { id: "you", title: "needs you" },
  { id: "running", title: "running" },
  { id: "review", title: "in review" },
  { id: "waiting", title: "waiting on someone" },
  { id: "blocked", title: "blocked" },
  { id: "ready", title: "ready" },
];

const FINISHED = new Set(["completed", "canceled", "duplicate"]);
const OPEN_PR = (p: LinearPr) => p.status !== "merged" && p.status !== "closed";

export interface BoardRow {
  key: string;
  bucket: Bucket;
  /** null for a session on no ticket, or on one outside the loaded window */
  issue: LinearIssue | null;
  /** the ticket's identifier — known from a statusline even when the issue
   *  itself isn't among the ones Linear sent */
  ident: string | null;
  panes: BoardPane[];
  /** the pull request worth naming: the open one, else the newest */
  pr: LinearPr | null;
  /** the label that says why it is waiting or blocked, in the workspace's own
   *  word for it. Kept on a row with a live session too: an agent working a
   *  blocked ticket is worth a second look. */
  reason: string | null;
  /** who has the ball in the ticket's own thread, when a question of yours
   *  is open in it */
  ball: Ball | null;
  /** some agent on it finished and hasn't been looked at */
  unread: boolean;
  /** what the brief calls its theme, when there is a brief and it says */
  theme: string | null;
}

/* ---------- who has the ball ----------
   The label is the workspace's way of saying a ticket is waiting, and measured
   against a real one it is nearly unused: one of fifty tickets carried it,
   while the questions those tickets were actually stuck on sat in their
   comments. So the thread is read as well. A question of yours with no
   person's reply after it is a ticket waiting on someone; a reply you haven't
   answered is one waiting on you — which is the half nothing else in the app
   would ever tell you. */

export interface ThreadComment {
  mine: boolean;
  /** a person wrote it — an integration's comment answers nothing */
  human: boolean;
  author: string;
  body: string;
  at: string;
  /** the thread a follow-up belongs under: the comment's parent when it is
   *  itself a reply, else the comment */
  thread?: string;
}

export type Ball =
  /** you asked, and nobody has said anything since */
  | { kind: "asked"; of: string[]; at: string; text: string; thread?: string; /** when it was last asked again */ last?: string }
  /** someone replied to your question and you haven't spoken after them */
  | { kind: "answered"; by: string; at: string; text: string };

/** One line of a comment, for a row: the last line that asks something, or
 *  the first that says anything. Mentions come through the API as links, and
 *  a row has no use for the URL half. */
function excerpt(body: string, asking: boolean): string {
  const lines = body
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .split("\n")
    .map((l) => l.replace(/^[\s>#*-]+/, "").trim())
    .filter(Boolean);
  const line = (asking && [...lines].reverse().find((l) => l.includes("?"))) || lines[0] || "";
  return line.length > 220 ? `${line.slice(0, 219)}…` : line;
}

/**
 * Read a thread for an open question of yours.
 *
 * "A question" is a comment of yours with a question mark in it, which is as
 * much as can be said without reading it: your agents comment as you, and
 * most of what they post — a PR link, a summary — asks nobody anything. The
 * last such comment is the one that counts. After it, the last word decides:
 * nobody's, and you are waiting; another person's, and they are waiting on
 * you; your own again, and the exchange is over as far as this can tell.
 */
/** A person, as one spelling. A mention is written however the writer's
 *  hands wrote it — `@tai` in one comment, `@Tai` in the next — and a list
 *  grouped by who owes an answer must not think those are two people. */
export const person = (name: string): string => {
  const n = name.trim();
  return n ? n[0].toUpperCase() + n.slice(1).toLowerCase() : n;
};

export function ballOf(comments: ThreadComment[]): Ball | null {
  const thread = [...comments].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  let q = -1;
  for (let i = thread.length - 1; i >= 0; i--)
    if (thread[i].mine && thread[i].body.includes("?")) {
      q = i;
      break;
    }
  if (q < 0) return null;
  let reply = -1;
  for (let i = thread.length - 1; i > q; i--)
    if (thread[i].human && !thread[i].mine) {
      reply = i;
      break;
    }
  if (reply < 0) {
    const of: string[] = [];
    // a mention, not a package or an organisation: `@maearth/app` and
    // `@hypercerts-org/sdk` are in half the comments an agent writes
    for (const m of thread[q].body.matchAll(
      /(?<![\p{L}\p{N}/.])@([\p{L}][\p{L}\p{N}._-]*)(?![\p{L}\p{N}._/-])/gu,
    )) {
      const name = person(m[1].replace(/[._-]+$/, ""));
      if (name && !of.includes(name) && of.length < 2) of.push(name);
    }
    return {
      kind: "asked",
      of,
      at: thread[q].at,
      text: excerpt(thread[q].body, true),
      thread: thread[q].thread,
    };
  }
  if (thread.slice(reply + 1).some((c) => c.mine)) return null;
  return {
    kind: "answered",
    by: thread[reply].author,
    at: thread[reply].at,
    text: excerpt(thread[reply].body, false),
  };
}

/** Whether a ticket is on the board at all with no session on it: unfinished,
 *  and either yours or begun here. The view asks the same question to decide
 *  whose threads are worth fetching. */
/* ---------- a thread someone actually read ----------
   `ballOf` is punctuation: a question mark of yours and whether a person
   spoke after it. It is wrong whenever an agent comments as you, or a
   question is quoted, or the answer came in a call. A triage session reads
   the thread itself and says what is still unknown, of whom, since when —
   and where it has, its reading replaces the guess, including when the
   reading is "nothing is open here". Only for as long as the ticket has not
   moved since: a thread with a newer comment is a thread nobody has read. */

export interface Reading {
  /** what is still not known, in a sentence — null when nothing is open */
  unknown: string | null;
  /** who it is waiting on; "you" when it is the reader's own move */
  on: string[];
  askedAt: string | null;
  lastAskedAt: string | null;
  answeredBy: string | null;
}

export function readBalls(
  issues: { id: string; identifier: string; updatedAt: string }[],
  guessed: Map<string, Ball>,
  readings: Record<string, Reading>,
  readAt: string | null,
): Map<string, Ball> {
  const out = new Map(guessed);
  const when = readAt ? Date.parse(readAt) : NaN;
  if (!Number.isFinite(when)) return out;
  for (const i of issues) {
    const r = readings[i.identifier.toUpperCase()];
    if (!r || Date.parse(i.updatedAt) > when) continue;
    if (!r.unknown) {
      out.delete(i.id);
      continue;
    }
    const others = [...new Set(r.on.filter((n) => n.toLowerCase() !== "you").map(person))];
    const at = r.askedAt ?? r.lastAskedAt ?? readAt!;
    if (r.on.length > 0 && others.length === 0)
      out.set(i.id, { kind: "answered", by: r.answeredBy ? person(r.answeredBy) : "someone", at: r.lastAskedAt ?? at, text: r.unknown });
    else
      out.set(i.id, {
        kind: "asked",
        of: others,
        at,
        text: r.unknown,
        ...(r.lastAskedAt && r.lastAskedAt !== at ? { last: r.lastAskedAt } : {}),
      });
  }
  return out;
}

export const onBoard = (i: LinearIssue) =>
  !FINISHED.has(i.stateType) && (i.isMine || !!i.local.worktree);

/* ---------- which labels mean what ----------
   Matched by shape rather than by name, because the names are each
   workspace's own: Ma Earth says `needs-context` and `To Discuss in Dev
   Call`, another says `question` or `on hold`. A workspace with none of these
   simply has two empty groups, which are not drawn. */

const BLOCKED = /\bblock/i;
const WAITING =
  /needs[-_ ]?(context|info|answer|input|decision|reply)|\bquestion\b|\bdecide\b|discuss|\bwaiting\b|on[-_ ]hold/i;


const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The tickets and pull requests a stretch of terminal text names.
 *
 * Identifiers are matched against the workspace's own team keys, so `UTF-8`
 * is never a ticket, and case-blind, because a worktree directory is
 * `ma-10803` where the ticket is `MA-10803`. A number cut short by the
 * statusline's own ellipsis — `PR #122…` — names nothing: half a number is a
 * different ticket, not a nearby one.
 */
export function refsIn(text: string, teamKeys: string[]): { idents: string[]; prs: number[] } {
  const idents: string[] = [];
  const prs: number[] = [];
  if (teamKeys.length) {
    const re = new RegExp(
      `(?<![A-Za-z0-9])(${teamKeys.map(escapeRe).join("|")})-(\\d+)(?![\\d…])`,
      "gi",
    );
    for (const m of text.matchAll(re)) {
      const id = `${m[1].toUpperCase()}-${m[2]}`;
      if (!idents.includes(id)) idents.push(id);
    }
  }
  for (const m of text.matchAll(/\bPR\s*#(\d+)(?![\d…])/g)) {
    const n = Number(m[1]);
    if (!prs.includes(n)) prs.push(n);
  }
  return { idents, prs };
}

/**
 * The part of a screen's bottom that is the agent's own chrome rather than
 * its transcript.
 *
 * The difference is the whole join. A statusline says what the session is
 * *on*; the line above the prompt is the agent talking, and what it talks
 * about is every ticket in the project — "three security tickets touched in
 * other sessions (MA-9369, MA-9494, MA-8860)" is a real last line, and read
 * as a statusline it files that session under three tickets it said it was
 * leaving alone.
 *
 * Claude Code draws a rule above and below its prompt, so the footer starts
 * at the upper of the last two rules: the prompt, the statusline, and
 * whatever task list hangs under it. An agent that draws no rules gets its
 * last few rows, which is where every one of them keeps a statusline.
 */
export function footer(tail: string): string {
  const lines = tail.split("\n");
  let start = -1;
  let rules = 0;
  for (let i = lines.length - 1; i >= 0 && rules < 2; i--) {
    if (/─{8,}/.test(lines[i])) {
      rules++;
      start = i;
    }
  }
  return (start >= 0 ? lines.slice(start) : lines.slice(-4)).join("\n");
}

/** how many tickets one session may sit on. An orchestrator's statusline can
 *  name the two it is driving; a pane that names six is a pane showing a list,
 *  and putting it on every one of them would be the board believing a
 *  printout. */
const MAX_PER_PANE = 3;

const URGENCY = (p: number) => (p === 0 ? 99 : p);
const number = (ident: string | null) =>
  ident ? Number(ident.slice(ident.lastIndexOf("-") + 1)) || 0 : 0;

const prOf = (i: LinearIssue): LinearPr | null => i.prs.find(OPEN_PR) ?? i.prs[0] ?? null;

function reasonOf(i: LinearIssue): { kind: "blocked" | "waiting"; label: string } | null {
  const blocked = i.labels.find((l) => BLOCKED.test(l.name));
  if (blocked) return { kind: "blocked", label: blocked.name };
  const waiting = i.labels.find((l) => WAITING.test(l.name));
  return waiting ? { kind: "waiting", label: waiting.name } : null;
}

/**
 * Every row the board draws, in the order it draws them.
 *
 * A session comes first in every sense: a ticket with an agent on it is
 * `running` or `needs you` whatever its labels say, because that is the one
 * state that changes by the second and the one you can act on by looking.
 * After that the order is how hard the thing is stuck — blocked, then waiting
 * on an answer, then in review — and what is left of yours is ready.
 *
 * Tickets with no session are yours or locally begun, and nothing else: the
 * board is one person's desk, and a team's whole cycle on it would be the
 * Issues panel again with fewer filters.
 */
export function buildBoard(
  issues: LinearIssue[],
  panes: BoardPane[],
  root: string,
  /** by issue id — absent for a thread not read yet, which just means the
   *  row sits where its labels and pull request put it until it is */
  balls: Map<string, Ball> = new Map(),
  /** identifier → theme, from the brief. A theme said there wins over the
   *  Linear project: it is the person's own cut of their work, and it can
   *  say "security" about tickets four projects apart. */
  themes: Record<string, string> = {},
): BoardRow[] {
  const teamKeys = [...new Set(issues.map((i) => i.team).filter(Boolean))];
  const byIdent = new Map(issues.map((i) => [i.identifier.toUpperCase(), i]));
  const byPr = new Map<number, LinearIssue>();
  const byWorktree = new Map<string, LinearIssue>();
  for (const i of issues) {
    for (const p of i.prs) if (!byPr.has(p.number)) byPr.set(p.number, i);
    // the project's own checkout is where every unplaced session lives, so the
    // branch it happens to be on says nothing about any one of them
    if (i.local.worktree && i.local.worktree !== root) byWorktree.set(i.local.worktree, i);
  }

  const rows = new Map<string, BoardRow>();
  const blank = (key: string, issue: LinearIssue | null, ident: string | null): BoardRow => ({
    key,
    bucket: "ready",
    issue,
    ident,
    panes: [],
    pr: issue ? prOf(issue) : null,
    reason: issue ? (reasonOf(issue)?.label ?? null) : null,
    ball: issue ? (balls.get(issue.id) ?? null) : null,
    unread: false,
    theme: (ident && themes[ident]) || null,
  });

  for (const pane of panes) {
    const found: string[] = [];
    const add = (id: string) => {
      if (!found.includes(id)) found.push(id);
    };
    // where the conversation lives is the strongest word there is: an agent
    // started in a ticket's worktree is on that ticket
    if (pane.cwd && pane.cwd !== root) {
      const wt = byWorktree.get(pane.cwd);
      if (wt) add(wt.identifier.toUpperCase());
      for (const id of refsIn(pane.cwd.split("/").pop() ?? "", teamKeys).idents) add(id);
    }
    const refs = refsIn(footer(pane.tail), teamKeys);
    for (const id of refs.idents) add(id);
    for (const n of refs.prs) {
      const hit = byPr.get(n);
      if (hit) add(hit.identifier.toUpperCase());
    }

    if (found.length === 0) {
      rows.set(`pane:${pane.id}`, { ...blank(`pane:${pane.id}`, null, null), panes: [pane] });
      continue;
    }
    for (const id of found.slice(0, MAX_PER_PANE)) {
      let row = rows.get(id);
      if (!row) rows.set(id, (row = blank(id, byIdent.get(id) ?? null, id)));
      row.panes.push(pane);
    }
  }

  for (const row of rows.values()) {
    row.bucket = row.panes.some((p) => p.state === "working") ? "running" : "you";
    row.unread = row.panes.some((p) => p.state === "done");
  }

  for (const i of issues) {
    const id = i.identifier.toUpperCase();
    if (rows.has(id)) continue;
    if (!onBoard(i)) continue;
    const row = blank(id, i, id);
    const reason = reasonOf(i);
    if (reason?.kind === "blocked") row.bucket = "blocked";
    // an answer you haven't replied to outranks everything but a block: it is
    // the one row here that is stuck on you and has no terminal to say so
    else if (row.ball?.kind === "answered") row.bucket = "you";
    else if (reason || row.ball) row.bucket = "waiting";
    // a merged pull request on a ticket still open is not a review — whatever
    // is left of the ticket is work, and it falls through to ready
    else if (i.prs.some(OPEN_PR)) row.bucket = "review";
    // what's left is ready only if it is somewhere you would start from —
    // a backlog is a list of things nobody has decided to do yet
    else if (i.stateType === "started" || i.stateType === "unstarted") row.bucket = "ready";
    else continue;
    rows.set(id, row);
  }

  const rank = (b: Bucket) => BUCKETS.findIndex((x) => x.id === b);
  return [...rows.values()].sort(
    (a, b) =>
      rank(a.bucket) - rank(b.bucket) ||
      Number(b.unread) - Number(a.unread) ||
      URGENCY(a.issue?.priority ?? 0) - URGENCY(b.issue?.priority ?? 0) ||
      number(b.ident) - number(a.ident) ||
      a.key.localeCompare(b.key),
  );
}

export type Grouping = "theme" | "status" | "questions";

export interface BoardGroup {
  title: string;
  rows: BoardRow[];
}

/** what a session on no ticket is filed under when the board is cut by theme */
export const LOOSE = "sessions";
const NO_PROJECT = "no project";
export const ANSWERED = "answered — yours to reply";
const NOBODY = "asked, of nobody by name";

/**
 * The same rows cut one of three ways. By theme answers "where is this
 * initiative" — the theme is the ticket's Linear project, which is what a
 * workspace already uses to say what a ticket is part of — and the rows
 * inside one keep their status order, so each still reads top-down as a
 * to-do list. By status answers "what do I do next". By question answers
 * "who owes whom an answer": one group per person asked, and a question put
 * to two people is under both, because either of them can end the wait. Empty groups aren't returned: a heading over nothing is a row of
 * the board spent saying nothing is there.
 */
export function groupBoard(rows: BoardRow[], by: Grouping): BoardGroup[] {
  if (by === "status")
    return BUCKETS.map((b) => ({
      title: b.title,
      rows: rows.filter((r) => r.bucket === b.id),
    })).filter((g) => g.rows.length);

  if (by === "questions") {
    const people = new Map<string, BoardRow[]>();
    const put = (who: string, r: BoardRow) => {
      const list = people.get(who);
      if (list) list.push(r);
      else people.set(who, [r]);
    };
    for (const r of rows) {
      if (!r.ball) continue;
      if (r.ball.kind === "answered") put(ANSWERED, r);
      else if (r.ball.of.length === 0) put(NOBODY, r);
      else for (const who of r.ball.of) put(who, r);
    }
    const place = (t: string) => (t === ANSWERED ? 0 : t === NOBODY ? 2 : 1);
    return [...people]
      .map(([title, list]) => ({
        title,
        // longest wait first: the oldest open question is the one to chase
        rows: list.sort((a, b) => Date.parse(a.ball!.at) - Date.parse(b.ball!.at)),
      }))
      .sort(
        (a, b) =>
          place(a.title) - place(b.title) ||
          b.rows.length - a.rows.length ||
          a.title.localeCompare(b.title),
      );
  }

  const groups = new Map<string, BoardRow[]>();
  for (const r of rows) {
    const title = r.theme ?? (r.issue ? (r.issue.project ?? NO_PROJECT) : r.ident ? NO_PROJECT : LOOSE);
    const list = groups.get(title);
    if (list) list.push(r);
    else groups.set(title, [r]);
  }
  const last = (t: string) => (t === LOOSE ? 2 : t === NO_PROJECT ? 1 : 0);
  return [...groups]
    .map(([title, list]) => ({ title, rows: list }))
    .sort((a, b) => last(a.title) - last(b.title) || a.title.localeCompare(b.title));
}

/**
 * A session's name, from its terminal title or, failing that, its statusline.
 *
 * Agents lead their title with a state glyph — `✳ activity feed`, a spinner
 * frame — which is how the lamp is read and not part of the name. Claude Code
 * also writes a named session's name into the rule above its prompt, which is
 * the fallback: a pane reattached while its agent sat idle has been sent no
 * title at all, and the name is on screen regardless.
 */
export function paneName(title: string, tail: string, agent: Agent | null): string {
  const clean = title.replace(/^[^\p{L}\p{N}]+/u, "").trim();
  // a shell's own title is a path or user@host, which names the shell
  if (clean && !/^[~/]|@/.test(clean)) return clean;
  const rule = tail.match(/─{4,} ([^─\n]{1,40}?) ─+\s*$/m);
  if (rule) return rule[1].trim();
  return agent ?? "session";
}

/** "4d", "3h", "now" — the age of something, in the one unit that matters */
export function age(iso: string, now = Date.now()): string {
  // A bare date has no time of day, and read as midnight UTC it comes out as
  // "11h" for something that happened this afternoon. It is counted in days,
  // on the local calendar, which is the only precision it ever had.
  if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [y, m, d] = iso.split("-").map(Number);
    const t = new Date(now);
    const days = Math.round(
      (new Date(t.getFullYear(), t.getMonth(), t.getDate()).getTime() - new Date(y, m - 1, d).getTime()) / 86_400_000,
    );
    if (days <= 0) return "today";
    return days < 14 ? `${days}d` : `${Math.floor(days / 7)}w`;
  }
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 60_000) return "now";
  const m = Math.floor(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  const d = Math.floor(h / 24);
  return d < 14 ? `${d}d` : `${Math.floor(d / 7)}w`;
}

/* ---------- what to do next ----------
   The board says where everything is; this says which few of them are worth
   your next ten minutes. Worked out rather than asked of a model: every line
   here is a fact already on the board with a threshold on it — an answer
   nobody replied to, a question a week old, a pull request that won't merge —
   so it is instant, it costs nothing, and it is never wrong in a way the row
   beside it isn't. */

export interface Suggestion {
  key: string;
  kind: "reply" | "look" | "conflict" | "ask" | "close";
  text: string;
  /** the row it is about, to select */
  row: string;
}

const DAY = 86_400_000;
/** how long a question waits before asking again is a suggestion rather
 *  than impatience */
const ASK_AGAIN_MS = 3 * DAY;

export function suggest(rows: BoardRow[], now = Date.now()): Suggestion[] {
  const out: (Suggestion & { rank: number })[] = [];
  const add = (row: BoardRow, kind: Suggestion["kind"], rank: number, text: string) =>
    out.push({ key: `${kind}:${row.key}`, kind, text, row: row.key, rank });
  for (const r of rows) {
    const id = r.ident ?? r.panes[0]?.name ?? "";
    if (r.ball?.kind === "answered")
      add(r, "reply", 0, `${r.ball.by} answered on ${id} ${age(r.ball.at, now)} ago — reply or act on it`);
    if (r.unread)
      add(r, "look", 1, `${r.panes.find((p) => p.state === "done")?.name ?? id} finished${r.ident ? ` on ${id}` : ""} — have a look`);
    if (r.pr?.hasConflicts) add(r, "conflict", 2, `${id}: #${r.pr.number} has conflicts`);
    if (r.ball?.kind === "asked") {
      const waited = now - Date.parse(r.ball.at);
      if (waited >= ASK_AGAIN_MS)
        add(
          r,
          "ask",
          // the longest wait first, among the questions
          3 - Math.min(waited / (365 * DAY), 0.99),
          r.ball.of.length
            ? `Ask ${r.ball.of.join(" and ")} again about ${id} — ${age(r.ball.at, now)} without a reply`
            : `${id}: asked ${age(r.ball.at, now)} ago of nobody by name — say who should answer`,
        );
    }
    if (r.bucket === "ready" && r.pr?.status === "merged")
      add(r, "close", 4, `${id}: #${r.pr.number} is merged and the ticket is still open — close it, or say what is left`);
  }
  return out.sort((a, b) => a.rank - b.rank).map(({ rank: _rank, ...s }) => s);
}

/** A follow-up to an open question, ready to send or to rewrite. Short on
 *  purpose: the question is quoted, so the nudge only has to be a nudge. */
export function nudgeDraft(ball: Extract<Ball, { kind: "asked" }>): string {
  const who = ball.of.map((n) => `@${n}`).join(" ");
  return `${who ? `${who} ` : ""}following up on this — it is the one thing holding this up:\n\n> ${ball.text}`;
}

/* ---------- advice on one ticket ----------
   What the model said about a thread (src-tauri/src/board.rs), read the way
   every file an agent wrote is read here: it is somebody else's JSON, so what
   isn't recognised is dropped, and an answer with no usable option is no
   answer. Models wrap JSON in a code fence however plainly they are asked not
   to, so the object is found rather than assumed to be the whole reply. */

export interface AdviceOption {
  label: string;
  why: string;
  /** the comment to post, or "" for a move that needs none */
  reply: string;
}

export interface Advice {
  context: string;
  options: AdviceOption[];
  suggested: number;
}

export function parseAdvice(text: string): Advice | null {
  const from = text.indexOf("{");
  const to = text.lastIndexOf("}");
  if (from < 0 || to <= from) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(from, to + 1));
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const options: AdviceOption[] = [];
  if (Array.isArray(o.options))
    for (const x of o.options as Record<string, unknown>[]) {
      const label = str(x?.label);
      if (label) options.push({ label, why: str(x.why), reply: str(x.reply) });
    }
  const context = str(o.context);
  if (!context && options.length === 0) return null;
  const n = typeof o.suggested === "number" ? Math.trunc(o.suggested) : 0;
  return { context, options, suggested: n >= 0 && n < options.length ? n : 0 };
}
