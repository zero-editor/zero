import { useEffect, useMemo, useState, type MouseEvent } from "react";
import { api, type LinearIssue } from "../lib/api";
import { useAgentRows } from "../lib/agentStatus";
import {
  age,
  ballOf,
  buildBoard,
  groupBoard,
  onBoard,
  parseAdvice,
  person,
  readBalls,
  suggest,
  type Advice,
  paneName,
  type Ball,
  type BoardPane,
  type BoardRow,
  type Grouping,
} from "../lib/board";
import {
  bootCommand,
  composeIssuePrompt,
  inlineCommand,
  issueKind,
  issuePromptOf,
} from "../lib/issuePrompt";
import {
  HELPER_FIRST,
  STATE_NAME,
  CHECK_FILE,
  TRIAGE_FILE,
  TRIAGE_GROUPS,
  helperRole,
  parseTriage,
  triagePrompt,
  useAgentFile,
  useBrief,
  useCheck,
  type BriefQuestion,
  type Finding,
  type TriageAction,
} from "../lib/brief";
import type { IssueLinks } from "../lib/noteLive";
import { openHelper, revealPane, usePanes } from "../lib/paneInfo";
import { projectFolders, projectSession } from "../lib/session";
import { cachedIssues } from "./IssuesPanel";

/**
 * The board: this project's workstreams, one row each, grouped by what each
 * needs from you. `lib/board` is the join and the reasoning; this file is the
 * two things it left out — where the issues come from, and what a row looks
 * like.
 *
 * Read-only on purpose. Every row leads somewhere that already has the verbs:
 * its terminal, its issue tab, its pull request. The one thing started from
 * here is a session on a ticket that has none, and that is the Issues panel's
 * own start button, moved to where the ticket was found.
 */

/** The board's mark, on its tab and on the rail: three rows of unequal
 *  length, a list that is visibly about how far along each line is. Drawn on
 *  the rail's 16px grid and exported so the two are one drawing. */
export const BOARD_GLYPH = (size: number) => (
  <svg viewBox="0 0 16 16" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round">
    <circle cx="3.6" cy="4.2" r="1" />
    <circle cx="3.6" cy="8" r="1" />
    <circle cx="3.6" cy="11.8" r="1" />
    <path d="M6.8 4.2h6" />
    <path d="M6.8 8h3.8" />
    <path d="M6.8 11.8h5" />
  </svg>
);

const REFRESH_MS = 60_000;

/** The board's own copy of the list. The Issues panel keeps one too, and this
 *  starts from it when it can — but the panel only fetches while its tab is
 *  showing, and a board that was only as fresh as a sidebar you weren't
 *  looking at would be wrong in the one direction that matters. */
const held = new Map<string, LinearIssue[]>();

type Linear = "unknown" | "off" | "on";

function useBoardIssues(root: string, on: boolean) {
  const [issues, setIssues] = useState<LinearIssue[]>(
    () => held.get(root) ?? cachedIssues(root) ?? [],
  );
  const [linear, setLinear] = useState<Linear>("unknown");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!on) return;
    let live = true;
    let busy = false;
    const load = async () => {
      if (busy) return;
      busy = true;
      try {
        if (!(await api.linearConnected(root))) {
          if (live) setLinear("off");
          return;
        }
        const list = await api.linearIssues(root);
        if (!live) return;
        held.set(root, list);
        setLinear("on");
        setError(null);
        setIssues((prev) => (JSON.stringify(prev) === JSON.stringify(list) ? prev : list));
      } catch (e) {
        if (live) setError(String(e));
      } finally {
        busy = false;
      }
    };
    void load();
    const t = window.setInterval(() => {
      if (document.hasFocus()) void load();
    }, REFRESH_MS);
    window.addEventListener("focus", load);
    return () => {
      live = false;
      window.clearInterval(t);
      window.removeEventListener("focus", load);
    };
  }, [root, on]);

  return { issues, linear, error };
}

/* ---------- the threads ----------
   Who has the ball is read from each ticket's comments (`ballOf`), and the
   list query doesn't carry them — so every ticket on the board asks for its
   own, once per change to it: a comment moves `updatedAt`, which is the cache
   key. That is a couple of dozen requests the first time a board opens and
   almost none after, against a limit of thousands an hour, and a few at a
   time so opening the board is never a burst. */

const balls = new Map<string, Ball | null>();
const asking = new Set<string>();
const AT_ONCE = 4;

