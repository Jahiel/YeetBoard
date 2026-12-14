// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Jahiel

import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { log } from './log.js';

export const AUDIO_EXTENSIONS = ['.mp3', '.ogg', '.opus', '.wav', '.flac', '.m4a', '.webm'];
export const MAX_NAME_LENGTH = 40;
export const MAX_KEYWORDS = 20; // per sound
export const MAX_KEYWORD_LENGTH = 60; // characters, once normalized
export const MAX_MELODIES = 10; // tune references per sound: every hum is compared with each of them
const NOTE_LIST = /^\s*([A-Ga-g][#b]?-?\d(:[\d.]+)?\s+)+[A-Ga-g][#b]?-?\d(:[\d.]+)?\s*$/;

/** An error whose message is meant for the Discord user (any other error is logged, not shown). */
export class UserError extends Error {}

/** Lowercase, unify apostrophes, strip punctuation, collapse spaces. */
export function normalize(text) {
  return String(text)
    .toLowerCase()
    .replace(/[’`´]/g, "'")
    .replace(/[^\p{L}\p{N}' -]/gu, ' ')
    .replace(/[-\s]+/g, ' ')
    .trim();
}

/**
 * The sound name tidied up, or null if it is not valid: 1-40 letters, digits, spaces and - _ . ' starting with
 * a letter or a digit. Names end up in file names, logs and Discord messages, so nothing else is let in.
 */
export function cleanName(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const name = String(raw).normalize('NFC').replace(/[’`´]/g, "'").replace(/\s+/g, ' ').trim();
  return name.length <= MAX_NAME_LENGTH && /^[\p{L}\p{N}][\p{L}\p{N} _.'-]*$/u.test(name) ? name : null;
}

/** "en:game over" -> {lang:'en', text:'game over'}; "incroyable" -> {lang:null, ...} (any language) */
export function parseKeyword(raw) {
  const m = String(raw).match(/^\s*([a-z]{2,3})\s*:\s*(.+)$/i);
  const lang = m ? m[1].toLowerCase() : null;
  const text = normalize(m ? m[2] : raw);
  return text ? { lang, text, display: lang ? `${lang}:${text}` : text } : null;
}

/** Parse keywords (deduplicated). `errors` says which limits were broken; offending keywords are left out. */
export function parseKeywords(list) {
  const keywords = [];
  const errors = [];
  for (const raw of list) {
    if (typeof raw !== 'string' && typeof raw !== 'number') {
      errors.push(`ignored a keyword that is not text: ${String(JSON.stringify(raw)).slice(0, 40)}`);
      continue;
    }
    const k = parseKeyword(raw);
    if (!k) continue;
    if (k.text.length > MAX_KEYWORD_LENGTH) {
      errors.push(`"${k.display.slice(0, 24)}…" is too long (max ${MAX_KEYWORD_LENGTH} characters)`);
    } else if (!keywords.some((x) => x.display === k.display)) {
      keywords.push(k);
    }
  }
  if (keywords.length > MAX_KEYWORDS) errors.push(`too many keywords (max ${MAX_KEYWORDS} per sound)`);
  return { keywords: keywords.slice(0, MAX_KEYWORDS), errors };
}

// ---- upload content check ---------------------------------------------------

const ascii = (b, start, len) => b.toString('latin1', start, start + len);

/** Offset of the audio data after any ID3v2 tags (and the zero padding after them). */
function afterId3(b) {
  let o = 0;
  while (b.length >= o + 10 && ascii(b, o, 3) === 'ID3') {
    const size = ((b[o + 6] & 0x7f) << 21) | ((b[o + 7] & 0x7f) << 14) | ((b[o + 8] & 0x7f) << 7) | (b[o + 9] & 0x7f);
    o += 10 + size + (b[o + 5] & 0x10 ? 10 : 0); // + footer
  }
  while (b[o] === 0) o++;
  return o;
}

/** A valid MPEG audio frame header at `o` (sync word, no reserved version / layer / bitrate / sample rate). */
function mpegFrame(b, o) {
  return b.length >= o + 4 && b[o] === 0xff && (b[o + 1] & 0xe0) === 0xe0 &&
    ((b[o + 1] >> 3) & 3) !== 1 && ((b[o + 1] >> 1) & 3) !== 0 && b[o + 2] >> 4 !== 15 && ((b[o + 2] >> 2) & 3) !== 3;
}

const SIGNATURES = {
  '.mp3': (b) => mpegFrame(b, afterId3(b)),
  '.flac': (b) => ascii(b, afterId3(b), 4) === 'fLaC',
  '.wav': (b) => ['RIFF', 'RF64'].includes(ascii(b, 0, 4)) && ascii(b, 8, 4) === 'WAVE',
  '.ogg': (b) => ascii(b, 0, 4) === 'OggS',
  '.opus': (b) => ascii(b, 0, 4) === 'OggS',
  '.m4a': (b) => ascii(b, 4, 4) === 'ftyp',
  '.webm': (b) => b.length >= 4 && b.readUInt32BE(0) === 0x1a45dfa3,
};

/**
 * Does `data` really start like a file of type `ext`? ffmpeg picks the format from the content, not from the
 * name, so an upload must be the audio container its extension claims — never a playlist, a concat script…
 */
export function looksLikeAudio(data, ext) {
  return Boolean(SIGNATURES[ext]?.(data));
}

// ---- sounds.json helpers ----------------------------------------------------

/** The file a melody reference points to (null for a note list). */
function melodyFile(m) {
  const f = typeof m === 'string' ? (NOTE_LIST.test(m) ? null : m) : m?.file;
  return typeof f === 'string' && f.trim() ? f : null;
}

/** Every file a sounds.json entry uses: its audio file and its tune references. */
function entryFiles(s) {
  const melodies = Array.isArray(s?.melodies) ? s.melodies : [];
  return [typeof s?.file === 'string' ? s.file : null, ...melodies.map(melodyFile)].filter(Boolean);
}

/** A fresh file name for an upload: "<name>-<time><random><ext>". */
function newFileName(name, ext) {
  const base = name.normalize('NFD').replace(/[^\w-]+/g, '_').toLowerCase() || 'sound';
  return `${base}-${Date.now().toString(36)}${randomBytes(2).toString('hex')}${ext}`;
}

/** Optional number of sounds.json: `fallback` when absent or (with a warning) not a number within [min, max]. */
function numberField(value, fallback, min, max, what) {
  if (value === undefined || value === null) return fallback;
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (typeof n === 'number' && Number.isFinite(n) && n >= min && n <= max) return n;
  log.warn(`sounds.json: ${what} must be a number between ${min} and ${max}, ignoring ${JSON.stringify(value)}`);
  return fallback;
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
      const sounds = [];
      for (const s of this.#readRaw()) {
        const name = cleanName(s?.name);
        if (!name || typeof s.file !== 'string' || !s.file.trim()) {
          log.warn(`sounds.json: skipping entry without a valid name (1-${MAX_NAME_LENGTH} letters, digits, spaces, - _ . ') ` +
            `or file: ${String(JSON.stringify(s)).slice(0, 200)}`);
          continue;
        }
        if (sounds.some((x) => x.name === name)) {
          log.warn(`sounds.json: duplicate name "${name}", skipping`);
          continue;
        }
        const list = (v, what) => {
          if (v === undefined || v === null || Array.isArray(v)) return v ?? [];
          log.warn(`sounds.json: "${name}" ${what} must be a list, ignoring it`);
          return [];
        };
        const { keywords, errors } = parseKeywords(list(s.keywords, 'keywords'));
        for (const e of errors) log.warn(`sounds.json: "${name}" keywords: ${e}`);
        let melodies = list(s.melodies, 'melodies').map((m) => this.#parseMelody(m)).filter(Boolean);
        if (melodies.length > MAX_MELODIES) {
          log.warn(`sounds.json: "${name}" has more than ${MAX_MELODIES} tune references, using the first ${MAX_MELODIES}`);
          melodies = melodies.slice(0, MAX_MELODIES);
        }
        if (!keywords.length && !melodies.length) log.warn(`sounds.json: "${name}" has no keyword or melody yet (use /learn)`);
        const filePath = path.resolve(this.dir, s.file);
        if (!fs.existsSync(filePath)) log.warn(`sounds.json: "${name}" file not found: ${s.file}`);
        sounds.push({
          name,
          file: s.file,
          filePath,
          keywords,
          melodies,
          melodyThreshold: numberField(s.melody_threshold, this.melodyThreshold, 0, 4, `"${name}" melody_threshold`),
          volume: numberField(s.volume, 1, 0, 2, `"${name}" volume`),
          cooldown: numberField(s.cooldown, undefined, 0, 86400, `"${name}" cooldown`),
          enabled: s.enabled !== false,
        });
      }
      this.sounds = sounds; // only replaced once the whole file was read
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
  // sounds.json is always written first; files are written before (and removed if that fails) or deleted after.

  /** Add a sound from an uploaded file. `keywords`: display strings from parseKeywords(). */
  add({ name, keywords, ext, data, volume, cooldown }) {
    if (cleanName(name) !== name) throw new UserError('invalid sound name');
    const raw = this.#readRaw();
    if (this.#find(raw, name)) throw new UserError(`a sound named "${name}" already exists`);
    this.#addFile('', name, ext, data, (file) => {
      const entry = { name, file, keywords };
      if (volume !== undefined && volume !== null) entry.volume = volume;
      if (cooldown !== undefined && cooldown !== null) entry.cooldown = cooldown;
      this.#write([...raw, entry]);
    });
    this.load();
  }

  /** Save a hummed reference (WAV bytes or uploaded file) and attach it to a sound. @returns its path in sounds/ */
  addMelody(name, ext, data) {
    const raw = this.#readRaw();
    const entry = this.#find(raw, name);
    if (!entry) throw new UserError(`no sound named "${name}"`);
    const melodies = Array.isArray(entry.melodies) ? entry.melodies : [];
    if (melodies.length >= MAX_MELODIES) {
      throw new UserError(`"${name}" already has ${MAX_MELODIES} tune references (use /forget to start over)`);
    }
    const rel = this.#addFile('melodies', name, ext, data, (file) => {
      entry.melodies = [...melodies, file];
      this.#write(raw);
    });
    this.load();
    return rel;
  }

  /** Detach one tune reference (e.g. an unusable /learn recording) and delete its file. */
  removeMelody(name, rel) {
    const raw = this.#readRaw();
    const entry = this.#find(raw, name);
    if (!entry || !Array.isArray(entry.melodies)) return;
    entry.melodies = entry.melodies.filter((m) => melodyFile(m) !== rel);
    if (!entry.melodies.length) delete entry.melodies;
    this.#write(raw);
    this.#deleteUnused([rel], raw);
    this.load();
  }

  /** Remove all tune references of a sound and delete their files. */
  clearMelodies(name) {
    const raw = this.#readRaw();
    const entry = this.#find(raw, name);
    if (!entry) throw new UserError(`no sound named "${name}"`);
    const refs = Array.isArray(entry.melodies) ? entry.melodies : [];
    delete entry.melodies;
    this.#write(raw);
    const leftovers = this.#deleteUnused(refs.map(melodyFile), raw);
    this.load();
    return { count: refs.length, leftovers };
  }

  /** Remove a sound and delete the files only it used (its audio file and tune references). */
  remove(name) {
    const raw = this.#readRaw();
    const entry = this.#find(raw, name);
    if (!entry) throw new UserError(`no sound named "${name}"`);
    const rest = raw.filter((s) => s !== entry);
    this.#write(rest);
    const leftovers = this.#deleteUnused(entryFiles(entry), rest);
    this.load();
    return { leftovers };
  }

  /** The sounds.json entry the loaded sound `name` comes from (same rules as load(): first valid entry). */
  #find(raw, name) {
    return raw.find((s) => cleanName(s?.name) === name && typeof s.file === 'string' && s.file.trim());
  }

  /** Write an upload as a new file under `subdir`, then `commit(relPath)`; the file is removed if that throws. */
  #addFile(subdir, name, ext, data, commit) {
    if (!AUDIO_EXTENSIONS.includes(ext)) throw new UserError(`unsupported file type ${ext}`);
    const rel = path.posix.join(subdir, newFileName(name, ext));
    const file = path.join(this.dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, data, { flag: 'wx' }); // never overwrite an existing file
    try {
      commit(rel);
    } catch (err) {
      try {
        fs.rmSync(file, { force: true });
      } catch {
        log.warn(`Could not delete ${rel} after a failed update`);
      }
      throw err;
    }
    return rel;
  }

  /**
   * Delete files (paths relative to the sounds folder) that no `remaining` entry still uses. Whatever sounds.json
   * says, only audio files inside the sounds folder are ever deleted ("../x", absolute paths and folders
   * symlinked from elsewhere are left alone).
   * @returns the files that could not be deleted
   */
  #deleteUnused(files, remaining) {
    const used = new Set(remaining.flatMap(entryFiles).map((f) => path.resolve(this.dir, f)));
    const root = fs.realpathSync(this.dir);
    const leftovers = [];
    for (const file of new Set(files.filter(Boolean).map((f) => path.resolve(this.dir, f)))) {
      if (used.has(file)) continue;
      let real;
      try {
        real = path.join(fs.realpathSync(path.dirname(file)), path.basename(file));
      } catch {
        continue; // its folder is gone, so is the file
      }
      const rel = path.relative(root, real);
      if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) ||
        !AUDIO_EXTENSIONS.includes(path.extname(file).toLowerCase())) {
        log.warn(`Not deleting ${file}: only audio files inside ${this.dir} are deleted`);
        continue;
      }
      try {
        fs.rmSync(real, { force: true });
      } catch (err) {
        log.warn(`Could not delete ${rel}: ${err.code ?? err.message}`);
        leftovers.push(rel);
      }
    }
    return leftovers;
  }

  #readRaw() {
    const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    const list = Array.isArray(data) ? data : data?.sounds;
    if (!Array.isArray(list)) throw new Error('sounds.json must look like {"sounds": [...]}');
    return list;
  }

  #write(list) {
    const tmp = `${this.file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({ sounds: list }, null, 2) + '\n');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true }); // no stray sounds.json.tmp
      } catch {
        // keep the original error
      }
      throw err;
    }
  }
}
