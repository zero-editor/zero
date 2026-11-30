import {
  age,
  ballOf,
  buildBoard,
  footer,
  groupBoard,
  nudgeDraft,
  paneName,
  parseAdvice,
  readBalls,
  refsIn,
  suggest,
  type Ball,
  type BoardPane,
  type Reading,
  type ThreadComment,
} from "./board";
import type { LinearIssue } from "./api";

/**
 * The tests for `board`, in the shape `issuePrompt.test.ts` set: plain
 * assertions and a non-zero exit, no runner. From the repository root:
 *
 *   node_modules/.bin/esbuild src/lib/board.test.ts --bundle \
 *     --format=cjs --platform=node --outfile=/tmp/board.cjs && node /tmp/board.cjs
 *
 * What is worth testing is the join — which pane is on which ticket — because
 * it reads text an agent drew for a person, and the text below is what six
 * real statuslines said on the morning this was written.
 */

let failed = 0;
function eq(got: unknown, want: unknown, what: string) {
  const a = JSON.stringify(got);
  const b = JSON.stringify(want);
  if (a === b) return;
  failed++;
  console.error(`FAIL ${what}\n   got ${a}\n  want ${b}`);
}

const ROOT = "/p/maearth-app";

const issue = (over: Partial<LinearIssue> & { identifier: string }): LinearIssue => ({
  id: over.identifier,
  title: over.identifier,
  url: "",
  branchName: "",
  priority: 0,
  state: "In Progress",
  stateType: "started",
  stateColor: "#fff",
  statePosition: 0,
  assignee: "vid",
  assigneeAvatar: null,
  assigneeInitials: null,
  isMine: true,
  project: null,
  team: "MA",
  cycle: null,
  labels: [],
  prs: [],
  local: { branch: null, worktree: null, current: false },
  updatedAt: "2026-11-30T10:00:00.000Z",
  ...over,
});

const pr = (number: number, status = "inReview") => ({
  number,
  url: "",
  repo: "maearth-app",
  status,
  branch: "",
  hasConflicts: false,
  targetBranch: "main",
});

const pane = (id: string, tail: string, over: Partial<BoardPane> = {}): BoardPane => ({
  id,
  name: id,
  agent: "claude",
  state: "seen",
  tail,
  cwd: null,
  ...over,
});

// ─── refsIn ──────────────────────────────────────────────────────────────────

eq(
  refsIn("✦ Opus 5.5 | ☆ ma-8860-key-hardening | ⌥ 8860_key_h…\n▸▸ auto mode on · PR #12292", ["MA"]),
  { idents: ["MA-8860"], prs: [12292] },
  "a worktree name and a whole PR number",
);
eq(
  refsIn("☆ maearth-app | ⑂ maearth-app PR #122…", ["MA"]),
  { idents: [], prs: [] },
  "a PR number cut short by the statusline names nothing",
);
eq(refsIn("ma-108…", ["MA"]), { idents: [], prs: [] }, "nor does a ticket cut short");
eq(refsIn("UTF-8 and sha-256 and roma-12", ["MA"]), { idents: [], prs: [] }, "only whole team keys");
eq(refsIn("MA-1 SIL-22 ma-1", ["MA", "SIL"]), { idents: ["MA-1", "SIL-22"], prs: [] }, "two teams, once each");
eq(refsIn("MA-1", []), { idents: [], prs: [] }, "no keys, no tickets");

// ─── footer ──────────────────────────────────────────────────────────────────

const RULE = "─".repeat(40);
const SECURITY = [
  "touched today in other sessions (MA-9369, MA-9494, MA-8860), so",
  "I've left those alone.",
  "✻ Churned for 37s · done 11:25 AM",
  `${RULE} security ─`,
  "❯ ",
  RULE,
  "  ✦ Fable 5.2 | ☆ maearth-app | ⑂ maearth-app PR #121…",
  "  ▸▸ auto mode on (shift+tab to cycle)",
].join("\n");

