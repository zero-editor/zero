import { useEffect, useState } from "react";
import { api, type LinearIssue } from "./api";
import { parseAdvice, type Advice, type Reading } from "./board";

/**
 * The brief: what an agent found out about the board's tickets that no API
 * field says — which theme each belongs to, and which questions are open, to
 * whom, and where they were asked.
 *
 * zero's own reading of a thread (`ballOf`) is a question mark and an
 * @mention, and it only sees Linear. The questions a project is actually
 * stuck on are as often in a call or a Slack thread, and telling a question
 * from a quoted one takes reading. A Claude session in the project already
 * has those connectors and that judgement, so the board asks one: the button
 * opens a terminal on the prompt below, the session writes one JSON file, and
 * the board draws what the file says.
 *
 * A terminal rather than a hidden `claude -p`, for the reasons every run
 * button here has: the session uses the connectors and permissions the person
 * already granted in this project, what it reads and what it costs are in
 * front of them, and nothing is spent that they did not press a button for.
 */

export const BRIEF_FILE = ".zero/board.json";

export interface BriefQuestion {
  /** the ticket it holds up, when it holds one up */
  ticket: string | null;
  question: string;
  /** who should decide — one person, or the group it takes; "you" when it
   *  is the reader's own call */
  owners: string[];
  /** linear | slack | fireflies | … — where it was asked or came up */
  source: string;
  url: string | null;
  /** ISO date it was asked, when known */
  at: string | null;
  /** what came back, when something did and nobody has acted on it */
  answer: string | null;
  /** when it was last asked again — the difference between "waiting four
   *  weeks" and "waiting four weeks, reminded this morning" */
  chasedAt: string | null;
}

export interface Brief {
  generatedAt: string;
  /** identifier → the theme it belongs to */
  themes: Record<string, string>;
  /** identifier → one line on where it stands */
  notes: Record<string, string>;
  /** identifier → what a session that read the thread says is still open in
   *  it. Present only for tickets it said so about: a brief written before
   *  this existed has none, and takes nothing away from the board's own guess */
  readings: Record<string, Reading>;
  /** identifier → what to do about it and the words for each move, written
   *  during triage so a row's card opens already filled in */
  advice: Record<string, Advice>;
  questions: BriefQuestion[];
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** The file is written by an agent, so it is read the way the session file
 *  is: anything unrecognised is dropped rather than trusted, and a file that
 *  isn't a brief at all is no brief. */
export function parseBrief(text: string): Brief | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const generatedAt = str(o.generatedAt);
  if (!generatedAt) return null;
  const themes: Record<string, string> = {};
  const notes: Record<string, string> = {};
  const readings: Record<string, Reading> = {};
  const advice: Record<string, Advice> = {};
  if (Array.isArray(o.tickets))
    for (const t of o.tickets as Record<string, unknown>[]) {
      const id = str(t?.ticket)?.toUpperCase();
      if (!id) continue;
      const theme = str(t.theme);
      const note = str(t.note);
      if (theme) themes[id] = theme;
      if (note) notes[id] = note;
      if (Array.isArray(t.options)) {
        const a = parseAdvice(JSON.stringify({ context: t.context ?? note ?? "", options: t.options, suggested: t.suggested }));
        if (a) advice[id] = a;
      }
      if ("unknown" in t)
        readings[id] = {
          unknown: str(t.unknown),
          on: Array.isArray(t.waitingOn) ? t.waitingOn.map(str).filter((x): x is string => !!x) : [],
          askedAt: str(t.askedAt),
          lastAskedAt: str(t.lastAskedAt),
          answeredBy: str(t.answeredBy),
        };
    }
  const questions: BriefQuestion[] = [];
  if (Array.isArray(o.questions))
    for (const q of o.questions as Record<string, unknown>[]) {
      const question = str(q?.question);
      if (!question) continue;
      const owners = (Array.isArray(q.owners) ? q.owners : [q.owner])
        .map(str)
        .filter((x): x is string => !!x);
      questions.push({
        ticket: str(q.ticket)?.toUpperCase() ?? null,
        question,
        owners,
        source: str(q.source)?.toLowerCase() ?? "linear",
        url: str(q.url),
        at: str(q.at),
        answer: str(q.answer),
        chasedAt: str(q.chasedAt),
      });
    }
  return { generatedAt, themes, notes, readings, advice, questions };
}

