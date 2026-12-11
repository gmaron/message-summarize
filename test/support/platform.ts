import { readFileSync } from 'node:fs'

// Platform switches for the tests. POSIX file modes, `chmod`, `getuid` and shebang scripts do not exist (or do not mean
// the same) on Windows, so the tests that check them are skipped there and keep running on Linux and macOS.
export const isWindows = process.platform === 'win32'

/**
 * Whether a process with this pid is still running. A zombie (exited, not yet reaped) does not count: a grandchild whose
 * parent died is reparented to PID 1, and in a container whose PID 1 does not reap orphans (no `--init`) it stays a
 * zombie, which `process.kill(pid, 0)` still finds. On Linux the state is read from /proc; elsewhere the signal check.
 */
export function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0)
  } catch {
    return false
  }
  if (process.platform !== 'linux') return true
  try {
    // The state is the field after the command, which is in parentheses and may hold spaces.
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z'
  } catch {
    return false
  }
}