eq(footer(SECURITY).split("\n").length, 5, "from the rule over the prompt down");
eq(refsIn(footer(SECURITY), ["MA"]), { idents: [], prs: [] }, "what the agent said is not what it is on");
eq(
  footer(`MA-1 in the transcript\n${RULE}\n❯ \n${RULE}\n  ☆ ma-2\n  ● main\n  ○ sub  Finish MA-3`),
  `${RULE}\n❯ \n${RULE}\n  ☆ ma-2\n  ● main\n  ○ sub  Finish MA-3`,
  "a task list under the statusline is part of it",
);
eq(footer("a\nb\nc\nd\ne\nf"), "c\nd\ne\nf", "no rules: the last four rows");

// ─── the join ────────────────────────────────────────────────────────────────

const issues = [
  issue({ identifier: "MA-10803", title: "report email", prs: [pr(12300)], project: "Activity feed" }),
  issue({ identifier: "MA-11222", title: "failed publish", project: "Activity feed" }),
  issue({ identifier: "MA-8860", title: "key hardening", prs: [pr(12292)], isMine: false }),
  issue({ identifier: "MA-9000", title: "has a PR, nobody on it", prs: [pr(12262)] }),
  issue({ identifier: "MA-4552", title: "guest checkout", labels: [{ name: "needs-context", color: "" }] }),
  issue({ identifier: "MA-9483", title: "cron monitors", labels: [{ name: "blocked", color: "" }, { name: "question", color: "" }] }),
  issue({ identifier: "MA-11134", title: "location caches", stateType: "unstarted", state: "Todo", priority: 2 }),
  issue({ identifier: "MA-11135", title: "urgent one", stateType: "unstarted", state: "Todo", priority: 1 }),
  issue({ identifier: "MA-7000", title: "someone else's", isMine: false }),
  issue({ identifier: "MA-7001", title: "backlog", stateType: "backlog" }),
  issue({ identifier: "MA-7002", title: "done", stateType: "completed" }),
  issue({
    identifier: "MA-7003",
    title: "not mine, but there is a worktree for it",
    isMine: false,
    local: { branch: "x", worktree: "/p/wt/ma-7003", current: false },
  }),
];

const panes = [
  // the orchestrator: its statusline is on one ticket and its task list names another
  pane(
    "a",
    "✦ Fable 5.2 | ☆ ma-10803 | ⌥ 10803_report_email\n▸▸ auto mode on · 2 background tasks\n● main\n○ feed-11222b  Finish MA-11222 from… 4m 51s",
    { state: "done" },
  ),
  pane("d", "☆ ma-10803 | ⌥ 10803_report_email\n▸▸ auto mode on · PR #12300 · 1 shell", { state: "working" }),
  pane("c", "☆ ma-8860-key-hardening | ⌥ 8860_key_h…\n▸▸ auto mode on · PR #12292"),
  pane("e", "☆ maearth-app | ⑂ maearth-app PR #12262"),
  pane("f", SECURITY, { name: "security" }),
  pane("g", "nothing to see", { cwd: "/p/wt/ma-7003" }),
  pane("h", "MA-99999 somewhere", { cwd: ROOT }),
];

const rows = buildBoard(issues, panes, ROOT);
const row = (key: string) => rows.find((r) => r.key === key);
const at = (key: string) => {
  const r = row(key);
  return r ? `${r.bucket}:${r.panes.map((p) => p.id).join("")}` : null;
};

eq(at("MA-10803"), "running:ad", "two sessions on one ticket, and one working makes it running");
eq(at("MA-11222"), "you:a", "the second ticket an orchestrator names");
eq(row("MA-11222")?.unread, true, "finished and not looked at");
eq(at("MA-8860"), "you:c", "a session puts someone else's ticket on your board");
eq(row("MA-8860")?.unread, false, "finished and looked at");
eq(at("MA-9000"), "you:e", "joined through the pull request alone");
eq(at("pane:f"), "you:f", "a session that names nothing whole is its own row");
eq(at("MA-7003"), "you:g", "joined through the worktree its conversation lives in");
eq(at("MA-99999"), "you:h", "a ticket outside the loaded window still gets its row");
eq(row("MA-99999")?.issue, null, "…with no issue behind it");
eq(at("MA-4552"), "waiting:", "a waiting label");
eq(row("MA-4552")?.reason, "needs-context", "…named in the workspace's own word");
eq(at("MA-9483"), "blocked:", "blocked beats waiting");
eq(at("MA-11134"), "ready:", "mine, unstarted, nothing on it");
eq(at("MA-7000"), null, "someone else's ticket with nothing local stays off");
eq(at("MA-7001"), null, "so does a backlog");
eq(at("MA-7002"), null, "and anything finished");