function useBalls(root: string, issues: LinearIssue[], on: boolean): Map<string, Ball> {
  const [, bump] = useState(0);
  const want = issues.filter(onBoard);
  const key = want.map((i) => `${i.id}@${i.updatedAt}`).join(" ");

  useEffect(() => {
    if (!on) return;
    let live = true;
    const queue = want.filter((i) => {
      const k = `${i.id}@${i.updatedAt}`;
      return !balls.has(k) && !asking.has(k);
    });
    const next = (): void => {
      const i = queue.shift();
      if (!i || !live) return;
      const k = `${i.id}@${i.updatedAt}`;
      asking.add(k);
      api
        .linearIssue(root, i.id)
        .then((d) =>
          balls.set(
            k,
            ballOf(
              d.comments.map((c) => ({
                mine: c.mine,
                human: c.human,
                author: c.author,
                body: c.body,
                at: c.createdAt,
                thread: c.parentId ?? c.id,
              })),
            ),
          ),
        )
        // unread rather than "nobody asked anything": it will be tried again
        // the next time the ticket changes, and sits by its labels until then
        .catch(() => balls.set(k, null))
        .finally(() => {
          asking.delete(k);
          if (live) bump((n) => n + 1);
          next();
        });
    };
    for (let n = 0; n < AT_ONCE; n++) next();
    return () => {
      live = false;
    };
    // `want` is `key` spelled out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, key, on]);

  const out = new Map<string, Ball>();
  for (const i of want) {
    const b = balls.get(`${i.id}@${i.updatedAt}`);
    if (b) out.set(i.id, b);
  }
  return out;
}

/** how many of them said something, so a fresh map isn't a fresh board */
const ballsKey = (m: Map<string, Ball>) =>
  [...m].map(([id, b]) => `${id}:${b.kind}:${b.at}:${b.text}`).join(" ");

/* ---------- advice, per ticket ----------
   Asked for when a row is picked and kept until the ticket changes — a
   comment moves `updatedAt`, which is the key, so advice about a thread is
   never shown over a thread that has moved on. A failure is kept too, as its
   message: the card says why there is no suggestion rather than spinning. */
const advice = new Map<string, Advice | string>();
const advising = new Set<string>();

function useAdvice(root: string, issue: LinearIssue | null): Advice | string | null {
  const [, bump] = useState(0);
  const key = issue ? `${issue.id}@${issue.updatedAt}` : "";
  useEffect(() => {
    if (!issue || advice.has(key) || advising.has(key)) return;
    let live = true;
    advising.add(key);
    api
      .boardAdvise(root, issue.id)
      .then((text) => advice.set(key, parseAdvice(text) ?? "the suggestion came back unreadable"))
      .catch((e) => advice.set(key, String(e)))
      .finally(() => {
        advising.delete(key);
        if (live) bump((n) => n + 1);
      });
    return () => {
      live = false;
    };
    // `issue` is `key` spelled out
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, key]);
  return key ? (advice.get(key) ?? null) : null;
}

const RUN = (
  <svg viewBox="0 0 16 16" width="11" height="11" fill="currentColor">
    <path d="M4.6 2.9v10.2a.6.6 0 0 0 .92.5l7.9-5.1a.6.6 0 0 0 0-1L5.52 2.4a.6.6 0 0 0-.92.5Z" />
  </svg>
);

/** Linear's word for a pull request's state, as a person would say it */
const PR_WORD: Record<string, string> = {
  inReview: "in review",
  open: "open",
  draft: "draft",
  merged: "merged",
  closed: "closed",
  approved: "approved",
};

/** a row's status in a column 64px wide — the group titles, cut to fit */
const STATUS_WORD: Record<BoardRow["bucket"], string> = {
  you: "needs you",
  running: "running",
  review: "in review",
  waiting: "waiting",
  blocked: "blocked",
  ready: "ready",
};

const BY_KEY = "zero-board-by";

export function BoardView({
  root,
  visible,
  issues: links,
  onOpenTerminalOn,
}: {
  root: string;
  visible: boolean;
  /** how an identifier becomes an issue tab — absent without Linear */
  issues?: IssueLinks;
  /** open a terminal already running a command — a ready row's start button */
  onOpenTerminalOn: (boot: string) => void;
}) {
  const { issues, linear, error } = useBoardIssues(root, visible);
  const snaps = usePanes(root, visible);
  const agents = useAgentRows(visible);
  const [by, setBy] = useState<Grouping | "triage">(() => {
    const saved = localStorage.getItem(BY_KEY);
    return saved === "status" || saved === "questions" || saved === "theme" ? saved : "triage";
  });
  const cut = (g: Grouping | "triage") => {
    setBy(g);
    try {
      localStorage.setItem(BY_KEY, g);
    } catch {
      // a preference that doesn't stick is still a board
    }
  };

  const panes = useMemo<BoardPane[]>(
    () =>
      snaps.flatMap((s) => {
        const row = agents[s.id];
        const agent = s.agent ?? row?.agent ?? null;
        // a plain shell is not a workstream
        if (!agent && !s.lamp) return [];
        // nor is the board's own helper: it is the thing reading this list,
        // and listed in it, it tells itself it is an idle session to close
        if (s.id === localStorage.getItem(`zero-board-helper:${root}`)) return [];
        return [
          {
            id: s.id,
            name: paneName(s.title, s.tail, agent),
            agent,
            state: s.lamp ?? (row?.working ? "working" : "seen"),
            tail: s.tail,
            cwd: row?.cwd ?? null,
          },
        ];
      }),
    [snaps, agents],
  );

  const brief = useBrief(root, visible);
  const guessed = useBalls(root, issues, visible);
  const guessedKey = ballsKey(guessed);
  // where a session has read the thread, its reading — what is unknown, of
  // whom, since when — stands in for the guess from punctuation
  const threads = useMemo(
    () => readBalls(issues, guessed, brief?.readings ?? {}, brief?.generatedAt ?? null),
    // `guessed` is `guessedKey` spelled out
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [issues, guessedKey, brief],
  );
  const threadsKey = ballsKey(threads);
  const rows = useMemo(
    () => buildBoard(issues, panes, root, threads, brief?.themes),
    // `threads` is `threadsKey` spelled out
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [issues, panes, root, threadsKey, brief],
  );
  const groups = by === "triage" ? [] : groupBoard(rows, by);

  /* ---------- decisions, from the brief ----------
     One group per owner — a person, or the people it takes together, as one
     heading rather than a row under each: a decision three people have to
     make jointly is not three decisions. Yours first, then whoever is
     holding the most. */
  const decisions = (() => {
    const byOwner = new Map<string, BriefQuestion[]>();
    for (const q of brief?.questions ?? []) {
      // one spelling per person, and a group is the same group whatever
      // order its people were named in
      const who = q.owners.length
        ? [...new Set(q.owners.map((o) => (o.toLowerCase() === "you" ? "you" : person(o))))].sort().join(" + ")
        : "nobody named";
      const list = byOwner.get(who);
      if (list) list.push(q);
      else byOwner.set(who, [q]);
    }
    const mine = (t: string) => (t.toLowerCase() === "you" ? 0 : 1);
    return [...byOwner]
      .map(([title, list]) => ({
        title,
        list: list.sort((a, b) => Date.parse(a.at ?? "") - Date.parse(b.at ?? "") || 0),
      }))
      .sort((a, b) => mine(a.title) - mine(b.title) || b.list.length - a.list.length);
  })();
  const briefed = by === "questions" && !!brief?.questions.length;

  const decision = (q: BriefQuestion, n: number) => {
    const open = q.ticket && links ? () => links.open(q.ticket!) : undefined;
    return (
      <div key={n} className={`bd-row decision ${q.answer ? "answered" : ""}`}>
        <span className="bd-mark">
          <span className={`bd-dot ${q.answer ? "fresh" : "seen"}`} />
        </span>
        <button className="bd-id" disabled={!open} onClick={open}>
          {q.ticket ?? ""}
        </button>
        <button
          className="bd-title"
          disabled={!q.url && !open}
          onClick={q.url ? () => void api.openUrl(q.url!) : open}
          title={q.answer ? `${q.question}\n\n→ ${q.answer}` : q.question}
        >
          {q.question}
          {q.answer && <span className="bd-answer"> → {q.answer}</span>}
        </button>
        <span className="bd-project">
          {q.source}
          {q.at && ` · ${age(q.at)}`}
          {q.chasedAt && ` · chased ${age(q.chasedAt)}`}
        </span>
      </div>
    );
  };

  /* ---------- the check ----------
     Findings stay until they are dismissed, and a dismissal outlives the
     next check: "I saw that, it is fine" should not have to be said twice
     about the same sentence. */
  const check = useCheck(root, visible);
  const DISMISSED = `zero-board-dismissed:${root}`;
  const [dismissed, setDismissed] = useState<string[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(DISMISSED) ?? "[]") as string[];
    } catch {
      return [];
    }
  });
  const findingKey = (f: Finding) => `${f.kind}|${f.ticket ?? ""}|${f.url}`;
  const dismiss = (f: Finding) =>
    // from the latest list, not the one this render closed over: "clear all"
    // is this called nine times in a row
    setDismissed((prev) => {
      const nextList = [...prev, findingKey(f)].slice(-300);
      try {
        localStorage.setItem(DISMISSED, JSON.stringify(nextList));
      } catch {
        // it comes back next launch, which is a nuisance and not a loss
      }
      return nextList;
    });
  const findings = (check?.findings ?? []).filter((f) => !dismissed.includes(findingKey(f)));

  /* ---------- the helper ----------
     What the board shows, as text, kept on disk for the session beside it:
     the helper is only as good as its picture of the board, and the board is
     a React tree it cannot see. Rewritten a few seconds after anything
     changes, while the board is up. */
  const state = useMemo(() => {
    const line = (r: BoardRow) =>
      [
        `[${STATUS_WORD[r.bucket]}]`,
        r.ident ?? "(no ticket)",
        r.issue?.title ?? r.panes[0]?.name ?? "",
        (r.theme ?? r.issue?.project) && `theme: ${r.theme ?? r.issue?.project}`,
        r.issue && `state: ${r.issue.state}`,
        r.pr && `PR #${r.pr.number} ${r.pr.hasConflicts ? "conflicts" : r.pr.status}`,
        r.reason && `label: ${r.reason}`,
        r.ball?.kind === "asked" &&
          `open question to ${r.ball.of.join(", ") || "nobody named"} since ${r.ball.at.slice(0, 10)}${r.ball.last ? `, last asked ${r.ball.last.slice(0, 10)}` : ""}: ${r.ball.text}`,
        r.ball?.kind === "answered" &&
          `answered by ${r.ball.by} on ${r.ball.at.slice(0, 10)}, not yet acted on: ${r.ball.text}`,
        r.panes.length > 0 &&
          `sessions: ${r.panes.map((p) => `${p.name} (${p.state === "working" ? "working" : "waiting on you"})`).join(", ")}`,
      ]
        .filter(Boolean)
        .join(" · ");
    // the decisions and the "next" list as well, in the words on screen: the
    // helper is asked about "the third one under bitbeckers", and it can only
    // answer that if it is reading the same list
    const asked = (brief?.questions ?? []).map(
      (q) =>
        `- ${q.owners.join(" + ") || "nobody named"}: ${q.question}${q.ticket ? ` (${q.ticket})` : ""} · ${q.source}${q.at ? ` · asked ${q.at.slice(0, 10)}` : ""}${q.answer ? ` · answered: ${q.answer}` : ""}`,
    );
    const todo = suggest(rows).map((n) => `- ${n.text}`);
    return [
      "# Tickets and sessions, as the board shows them",
      ...rows.map(line),
      "",
      "# Decisions (from the last brief) — who should decide what",
      ...(asked.length ? asked : ["(no brief yet — the board is reading Linear comment threads only)"]),
      "",
      "# Next, as the board suggests",
      ...(todo.length ? todo : ["(nothing)"]),
      "",
      `# Discrepancies (from the last check${check ? `, ${check.generatedAt.slice(0, 16)}` : ""}) — where the board disagrees with what was said`,
      ...(check
        ? [
            ...(check.unread.length ? [`(could not read: ${check.unread.join(", ")})`] : []),
            ...(findings.length
              ? findings.map(
                  (f) =>
                    `- [${f.kind}] ${f.ticket ?? "(no ticket)"}: ${f.summary} — "${f.evidence}" · ${f.source} · ${f.url}`,
                )
              : ["(none outstanding)"]),
          ]
        : ["(no check has been run)"]),
    ].join("\n");
    // `findings` is derived from these two
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, brief, check, dismissed]);
  useEffect(() => {
    if (!visible || !state) return;
    const t = window.setTimeout(() => {
      void api.linearPromptFile(root, STATE_NAME, state).catch(() => {});
    }, 3000);
    return () => window.clearTimeout(t);
  }, [root, visible, state]);

  /**
   * Fix what the check found. A finding says the board is wrong and where
   * the proof is; putting it right is a change to a ticket — an answer
   * written back, a description corrected, a ticket filed — which is the
   * session's to do, with the person's yes. So fixing is one hand-off: the
   * findings, in full, and the three steps. The last step is what clears the
   * list: a finding leaves the file when it is fixed, not when someone
   * remembers to dismiss it.
   */
  const fix = (list: Finding[]) => {
    const lines = list.map(
      (f, n) =>
        `${n + 1}. [${f.kind}] ${f.ticket ?? "no ticket"}: ${f.summary}\n   evidence: "${f.evidence}"\n   source: ${f.url}`,
    );
    const say = `Fix ${list.length === 1 ? "this discrepancy" : `these ${list.length} discrepancies`} between my board and what was actually said:

${lines.join("\n")}

For each: first check whether it has already been fixed — read the ticket. Then give me one numbered list with the exact change for each (the comment text, the edit, the new ticket's title and assignee), or "already fixed" with what shows it. Wait for my yes or my numbers. Make the approved changes, then remove every finding that is now fixed or was already fixed from ${CHECK_FILE} (same JSON, minus those entries) so it leaves my board.`;
    return withClaude(say, say);
  };

  /**
   * The session beside the board — started on `first` when there is none,
   * handed `say` at its prompt when there is.
   *
   * The project's other folders go along as directories it may read: it
   * starts in the root, and a skills or infrastructure repository added
   * beside it is otherwise somewhere it has never heard of. Their own
   * CLAUDE.md is only read with the variable set. Flags that take one value
   * go before the prompt; --add-dir takes any number, and a prompt after it
   * would be read as one more path.
   */
  const withClaude = async (first: string, say?: string) => {
    const extra = projectFolders(root);
    const statePath = await api.linearPromptFile(root, STATE_NAME, state).catch(() => null);
    if (!statePath) return;
    const role = await api.linearPromptFile(root, "board-helper", helperRole(statePath)).catch(() => null);
    const opening = await api.linearPromptFile(root, "board-first", first).catch(() => null);
    if (!role || !opening) return;
    const q = (p: string) => `'${p.replace(/'/g, `'\\''`)}'`;
    const env = extra.length ? "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD=1 " : "";
    openHelper(
      root,
      `${env}claude --append-system-prompt "$(cat ${q(role)})" "$(cat ${q(opening)})"${extra.map((d) => ` --add-dir ${q(d)}`).join("")}`,
      say,
    );
  };
  const askHelper = () => withClaude(HELPER_FIRST);

  /* ---------- triage ----------
     The queue the session wrote, and what has been done with each line of
     it. Posted and skipped are remembered here, per triage: the file is the
     session's to write, and a line zero posted must not come back as
     proposed because the session has not caught up. */
  const triage = useAgentFile(root, TRIAGE_FILE, parseTriage, visible);
  const runTriage = async () => {
    const statePath = await api.linearPromptFile(root, STATE_NAME, state).catch(() => null);
    if (!statePath) return;
    const prompt = triagePrompt(statePath);
    await withClaude(prompt, prompt);
  };
  const HANDLED = `zero-board-handled:${root}`;
  const [handled, setHandled] = useState<Record<string, "posted" | "skipped" | "sent">>(() => {
    try {
      return JSON.parse(localStorage.getItem(HANDLED) ?? "{}") as Record<string, "posted" | "skipped" | "sent">;
    } catch {
      return {};
    }
  });
  const mark = (keys: string[], as: "posted" | "skipped" | "sent" | null) =>
    setHandled((prev) => {
      const nextMap = { ...prev };
      for (const k of keys) {
        if (as) nextMap[k] = as;
        else delete nextMap[k];
      }
      try {
        localStorage.setItem(HANDLED, JSON.stringify(nextMap));
      } catch {
        // remembered for this run of the app, which is most of the use
      }
      return nextMap;
    });
  const actKey = (a: TriageAction) => `${triage?.generatedAt}#${a.id}`;
  /** the words to post, where they have been edited */
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [openAct, setOpenAct] = useState<string | null>(null);
  const [acting, setActing] = useState<Record<string, string>>({});
  const stateOf = (a: TriageAction): "done" | "posted" | "skipped" | "sent" | "proposed" =>
    a.done ? "done" : ((handled[actKey(a)] as "posted" | "skipped" | "sent" | undefined) ?? "proposed");
  const pending = (triage?.actions ?? []).filter((a) => stateOf(a) === "proposed");
  /** approved changes waiting to be handed to the session */
  const [queued, setQueued] = useState<string[]>([]);
  const uuidOf = async (ident: string) =>
    issues.find((i) => i.identifier.toUpperCase() === ident)?.id ??
    (await api.linearIssue(root, ident)).id;

  /** Approve one line. Its comment is posted now, by zero, as the person. A
   *  change that is not a comment is queued for the session — zero has no
   *  hands for a rename or a close — and a line with both does both. */
  const approve = async (a: TriageAction) => {
    const k = actKey(a);
    if (acting[k] === "busy") return;
    const body = (edits[k] ?? a.comment ?? "").trim();
    try {
      if (body && a.ticket) {
        setActing((p) => ({ ...p, [k]: "busy" }));
        await api.linearComment(root, await uuidOf(a.ticket), body, null);
      }
      if (a.change) setQueued((q) => (q.includes(a.id) ? q : [...q, a.id]));
      mark([k], a.change ? "sent" : "posted");
      setActing((p) => {
        const { [k]: _gone, ...rest } = p;
        return rest;
      });
      if (openAct === k) setOpenAct(null);
    } catch (e) {
      setActing((p) => ({ ...p, [k]: String(e) }));
    }
  };
  /** which group's "approve all" has been pressed once. The first press says
   *  what the second will do — several comments under your name is not a
   *  thing to do by brushing a button. */
  const [armed, setArmed] = useState<string | null>(null);
  const approveAll = async (list: TriageAction[]) => {
    setArmed(null);
    for (const a of list) await approve(a);
  };
  /** Hand the queued changes to the session: pasted at its prompt, for the
   *  person to send. */
  const sendQueued = async () => {
    if (!queued.length) return;
    const say = `Carry out triage items ${queued.join(", ")} from ${TRIAGE_FILE} — the "change" of each, exactly as written. Their comments are already posted. Set "done": true on each when it is, then tell me what changed.`;
    await withClaude(say, say);
    setQueued([]);
  };

  /* ---------- the side: what next, and the row in hand ---------- */
  const [picked, setPicked] = useState<string | null>(null);
  const pickedRow = rows.find((r) => r.key === picked) ?? null;
  const [draft, setDraft] = useState("");
  /** whether the words in the box are the person's own yet — a suggestion
   *  that arrives late may replace a template, never something typed */
  const [typed, setTyped] = useState(false);
  // what triage already wrote about this ticket, for as long as the thread
  // has not moved since — the card opens filled in. Only a ticket triage
  // never read, or one that changed after, is read again on the spot.
  const written =
    pickedRow?.issue && pickedRow.ident && brief && Date.parse(pickedRow.issue.updatedAt) <= Date.parse(brief.generatedAt)
      ? (brief.advice[pickedRow.ident] ?? null)
      : null;
  const asked = useAdvice(root, written ? null : (pickedRow?.issue ?? null));
  const advised = written ?? asked;
  const advisedFor = pickedRow?.issue ? `${pickedRow.issue.id}@${pickedRow.issue.updatedAt}` : "";
  useEffect(() => {
    if (typed || !advised || typeof advised === "string") return;
    const best = advised.options[advised.suggested];
    if (best?.reply) setDraft(best.reply);
    // when the advice for this ticket lands, and not on every keystroke
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [advisedFor, advised]);
  // Escape closes what a click opened: the queue line first, then the card.
  // Only while something is open, so the key is left alone otherwise.
  useEffect(() => {
    if (!visible || (!openAct && !picked)) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (openAct) setOpenAct(null);
      else setPicked(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [visible, openAct, picked]);
  const [sending, setSending] = useState<"idle" | "busy" | "sent" | string>("idle");
  const pick = (r: BoardRow) => {
    setPicked(r.key);
    setSending("idle");
    setTyped(false);
    // empty until the suggestion lands: a template shown first and then
    // swapped for better words is text changing under the reader's eyes
    setDraft("");
  };
  const send = async () => {
    const r = pickedRow;
    if (!r?.issue || !draft.trim()) return;
    setSending("busy");
    try {
      // a comment on the ticket, never a reply inside a thread: which
      // comment was "the question" is a guess, and a note filed under the
      // wrong one is harder to find than one at the bottom
      await api.linearComment(root, r.issue.id, draft.trim(), null);
      setSending("sent");
      setDraft("");
    } catch (e) {
      setSending(String(e));
    }
  };
  /** a click on a row that wasn't on one of its own buttons */
  const rowClick = (e: MouseEvent, r: BoardRow) => {
    if (e.target instanceof Element && e.target.closest("button:not(.bd-title)")) return;
    // ⌘-click is the way out to Linear, as it is the way out of everything
    // else in this window: a path to its file, a key in a note to its ticket
    if (e.metaKey && r.issue) {
      void api.openUrl(r.issue.url);
      return;
    }
    pick(r);
  };

  const start = async (i: LinearIssue) => {
    const kind = issueKind(i.state, i.stateType);
    if (!kind) return;
    const prompt = composeIssuePrompt(
      issuePromptOf(projectSession(root).linearIssuePrompts, kind),
      i,
    );
    const path = await api.linearPromptFile(root, i.identifier, prompt).catch(() => null);
    onOpenTerminalOn(path ? bootCommand(path) : inlineCommand(prompt));
  };

  const row = (r: BoardRow) => {
    const i = r.issue;
    const pane = r.panes[0];
    const working = r.panes.some((p) => p.state === "working");
    const open = r.ident && links ? () => links.open(r.ident!) : undefined;
    // a row with a session goes to the session: that is where the next thing
    // you do to it happens. The identifier is always the way to the ticket.
    // …and a row with neither a session nor anything else to go to is
    // picked, which is the row's own click anyway
    const go = pane && !i ? () => revealPane(pane.id) : undefined;
    // why it is where it is, in as few words as say it: the workspace's
    // label, then the thread — who was asked, or who answered, and how long ago
    const said = r.ball
      ? r.ball.kind === "asked"
        ? `asked ${r.ball.of.map((n) => `${n} `).join("")}· ${age(r.ball.at)}${r.ball.last ? ` · again ${age(r.ball.last)}` : ""}`
        : `${r.ball.by} answered · ${age(r.ball.at)}`
      : null;
    // with nothing of its own to say, the row says what the brief said of it
    const note =
      [r.reason, said].filter(Boolean).join(" · ") || (r.ident && brief?.notes[r.ident]) || "";
    const startable = i && r.bucket === "ready" && issueKind(i.state, i.stateType) !== null;

    return (
      <div
        key={`${r.key}`}
        className={`bd-row ${r.bucket} ${r.unread ? "unread" : ""} ${picked === r.key ? "picked" : ""} ${by === "questions" ? "asks" : ""}`}
        onClick={(e) => rowClick(e, r)}
      >
        <span className="bd-mark">
          {working ? (
            <span className="memo-ring" />
          ) : pane ? (
            <span className={`bd-dot ${r.unread ? "fresh" : "seen"}`} />
          ) : (
            <span className="bd-dot state" style={{ background: i?.stateColor }} />
          )}
        </span>
        <button
          className="bd-id"
          disabled={!open}
          onClick={(e) => (e.metaKey && i ? void api.openUrl(i.url) : open?.())}
          title={i ? `${i.state}${i.assignee ? ` · ${i.assignee}` : ""} — click for the tab, ⌘-click for Linear` : undefined}
        >
          {r.ident ?? ""}
        </button>
        {/* cut by theme, the status is a column of its own right beside the
            identifier: it is the first thing asked of a row there, and at the
            far end of a wide pane it was a word with no row to belong to */}
        {by === "theme" && <span className={`bd-status ${r.bucket}`}>{STATUS_WORD[r.bucket]}</span>}
        <button
          className="bd-title"
          onClick={go}
          title={by === "questions" ? r.ball?.text : i?.title}
        >
          {/* cut by question, the row is the question: what was asked, or
              what came back. Otherwise the ticket — and a ticket Linear
              didn't send is still a session, and the session has a name */}
          {by === "questions" && r.ball
            ? // the heading already says who: the mentions and the markdown
              // around the question are noise in front of it
              r.ball.text.replace(/^(@\S+\s+)+/, "").replace(/\*\*/g, "")
            : (i?.title ?? pane?.name ?? "")}
          {by === "questions" && i && <span className="bd-under">{i.title}</span>}
        </button>
        {by === "status"
          ? i?.project && <span className="bd-project">{i.project}</span>
          : null}
        {note && (
          <span
            className={`bd-note ${r.ball?.kind ?? ""}`}
            title={r.ball ? `${r.ball.kind === "asked" ? "still unknown" : "yours to act on"}: ${r.ball.text}` : "a label on the ticket"}
          >
            {note}
          </span>
        )}
        {r.pr && (
          <button
            className={`bd-pr ${r.pr.hasConflicts ? "conflict" : ""} ${r.pr.status}`}
            onClick={() => void api.openUrl(r.pr!.url)}
            title={`${r.pr.repo} · ${r.pr.branch} → ${r.pr.targetBranch}`}
          >
            #{r.pr.number}{" "}
            <span>{r.pr.hasConflicts ? "conflicts" : (PR_WORD[r.pr.status] ?? r.pr.status)}</span>
          </button>
        )}
        {/* the sessions on it, by name — unless the name is already the
            row's title, which it is for a session with no ticket behind it */}
        {r.panes.length > 0 && (i || r.panes.length > 1) && (
          <span className="bd-who">
            {r.panes.map((p) => (
              <button
                key={p.id}
                className={`bd-pane ${p.state}`}
                onClick={() => revealPane(p.id)}
                title={`go to this terminal${p.agent ? ` · ${p.agent}` : ""}`}
              >
                {p.name}
              </button>
            ))}
          </span>
        )}
        {startable && (
          <button className="bd-play" title={`start ${i.identifier} in a new terminal`} onClick={() => void start(i)}>
            {RUN}
          </button>
        )}
      </div>
    );
  };

  const sessions = panes.length;
  const count = (g: TriageAction["group"]) => pending.filter((a) => a.group === g).length;
  const oldest = pending
    .filter((a) => a.group === "chase" && a.since)
    .map((a) => a.since!)
    .sort()[0];

  /* ---------- one line of the queue ----------
     A proposed line says, without being opened, the three things approving
     it turns on: what is still unknown, the words that will be posted, and
     the change Claude would make. Each has its name in the gutter under the
     identifier, so a column of them reads down as a list of consequences. */
  const does = (a: TriageAction) =>
    a.comment && a.change ? "post + approve" : a.comment ? "post" : a.change ? "approve" : "got it";
  const became = (a: TriageAction, st: string) =>
    st === "done"
      ? "done by claude"
      : st === "skipped"
        ? "skipped"
        : st === "sent"
          ? queued.includes(a.id)
            ? `${a.comment ? "posted · " : ""}change not handed over yet`
            : `${a.comment ? "posted · " : ""}change with claude`
          : a.comment
            ? `posted on ${a.ticket ?? "the ticket"}`
            : "noted";
  const actionRow = (a: TriageAction) => {
    const k = actKey(a);
    const st = stateOf(a);
    const open = openAct === k;
    const body = edits[k] ?? a.comment ?? "";
    const err = acting[k] && acting[k] !== "busy" ? acting[k] : null;
    const asked = [
      a.people.join(", "),
      a.since && `asked ${age(a.since)}`,
      a.lastAsked && a.lastAsked !== a.since && `again ${age(a.lastAsked)}`,
    ]
      .filter(Boolean)
      .join(" · ");
    return (
      <div key={k} className={`bd-act ${st} ${open ? "open" : ""}`}>
        <div
          className="bd-row"
          onClick={(e) => {
            if (e.target instanceof Element && e.target.closest("button:not(.bd-title)")) return;
            if (e.metaKey && a.ticket) {
              const hit = issues.find((i) => i.identifier.toUpperCase() === a.ticket);
              if (hit) void api.openUrl(hit.url);
              return;
            }
            setOpenAct(open ? null : k);
          }}
        >
          <span className="bd-mark">
            <span className={`bd-dot ${st === "proposed" ? "fresh" : "seen"}`} />
          </span>
          <button
            className="bd-id"
            disabled={!a.ticket || !links}
            onClick={() => a.ticket && links?.open(a.ticket)}
          >
            {a.ticket ?? ""}
          </button>
          <button className="bd-title" title={a.why}>
            {a.title}
          </button>
          <span
            className="bd-project"
            title={
              st === "proposed"
                ? [a.since && `first asked ${a.since.slice(0, 10)}`, a.lastAsked && `last asked ${a.lastAsked.slice(0, 10)}`]
                    .filter(Boolean)
                    .join(" · ") || undefined
                : undefined
            }
          >
            {st !== "proposed" ? became(a, st) : asked}
          </span>
          {st === "proposed" ? (
            <span className="bd-acts">
              <button className="bd-cut" onClick={() => mark([k], "skipped")} title="leave it — nothing is posted or changed">
                skip
              </button>
              <button
                className="bd-cut on"
                disabled={acting[k] === "busy"}
                onClick={() => void approve(a)}
                title={[
                  a.comment && `posts the comment below on ${a.ticket ?? "the ticket"} now, as you`,
                  a.change && "queues the change for Claude — nothing changes until you hand it over",
                  !a.comment && !a.change && "nothing to post or change — takes it off the queue",
                ]
                  .filter(Boolean)
                  .join("; ")}
              >
                {acting[k] === "busy" ? "posting…" : does(a)}
              </button>
            </span>
          ) : (
            !a.done && (
              <span className="bd-acts">
                <button className="bd-cut" onClick={() => mark([k], null)} title="put it back in the queue — a comment already posted stays posted">
                  undo
                </button>
              </span>
            )
          )}
        </div>
        {(st === "proposed" || open) && (a.unknown || a.comment !== null || a.change || (open && a.why)) && (
          <dl className="bd-plan">
            {open && a.why && (
              <>
                <dt>why</dt>
                <dd>
                  {a.why}{" "}
                  {a.url && (
                    <button className="bd-cut" onClick={() => void api.openUrl(a.url!)}>
                      source
                    </button>
                  )}
                </dd>
              </>
            )}
            {a.unknown && (
              <>
                <dt>unknown</dt>
                <dd>{a.unknown}</dd>
              </>
            )}
            {a.comment !== null && (
              <>
                <dt>{st === "proposed" ? "will post" : st === "skipped" ? "not posted" : "posted"}</dt>
                <dd>
                  {open && st === "proposed" ? (
                    <textarea
                      className="bd-say"
                      rows={4}
                      value={body}
                      onChange={(e) => setEdits((p) => ({ ...p, [k]: e.target.value }))}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && e.metaKey) void approve(a);
                      }}
                    />
                  ) : (
                    <button
                      className={`bd-words ${open ? "" : "clamp"}`}
                      onClick={() => setOpenAct(open ? null : k)}
                      title={st === "proposed" ? "click to edit before posting" : undefined}
                    >
                      {body}
                    </button>
                  )}
                </dd>
              </>
            )}
            {a.change && (
              <>
                <dt>claude will</dt>
                <dd>{a.change}</dd>
              </>
            )}
            {err && (
              <>
                <dt className="error">failed</dt>
                <dd className="error">{err}</dd>
              </>
            )}
          </dl>
        )}
      </div>
    );
  };
  const empty = rows.length === 0;

  // The side exists only while a row is in hand. It used to carry a "next"
  // list as well, which was the same tickets as the column beside it, read
  // by a cruder rule than the queue's — a second column to say the first
  // one again.
  const side = pickedRow && (
    <aside className="bd-side">
      {(
        <section className="bd-card">
          <div className="bd-card-head">
            <button
              className="bd-id"
              disabled={!pickedRow.ident || !links}
              onClick={() => pickedRow.ident && links?.open(pickedRow.ident)}
            >
              {pickedRow.ident ?? ""}
            </button>
            <span className={`bd-status ${pickedRow.bucket}`}>{STATUS_WORD[pickedRow.bucket]}</span>
            <span className="bd-gap" />
            <button className="bd-cut" onClick={() => setPicked(null)}>
              close
            </button>
          </div>
          <h3 className="bd-card-title">{pickedRow.issue?.title ?? pickedRow.panes[0]?.name}</h3>
          {/* One reading of the ticket, three moves, one box. The space each
              takes is held from the moment the card opens, so the answer
              arriving fills the card in rather than pushing it about. */}
          {pickedRow.issue ? (
            <>
              <p className={`bd-card-text ${advised === null ? "wait" : typeof advised === "string" ? "error" : ""}`}>
                {advised === null
                  ? "reading the thread…"
                  : typeof advised === "string"
                    ? `no suggestion: ${advised}`
                    : advised.context}
              </p>
              <div className="bd-options">
                {advised !== null &&
                  typeof advised !== "string" &&
                  advised.options.map((o, n) => (
                    <button
                      key={n}
                      className={`bd-cut ${draft === o.reply ? "on" : ""}`}
                      onClick={() => {
                        setDraft(o.reply);
                        setTyped(false);
                        setSending("idle");
                      }}
                      title={o.why}
                    >
                      {o.label}
                    </button>
                  ))}
              </div>
              <textarea
                className="bd-say"
                value={draft}
                placeholder={`comment on ${pickedRow.ident}…`}
                rows={5}
                onChange={(e) => {
                  setTyped(true);
                  setDraft(e.target.value);
                  if (sending !== "busy") setSending("idle");
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && e.metaKey) void send();
                }}
              />
              <div className="bd-card-row">
                <span className={`bd-card-label ${sending !== "idle" && sending !== "busy" && sending !== "sent" ? "error" : ""}`}>
                  {sending === "sent"
                    ? "posted to Linear"
                    : sending === "busy"
                      ? "posting…"
                      : sending !== "idle"
                        ? sending
                        : "comments as you · ⌘↩"}
                </span>
                <span className="bd-gap" />
                <button className="bd-btn" disabled={!draft.trim() || sending === "busy"} onClick={() => void send()}>
                  post
                </button>
              </div>
            </>
          ) : null}
          <div className="bd-card-row links">
            {pickedRow.issue && (
              <button className="bd-cut" onClick={() => void api.openUrl(pickedRow.issue!.url)}>
                open in Linear
              </button>
            )}
            {pickedRow.ident && links && (
              <button className="bd-cut" onClick={() => links.open(pickedRow.ident!)}>
                open tab
              </button>
            )}
            {pickedRow.pr && (
              <button className="bd-cut" onClick={() => void api.openUrl(pickedRow.pr!.url)}>
                #{pickedRow.pr.number} {PR_WORD[pickedRow.pr.status] ?? pickedRow.pr.status}
              </button>
            )}
            {pickedRow.panes.map((p) => (
              <button key={p.id} className="bd-cut" onClick={() => revealPane(p.id)}>
                → {p.name}
              </button>
            ))}
            {pickedRow.issue && issueKind(pickedRow.issue.state, pickedRow.issue.stateType) && pickedRow.panes.length === 0 && (
              <button className="bd-cut" onClick={() => void start(pickedRow.issue!)}>
                start a session
              </button>
            )}
          </div>
        </section>
      )}
    </aside>
  );

  return (
    <div className="board-view">
      {/* the columns are a box inside the scroller, because a container
          query can restyle what is in a container and never the container */}
      <div className={`bd-cols ${pickedRow ? "" : "alone"}`}>
      <div className="bd-main">
      <div className="bd-top">
        <span className="bd-sum">
          {by === "triage" && triage ? (
            <>
              <b>{count("unblock")}</b> to decide · <b>{count("chase")}</b> to chase
              {oldest && `, oldest ${age(oldest)}`} · <b>{count("land")}</b> to land ·{" "}
              <b>{count("cleanup")}</b> to clean up
            </>
          ) : (
            <>
              {sessions} session{sessions === 1 ? "" : "s"}
              {linear === "on" && ` · ${rows.filter((r) => r.issue).length} tickets`}
            </>
          )}
        </span>
        <span className="bd-gap" />
        <button
          className="bd-cut on"
          onClick={() => void runTriage()}
          title={`one pass over everything in flight: a Claude session reads the threads, Slack and your calls, and writes ${TRIAGE_FILE} — a queue of proposed moves for you to approve here`}
        >
          {triage ? `triage · ${age(triage.generatedAt)}` : "triage"}
        </button>
        <button
          className="bd-cut"
          onClick={() => void askHelper()}
          title="the Claude session beside the board — opens it, or brings it forward"
        >
          ask claude
        </button>
        <span className="bd-rule" />
        {(["triage", "theme", "status", "questions"] as const).map((g) => (
          <button key={g} className={`bd-cut ${by === g ? "on" : ""}`} onClick={() => cut(g)}>
            {g === "questions" ? "decisions" : g === "triage" ? "queue" : g}
          </button>
        ))}
      </div>

      {error && <p className="bd-hint error">{error}</p>}
      {linear === "off" && (
        <p className="bd-hint">
          Linear isn't connected for this project, so this is sessions only. Connect it from the
          issues tab and the tickets join them.
        </p>
      )}
      {empty && linear !== "off" && !error && (
        <p className="bd-hint">
          {linear === "unknown" ? "Loading…" : "Nothing in flight: no agent sessions, and no tickets of yours."}
        </p>
      )}

      {by === "triage" && !triage && (
        <p className="bd-hint">
          No triage yet. Press triage: a Claude session reads everything in flight — the threads,
          Slack, your calls — and writes a queue of proposed moves here for you to approve. It
          changes nothing until you do.
        </p>
      )}
      {by === "triage" && triage && triage.unread.length > 0 && (
        <p className="bd-hint error">could not read {triage.unread.join(", ")} — this queue is missing whatever was said there</p>
      )}
      {by === "triage" && queued.length > 0 && (
        <p className="bd-hint">
          {queued.length} approved change{queued.length === 1 ? "" : "s"} not made yet — handing over pastes
          {queued.length === 1 ? " it" : " them"} at Claude's prompt for you to send ·{" "}
          <button className="bd-cut on" onClick={() => void sendQueued()}>
            hand over
          </button>
        </p>
      )}
      {by === "triage" &&
        triage &&
        TRIAGE_GROUPS.map((g) => {
          const all = triage.actions.filter((a) => a.group === g.id && stateOf(a) !== "skipped");
          const open = all.filter((a) => stateOf(a) === "proposed");
          if (all.length === 0) return null;
          return (
            <section key={g.id} className="bd-group">
              <h2 className="bd-head">
                {g.title}
                <span className="bd-count">
                  {open.length} · {g.hint}
                </span>
                {open.length > 1 &&
                  (() => {
                    const posts = open.filter((a) => a.comment && a.ticket).length;
                    const changes = open.filter((a) => a.change).length;
                    const what =
                      [
                        posts > 0 && `post ${posts} comment${posts === 1 ? "" : "s"} as you`,
                        changes > 0 && `queue ${changes} change${changes === 1 ? "" : "s"} for claude`,
                      ]
                        .filter(Boolean)
                        .join(" + ") || `clear ${open.length}`;
                    return armed === g.id ? (
                      <button
                        className="bd-cut on bd-clear"
                        onClick={() => void approveAll(open)}
                        onMouseLeave={() => setArmed(null)}
                      >
                        {what} — confirm
                      </button>
                    ) : (
                      <button
                        className="bd-cut bd-clear"
                        onClick={() => setArmed(g.id)}
                        title={`${what} — asks once more before it does`}
                      >
                        approve all {open.length}
                      </button>
                    );
                  })()}
              </h2>
              {/* what is still to do, then what was done, so the queue empties upward */}
              {[...open, ...all.filter((a) => stateOf(a) !== "proposed")].map(actionRow)}
            </section>
          );
        })}

      {by !== "triage" && check && (findings.length > 0 || check.unread.length > 0) && (
        <section className="bd-group">
          <h2 className="bd-head">
            discrepancies
            <span className="bd-count">
              {findings.length}
              {check.unread.length > 0 && ` · could not read ${check.unread.join(", ")}`}
            </span>
            {findings.length > 0 && (
              <button
                className="bd-cut on bd-clear"
                onClick={() => void fix(findings)}
                title="hand every finding to Claude at once: one numbered list of exact changes to approve, then it makes them and empties this list"
              >
                fix all
              </button>
            )}
            {findings.length > 0 && (
              <button
                className="bd-cut bd-clear-2"
                onClick={() => findings.forEach(dismiss)}
                title="dismiss every finding of this check — the next check starts clean"
              >
                clear all
              </button>
            )}
          </h2>
          {findings.map((f) => (
            <div key={findingKey(f)} className="bd-row finding">
              <span className={`bd-status ${f.kind}`}>{f.kind}</span>
              <button
                className="bd-id"
                disabled={!f.ticket || !links}
                onClick={() => f.ticket && links?.open(f.ticket)}
              >
                {f.ticket ?? ""}
              </button>
              <button
                className="bd-title"
                onClick={() => void api.openUrl(f.url)}
                title={`${f.evidence}\n\nclick to open the source`}
              >
                {f.summary}
              </button>
              <span className="bd-project">
                {f.source}
                {f.at && ` · ${age(f.at)}`}
              </span>
              <span className="bd-fix">
                <button className="bd-cut" onClick={() => dismiss(f)} title="seen — don't show this one again">
                  dismiss
                </button>
                <button
                  className="bd-cut on"
                  onClick={() => void fix([f])}
                  title="hand this one to Claude: it proposes the exact change, waits for your yes, makes it, and takes the finding off this list"
                >
                  fix
                </button>
              </span>
            </div>
          ))}
        </section>
      )}

      {by === "questions" && !brief && !empty && (
        <p className="bd-hint">
          Read from Linear comments alone: your last question on a ticket, and whether a person has
          replied. Press brief for the real list — a session reads the threads, Slack and your
          calls, and says who has to decide what.
        </p>
      )}
      {by === "questions" && !briefed && groups.length === 0 && !empty && (
        <p className="bd-hint">Nothing open.</p>
      )}

      {by !== "triage" && briefed &&
        decisions.map((g) => (
          <section key={g.title} className="bd-group">
            <h2 className="bd-head">
              {g.title}
              <span className="bd-count">{g.list.length}</span>
            </h2>
            {g.list.map(decision)}
          </section>
        ))}

      {by !== "triage" && !briefed && groups.map((g) => (
        <section key={g.title} className="bd-group">
          <h2 className="bd-head">
            {g.title}
            <span className="bd-count">{g.rows.length}</span>
          </h2>
          {g.rows.map(row)}
        </section>
      ))}
      </div>
      {side}
      </div>
    </div>
  );
}
