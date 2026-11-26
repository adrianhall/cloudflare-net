// Process helpers with hard timeouts. Every child is started in its own process group (detached) and is killed by PID
// (the whole group), never by name.
import { spawn, spawnSync } from "node:child_process";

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