eq(
  rows.map((r) => r.key),
  [
    // needs you: unread first, then by ticket number, newest first
    "MA-11222", "MA-99999", "MA-9000", "MA-8860", "MA-7003", "pane:f",
    "MA-10803",
    "MA-4552",
    "MA-9483",
    // ready: by urgency
    "MA-11135", "MA-11134",
  ],
  "the order the board is read in",
);

// the project's own checkout on a ticket's branch must not claim every session in it
{
  const here = [issue({ identifier: "MA-1", local: { branch: "b", worktree: ROOT, current: true } })];
  const r = buildBoard(here, [pane("x", "", { cwd: ROOT })], ROOT);
  eq(r.map((x) => `${x.key}:${x.bucket}`), ["pane:x:you", "MA-1:ready"], "the root checkout binds no one");
}

// a pane showing a list is not on every ticket in it
{
  const many = [1, 2, 3, 4, 5].map((n) => issue({ identifier: `MA-${n}` }));
  const r = buildBoard(many, [pane("x", "MA-1 MA-2 MA-3 MA-4 MA-5")], ROOT);
  eq(r.filter((x) => x.panes.length).map((x) => x.key).sort(), ["MA-1", "MA-2", "MA-3"], "capped at three");
}

// ─── who has the ball ────────────────────────────────────────────────────────

let tick = 0;
const said = (who: "me" | "bot" | string, body: string): ThreadComment => ({
  mine: who === "me",
  human: who !== "bot",
  author: who,
  body,
  at: new Date(Date.parse("2026-11-20T00:00:00.000Z") + 3_600_000 * tick++).toISOString(),
});

eq(ballOf([]), null, "an empty thread");
eq(ballOf([said("me", "PR opened: #12300")]), null, "a comment of mine that asks nothing");
eq(ballOf([said("erika", "which one?")]), null, "someone else's question is not mine to wait on");
{
  const q = said("me", "@erika @ken do guests get a receipt? [@hans](https://linear.app/x/profiles/hans)");
  eq(
    ballOf([q]),
    { kind: "asked", of: ["Erika", "Ken"], at: q.at, text: "@erika @ken do guests get a receipt? @hans" },
    "asked, and of whom — the first two",
  );
  const bot = said("bot", "linked a pull request");
  eq(ballOf([q, bot])?.kind, "asked", "an integration's comment is not a reply");
  const a = said("Erika", "yes, by email");
  eq(ballOf([q, bot, a]), { kind: "answered", by: "Erika", at: a.at, text: "yes, by email" }, "a person replied");
  eq(ballOf([a, q, bot])?.kind, "answered", "in whatever order they arrive");
  eq(ballOf([q, a, said("me", "thanks, doing that")]), null, "and I spoke after them: over");
  eq(
    ballOf([said("me", "uses @maearth/app and @hypercerts-org/sdk — ok with you, @erika. Or not?")]),
    { kind: "asked", of: ["Erika"], at: new Date(Date.parse("2026-11-20T00:00:00.000Z") + 3_600_000 * (tick - 1)).toISOString(), text: "uses @maearth/app and @hypercerts-org/sdk — ok with you, @erika. Or not?" },
    "a package scope is not a person",
  );
  eq(ballOf([said("me", "@tai and @Tai and @TAI — which?")])?.kind === "asked" && (ballOf([said("me", "@tai and @Tai and @TAI — which?")]) as { of: string[] }).of, ["Tai"], "one person, however the mention was typed");
  const q2 = said("me", "and for refunds?");
  eq(ballOf([q, a, q2]), { kind: "asked", of: [], at: q2.at, text: "and for refunds?" }, "a second question reopens it, of nobody named");
  eq(
    ballOf([said("me", "## Status\n\nPR is up.\n\n- @ken should guests get a receipt?\n- nothing else")])?.text,
    "@ken should guests get a receipt?",
    "the line that asks, without its markdown",
  );
}

