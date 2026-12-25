/**
 * Which tmux server a session is in, and the command lines that reach it.
 *
 * Interactive runs live on a tmux server of lofiwave's own (`tmux -L lofiwave`), and their agents don't get $TMUX. An
 * agent that experiments with tmux and cleans up with `tmux kill-server` then ends its own server or the person's
 * default one, not every session here. $TMUX has to go as well: tmux follows it before TMUX_TMPDIR, so a "scratch"
 * server set up with TMUX_TMPDIR alone was really ours.
 *
 * A run records its socket (meta.tmux_socket). Runs started before this have none and are on the default server.
 */
import { db } from "./db";

export const TMUX_SOCKET = "lofiwave";

const sockets = new Map<string, string>();
/** The socket name of one of our sessions ("ac-4" or its target "=ac-4:"); "" is tmux's default server. */
export function socketOf(session: string): string {
  const id = /^=?ac-(\d+):?$/.exec(session)?.[1];
  if (!id) return "";                                    // a pane that isn't ours, e.g. "%12"
  const known = sockets.get(id);
  if (known !== undefined) return known;
  const row = db.query<{ socket: string | null }, [number]>("SELECT json_extract(meta, '$.tmux_socket') AS socket FROM runs WHERE id = ?").get(Number(id));
  const socket = row?.socket ?? "";
  if (row) sockets.set(id, socket);
  return socket;
}

/** `tmux` with the flag for the server `session` is in. Every tmux command about a session starts with this. */
export function tmuxFor(session: string, bin = "tmux"): string[] {
  const socket = socketOf(session);
  return socket ? [bin, "-L", socket] : [bin];
}

/** What a person types to attach to a session. */
export const attachCommand = (session: string) => [...tmuxFor(session), "attach", "-t", session].join(" ");
