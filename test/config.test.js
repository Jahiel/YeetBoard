// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Jahiel

import assert from 'node:assert/strict';
import { test } from 'node:test';

// Settings are read once at import: set them first (node --test runs each file in its own process).
Object.assign(process.env, {
  MAX_UPLOAD_MB: '5MB', // typo: must fall back to the default, not NaN (which disabled the size check)
  MIN_CONFIDENCE: '7', // out of range: clamped
  MASTER_VOLUME: '-1',
  GLOBAL_COOLDOWN: '2',
});
const { config } = await import('../src/config.js');

test('numeric settings are validated and clamped', () => {
  assert.equal(config.maxUploadMb, 5);
  assert.equal(config.minConfidence, 1);
  assert.equal(config.masterVolume, 0);
  assert.equal(config.globalCooldown, 2);
});
