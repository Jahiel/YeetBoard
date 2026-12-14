// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Jahiel

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import {
  MAX_KEYWORDS, MAX_NAME_LENGTH, SoundLibrary, UserError, cleanName, looksLikeAudio, parseKeywords,
} from '../src/sounds.js';

// A minimal valid WAV header (44 bytes) followed by a little silence.
const WAV = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WAVEfmt '), Buffer.alloc(32), Buffer.alloc(64)]);

describe('cleanName', () => {
  test('accepts ordinary names', () => {
    assert.equal(cleanName('  Game   over '), 'Game over');
    assert.equal(cleanName('Désert chant 2'), 'Désert chant 2');
    assert.equal(cleanName('it’s-ok_1.0'), "it's-ok_1.0");
    assert.equal(cleanName('two\nlines'), 'two lines'); // line breaks become spaces
  });
  test('rejects anything that could leak into paths, markdown or mentions', () => {
    for (const bad of ['', '   ', '../etc', '/abs', '.hidden', '@everyone', '<@123>', 'a*b', 'a/b', 'a\\b',
      'x'.repeat(MAX_NAME_LENGTH + 1), null, undefined, {}, ['a']]) {
      assert.equal(cleanName(bad), null, JSON.stringify(bad));
    }
  });
});

describe('parseKeywords', () => {
  test('deduplicates and keeps language prefixes', () => {
    const { keywords, errors } = parseKeywords(['Boom', 'boom!', 'en:Game Over', 'fr:incroyable']);
    assert.deepEqual(keywords.map((k) => k.display), ['boom', 'en:game over', 'fr:incroyable']);
    assert.deepEqual(errors, []);
  });
  test('reports too long, too many and non-text keywords', () => {
    const many = Array.from({ length: MAX_KEYWORDS + 5 }, (_, i) => `word${i}`);
    const r = parseKeywords([...many, 'x'.repeat(200), { toString: () => 'evil' }]);
    assert.equal(r.keywords.length, MAX_KEYWORDS);
    assert.equal(r.errors.length, 3);
  });
});

describe('looksLikeAudio', () => {
  test('recognises real containers', () => {
    assert.ok(looksLikeAudio(WAV, '.wav'));
    assert.ok(looksLikeAudio(Buffer.from('OggS\0\x02\0\0'), '.ogg'));
    assert.ok(looksLikeAudio(Buffer.from('fLaC\0\0\0\x22'), '.flac'));
    assert.ok(looksLikeAudio(Buffer.from([0xff, 0xfb, 0x90, 0x64, 0, 0]), '.mp3'));
    const id3 = Buffer.concat([Buffer.from('ID3\x04\0\0\0\0\0\x02'), Buffer.alloc(2), Buffer.from([0xff, 0xfb, 0x90, 0x64])]);
    assert.ok(looksLikeAudio(id3, '.mp3'));
  });
  test('refuses playlists, scripts and mismatched types', () => {
    assert.ok(!looksLikeAudio(Buffer.from('#EXTM3U\nhttp://x/y.mp3\n'), '.mp3'));
    assert.ok(!looksLikeAudio(Buffer.from("ffconcat version 1.0\nfile '/etc/passwd'\n"), '.wav'));
    assert.ok(!looksLikeAudio(WAV, '.ogg'));
    assert.ok(!looksLikeAudio(Buffer.alloc(0), '.mp3'));
    assert.ok(!looksLikeAudio(WAV, '.txt'));
  });
});

describe('SoundLibrary add / remove', () => {
  let root;
  let dir;
  let lib;
  const files = () => fs.readdirSync(dir, { recursive: true }).map((f) => f.split(path.sep).join('/')).sort();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yeetboard-'));
    dir = path.join(root, 'sounds');
    lib = new SoundLibrary(dir);
    lib.load();
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  test('removing a sound deletes its file and tune references (no orphans)', () => {
    lib.add({ name: 'Boom', keywords: ['boom'], ext: '.wav', data: WAV });
    lib.addMelody('Boom', '.wav', WAV);
    lib.addMelody('Boom', '.wav', WAV);
    assert.ok(lib.get('Boom'));
    assert.equal(files().filter((f) => f.endsWith('.wav')).length, 3);

    assert.deepEqual(lib.remove('Boom'), { leftovers: [] });
    assert.equal(lib.get('Boom'), undefined);
    assert.deepEqual(files().filter((f) => f.endsWith('.wav')), []);
  });

  test('a file shared with another sound is kept', () => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'shared.wav'), WAV);
    fs.writeFileSync(path.join(dir, 'sounds.json'), JSON.stringify({
      sounds: [{ name: 'A', file: 'shared.wav', keywords: ['a'] }, { name: 'B', file: 'shared.wav', keywords: ['b'] }],
    }));
    lib.load();
    lib.remove('A');
    assert.ok(fs.existsSync(path.join(dir, 'shared.wav')));
  });

  test('never deletes outside the sounds folder or non-audio files', () => {
    fs.writeFileSync(path.join(root, 'outside.wav'), WAV);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'keep me');
    fs.writeFileSync(path.join(dir, 'sounds.json'), JSON.stringify({
      sounds: [
        { name: 'Up', file: '../outside.wav', keywords: ['up'] },
        { name: 'Abs', file: path.join(root, 'outside.wav'), keywords: ['abs'] },
        { name: 'Txt', file: 'notes.txt', keywords: ['txt'], melodies: ['melodies/../../outside.wav'] },
      ],
    }));
    lib.load();
    for (const name of ['Up', 'Abs', 'Txt']) lib.remove(name);
    assert.ok(fs.existsSync(path.join(root, 'outside.wav')));
    assert.ok(fs.existsSync(path.join(dir, 'notes.txt')));
  });

  test('forgetting tunes deletes their files but keeps the sound', () => {
    lib.add({ name: 'Chant', keywords: ['chant'], ext: '.wav', data: WAV });
    const rel = lib.addMelody('Chant', '.wav', WAV);
    assert.ok(fs.existsSync(path.join(dir, rel)));
    assert.deepEqual(lib.clearMelodies('Chant'), { count: 1, leftovers: [] });
    assert.ok(!fs.existsSync(path.join(dir, rel)));
    assert.ok(lib.get('Chant'));
  });

  test('rejects invalid names, duplicates, unknown sounds and bad file types', () => {
    assert.throws(() => lib.add({ name: '../x', keywords: ['x'], ext: '.wav', data: WAV }), UserError);
    lib.add({ name: 'Boom', keywords: ['boom'], ext: '.wav', data: WAV });
    assert.throws(() => lib.add({ name: 'Boom', keywords: ['boom'], ext: '.wav', data: WAV }), UserError);
    assert.throws(() => lib.add({ name: 'Other', keywords: ['o'], ext: '.exe', data: WAV }), UserError);
    assert.throws(() => lib.remove('Nope'), UserError);
    assert.equal(files().filter((f) => f.endsWith('.wav')).length, 1);
  });
});
