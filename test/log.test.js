// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Jahiel

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { log } from '../src/log.js';

test('log lines cannot be forged or garbled by user text', () => {
  const lines = [];
  const original = console.log;
  console.log = (...a) => lines.push(a.join(' '));
  try {
    log.info('sound "x\r\n2026-01-01 00:00:00 [info] fake line\x1b[31m red \u202Eevil"');
  } finally {
    console.log = original;
  }
  const out = lines.join('\n');
  assert.ok(!out.includes('\x1b'), 'escape sequence');
  assert.ok(!out.includes('\u202E'), 'bidi override');
  assert.ok(!out.includes('\r'), 'carriage return');
  assert.ok(!/\n2026-01-01/.test(out), 'a continuation line looks like a new log line');
  assert.ok(out.includes('\\u001b') && out.includes('\\u202e'));
});
