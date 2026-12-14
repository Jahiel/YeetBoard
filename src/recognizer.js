// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Jahiel

import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import readline from 'node:readline';
import { ROOT } from './config.js';
import { log } from './log.js';

const AUDIO = 1;
const END = 2;
const CONFIG = 3;
const EVENTS = new Set(['result', 'melody', 'melody_score']); // worker messages re-emitted as is

/** Copy of a map received from a worker, without Object.prototype: a key like "constructor" is just a key. */
const dict = (obj) => Object.assign(Object.create(null), obj);

/** One Python worker process (recognizer/worker.py), auto-restarted. Emits every JSON message as 'message'. */
class Worker extends EventEmitter {
  constructor(pythonBin, args, label) {
    super();
    this.pythonBin = pythonBin;
    this.args = args;
    this.label = label;
    this.config = null;
    this.ready = false;
    this.restarts = 0;
    this.stopping = false;
  }

  start() {
    const script = path.join(ROOT, 'recognizer', 'worker.py');
    this.ready = false;
    this.proc = spawn(this.pythonBin, ['-u', script, ...this.args], { stdio: ['pipe', 'pipe', 'inherit'] });
    this.proc.stdin.on('error', () => {});
    readline.createInterface({ input: this.proc.stdout }).on('line', (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return log.warn(`[${this.label}] ${line}`);
      }
      if (!msg || typeof msg !== 'object') return log.warn(`[${this.label}] ${line}`);
      if (msg.type === 'ready') {
        this.ready = true;
        this.restarts = 0;
        log.info(`Worker ready: ${this.label}`);
        if (this.config) this.#frame(CONFIG, '', this.config);
      } else if (msg.type === 'log') {
        log.warn(`[${this.label}] ${msg.msg}`);
      } else {
        this.emit('message', msg);
      }
    });
    this.proc.on('exit', (code, signal) => {
      this.ready = false;
      if (this.stopping) return;
      const delay = Math.min(30_000, 1000 * 2 ** this.restarts++);
      log.error(`Worker ${this.label} exited (${code ?? signal}), restarting in ${delay / 1000}s`);
      setTimeout(() => this.start(), delay);
    });
    this.proc.on('error', (err) => log.error(`Cannot start ${this.pythonBin}: ${err.message}`));
  }

  configure(obj) {
    this.config = Buffer.from(JSON.stringify(obj), 'utf8');
    if (this.ready) this.#frame(CONFIG, '', this.config);
  }

  feed(userId, pcm) {
    if (this.ready) this.#frame(AUDIO, userId, pcm);
  }

  end(userId) {
    if (this.ready) this.#frame(END, userId, Buffer.alloc(0));
  }

  stop() {
    this.stopping = true;
    this.proc?.kill();
  }

  #frame(type, id, payload) {
    const idBuf = Buffer.from(id, 'ascii');
    const head = Buffer.alloc(6 + idBuf.length);
    head[0] = type;
    head[1] = idBuf.length;
    idBuf.copy(head, 2);
    head.writeUInt32BE(payload.length, 2 + idBuf.length);
    this.proc.stdin.write(head);
    if (payload.length) this.proc.stdin.write(payload);
  }
}

/**
 * All analysers: one Vosk worker per language + one melody worker. Audio is broadcast to each.
 * Events: 'result' {lang,user,final,text,words}, 'melody' {user,sound,distance},
 *         'melody_score' {user,scores}, 'status' (after any worker reported its config)
 */
export class RecognizerPool extends EventEmitter {
  constructor(config) {
    super();
    this.config = config;
    this.speech = new Map(); // lang -> Worker
    this.grammar = Object.create(null); // lang -> {active, missing}
    this.melodyStatus = { loaded: {}, errors: [] };
    this.hasMelodies = false;

    for (const [lang, modelPath] of Object.entries(config.models)) {
      const w = new Worker(config.pythonBin, ['speech', modelPath, lang], `speech:${lang}`);
      w.on('message', (msg) => this.#onMessage(msg));
      this.speech.set(lang, w);
    }
    this.melody = config.melodyEnabled ? new Worker(config.pythonBin, ['melody'], 'melody') : null;
    this.melody?.on('message', (msg) => this.#onMessage(msg));
  }

  get languages() {
    return [...this.speech.keys()];
  }

  start() {
    for (const w of this.speech.values()) w.start();
    this.melody?.start();
  }

  stop() {
    for (const w of this.speech.values()) w.stop();
    this.melody?.stop();
  }

  /** Push the sound base to every worker. */
  configure(library) {
    for (const [lang, w] of this.speech) {
      w.configure({ phrases: library.phrasesFor(lang), use_grammar: this.config.useGrammar });
    }
    if (this.melody) {
      const melodies = library.melodySpecs();
      this.hasMelodies = melodies.length > 0;
      this.melody.configure({
        melodies,
        min_steadiness: this.config.melodyMinSteadiness,
        debug: this.config.logMelodyScores,
      });
    }
  }

  feed(userId, pcm) {
    if (!pcm.length) return;
    for (const w of this.speech.values()) w.feed(userId, pcm);
    if (this.hasMelodies) this.melody.feed(userId, pcm);
  }

  end(userId) {
    for (const w of this.speech.values()) w.end(userId);
    if (this.hasMelodies) this.melody.end(userId);
  }

  /**
   * Keywords that no worker can hear. keyword = {text, lang|null}
   * @returns {Record<string, string>} display text -> reason
   */
  missingKeywords(library) {
    const out = Object.create(null);
    for (const s of library.sounds) {
      for (const k of s.keywords) {
        if (k.lang && !this.speech.has(k.lang)) {
          out[k.display] = `no "${k.lang}" speech model configured`;
          continue;
        }
        const langs = k.lang ? [k.lang] : this.languages;
        const heard = langs.some((l) => this.grammar[l]?.active.includes(k.text));
        const known = langs.every((l) => this.grammar[l]); // all relevant workers reported
        if (known && !heard) {
          const words = new Set(langs.flatMap((l) => this.grammar[l]?.missing[k.text] ?? []));
          out[k.display] = `not in the ${langs.join('/')} vocabulary: ${[...words].join(', ')}`;
        }
      }
    }
    return out;
  }

  #onMessage(msg) {
    switch (msg.type) {
      case 'grammar':
        this.grammar[msg.lang] = { active: msg.active, missing: dict(msg.missing) };
        this.emit('status');
        break;
      case 'melody_config':
        this.melodyStatus = { loaded: dict(msg.loaded), errors: msg.errors };
        this.emit('status');
        break;
      default:
        // Only known events: emitting e.g. "error" without a listener would crash the bot.
        if (EVENTS.has(msg.type)) this.emit(msg.type, msg);
        else log.warn(`Ignoring unknown worker message type ${String(JSON.stringify(msg.type)).slice(0, 40)}`);
    }
  }
}
