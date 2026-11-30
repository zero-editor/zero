import { useEffect, useState } from "react";
import type { Agent } from "./api";

/**
 * What each terminal pane can say about itself to something that isn't a
 * terminal: its title, the bottom of its screen, and what its agent is doing.
 *
 * The board is the reader. It sits in an editor tab and has no relationship to
 * the panes — the same shape as `termFocus`, and module-level for the same
 * reason: a provider threaded from the terminal grid to a document view would
 * be plumbing through four components that have no use for it.
 *
 * Everything here is read from the frontend's own xterm, never asked of the
 * daemon. The statusline is already on this side of the socket, and a new
 * question for the daemon is a protocol bump, which costs every open session
 * once (see CLAUDE.md) — a steep price for text we are already holding.
 */

export type PaneLamp = "working" | "done" | "seen";

interface Entry {
  root: string;
  title: string;
  /** the last rows of the screen, read on demand — never cached, because the
   *  terminal repaints far more often than anyone asks */
  tail: () => string;
  lamp: PaneLamp | null;
  agent: Agent | null;
}

const panes = new Map<string, Entry>();

/** A pane exists. Returns its undo, for the same effect that made it. */
export function registerPane(id: string, root: string, tail: () => string): () => void {
  panes.set(id, { root, title: "", tail, lamp: null, agent: null });
  return () => {
    panes.delete(id);
  };
}

export function setPaneTitle(id: string, title: string) {
  const p = panes.get(id);
  if (p) p.title = title;
}

/** The grid's own reading of every pane it holds — the lamp it draws and the
 *  agent the daemon says is under it. Written whole each time either changes,
 *  so a pane that stopped holding an agent stops saying it does. */
export function setPaneAgents(
  ids: string[],
  lamps: Record<string, PaneLamp>,
  agents: Record<string, { agent: Agent }>,
) {
  for (const id of ids) {
    const p = panes.get(id);
    if (!p) continue;
    p.lamp = lamps[id] ?? null;
    p.agent = agents[id]?.agent ?? null;
  }
}

export interface PaneSnapshot {
  id: string;
  title: string;
  tail: string;
  lamp: PaneLamp | null;
  agent: Agent | null;
}

const snapshot = (root: string): PaneSnapshot[] =>
  [...panes]
    .filter(([, p]) => p.root === root)
    .map(([id, p]) => ({ id, title: p.title, tail: p.tail(), lamp: p.lamp, agent: p.agent }));

/**
 * A project's panes, re-read once a second while `on`.
 *
 * Polled rather than pushed: the statusline changes with every repaint and
 * nothing downstream wants that rate, and a board that is a second behind a
 * terminal you can also see is not behind in any way that matters. An
 * unchanged reading is the same array, so a quiet second renders nothing.
 */
export function usePanes(root: string, on: boolean): PaneSnapshot[] {
  const [list, setList] = useState<PaneSnapshot[]>(() => (on ? snapshot(root) : []));
  useEffect(() => {
    if (!on) return;
    const read = () => {
      const next = snapshot(root);
      setList((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    read();
    const t = window.setInterval(read, 1000);
    return () => window.clearInterval(t);
  }, [root, on]);
  return list;
}

/* ---------- bringing a pane forward ----------
   The other direction: a row on the board is a way back to its session. The
   workspace owns the panes — whether the terminals are showing at all, which
   one is focused — so the board asks and the workspace that holds the pane
   answers. */

type Reveal = (id: string) => void;
const revealers = new Set<Reveal>();

export function onRevealPane(fn: Reveal): () => void {
  revealers.add(fn);
  return () => {
    revealers.delete(fn);
  };
}

export function revealPane(id: string) {
  for (const fn of revealers) fn(id);
}

/* ---------- the board's helper ----------
   A Claude session that sits beside the board and is talked to like any
   other — because it is one: a real terminal pane, so it has scrollback,
   survives a restart, resumes after a cold start and wears the same lamp.
   The board asks for it; the workspace, which owns panes, seats it. */

type Helper = (root: string, boot: string, say?: string) => void;
const helpers = new Set<Helper>();

export function onOpenHelper(fn: Helper): () => void {
  helpers.add(fn);
  return () => {
    helpers.delete(fn);
  };
}

/** `boot` starts the helper when there is none. `say` is what to put in
 *  front of one already running — pasted at its prompt and not submitted,
 *  the rule for everything this app types into a session: the last word
 *  before an agent acts belongs to the person. */
export function openHelper(root: string, boot: string, say?: string) {
  for (const fn of helpers) fn(root, boot, say);
}