/**
 * What the session is asked to do. The tickets are listed rather than left
 * for it to find, so the brief is about the board the person is looking at;
 * the themes they already work in — their sessions' own names — are offered
 * as the vocabulary, so the answer comes back in their words.
 */
export function briefPrompt(issues: LinearIssue[], themes: string[], folders: string[] = []): string {
  const also = folders.length
    ? `

This project also holds these folders, and you have access to them. Before reading anything else, look through them for what bears on these tickets — their CLAUDE.md and AGENTS.md, skills, agent definitions, runbooks, decision logs, ownership or "who decides what" notes, agent infrastructure — and use it: it is the best source for who should decide a thing.
${folders.map((f) => `- ${f}`).join("\n")}`
    : "";
  const list = issues
    .map((i) => `- ${i.identifier} — ${i.title}${i.project ? ` (project: ${i.project})` : ""}`)
    .join("\n");
  return `Write a status brief for my board. Read only: do not comment, post, edit or change any ticket, message or file except the one output file.

My open tickets:
${list}${also}

Check your memory for this project too: read the memory files whose descriptions bear on these tickets, the people involved, or who decides what.

For each ticket, read its Linear comments. If Slack is connected, search the last 14 days for the ticket's identifier and its topic. If Fireflies is connected, check the meetings of the last 14 days for where these tickets or their topics came up. Skip a source that isn't connected and say so in your final message.

Then write ${BRIEF_FILE} (create the directory if needed) as JSON, exactly this shape:

{
  "generatedAt": "<ISO timestamp, now>",
  "tickets": [
    { "ticket": "MA-123", "theme": "<one short theme>", "note": "<one line, under 90 characters: where it stands and what it is waiting for>" }
  ],
  "questions": [
    {
      "ticket": "MA-123 or null",
      "question": "<the decision to be made or the question to be answered, one sentence, in plain words>",
      "owners": ["<first name of the person best placed to decide it — or the two or three people it takes together; \\"you\\" if it is mine>"],
      "source": "linear | slack | fireflies",
      "url": "<link to the comment, message or meeting, or null>",
      "at": "<ISO date it was asked, or null>",
      "answer": "<if someone already answered and I have not acted on it: what they said, one sentence; otherwise null>",
      "chasedAt": "<ISO date it was last asked again after the first time, or null>"
    }
  ]
}

Themes: use few of them, one or two words each, and reuse the ones I already work in${themes.length ? ` — ${themes.join(", ")}` : ""}. A security ticket is "security" whatever project it sits in.

Questions are decisions: only real ones that are still open, or answered but not acted on — a call someone has to make, information someone has to give. Not rhetorical ones, not ones quoted from older comments, not ones already settled. Name who should make each: the person who owns that area or was asked, not everyone who was in the thread; a group only when it truly takes them together. Include decisions from calls and Slack that belong to no ticket, with "ticket": null.

When the file is written, tell me in two or three lines what you found and which sources you could not read.`;
}

/** The brief on disk, re-read every few seconds while `on` — the session
 *  that writes it is a terminal away, and there is no watcher to say when. */
export function useBrief(root: string, on: boolean): Brief | null {
  const [brief, setBrief] = useState<Brief | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    let last = "";
    const read = () =>
      api
        .readFile(`${root}/${BRIEF_FILE}`)
        .then((text) => {
          if (!live || text === last) return;
          last = text;
          setBrief(parseBrief(text));
        })
        .catch(() => {
          if (live && last !== "") {
            last = "";
            setBrief(null);
          }
        });
    void read();
    const t = window.setInterval(read, 4000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [root, on]);
  return brief;
}

/** where the board writes what it is showing, for the helper to read */
export const STATE_NAME = "board-state";

/**
 * Who the helper is. Appended to the session's system prompt rather than
 * said as its first message, so it is still true a hundred turns in — the
 * first message scrolls away and the role should not.
 */
