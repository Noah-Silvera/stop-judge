// Live delivery needs a host adapter that can put a signed message into a running session; this plugin ships none.
export async function writeSessionDirective() {
  throw new Error('live delivery is not available: this plugin runs in shadow mode');
}
