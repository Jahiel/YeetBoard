// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Jahiel

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { log } from './log.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Minimal .env loader (no dependency needed).
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const env = (k, d) => (process.env[k] === undefined || process.env[k] === '' ? d : process.env[k]);
/** A number kept within [min, max]. A typo gives the default, not NaN (NaN would silently disable checks like MAX_UPLOAD_MB). */
const num = (k, d, min, max) => {
  const v = Number(env(k, d));
  const ok = Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d;
  if (ok !== v) log.warn(`${k}=${env(k, d)} is not a number between ${min} and ${max}, using ${ok}`);
  return ok;
};
const bool = (k, d) => String(env(k, d)).toLowerCase() === 'true';
const abs = (p) => (path.isAbsolute(p) ? p : path.join(ROOT, p));
// Python of the project's virtualenv (.venv), wherever the OS puts it.
const VENV_PYTHON = process.platform === 'win32' ? './.venv/Scripts/python.exe' : './.venv/bin/python';

export const config = {
  token: env('DISCORD_TOKEN'),
  clientId: env('DISCORD_CLIENT_ID'),
  guildId: env('DISCORD_GUILD_ID'),
  autoJoinChannelId: env('AUTO_JOIN_CHANNEL_ID'),

  // "fr=./models/vosk-model-small-fr-0.22,en=./models/vosk-model-small-en-us-0.15"
  models: Object.fromEntries(
    String(env('VOSK_MODELS', 'fr=./models/vosk-model-small-fr-0.22,en=./models/vosk-model-small-en-us-0.15'))
      .split(',').map((s) => s.trim()).filter(Boolean)
      .map((s) => { const [lang, p] = s.split('='); return [lang.trim().toLowerCase(), abs(p.trim())]; })),
  pythonBin: env('PYTHON_BIN', VENV_PYTHON).startsWith('.') ? abs(env('PYTHON_BIN', VENV_PYTHON)) : env('PYTHON_BIN'),
  useGrammar: bool('USE_GRAMMAR', 'true'),
  minConfidence: num('MIN_CONFIDENCE', 0.75, 0, 1),
  triggerOnPartial: bool('TRIGGER_ON_PARTIAL', 'false'),
  silenceMs: num('SILENCE_MS', 400, 50, 10_000),
  logTranscripts: bool('LOG_TRANSCRIPTS', 'false'),
  ignoreBots: bool('IGNORE_BOTS', 'true'),

  melodyEnabled: bool('MELODY_ENABLED', 'true'),
  melodyThreshold: num('MELODY_THRESHOLD', 0.6, 0, 4),
  melodyMinSteadiness: num('MELODY_MIN_STEADINESS', 0.35, 0, 1),
  logMelodyScores: bool('LOG_MELODY_SCORES', 'false'),
  learnMaxSeconds: num('LEARN_MAX_SECONDS', 15, 3, 30),

  soundsDir: abs(env('SOUNDS_DIR', './sounds')),
  masterVolume: num('MASTER_VOLUME', 0.8, 0, 2),
  defaultCooldown: num('DEFAULT_COOLDOWN', 10, 0, 86_400),
  globalCooldown: num('GLOBAL_COOLDOWN', 1.5, 0, 3600),
  interrupt: bool('INTERRUPT', 'true'),
  autoLeave: bool('AUTO_LEAVE', 'true'),
  // Max size of any uploaded file (/addsound, /learn recording:), enforced on the bytes actually downloaded.
  maxUploadMb: num('MAX_UPLOAD_MB', 5, 0.1, 25),
};
