// The one delivery path for a stop-triage verdict .
// Fixed order: re-stat, receipt, signed directive, record. Every step before the directive fails closed: the
// session is left with the owner and nothing is written. The record step runs after the directive landed, so its
// failure is reported but cannot undo the delivery.
//
//   restat():  returns a truthy reason string when the world moved (owner answered, transcript grew) -> abort.
//              Throwing also aborts.
//   receipt(): must post the owner-visible receipt. Throwing, or returning { ok: false }, aborts.
//   write(name, { action, text }): writes the signed directive (writeSessionDirective).
//   record():  best-effort bookkeeping after delivery.
//
// Returns { ok: true } | { ok: true, recordError } | { ok: false, stage, reason }.
const msg = (err) => (err instanceof Error ? err.message : String(err));

export async function deliverDirective({ name, action, text, restat, receipt, write, record }) {
  if (restat) {
    let moved;
    try { moved = await restat(); } catch (err) { return { ok: false, stage: 'restat', reason: msg(err) }; }
    if (moved) return { ok: false, stage: 'restat', reason: String(moved) };
  }
  if (receipt) {
    try {
      const r = await receipt();
      if (r && r.ok === false) return { ok: false, stage: 'receipt', reason: 'receipt-failed' };
    } catch (err) { return { ok: false, stage: 'receipt', reason: msg(err) }; }
  }
  try { await write(name, { action, text }); } catch (err) { return { ok: false, stage: 'directive', reason: msg(err) }; }
  if (record) {
    try { await record(); } catch (err) { return { ok: true, recordError: msg(err) }; }
  }
  return { ok: true };
}