export function helperRole(statePath: string): string {
  return `You are the board helper for this project: the person's assistant for keeping many workstreams moving at once. They run several agent sessions over dozens of tickets and lose track of what is where; your job is to hold that picture and keep progress rolling.

The board in their editor writes what it currently shows to ${statePath} — every ticket of theirs with its status (needs you, running, in review, waiting, blocked, ready), theme, pull request, open question and which agent session is on it, then the decisions list (who should decide what), the board's own "next" suggestions, and the discrepancies the last fact-check found against Fireflies, Slack and Linear, each with its quote and link — all in the words on their screen. A discrepancy is the board being wrong: when one says a question was settled elsewhere, offer to write that answer back to the ticket. When they point at something on the board, that file is what they are looking at. Re-read that file whenever they ask what is going on, before giving any overview, and before recommending what to do next: it changes as they work.

You also keep ${BRIEF_FILE}, which the board draws its themes, per-ticket notes and decisions from. When they ask for a brief or a refresh — or when you learn something that changes it — rewrite it in exactly this shape:
{ "generatedAt": "<ISO now>", "tickets": [{ "ticket": "MA-123", "theme": "<one or two words, shared by several tickets — few themes>", "note": "<one line: where it stands>", "unknown": "<the one thing still not known or decided that holds it up, one sentence — or null when nothing is open>", "waitingOn": ["<first names of who has to answer it; \\"you\\" when it is mine>"], "askedAt": "<ISO date it was first asked, or null>", "lastAskedAt": "<ISO date it was most recently asked or chased, or null>", "answeredBy": "<who answered, when it is now mine to act on, else null>", "context": "<at most two sentences and 40 words: what it is stuck on right now and who has the ball>", "options": [{ "label": "<2-4 words>", "why": "<one short sentence: when this is the right move>", "reply": "<the comment to post for this move, as me, ready to send — or an empty string>" }], "suggested": <index of the option you would take> }], "questions": [{ "ticket": "MA-123 or null", "question": "<the decision to make, one sentence>", "owners": ["<who should decide: a first name, several if it takes them together, or \"you\">"], "source": "linear | slack | fireflies", "url": "<link or null>", "at": "<ISO date asked or null>", "answer": "<what came back, if answered and not acted on, else null>", "chasedAt": "<ISO date it was last asked again, or null>" }] }

Use everything you have: Linear, and Slack and Fireflies when connected, for decisions, answers and what was said in calls; the repositories and added folders for skills, runbooks and who owns what; your memory for this project.

How to work:
- When asked for the plan, cover everything in flight on the board — every ticket that is not "ready", every open question, discrepancy and idle session, none skipped — and turn it into one plan of action, not a status report. "Ready" tickets are the backlog of things nobody has started: do not read their threads and do not list them. They get one line at the end. Group it by what kind of move it is, in the order to do them:
  1. Unblock: answers that already came back and what to do with each; decisions that are theirs to make, each with your recommended call.
  2. Chase: every open question waiting on someone else, batched per person into one message each, with the draft text, oldest first.
  3. Land: pull requests to review, merge or fix (conflicts, failing checks), and which session should do it.
  4. Clean up: stale questions to withdraw, tickets to close or re-scope (merged PR and still open, work that moved to other tickets, duplicates, things nobody will do), each with the exact change.
  5. Start: one line only — how many tickets are ready, and the three highest-priority ones by the board's own order. More only if they ask.
  End with anything you could not place and why. Number every item so they can answer with numbers. An in-flight ticket you have nothing to say about still gets a line in its group — "leave as is" is a decision too.
- Before putting a ticket in Chase or Clean up, read its thread: the board guesses what is an open question from punctuation, and it is sometimes wrong. Say so when it is.
- Be brief per item — a line or two, names and ticket ids — but never drop items to be brief.
- Chase things: when a question has sat unanswered for days, say so and draft the follow-up for them.
- Never post, comment, message, merge or change a ticket without showing the exact text or action first and getting a yes. Reading is always fine.
- Keep the board true after you act. When you change tickets, rewrite ${BRIEF_FILE} so its notes and decisions match what is now so. When you resolve a discrepancy — write the answer back, file the missing ticket, correct the ticket that conflicted — remove that finding from ${CHECK_FILE} (same JSON, minus the entry), or the board goes on reporting a problem you already fixed.
- Use few themes: one or two words each, shared by several tickets, and reuse the ones already in ${BRIEF_FILE}. A theme with one ticket in it is not a theme.
- Cleaning up is part of the job: stale questions, tickets whose work has moved elsewhere, pull requests merged on tickets still open, duplicates. Propose a clean-up as a numbered list of exact changes, wait for which numbers to do, then do those through Linear and say what changed.
- You are not here to write code in this session. When a ticket needs work, say which session is on it or suggest starting one.`;
}

