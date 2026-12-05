import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT } from '../config.js';
import { readStatus } from '../import/pipeline.js';
import { parseTime, zonedNow, addDays, intToIso } from '../util/time.js';
import { loadJson } from '../util/binio.js';
import { log } from '../util/log.js';

const HOUR = 3600 * 1000;

/**
 * Daily data update: at `update.dailyAt` (Europe/Prague) runs `scripts/import.js --update` in a child process.
 * The import validates the new version before switching data/current.json; afterwards `onDone` reloads the engine.
 * If the server was off at the scheduled time and the data is older than a day, the update runs shortly after start.
 */
export class Updater {
  constructor(cfg, { onDone } = {}) {
    this.cfg = cfg;
    this.onDone = onDone;
    this.child = null;
    this.startedAt = null;
    this.reason = null;
    this.lastExit = null;
    this.at = parseTime(cfg.update.dailyAt) ?? 4.5 * 3600;
    const now = zonedNow(cfg.timezone);
    this.lastDate = now.seconds >= this.at ? now.date : null;
    this.timer = null;
    this.logFile = path.join(cfg.paths.data, 'update.log');
  }

  start() {
    if (!this.cfg.update.enabled) return;
    this.timer = setInterval(() => this.tick(), 30 * 1000);
    this.timer.unref();
    const cur = loadJson(this.cfg.paths.current, null);
    const st = readStatus(this.cfg);
    const last = Date.parse(st.lastSuccess ?? cur?.activated ?? '') || 0;
    const today = zonedNow(this.cfg.timezone).date;
    if (cur && (Date.now() - last > 26 * HOUR || (cur.validTo && cur.validTo < today))) {
      setTimeout(() => this.run('catch-up'), 15 * 1000).unref();
    }
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
  }

  tick() {
    const now = zonedNow(this.cfg.timezone);
    if (now.seconds >= this.at && this.lastDate !== now.date) {
      this.lastDate = now.date;
      this.run('schedule');
    }
  }

  nextRun() {
    if (!this.cfg.update.enabled) return null;
    const now = zonedNow(this.cfg.timezone);
    const date = now.seconds < this.at && this.lastDate !== now.date ? now.date : addDays(now.date, 1);
    return `${intToIso(date)} ${this.cfg.update.dailyAt}`;
  }

  /** Starts the import child process; returns false when one is already running. */
  run(reason = 'manual') {
    if (this.child) return false;
    this.rotateLog();
    const out = fs.openSync(this.logFile, 'a');
    fs.writeSync(out, `\n=== ${new Date().toISOString()} update (${reason}) ===\n`);
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'import.js'), '--update'], {
      cwd: ROOT, env: process.env, stdio: ['ignore', out, out], windowsHide: true,
    });
    fs.closeSync(out);
    this.child = child;
    this.startedAt = new Date().toISOString();
    this.reason = reason;
    log(`update started (${reason}), pid ${child.pid}`);
    const done = (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.lastExit = { code, at: new Date().toISOString(), reason };
      log(`update finished with code ${code}`);
      this.onDone?.(code);
    };
    child.on('exit', (code) => done(code));
    child.on('error', (err) => { log(`update failed to start: ${err.message}`); done(-1); });
    return true;
  }

  rotateLog() {
    try {
      if (fs.existsSync(this.logFile) && fs.statSync(this.logFile).size > 2e6) fs.renameSync(this.logFile, `${this.logFile}.1`);
    } catch { /* keep logging into the old file */ }
  }

  state() {
    return {
      enabled: !!this.cfg.update.enabled, dailyAt: this.cfg.update.dailyAt, running: !!this.child,
      startedAt: this.child ? this.startedAt : null, reason: this.child ? this.reason : null, nextRun: this.nextRun(), lastExit: this.lastExit,
    };
  }
}
