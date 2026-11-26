// Process helpers with hard timeouts. Every child is started in its own process group (detached) and is killed by PID
// (the whole group), never by name.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";

/**
 * Environment variable naming a file that collects the process groups started by `startProcess` (one PID per line). The CI runner sets it
 * for every step and kills every registered group when the step ends or times out, so a test that starts `cf dev` cannot leak it even if
 * the test process itself is killed.
 */
export const PGID_FILE_ENV = "CFW_PGID_FILE";

/**
 * Identity of a live process: start time and command line (`ps -o lstart=,command= -p`). Recorded at registration and compared before a kill,
 * so a PID that the OS has since reused for an unrelated process is never signalled. Empty when the process is gone.
 * @param {number} pid
 */
export function processFingerprint(pid) {
  const r = spawnSync("ps", ["-o", "lstart=,command=", "-p", String(pid)], { encoding: "utf8", timeout: 10000 });
  return r.status === 0 ? r.stdout.trim().replace(/\s+/g, " ") : "";
}

/** @param {number | undefined} pid */
function registerGroup(pid) {
  const file = process.env[PGID_FILE_ENV];
  if (file && pid) appendFileSync(file, `${pid}\t${processFingerprint(pid)}\n`);
}

/** True while a process group (started with detached:true) still has members. @param {number} pid */
function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Kills every process group registered in `file` by PID. Returns the groups that were still alive (leaks).
 * @param {string} file
 * @returns {number[]}
 */
export function killRegisteredGroups(file) {
  if (!existsSync(file)) return [];
  /** @type {Map<number, string>} */
  const registered = new Map();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const [pidText, ...rest] = line.split("\t");
    const pid = Number(pidText);
    if (Number.isInteger(pid) && pid > 1 && !registered.has(pid)) registered.set(pid, rest.join("\t"));
  }
  // A group leader is only signalled when its start time and command still match what was registered (PID reuse safety). A leader that is
  // gone but whose group still has members (stragglers) has no process to compare: those are signalled as before.
  const alive = [...registered].filter(([pid, fingerprint]) => {
    if (!groupAlive(pid)) return false;
    const now = processFingerprint(pid);
    return now === "" || (fingerprint !== "" && now === fingerprint);
  }).map(([pid]) => pid);
  for (const pid of alive) killTree(pid);
  return alive;
}

/**
 * Runs a command to completion with a hard timeout; on timeout the whole process group is killed.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string, timeoutMs: number, env?: NodeJS.ProcessEnv, echo?: boolean }} o
 * @returns {Promise<{ code: number | null, timedOut: boolean, output: string }>}
 */
export function runCommand(cmd, args, { cwd, timeoutMs, env, echo = false }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    registerGroup(child.pid);
    let output = "";
    let timedOut = false;
    const onData = (/** @type {Buffer} */ d) => {
      const s = d.toString();
      output += s;
      if (echo) process.stdout.write(s);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
    }, timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ code: -1, timedOut, output: output + String(e) });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      killTree(child.pid); // stragglers of the group
      resolve({ code, timedOut, output });
    });
  });
}

/** Kills a process group started with detached:true, by PID. @param {number | undefined} pid */
export function killTree(pid) {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // already gone
  }
}

/**
 * Starts a long-running process (for example `cf dev`) and returns a handle that waits for a log line and stops the group.
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv }} o
 */
export function startProcess(cmd, args, { cwd, env } = {}) {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  registerGroup(child.pid);
  let output = "";
  /** @type {Set<() => void>} */
  const listeners = new Set();
  const onData = (/** @type {Buffer} */ d) => {
    output += d.toString();
    for (const l of [...listeners]) l();
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);
  let exited = false;
  child.on("close", () => {
    exited = true;
    for (const l of [...listeners]) l();
  });
  return {
    pid: child.pid,
    get output() {
      return output;
    },
    /** Resolves when the pattern appears in the output; rejects on timeout or exit. @param {RegExp} pattern @param {number} timeoutMs */
    waitFor(pattern, timeoutMs) {
      return new Promise((resolve, reject) => {
        const check = () => {
          const m = pattern.exec(output);
          if (m) {
            clearTimeout(timer);
            listeners.delete(check);
            resolve(m);
          } else if (exited) {
            clearTimeout(timer);
            listeners.delete(check);
            reject(new Error(`process exited before ${pattern} appeared:\n${output.slice(-2000)}`));
          }
        };
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(new Error(`timed out after ${timeoutMs} ms waiting for ${pattern}:\n${output.slice(-2000)}`));
        }, timeoutMs);
        listeners.add(check);
        check();
      });
    },
    stop() {
      killTree(child.pid);
    },
  };
}

/** Lists processes of this machine whose command contains `fragment` (diagnostics only; never used to kill). @param {string} fragment */
export function listProcesses(fragment) {
  const r = spawnSync("ps", ["-axo", "pid,ppid,command"], { encoding: "utf8", timeout: 10000 });
  return r.stdout.split("\n").filter((l) => l.includes(fragment));
}
