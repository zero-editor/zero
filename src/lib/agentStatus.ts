import { useEffect, useState } from "react";
import { api } from "./api";
import type { Agent, AgentResume, AgentStat } from "./api";

export interface ProjectAgents {
  /** agent sessions that are still printing, i.e. mid-task */
  working: number;
  /** sessions of the current round that have gone quiet — done, waiting on
   *  you. A round is the sessions that have worked since the project last
   *  had nothing working; an agent that sat idle through it isn't in it, so
   *  two agents finishing beside two idle ones reads 2/2, not 4/4. */
  done: number;
  /** whose the ring is: the one agent behind the count that shows — the
   *  working ones while any is, the finished ones otherwise. Null when
   *  there is none, or when they are of different kinds, which has no one
   *  colour and falls back to the default. */
  agent: Agent | null;
  /** the round itself, one entry per session in it: its key, its agent
   *  and whether it is still working — what a tab draws a piece for */
  members: RoundMember[];
}

export interface RoundMember {
  key: string;
  agent: Agent;
  working: boolean;
}

const sameMembers = (a: RoundMember[], b: RoundMember[]) =>
  a.length === b.length &&
  a.every((m, i) => m.key === b[i].key && m.agent === b[i].agent && m.working === b[i].working);

// The agents say which state they're in themselves: each retitles the
// terminal (OSC 0) with a spinner glyph while working and, once it's waiting
// on you — a permission prompt included — either a mark of its own (Claude,
// omp) or no glyph at all (Codex, pi). The backend reads that out of the pty
// stream, and when it has been seen it is believed outright. The two
// thresholds below are the fallback for a session whose title has never
// carried a state, guessing from output activity:
// a guess that flickers, since an agent can go quiet mid-task (a silent tool
// call, a slow API turn) for longer than any threshold that still feels
// responsive.
const QUIET_MS = 1500;

// Focus changes and resizes make Claude repaint its UI, which is a single
// short burst of output. Real work keeps the output coming, so a run has to
// last this long before it counts as working.
const MIN_BURST_MS = 600;

// How long "working" outlives the reading that said so.
//
// Both readings above flicker, and for the same reason: work is bursty. A tool
// call, a slow API turn, a pause between paragraphs — each is a silence long
// enough to pass QUIET_MS, and burst_ms restarts at zero the moment output
// resumes, so a session that never stopped working reads as finished again on
// the way back up. The title is steadier but not steady: it is None for any
// title that isn't Claude's, which is what a subcommand retitling the terminal
// looks like, and None falls straight back to the guess.
//
// Untreated that puts several working→done→working round trips in a single
// task, and the tab strip strobes for the length of it. So working latches: a
// session that reads as working keeps that reading until it has read otherwise
// for this long. Only one of the two transitions is ever waited on — finishing
// — and being three seconds late on that is cheaper than a flicker throughout.
const WORKING_HOLD_MS = 3000;

const sameStatus = (a: Record<string, ProjectAgents>, b: Record<string, ProjectAgents>) => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (k) =>
        b[k] &&
        a[k].working === b[k].working &&
        a[k].done === b[k].done &&
        a[k].agent === b[k].agent &&
        sameMembers(a[k].members, b[k].members)
    )
  );
};

/** which agent a row holds, read the way the daemon that wrote it meant:
 *  one from before rows named their agent knew Codex from Claude and
 *  nothing else */
export const agentOf = (s: AgentStat): Agent | null =>
  s.agent ?? (s.codex ? "codex" : s.running ? "claude" : null);

/** the agents whose pane reads its own title straight from xterm rather
 *  than waiting on the poll — the ones with an idle mark of their own to
 *  read. Codex and pi say idle by dropping the spinner, which only the
 *  daemon, having seen the spinner, can tell from a title that never had
 *  one; their panes take the daemon's word through the poll. */
const TITLED: readonly (Agent | null)[] = ["claude", "omp"];

/** whether one row reads as mid-task: the agent's own title when it has
 *  carried a state, the output-activity guess otherwise. The guess alone
 *  never reads Codex as done — its TUI keeps redrawing while idle — which
 *  is why the title is believed for every agent. */
const isWorking = (s: AgentStat) => {
  const active = s.quiet_ms < QUIET_MS && s.burst_ms >= MIN_BURST_MS;
  return s.title_working ?? active;
};

const isSpinner = (c: string) => c >= "\u2800" && c <= "\u28ff";

/** What a terminal title says about the agent that set it — the same
 *  reading the daemon makes (ptyd/server.rs, `classify_title`), for the
 *  pane that gets its titles straight from xterm. ✳ is Claude idle at its
 *  prompt and the half-circle family its spinner; omp puts its state in
 *  the separator after its brand, `π ⠋ label` working and `π > label` or
 *  `π ! label` waiting on you; a leading braille frame is a spinner from
 *  anyone (pi's titlebar extension). Any other title — the shell's own, a
 *  subcommand's — means no agent to speak of. */
