// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Jahiel

import { inspect } from 'node:util';

const ts = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

// Log lines quote text from Discord (nicknames, sound and channel names...). Escape control characters (terminal
// escape sequences, bidi overrides) and indent continuation lines, so such text can't fake or garble a log line.
const UNSAFE = /[\x00-\x08\x0b-\x1f\x7f-\x9f\u{202a}-\u{202e}\u{2066}-\u{2069}]/gu;
const clean = (arg) =>
  (typeof arg === 'string' ? arg : inspect(arg))
    .replace(/\r\n?/g, '\n')
    .replace(UNSAFE, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`)
    .replace(/\n/g, '\n    ');

export const log = {
  info: (...a) => console.log(ts(), '[info]', ...a.map(clean)),
  warn: (...a) => console.warn(ts(), '[warn]', ...a.map(clean)),
  error: (...a) => console.error(ts(), '[error]', ...a.map(clean)),
};
