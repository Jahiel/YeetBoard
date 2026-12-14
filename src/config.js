import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
const num = (k, d) => Number(env(k, d));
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
  minConfidence: num('MIN_CONFIDENCE', 0.75),
  triggerOnPartial: bool('TRIGGER_ON_PARTIAL', 'false'),
  silenceMs: num('SILENCE_MS', 400),
  logTranscripts: bool('LOG_TRANSCRIPTS', 'false'),
  ignoreBots: bool('IGNORE_BOTS', 'true'),

  melodyEnabled: bool('MELODY_ENABLED', 'true'),
  melodyThreshold: num('MELODY_THRESHOLD', 0.6),
  melodyMinSteadiness: num('MELODY_MIN_STEADINESS', 0.35),
  logMelodyScores: bool('LOG_MELODY_SCORES', 'false'),
  learnMaxSeconds: num('LEARN_MAX_SECONDS', 15),

  soundsDir: abs(env('SOUNDS_DIR', './sounds')),
  masterVolume: num('MASTER_VOLUME', 0.8),
  defaultCooldown: num('DEFAULT_COOLDOWN', 10),
  globalCooldown: num('GLOBAL_COOLDOWN', 1.5),
  interrupt: bool('INTERRUPT', 'true'),
  autoLeave: bool('AUTO_LEAVE', 'true'),
  maxUploadMb: num('MAX_UPLOAD_MB', 5),
};
