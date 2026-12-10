// Markers in the daemon's scrollback replay (OSC 7502, see harbor-daemon session.rs).

/** `size;<cols>;<rows>` of the daemon's replay OSC 7502. */
export function replaySize(data: string): { cols: number; rows: number } | null {
  const m = /^size;(\d{1,4});(\d{1,4})$/.exec(data);
  if (!m) return null;
  const cols = Number(m[1]);
  const rows = Number(m[2]);
  return cols > 0 && rows > 0 ? { cols, rows } : null;
}