export function titleState(title: string): PaneAgent | null {
  const t = title.trimStart();
  const c = t[0];
  if (c === undefined) return null;
  if (c === "✳") return "done";
  if ((c >= "◐" && c <= "◓") || isSpinner(c)) return "working";
  if (c === "π" && t[1] === " ") {
    const sep = t[2];
    if (sep === ">" || sep === "!") return "done";
    if (sep !== undefined && isSpinner(sep)) return "working";
  }
  // codex puts its frame after the task label once it has one
  if ([...t].some(isSpinner)) return "working";
  return null;
}

// One poll for everyone who reads it. Each poll is a `ps` sweep in the
// daemon, so two readers — the tab strip and the panes — share the interval
// rather than each running their own; it runs while anyone is subscribed.
type Listener = (stats: AgentStat[]) => void;
const listeners = new Set<Listener>();
let timer: number | null = null;

const poll = async () => {
  const stats = await api.agentStatus().catch(() => []);
  for (const fn of listeners) fn(stats);
};

function subscribe(fn: Listener) {
  listeners.add(fn);
  if (listeners.size === 1) {
    poll();
    timer = window.setInterval(poll, 1000);
  }
  return () => {
    listeners.delete(fn);
    if (listeners.size === 0 && timer !== null) {
      window.clearInterval(timer);
      timer = null;
    }
  };
}

export function useAgentStatus(roots: string[]): Record<string, ProjectAgents> {
  const [byRoot, setByRoot] = useState<Record<string, ProjectAgents>>({});
  const key = roots.join("\0");

  useEffect(() => {
    // Both local to the effect, so a change to the project list starts
    // everyone clean rather than holding state on behalf of a project that
    // has moved.
    // The latch, per session: when each last read as working. A quiet agent
    // is held; a closed one isn't — it leaves the stats, and with them this.
    const held: Record<string, number> = {};
    // The round, per project: the sessions that have worked since the project
    // last had nothing working. The first to start after a quiet spell opens
    // a new one.
    const round: Record<string, Set<string>> = {};
    return subscribe((stats) => {
      const now = Date.now();
      const next: Record<string, ProjectAgents> = {};
      // which agents are behind each count, to name the one when it is one
      const by: Record<string, { working: Set<Agent>; done: Set<Agent> }> = {};
      const rows: Record<string, { key: string; agent: Agent; working: boolean }[]> = {};
      for (const root of key ? key.split("\0") : []) {
        next[root] = { working: 0, done: 0, agent: null, members: [] };
        by[root] = { working: new Set(), done: new Set() };
        rows[root] = [];
      }
      const live = new Set<string>();
      for (const s of stats) {
        const agent = agentOf(s);
        if (!rows[s.cwd] || !agent || !s.running) continue;
        // a daemon from before rows carried ids: position is all there is
        const k = s.id ?? `${s.cwd}\0${rows[s.cwd].length}`;
        live.add(k);
        if (isWorking(s)) held[k] = now;
        else if (held[k] !== undefined && now - held[k] >= WORKING_HOLD_MS) delete held[k];
        rows[s.cwd].push({ key: k, agent, working: held[k] !== undefined });
      }
      for (const k of Object.keys(held)) if (!live.has(k)) delete held[k];
      for (const [root, list] of Object.entries(rows)) {
        const members = round[root] ?? new Set<string>();
        for (const k of members) if (!live.has(k)) members.delete(k);
        const busy = list.some((r) => r.working && members.has(r.key));
        if (!busy && list.some((r) => r.working)) members.clear();
        const slot = next[root];
        for (const r of list) {
          if (r.working || members.has(r.key)) slot.members.push(r);
          if (r.working) {
            members.add(r.key);
            slot.working++;
            by[root].working.add(r.agent);
          } else if (members.has(r.key)) {
            slot.done++;
            by[root].done.add(r.agent);
          }
        }
        round[root] = members;
        const who = slot.working > 0 ? by[root].working : by[root].done;
        if (who.size === 1) slot.agent = who.values().next().value ?? null;
      }
      // Same counts, same object. This polls once a second, and every fresh
      // object was a re-render of the whole tab strip — plus the seen-badge
      // effect hanging off it — for a second in which nothing had changed.
      setByRoot((prev) => (sameStatus(prev, next) ? prev : next));
    });
  }, [key]);

  return byRoot;
}

export type PaneAgent = "working" | "done";