// a thread moves a ticket: an open question is waiting, an answer is yours
{
  const mine = [
    issue({ identifier: "MA-1", prs: [pr(1)] }),
    issue({ identifier: "MA-2", prs: [pr(2)] }),
    issue({ identifier: "MA-3", prs: [pr(3, "merged")] }),
    issue({ identifier: "MA-4", labels: [{ name: "blocked", color: "" }] }),
  ];
  const balls = new Map([
    ["MA-1", { kind: "asked" as const, of: ["erika", "ken"], at: "2026-11-26T00:00:00.000Z", text: "q" }],
    ["MA-2", { kind: "answered" as const, by: "Erika", at: "2026-11-29T00:00:00.000Z", text: "a" }],
    ["MA-4", { kind: "asked" as const, of: ["erika"], at: "2026-11-20T00:00:00.000Z", text: "q" }],
  ]);
  eq(
    buildBoard(mine, [], ROOT, balls).map((r) => `${r.key}:${r.bucket}`),
    ["MA-2:you", "MA-1:waiting", "MA-4:blocked", "MA-3:ready"],
    "answered is yours, asked is waiting, blocked stays blocked, a merged PR is not a review",
  );
  eq(
    buildBoard(mine, [], ROOT).map((r) => `${r.key}:${r.bucket}`),
    ["MA-2:review", "MA-1:review", "MA-4:blocked", "MA-3:ready"],
    "and before the threads are read, each sits where its labels and PR put it",
  );
  eq(
    groupBoard(buildBoard(mine, [], ROOT, balls), "questions").map(
      (g) => `${g.title}:${g.rows.map((r) => r.key).join(",")}`,
    ),
    ["answered — yours to reply:MA-2", "erika:MA-4,MA-1", "ken:MA-1"],
    "by question: answers first, then each person, the longest wait on top",
  );
}

// ─── what next ───────────────────────────────────────────────────────────────
{
  const T = Date.parse("2026-11-30T12:00:00.000Z");
  const list = [
    issue({ identifier: "MA-1" }),
    issue({ identifier: "MA-2" }),
    issue({ identifier: "MA-3" }),
    issue({ identifier: "MA-4", prs: [pr(44, "merged")] }),
    issue({ identifier: "MA-5", prs: [{ ...pr(55), hasConflicts: true }] }),
  ];
  const balls = new Map([
    ["MA-1", { kind: "asked" as const, of: ["erika"], at: "2026-11-02T12:00:00.000Z", text: "which one?" }],
    ["MA-2", { kind: "asked" as const, of: ["ken"], at: "2026-11-30T10:00:00.000Z", text: "q" }],
    ["MA-3", { kind: "answered" as const, by: "Erika", at: "2026-11-29T12:00:00.000Z", text: "a" }],
  ]);
  eq(
    suggest(buildBoard(list, [], ROOT, balls), T).map((s) => s.text),
    [
      "Erika answered on MA-3 1d ago — reply or act on it",
      "MA-5: #55 has conflicts",
      "Ask erika again about MA-1 — 4w without a reply",
      "MA-4: #44 is merged and the ticket is still open — close it, or say what is left",
    ],
    "an answer first, a question two hours old not at all",
  );
  eq(
    nudgeDraft({ kind: "asked", of: ["erika", "ken"], at: "", text: "which one?" }),
    "@erika @ken following up on this — it is the one thing holding this up:\n\n> which one?",
    "a nudge names who and quotes what",
  );
}

// ─── advice ──────────────────────────────────────────────────────────────────

eq(
  parseAdvice('```json\n{"context":" c ","options":[{"label":"Ask again","why":"w","reply":"r"},{"nope":1},{"label":"Decide"}],"suggested":7}\n```'),
  { context: "c", options: [{ label: "Ask again", why: "w", reply: "r" }, { label: "Decide", why: "", reply: "" }], suggested: 0 },
  "found inside a fence, bad options dropped, a wild index reined in",
);
eq(parseAdvice("I could not read that ticket."), null, "prose is no advice");
eq(parseAdvice('{"options":[]}'), null, "nor is an empty object");