export const HELPER_FIRST =
  "Read the board state and give me the full plan for everything in flight — needs me, running, in review, waiting, blocked, and the discrepancies — to keep it moving and clean up what is stale. Leave the ready tickets out. Then wait for me.";

/* ---------- the check ----------
   The brief asks what is open. The check asks what the board has wrong: a
   question it shows as waiting that was settled in a call, a decision made
   in Slack that never reached a ticket, two sources that disagree. A
   separate pass because it is a separate question — and because its answer
   has to be held to a higher bar: every finding names where it was said, or
   it is not a finding. */

export const CHECK_FILE = ".zero/board-check.json";

export interface Finding {
  /** settled: the board shows it open and it was answered elsewhere.
   *  missing: decided or promised somewhere, and nowhere on the board.
   *  conflict: two sources say different things.
   *  owner: the board names the wrong person as the one being waited on. */
  kind: "settled" | "missing" | "conflict" | "owner";
  ticket: string | null;
  summary: string;
  /** the words it rests on, quoted or closely paraphrased */
  evidence: string;
  source: string;
  url: string;
  at: string | null;
}

export interface Check {
  generatedAt: string;
  /** the sources it could not read — said on the board, since a clean check
   *  of one source out of three is not a clean check */
  unread: string[];
  findings: Finding[];
}

export function parseCheck(text: string): Check | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const generatedAt = str(o.generatedAt);
  if (!generatedAt) return null;
  const findings: Finding[] = [];
  if (Array.isArray(o.findings))
    for (const f of o.findings as Record<string, unknown>[]) {
      const summary = str(f?.summary);
      const url = str(f?.url);
      const kind = str(f?.kind);
      // no link, no finding: the whole use of this list is that each line
      // can be checked in one click
      if (!summary || !url) continue;
      findings.push({
        kind: kind === "settled" || kind === "conflict" || kind === "owner" ? kind : "missing",
        ticket: str(f.ticket)?.toUpperCase() ?? null,
        summary,
        evidence: str(f.evidence) ?? "",
        source: str(f.source)?.toLowerCase() ?? "",
        url,
        at: str(f.at),
      });
    }
  const unread = Array.isArray(o.unread) ? o.unread.map(str).filter((x): x is string => !!x) : [];
  return { generatedAt, unread, findings };
}

export function checkPrompt(statePath: string): string {
  return `Fact-check my board against what was actually said. Read only: do not comment, post, edit or change anything except the one output file.

What the board currently shows is in ${statePath} — my tickets with their status and open questions, and the decisions list. Read it first.

Then go through the last 14 days of Fireflies meetings and of Slack, and the Linear comments on the tickets involved, looking for four things only:

1. settled — something the board shows as open or waiting that was in fact answered or decided in a call or a Slack thread and never written back to the ticket.
2. missing — a decision made, or something promised by a named person, that is on no ticket and nowhere on the board.
3. conflict — two sources that say different things about the same decision.
4. owner — the board says a ticket is waiting on one person when the thread shows it is waiting on someone else, or on me. The board guesses this from @mentions and gets it wrong; say who really has the ball.

Write ${CHECK_FILE} as JSON, exactly this shape:

{
  "generatedAt": "<ISO timestamp, now>",
  "unread": ["<any of: fireflies, slack, linear — that you could not read>"],
  "findings": [
    {
      "kind": "settled | missing | conflict | owner",
      "ticket": "MA-123 or null",
      "summary": "<one sentence: what the board has wrong or lacks>",
      "evidence": "<the words it rests on, quoted, with who said them>",
      "source": "fireflies | slack | linear",
      "url": "<link to the meeting (with ?t=seconds when you have it), the Slack message or the comment>",
      "at": "<ISO date it was said>"
    }
  ]
}

Rules: every finding must have a link and a quote — if you cannot point at where it was said, leave it out. Do not list things the board already has right. Do not pad: an empty list is a good answer. Be strict about "decided": someone suggesting something is not a decision.

When the file is written, tell me in two or three lines how many findings there are and which sources you could not read.`;
}

export function useCheck(root: string, on: boolean): Check | null {
  const [check, setCheck] = useState<Check | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    let last = "";
    const read = () =>
      api
        .readFile(`${root}/${CHECK_FILE}`)
        .then((text) => {
          if (!live || text === last) return;
          last = text;
          setCheck(parseCheck(text));
        })
        .catch(() => {
          if (live && last !== "") {
            last = "";
            setCheck(null);
          }
        });
    void read();
    const t = window.setInterval(read, 4000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
  }, [root, on]);
  return check;
}