export interface AgentPane {
  agent: Agent;
  /** what the poll reads the agent as doing — only for the agents that
   *  never set a title with a state in it; null for the ones that do,
   *  whose pane reads the title itself */
  state: PaneAgent | null;
}

const samePanes = (a: Record<string, AgentPane>, b: Record<string, AgentPane>) => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => b[k] && a[k].agent === b[k].agent && a[k].state === b[k].state)
  );
};

/** The panes holding an agent, by pty id: which agent, and — for agents
 *  without a directly readable idle title, such as Kimi — what it is doing,
 *  read the way the strip reads them: the activity guess, held through the
 *  gaps the same way. Claude and omp panes carry no state here: they say what
 *  they are doing in their own title, which xterm hands each pane directly
 *  (see Terminals), and that is both sooner and steadier than a poll. A daemon
 *  from before the rows carried ids reports nothing here. */
export function useAgentPanes(): Record<string, AgentPane> {
  const [panes, setPanes] = useState<Record<string, AgentPane>>({});
  useEffect(() => {
    // when each pane last read as working — the latch
    const held: Record<string, number> = {};
    return subscribe((stats) => {
      const now = Date.now();
      const next: Record<string, AgentPane> = {};
      for (const s of stats) {
        const agent = agentOf(s);
        if (!s.id || !agent || !s.running) continue;
        if (TITLED.includes(agent)) {
          next[s.id] = { agent, state: null };
          continue;
        }
        if (isWorking(s)) held[s.id] = now;
        else if (!(held[s.id] && now - held[s.id] < WORKING_HOLD_MS)) delete held[s.id];
        next[s.id] = { agent, state: held[s.id] ? "working" : "done" };
      }
      for (const id of Object.keys(held)) if (!next[id]?.state) delete held[id];
      setPanes((prev) => (samePanes(prev, next) ? prev : next));
    });
  }, []);
  return panes;
}

const sameRecipes = (a: Record<string, AgentResume>, b: Record<string, AgentResume>) => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((id) => {
    const x = a[id];
    const y = b[id];
    return y && x.agent === y.agent && x.id === y.id && x.cwd === y.cwd;
  });
};

/** Native conversation ids for this project's live terminal panes. Saved
 *  recipes seed the cold-start path; daemon polls then keep them current. */
export function useAgentSessions(root: string, saved: Record<string, AgentResume>, paneIds: string[]) {
  const [recipes, setRecipes] = useState(saved);
  const live = paneIds.join("\0");
  useEffect(() => {
    const panes = new Set(live ? live.split("\0") : []);
    return subscribe((stats) => {
      setRecipes((prev) => {
        const next = Object.fromEntries(Object.entries(prev).filter(([id]) => panes.has(id)));
        for (const s of stats) {
          if (!s.id || s.cwd !== root || !panes.has(s.id) || s.resume === undefined) continue;
          if (!s.running || s.resume === null) delete next[s.id];
          else next[s.id] = s.resume;
        }
        return sameRecipes(prev, next) ? prev : next;
      });
    });
  }, [root, live]);
  return recipes;
}

export interface AgentRow {
  agent: Agent;
  /** where its conversation lives — a ticket's worktree, when the agent was
   *  started in one. Null when the daemon couldn't name the conversation. */
  cwd: string | null;
  /** the daemon's own reading, latched the way the strip's is. The board
   *  falls back on it for a pane whose lamp has nothing to go on yet: one
   *  reattached while its agent sat idle has been sent no title since. */
  working: boolean;
}

const sameRows = (a: Record<string, AgentRow>, b: Record<string, AgentRow>) => {
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (k) => b[k] && a[k].agent === b[k].agent && a[k].cwd === b[k].cwd && a[k].working === b[k].working
    )
  );
};

/** Every pane holding an agent, by pty id, for a reader that wants the agent
 *  whatever kind it is — the board. Off the same shared poll as the rest. */
export function useAgentRows(on: boolean): Record<string, AgentRow> {
  const [rows, setRows] = useState<Record<string, AgentRow>>({});
  useEffect(() => {
    if (!on) return;
    const held: Record<string, number> = {};
    return subscribe((stats) => {
      const now = Date.now();
      const next: Record<string, AgentRow> = {};
      for (const s of stats) {
        const agent = agentOf(s);
        if (!s.id || !agent || !s.running) continue;
        if (isWorking(s)) held[s.id] = now;
        else if (!(held[s.id] && now - held[s.id] < WORKING_HOLD_MS)) delete held[s.id];
        next[s.id] = { agent, cwd: s.resume?.cwd ?? null, working: !!held[s.id] };
      }
      for (const id of Object.keys(held)) if (!next[id]) delete held[id];
      setRows((prev) => (sameRows(prev, next) ? prev : next));
    });
  }, [on]);
  return rows;
}