// ─── grouping ────────────────────────────────────────────────────────────────

eq(
  groupBoard(rows, "status").map((g) => `${g.title}:${g.rows.length}`),
  ["needs you:6", "running:1", "waiting on someone:1", "blocked:1", "ready:2"],
  "by status, empty groups dropped",
);
eq(
  groupBoard(rows, "theme").map((g) => g.title),
  ["Activity feed", "no project", "sessions"],
  "by theme, the unfiled last",
);
eq(
  groupBoard(rows, "theme")[0].rows.map((r) => r.key),
  ["MA-11222", "MA-10803"],
  "…each still in status order",
);

// ─── names and ages ──────────────────────────────────────────────────────────

eq(paneName("✳ activity feed", "", "claude"), "activity feed", "the title without its lamp");
eq(paneName("⠋ fix the cookie", "", "codex"), "fix the cookie", "or its spinner");
eq(
  paneName("", "❯ \n──────────────────────── platform key ─\n  ✦ Opus 5.5", "claude"),
  "platform key",
  "no title yet: the rule over the prompt",
);
eq(paneName("vid@mac: ~/Projects/zero", "", "claude"), "claude", "a shell's title names the shell");
eq(paneName("", "", null), "session", "nothing at all");

const NOW = Date.parse("2026-11-30T12:00:00.000Z");
eq(age("2026-11-30T11:59:40.000Z", NOW), "now", "seconds");
eq(age("2026-11-30T11:15:00.000Z", NOW), "45m", "minutes");
eq(age("2026-11-30T03:00:00.000Z", NOW), "9h", "hours");
eq(age("2026-11-26T12:00:00.000Z", NOW), "4d", "days");
eq(age("2026-11-01T12:00:00.000Z", NOW), "4w", "weeks");

{
  const iss = [
    { id: "a", identifier: "MA-1", updatedAt: "2026-11-20T00:00:00.000Z" },
    { id: "b", identifier: "MA-2", updatedAt: "2026-11-20T00:00:00.000Z" },
    { id: "c", identifier: "MA-3", updatedAt: "2026-11-29T00:00:00.000Z" },
    { id: "d", identifier: "MA-4", updatedAt: "2026-11-20T00:00:00.000Z" },
  ];
  const guess = (id: string): Ball => ({ kind: "asked", of: [], at: "2026-11-01", text: `guess ${id}?` });
  const guessed = new Map<string, Ball>([["a", guess("a")], ["b", guess("b")], ["c", guess("c")]]);
  const rd = (r: Partial<Reading>): Reading => ({ unknown: null, on: [], askedAt: null, lastAskedAt: null, answeredBy: null, ...r });
  const got = readBalls(
    iss,
    guessed,
    {
      "MA-1": rd({ unknown: "which locales ship first", on: ["tai"], askedAt: "2026-11-10", lastAskedAt: "2026-11-24" }),
      "MA-2": rd({}),
      "MA-3": rd({ unknown: "x", on: ["Tai"] }),
      "MA-4": rd({ unknown: "merge or wait", on: ["you"], answeredBy: "erika", lastAskedAt: "2026-11-22" }),
    },
    "2026-11-25T00:00:00.000Z",
  );
  eq(
    got.get("a"),
    { kind: "asked", of: ["Tai"], at: "2026-11-10", text: "which locales ship first", last: "2026-11-24" },
    "a reading replaces the guess, with first and last asked",
  );
  eq(got.has("b"), false, "read and nothing open: the guess is dropped");
  eq(got.get("c"), guess("c"), "the ticket moved since it was read: the guess stands");
  eq(got.get("d"), { kind: "answered", by: "Erika", at: "2026-11-22", text: "merge or wait" }, "waiting on you");
  eq(readBalls(iss, guessed, {}, null).size, 3, "no reading at all changes nothing");
}

if (failed) throw new Error(`${failed} failing`);
console.log("board: all tests passed");