/* ---------- triage ----------
   The one button. Everything above grew a piece at a time — a brief, a
   check, a helper asked for a plan — and used together they turned out to be
   one job done in three presses, with the useful part, the numbered plan,
   left in a terminal where the board could not see it.

   So: one session reads the board, the threads behind everything in flight,
   and Slack and the calls; and instead of prose it writes a queue of
   proposed actions, each with the exact words or the exact change. The board
   shows the queue and the person approves on it. A comment is posted by zero
   the moment it is approved; anything else — a rename, a close, a new
   ticket — is handed back to the session, which is the thing that can do
   it. */

export const TRIAGE_FILE = ".zero/board-triage.json";

export type TriageGroup = "unblock" | "chase" | "land" | "cleanup";

export const TRIAGE_GROUPS: { id: TriageGroup; title: string; hint: string }[] = [
  { id: "unblock", title: "unblock", hint: "yours to decide or act on" },
  { id: "chase", title: "chase", hint: "waiting on someone else" },
  { id: "land", title: "land", hint: "pull requests to move" },
  { id: "cleanup", title: "clean up", hint: "stale, settled elsewhere, or wrong" },
];

export interface TriageAction {
  id: string;
  group: TriageGroup;
  ticket: string | null;
  /** the move, in one line */
  title: string;
  /** what makes it the right move — the evidence, one or two sentences */
  why: string;
  /** where that evidence is */
  url: string | null;
  /** who it is addressed to or waiting on */
  people: string[];
  /** when the thing it chases was first asked */
  since: string | null;
  /** when it was most recently asked or chased */
  lastAsked: string | null;
  /** what is still not known — the thing this move exists to settle */
  unknown: string | null;
  /** a comment to post on `ticket`, ready to send. When present, approving
   *  the action posts it. */
  comment: string | null;
  /** any change that is not a comment, spelled out exactly — carried out by
   *  the session, not by zero */
  change: string | null;
  /** the session has carried it out */
  done: boolean;
}

export interface Triage {
  generatedAt: string;
  unread: string[];
  actions: TriageAction[];
}

export function parseTriage(text: string): Triage | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const generatedAt = str(o.generatedAt);
  if (!generatedAt) return null;
  const groups = new Set<string>(TRIAGE_GROUPS.map((g) => g.id));
  const actions: TriageAction[] = [];
  if (Array.isArray(o.actions))
    (o.actions as Record<string, unknown>[]).forEach((a, n) => {
      const title = str(a?.title);
      const group = str(a?.group)?.toLowerCase().replace(/[^a-z]/g, "") ?? "";
      if (!title) return;
      const comment = str(a.comment);
      const change = str(a.change);
      actions.push({
        id: str(a.id) ?? String(a.id ?? n + 1),
        group: (groups.has(group) ? group : "cleanup") as TriageGroup,
        ticket: str(a.ticket)?.toUpperCase() ?? null,
        title,
        why: str(a.why) ?? "",
        url: str(a.url),
        people: Array.isArray(a.people) ? a.people.map(str).filter((x): x is string => !!x) : [],
        since: str(a.since),
        lastAsked: str(a.lastAsked),
        unknown: str(a.unknown),
        comment,
        change,
        done: a.done === true,
      });
    });
  const unread = Array.isArray(o.unread) ? o.unread.map(str).filter((x): x is string => !!x) : [];
  return { generatedAt, unread, actions };
}

