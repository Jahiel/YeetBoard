// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Jahiel

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_NAME_LENGTH } from '../src/sounds.js';

// Importing commands.js builds every slash command, so a builder that Discord would refuse fails here.
const { commandData } = await import('../src/commands.js');

test('slash commands are valid and unique', () => {
  assert.ok(commandData.length > 0);
  const names = commandData.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, 'duplicate command name');
  for (const c of commandData) {
    assert.match(c.name, /^[a-z0-9_-]{1,32}$/);
    assert.ok(c.description.length >= 1 && c.description.length <= 100, `${c.name}: description length`);
    for (const o of c.options ?? []) assert.ok(o.description.length <= 100, `${c.name}.${o.name}: description length`);
    JSON.stringify(c); // what the REST call sends
  }
});

test('sound name options are capped like sound names', () => {
  const soundOptions = commandData.flatMap((c) => (c.options ?? []).filter((o) => o.name === 'sound' || o.name === 'name'));
  assert.ok(soundOptions.length > 0);
  for (const o of soundOptions) assert.equal(o.max_length, MAX_NAME_LENGTH, o.name);
});

test('commands that change the sound base require Manage Server', () => {
  for (const name of ['addsound', 'removesound', 'learn', 'forget']) {
    const c = commandData.find((x) => x.name === name);
    assert.ok(c, name);
    assert.ok(c.default_member_permissions && c.default_member_permissions !== '0', name);
  }
});
