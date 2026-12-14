// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Jahiel

// Diagnostics + offline test.
//   npm run check                        -> checks dependencies, models, sound base
//   npm run check -- recording.mp3 [...] -> runs recordings through the same pipeline as live audio
//                                           and prints what was heard, tune distances and what would play
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { generateDependencyReport } from '@discordjs/voice';
import { config } from './config.js';
import { SoundLibrary } from './sounds.js';
import { RecognizerPool } from './recognizer.js';
import { downsample } from './voice.js';

console.log(generateDependencyReport());
const ok = (b, msg) => console.log(`${b ? '✅' : '❌'} ${msg}`);

for (const [lang, p] of Object.entries(config.models)) ok(fs.existsSync(p), `Vosk model [${lang}]: ${p}`);
const py = spawnSync(config.pythonBin, ['-c', 'import vosk, numpy'], { encoding: 'utf8' });
ok(py.status === 0, `Python + vosk + numpy: ${config.pythonBin}`);
ok(spawnSync('ffmpeg', ['-version']).status === 0, 'ffmpeg');
ok(!!config.token, 'DISCORD_TOKEN set');

const library = new SoundLibrary(config.soundsDir, { melodyThreshold: config.melodyThreshold });
library.load();
for (const s of library.sounds) ok(fs.existsSync(s.filePath), `sound "${s.name}" -> ${s.file}`);

const pool = new RecognizerPool({ ...config, logMelodyScores: true });
const done = (code) => { pool.stop(); process.exit(code); };
const files = process.argv.slice(2);
let started = false;

pool.on('status', () => {
  const allReported = pool.languages.every((l) => pool.grammar[l]) && (!pool.melody || pool.melodyStatus !== initialMelody);
  if (!allReported || started) return;
  started = true;
  for (const l of pool.languages) console.log(`\n[${l}] keywords it can hear (${pool.grammar[l].active.length}): ${pool.grammar[l].active.join(' | ')}`);
  for (const [k, why] of Object.entries(pool.missingKeywords(library))) ok(false, `keyword "${k}": ${why}`);
  for (const [s, n] of Object.entries(pool.melodyStatus.loaded)) console.log(`🎵 tune "${s}": ${n} reference(s)`);
  for (const e of pool.melodyStatus.errors) ok(false, `tune reference ignored: ${e}`);
  runFiles(files).then(() => setTimeout(() => done(0), 2500));
});
const initialMelody = pool.melodyStatus;

async function runFiles(list) {
  for (const [i, file] of list.entries()) {
    const id = `test${i}`;
    console.log(`\n▶ ${file}  (min confidence ${config.minConfidence}, tune threshold ${config.melodyThreshold})`);
    await new Promise((resolve) => {
      // Same path as live audio: 48 kHz stereo -> downsample -> analysers.
      const ff = spawn('ffmpeg', ['-loglevel', 'error', '-i', file, '-f', 's16le', '-ar', '48000', '-ac', '2', '-']);
      let rest = Buffer.alloc(0);
      ff.stdout.on('data', (chunk) => {
        const buf = Buffer.concat([rest, chunk]);
        const usable = buf.length - (buf.length % 3840);
        for (let o = 0; o < usable; o += 3840) pool.feed(id, downsample(buf.subarray(o, o + 3840)));
        rest = buf.subarray(usable);
      });
      ff.on('close', () => { pool.end(id); setTimeout(resolve, 2000); });
    });
  }
}

pool.on('result', ({ final, text, words, lang }) => {
  if (!final) return;
  console.log(`  [${lang}] heard: "${text}"  ${words.map((w) => `${w.word}:${w.conf}`).join(' ')}`);
  for (const h of library.match(text, words, config.minConfidence, lang)) {
    console.log(`  🔊 would play "${h.sound.name}" (keyword "${h.keyword}", conf ${h.conf.toFixed(2)})`);
  }
});
pool.on('melody', ({ sound, distance }) => console.log(`  🎵🔊 would play "${sound}" (tune distance ${distance})`));
pool.on('melody_score', ({ scores }) =>
  console.log(`  🎵 best tune distances: ${Object.entries(scores).map(([k, v]) => `${k}=${v}`).join(' ')} (lower = closer)`));

pool.configure(library);
pool.start();
setTimeout(() => { console.log('Timed out waiting for the analysers'); done(1); }, 120_000);