export function triagePrompt(statePath: string): string {
  return `Triage my board. Read everything in flight, work out what is unclear, stuck or stale, and write a queue of proposed actions for me to approve. Do not post, comment or change anything in this pass — the only things you write are the two files below.

1. Read ${statePath}: my tickets with status, open questions and sessions. Work on everything that is not "ready" — needs me, running, in review, waiting, blocked. Do not read or list ready tickets.
2. Read the Linear thread and the pull request behind every one of those tickets. The board guesses open questions from punctuation and @mentions and is sometimes wrong; trust the thread.
3. Check the last 14 days of Slack and of Fireflies meetings for decisions and answers about these tickets, and for decisions or promises that are on no ticket. Note any source you could not read.

Then write ${TRIAGE_FILE} as JSON, exactly this shape:

{
  "generatedAt": "<ISO timestamp, now>",
  "unread": ["<any of: fireflies, slack, linear — that you could not read>"],
  "actions": [
    {
      "id": "1",
      "group": "unblock | chase | land | cleanup",
      "ticket": "MA-123 or null",
      "title": "<the move, one line, starting with a verb>",
      "why": "<the evidence in one or two sentences: who said what, when>",
      "url": "<link to the comment, Slack message, meeting or pull request it rests on, or null>",
      "people": ["<first names of who it is addressed to or waiting on>"],
      "since": "<ISO date the thing was first asked or went stale, or null>",
      "lastAsked": "<ISO date it was most recently asked or chased — the same as since when it was asked once — or null>",
      "unknown": "<what is still not known or decided, one plain sentence — the thing this move settles. null when nothing is unknown, e.g. a merge>",
      "comment": "<if the move is a comment on the ticket: the exact text, ready to post, written as me, @mentioning who should act. Otherwise null>",
      "change": "<if the move is anything else — rename, close, mark duplicate, link as blocking, file a new ticket, edit a description, merge a PR: the exact change. Otherwise null>",
      "done": false
    }
  ]
}

Groups:
- unblock: an answer that came back and what to do with it; a decision that is mine, with your recommended call as the comment.
- chase: an open question waiting on someone else. One action per ticket, the comment being the follow-up — restate the question in a few words and offer the default I would go with, so silence can count as yes. Skip anything asked in the last two days.
- land: a pull request to review, merge or fix. Say its state (checks, conflicts, draft) in "why".
- cleanup: a stale question to withdraw, a ticket to close or re-scope, something the board shows as open that was settled in a call or in Slack, a decision or promise that is on no ticket, two sources that disagree.

Rules: one action is one move. An action may have a comment, a change, or both. Never invent a fact, a reason or a decision — if the thread does not say enough to choose, make the action the question that would settle it. Every action that rests on something said elsewhere has its link. Use sequential ids. Leave out tickets where the right move is to do nothing.

Also write ${BRIEF_FILE}, which the board draws themes and per-ticket notes from: { "generatedAt": "<ISO now>", "tickets": [{ "ticket": "MA-123", "theme": "<one or two words, shared by several tickets — few themes>", "note": "<one line: where it stands>", "unknown": "<the one thing still not known or decided that holds it up, one sentence — or null when nothing is open>", "waitingOn": ["<first names of who has to answer it; \"you\" when it is mine>"], "askedAt": "<ISO date it was first asked, or null>", "lastAskedAt": "<ISO date it was most recently asked or chased, or null>", "answeredBy": "<who answered, when it is now mine to act on, else null>", "context": "<at most two sentences and 40 words: what it is stuck on right now and who has the ball>", "options": [{ "label": "<2-4 words>", "why": "<one short sentence: when this is the right move>", "reply": "<the comment to post for this move, as me, ready to send — or an empty string>" }], "suggested": <index of the option you would take> }], "questions": [] } — one entry for every in-flight ticket you read, with "unknown" always present (null when nothing is open): the board shows who it is waiting on and since when from this, in place of its own guess. Give each two or three "options" that are really different moves (ask again, decide it myself and say so, ask someone else, reply and proceed, close it out) — the card for the ticket opens on these, so nobody waits for the thread to be read twice.

When both files are written, tell me in three lines: how many actions per group, and which sources you could not read. Then wait. I approve on the board; when I send you item numbers, carry out exactly those "change" entries, set "done": true on each in ${TRIAGE_FILE}, and tell me what changed.`;
}

/** A JSON file an agent keeps, re-read every few seconds while `on`. */
export function useAgentFile<T>(
  root: string,
  file: string,
  parse: (text: string) => T | null,
  on: boolean,
): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    if (!on) return;
    let live = true;
    let last = "";
    const read = () =>
      api
        .readFile(`${root}/${file}`)
        .then((text) => {
          if (!live || text === last) return;
          last = text;
          setValue(parse(text));
        })
        .catch(() => {
          if (live && last !== "") {
            last = "";
            setValue(null);
          }
        });
    void read();
    const t = window.setInterval(read, 4000);
    return () => {
      live = false;
      window.clearInterval(t);
    };
    // `parse` is a module-level function at every call site
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [root, file, on]);
  return value;
}
