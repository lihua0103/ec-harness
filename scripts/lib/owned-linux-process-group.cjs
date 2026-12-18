'use strict';
const { ChildProcess } = require('node:child_process');
const { readFileSync } = require('node:fs');

// Linux setsid via spawn({detached:true}). A PGID alone does not prove ownership.
// Field 2 (comm) can include spaces and parentheses, so locate its final delimiter.
function ownedLeader(pid) {
  if (process.platform !== 'linux' || !Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (!stat.startsWith(`${pid} (`) || ['Z', 'X', 'x'].includes(fields[0])
        || Number(fields[1]) !== process.pid || Number(fields[2]) !== pid || Number(fields[3]) !== pid
        || !/^\d+$/.test(fields[19])) return null;
    return fields[19]; // starttime, kernel clock ticks since boot
  } catch { return null; }
}

function trackOwnedGroup(child) {
  if (!(child instanceof ChildProcess)) throw new TypeError('Expected a direct ChildProcess');
  const pid = child.pid;
  const start = ownedLeader(pid);
  let sent = false;
  function isCurrent() {
    return start !== null && child.pid === pid && child.exitCode === null && child.signalCode === null
      && ownedLeader(pid) === start;
  }
  function terminate() {
    if (sent || !isCurrent()) return false;
    // Synchronous recheck + kill: the caller's uncollected child keeps its PID
    // reserved until libuv reaps it. Do not fall back to killing a raw PID.
    try {
      process.kill(-pid, 'SIGKILL');
      sent = true;
      return true;
    } catch { return false; }
  }
  return Object.freeze({ pid, isCurrent, terminate });
}

module.exports = { trackOwnedGroup };
