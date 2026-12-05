// Parallel game runner: a worker_threads pool executing serializable runGame job specs. Each worker imports
// runGame/getMap/createStrategy itself, so results are bit-identical to running the same jobs in-process.
//
// Job spec (structured-clone safe — no functions/factories):
//   { mapKind, mapSeed?=seed, lineup: [{ strategy, params, label, latency?, procMs? }], seed, rules, auction, auctionMode,
//     knownTicks, latency, checkViews, tickIntervalMs, log: 'none'|'error'|'all' }

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import os from 'node:os';
import { runGame } from './game.mjs';
import { getMap } from './maps.mjs';

export const defaultWorkers = () => Math.max(1, (os.availableParallelism?.() ?? os.cpus().length) - 1);

const logger = (mode) => (mode === 'all' || mode === 'error'
  ? (level, msg) => { if (mode === 'all' || level === 'error') process.stderr.write(`${level.toUpperCase().padEnd(5)} ${msg}\n`); }
  : () => {});

/** Run one job spec in the current thread. */
export function runJob(job) {
  const { mapKind, mapSeed, log, ...rest } = job;
  return runGame({ ...rest, map: getMap(mapKind, mapSeed ?? job.seed), log: logger(log) });
}

/**
 * First map kind in `chain` that getMap accepts (e.g. ['suite:comp20', 'gen:20', 'random']). Prints a warning
 * when falling back. Map kinds may not exist yet (built concurrently by the map owner).
 */
export function resolveMapKind(chain, { seed = 1, warn = (m) => process.stderr.write(`WARN ${m}\n`) } = {}) {
  const list = Array.isArray(chain) ? chain : [chain];
  const failures = [];
  for (const kind of list) {
    try {
      getMap(kind, seed);
      if (failures.length) warn(`map ${failures.join(', ')} unavailable → using '${kind}'`);
      return kind;
    } catch (e) {
      failures.push(`'${kind}' (${String(e?.message ?? e).split('\n')[0].slice(0, 80)})`);
    }
  }
  throw new Error(`no usable map in ${list.join(' → ')}: ${failures.join('; ')}`);
}

/**
 * Run all jobs; returns results in job order. workers ≤ 1 → in-process (serial).
 * onResult(i, result) is called as results arrive (completion order when parallel).
 */
export function runJobs(jobs, { workers = defaultWorkers(), onResult } = {}) {
  const n = Math.min(Math.max(1, workers | 0), jobs.length);
  if (n <= 1) {
    const out = [];
    for (let i = 0; i < jobs.length; i++) {
      out.push(runJob(jobs[i]));
      onResult?.(i, out[i]);
    }
    return Promise.resolve(out);
  }
  return new Promise((resolve, reject) => {
    const out = new Array(jobs.length);
    const pool = [];
    let next = 0;
    let done = 0;
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      for (const w of pool) w.terminate();
      if (error) reject(error); else resolve(out);
    };
    const feed = (w) => {
      if (next < jobs.length) { const i = next++; w.postMessage({ i, job: jobs[i] }); }
    };
    for (let k = 0; k < n; k++) {
      const w = new Worker(new URL(import.meta.url), { workerData: { spiceSimWorker: true } });
      pool.push(w);
      w.on('message', ({ i, result, error }) => {
        if (settled) return;
        if (error) { finish(new Error(`job ${i} failed in worker: ${error}`)); return; }
        out[i] = result;
        onResult?.(i, result);
        if (++done === jobs.length) finish();
        else feed(w);
      });
      w.on('error', (e) => finish(e));
      w.on('exit', (code) => { if (!settled) finish(new Error(`worker exited early (code ${code})`)); });
      feed(w);
    }
  });
}

if (!isMainThread && workerData?.spiceSimWorker) {
  parentPort.on('message', ({ i, job }) => {
    try {
      parentPort.postMessage({ i, result: runJob(job) });
    } catch (e) {
      parentPort.postMessage({ i, error: e?.stack ?? String(e) });
    }
  });
}
