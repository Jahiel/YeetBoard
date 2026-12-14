import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { log } from './log.js';

export const AUDIO_EXTENSIONS = ['.mp3', '.ogg', '.opus', '.wav', '.flac', '.m4a', '.webm'];
const NOTE_LIST = /^\s*([A-Ga-g][#b]?-?\d(:[\d.]+)?\s+)+[A-Ga-g][#b]?-?\d(:[\d.]+)?\s*$/;

/** Lowercase, unify apostrophes, strip punctuation, collapse spaces. */
export function normalize(text) {
  return String(text)
    .toLowerCase()
    .replace(/[’`´]/g, "'")
    .replace(/[^\p{L}\p{N}' -]/gu, ' ')
    .replace(/[-\s]+/g, ' ')
    .trim();
}

/** "en:game over" -> {lang:'en', text:'game over'}; "incroyable" -> {lang:null, ...} (any language) */
export function parseKeyword(raw) {
  const m = String(raw).match(/^\s*([a-z]{2,3})\s*:\s*(.+)$/i);
  const lang = m ? m[1].toLowerCase() : null;
  const text = normalize(m ? m[2] : raw);
  return text ? { lang, text, display: lang ? `${lang}:${text}` : text } : null;
}

/**
 * The sound base: sounds/sounds.json + the audio files next to it.
 * The file is watched, so edits are picked up live (no restart needed). Emits 'change'.
 */
export class SoundLibrary extends EventEmitter {
  constructor(dir, { melodyThreshold = 0.6 } = {}) {
    super();
    this.dir = dir;
    this.file = path.join(dir, 'sounds.json');
    this.melodyThreshold = melodyThreshold;
    this.sounds = [];
  }

  load() {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      if (!fs.existsSync(this.file)) this.#write([]);
      const list = this.#readRaw();
      const seen = new Set();
      this.sounds = [];
      for (const s of list) {
        const name = String(s.name ?? '').trim();
        const keywords = (s.keywords ?? []).map(parseKeyword).filter(Boolean);
        const melodies = (s.melodies ?? []).map((m) => this.#parseMelody(m)).filter(Boolean);
        if (!name || !s.file) {
          log.warn(`sounds.json: skipping entry without name/file: ${JSON.stringify(s)}`);
          continue;
        }
        if (!keywords.length && !melodies.length) log.warn(`sounds.json: "${name}" has no keyword or melody yet (use /learn)`);
        if (seen.has(name)) {
          log.warn(`sounds.json: duplicate name "${name}", skipping`);
          continue;
        }
        const filePath = path.resolve(this.dir, s.file);
        if (!fs.existsSync(filePath)) log.warn(`sounds.json: "${name}" file not found: ${s.file}`);
        seen.add(name);
        this.sounds.push({
          name,
          file: s.file,
          filePath,
          keywords,
          melodies,
          melodyThreshold: s.melody_threshold ?? this.melodyThreshold,
          volume: s.volume ?? 1,
          cooldown: s.cooldown,
          enabled: s.enabled !== false,
        });
      }
      const nMel = this.sounds.reduce((n, s) => n + s.melodies.length, 0);
      log.info(`Loaded ${this.sounds.length} sound(s), ${this.sounds.reduce((n, s) => n + s.keywords.length, 0)} keyword(s), ${nMel} melody reference(s)`);
      this.emit('change');
    } catch (err) {
      log.error(`Could not load ${this.file}: ${err.message} (keeping previous sounds)`);
    }
  }

  #parseMelody(m) {
    if (typeof m === 'string') {
      if (NOTE_LIST.test(m)) return { notes: m.trim(), bpm: 100 };
      m = { file: m };
    }
    if (m?.notes) return { notes: String(m.notes), bpm: Number(m.bpm ?? 100) };
    if (m?.file) {
      const file = path.resolve(this.dir, m.file);
      if (!fs.existsSync(file)) {
        log.warn(`sounds.json: melody reference not found: ${m.file}`);
        return null;
      }
      return { file };
    }
    return null;
  }

  watch() {
    let timer;
    fs.watch(this.dir, (_evt, filename) => {
      if (filename && filename !== 'sounds.json') return;
      clearTimeout(timer);
      timer = setTimeout(() => this.load(), 300);
    });
  }

  /** Phrases the recognizer for `lang` should listen for. */
  phrasesFor(lang) {
    const out = new Set();
    for (const s of this.sounds) {
      if (!s.enabled) continue;
      for (const k of s.keywords) if (!k.lang || k.lang === lang) out.add(k.text);
    }
    return [...out];
  }

  melodySpecs() {
    return this.sounds
      .filter((s) => s.enabled && s.melodies.length)
      .map((s) => ({ sound: s.name, threshold: s.melodyThreshold, templates: s.melodies }));
  }

  get(name) {
    return this.sounds.find((s) => s.name === name);
  }

  /**
   * Which sounds a transcript triggers.
   * @param words [{word, conf}] for final results, null for partial results
   * @param lang language of the recognizer that produced the text
   */
  match(text, words, minConfidence, lang) {
    const tokens = words?.length ? words.map((w) => normalize(w.word)) : normalize(text).split(' ');
    const confs = words?.length ? words.map((w) => w.conf) : tokens.map(() => 1);
    const hits = [];
    for (const sound of this.sounds) {
      if (!sound.enabled) continue;
      for (const kw of sound.keywords) {
        if (kw.lang && lang && kw.lang !== lang) continue;
        const kwTokens = kw.text.split(' ');
        for (let i = 0; i + kwTokens.length <= tokens.length; i++) {
          if (kwTokens.every((t, j) => tokens[i + j] === t)) {
            const conf = kwTokens.reduce((sum, _t, j) => sum + confs[i + j], 0) / kwTokens.length;
            if (conf >= minConfidence) hits.push({ sound, keyword: kw.display, conf, index: i });
          }
        }
      }
    }
    return hits.sort((a, b) => a.index - b.index);
  }

  // ---- editing (slash commands) -------------------------------------------

  add({ name, keywords, fileName, data, volume, cooldown }) {
    const raw = this.#readRaw();
    if (raw.some((s) => s.name === name)) throw new Error(`a sound named "${name}" already exists`);
    fs.writeFileSync(path.join(this.dir, fileName), data);
    const entry = { name, file: fileName, keywords };
    if (volume !== undefined && volume !== null) entry.volume = volume;
    if (cooldown !== undefined && cooldown !== null) entry.cooldown = cooldown;
    raw.push(entry);
    this.#write(raw);
    this.load();
  }

  /** Save a hummed reference (WAV bytes or uploaded file) and attach it to a sound. */
  addMelody(name, fileName, data) {
    const raw = this.#readRaw();
    const entry = raw.find((s) => s.name === name);
    if (!entry) throw new Error(`no sound named "${name}"`);
    fs.mkdirSync(path.join(this.dir, 'melodies'), { recursive: true });
    const rel = `melodies/${fileName}`;
    fs.writeFileSync(path.join(this.dir, rel), data);
    entry.melodies = [...(entry.melodies ?? []), rel];
    this.#write(raw);
    this.load();
    return rel;
  }

  /** Remove all melody references of a sound (files deleted). */
  clearMelodies(name) {
    const raw = this.#readRaw();
    const entry = raw.find((s) => s.name === name);
    if (!entry) throw new Error(`no sound named "${name}"`);
    for (const m of entry.melodies ?? []) {
      const f = typeof m === 'string' ? m : m.file;
      if (f && f.startsWith('melodies/')) fs.rmSync(path.join(this.dir, f), { force: true });
    }
    const n = (entry.melodies ?? []).length;
    delete entry.melodies;
    this.#write(raw);
    this.load();
    return n;
  }

  remove(name, deleteFile = true) {
    const raw = this.#readRaw();
    const entry = raw.find((s) => s.name === name);
    if (!entry) throw new Error(`no sound named "${name}"`);
    this.#write(raw.filter((s) => s !== entry));
    if (deleteFile && !raw.some((s) => s !== entry && s.file === entry.file)) {
      fs.rmSync(path.resolve(this.dir, entry.file), { force: true });
    }
    for (const m of entry.melodies ?? []) {
      const f = typeof m === 'string' ? m : m.file;
      if (f && f.startsWith('melodies/')) fs.rmSync(path.join(this.dir, f), { force: true });
    }
    this.load();
  }

  #readRaw() {
    const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    return Array.isArray(data) ? data : data.sounds ?? [];
  }

  #write(list) {
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ sounds: list }, null, 2) + '\n');
    fs.renameSync(tmp, this.file);
  }
}
