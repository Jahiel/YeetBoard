# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Jahiel
"""
Melody (hum / chant / whistle) detection — "query by humming".

Words don't exist for a hummed tune, so instead of speech recognition we compare
*pitch contours*:

  audio -> YIN pitch tracker (50 frames/s) -> semitone contour (voiced frames only)
        -> median-normalised (so any key / octave matches)
        -> DTW with slope constraints (tempo 0.5x..2x, local timing freedom)
        -> mean distance in semitones vs. each reference template

References ("templates") are short recordings of someone humming the motif
(or a note list like "D4 F4 G4:2 A4"). 2-3 references from different people
make detection much more reliable.
"""
import math
import os
import re
import subprocess

import numpy as np

SR = 16000
HOP = 320                 # 20 ms -> 50 frames/s
FPS = SR / HOP
FMIN, FMAX = 65.0, 1100.0
TAU_MIN = int(SR / FMAX)
TAU_MAX = int(SR / FMIN) + 1
INTEG = 512               # YIN integration window
FRAME = INTEG + TAU_MAX
YIN_THRESHOLD = 0.15
MIN_RMS = 120.0           # int16 units (~ -49 dBFS)
L = 40                    # contours are resampled to L points for DTW
SCALES = (0.7, 0.85, 1.0, 1.18, 1.4)  # tempo range tried
EVAL_EVERY = 12           # frames (~0.25 s)
BUFFER_FRAMES = 600       # 12 s of history per speaker
HOLD_EVALS = 3            # fire after ~0.75 s without a better alignment (or when the speaker stops)
MAX_TEMPLATE_S = 30       # a reference is cut to this length (a 5 MB upload can hold hours of audio)


# ---------------------------------------------------------------- pitch -----
def pitch_track(samples):
    """samples: float array at 16 kHz -> array of semitones (MIDI) or NaN, one per hop."""
    n = 1 + (len(samples) - FRAME) // HOP if len(samples) >= FRAME else 0
    if n <= 0:
        return np.empty(0)
    idx = np.arange(FRAME)[None, :] + HOP * np.arange(n)[:, None]
    frames = samples[idx]
    rms = np.sqrt(np.mean(frames[:, :INTEG] ** 2, axis=1))

    x0 = frames[:, :INTEG]
    d = np.empty((n, TAU_MAX + 1))
    d[:, 0] = 0.0
    for tau in range(1, TAU_MAX + 1):
        diff = x0 - frames[:, tau:tau + INTEG]
        d[:, tau] = np.einsum("ij,ij->i", diff, diff)
    cum = np.cumsum(d[:, 1:], axis=1)
    cmnd = np.ones_like(d)
    cmnd[:, 1:] = d[:, 1:] * np.arange(1, TAU_MAX + 1) / np.maximum(cum, 1e-9)

    out = np.full(n, np.nan)
    for i in range(n):
        if rms[i] < MIN_RMS:
            continue
        c = cmnd[i]
        below = np.nonzero(c[TAU_MIN:TAU_MAX] < YIN_THRESHOLD)[0]
        if not len(below):
            continue
        tau = TAU_MIN + below[0]
        while tau + 1 < TAU_MAX and c[tau + 1] < c[tau]:
            tau += 1
        # parabolic interpolation
        a, b, cc = c[tau - 1], c[tau], c[tau + 1]
        denom = a - 2 * b + cc
        shift = 0.5 * (a - cc) / denom if abs(denom) > 1e-9 else 0.0
        f0 = SR / (tau + shift)
        out[i] = 69 + 12 * math.log2(f0 / 440.0)
    return median3(out)


def median3(c):
    """3-point median on voiced frames to kill isolated octave jumps."""
    out = c.copy()
    for i in range(1, len(c) - 1):
        w = c[i - 1:i + 2]
        if not np.isnan(w).any():
            out[i] = np.median(w)
    return out


# ------------------------------------------------------------- contours -----
def resample(v, n=L):
    """Box-smooth (removes vibrato / jitter) then resample to n points."""
    v = v.astype(float)
    k = max(1, len(v) // n)
    if k > 1:
        v = np.convolve(np.pad(v, (k // 2, k - 1 - k // 2), mode="edge"), np.ones(k) / k, mode="valid")
    return np.interp(np.linspace(0, len(v) - 1, n), np.arange(len(v)), v)


def steadiness(v):
    """Share of frame-to-frame steps under 0.35 semitone: sung/hummed notes are steady, speech glides."""
    if len(v) < 3:
        return 0.0
    return float(np.mean(np.abs(np.diff(v)) < 0.35))


def dtw(q, t):
    """Slope-constrained DTW (steps 1-1, 1-2, 2-1), returns mean cost per step in semitones."""
    diff = q[:, None] - t[None, :]
    cost = np.minimum(np.abs((diff + 6) % 12 - 6), 4.0)   # octave-folded, capped
    n = len(q)
    D = np.full((n, n), np.inf)
    D[0, 0] = cost[0, 0]
    for i in range(1, n):
        best = np.full(n, np.inf)
        best[1:] = D[i - 1, :-1]
        best[2:] = np.minimum(best[2:], D[i - 1, :-2])
        if i >= 2:
            best[1:] = np.minimum(best[1:], D[i - 2, :-1])
        D[i] = cost[i] + best
    return D[-1, -1] / n


class Template:
    def __init__(self, contour, label):
        voiced_idx = np.nonzero(~np.isnan(contour))[0]
        if len(voiced_idx) < FPS * 0.8:
            raise ValueError(f"{label}: less than 0.8 s of clear pitch (hum louder / closer, less noise)")
        contour = contour[voiced_idx[0]:voiced_idx[-1] + 1]
        voiced = contour[~np.isnan(contour)]
        self.label = label
        self.span = len(contour)                     # frames, incl. short gaps
        self.coverage = len(voiced) / len(contour)
        self.steadiness = steadiness(voiced)
        self.range = float(np.percentile(voiced, 90) - np.percentile(voiced, 10))
        c = resample(voiced)
        self.contour = c - np.median(c)


NOTE_RE = re.compile(r"^([A-Ga-g])([#b]?)(-?\d)(?::([\d.]+))?$")
NOTE_BASE = {"c": 0, "d": 2, "e": 4, "f": 5, "g": 7, "a": 9, "b": 11}


def template_from_notes(spec, bpm=100, label="notes"):
    """'D4 F4 G4:2 A4' -> contour (durations in beats, default 1)."""
    try:
        bpm = float(bpm)
    except (TypeError, ValueError):
        bpm = math.nan
    if not 20 <= bpm <= 400:
        raise ValueError(f"{label}: bpm must be between 20 and 400")
    frames = []
    beat = 60.0 / bpm * FPS
    for tok in spec.split():
        m = NOTE_RE.match(tok)
        if not m:
            raise ValueError(f"{label}: bad note '{tok[:20]}' (use e.g. C4, F#4, Bb3:2)")
        letter, acc, octave, dur = m.groups()
        midi = 12 * (int(octave) + 1) + NOTE_BASE[letter.lower()] + (1 if acc == "#" else -1 if acc == "b" else 0)
        n = max(1, int(round(float(dur or 1) * beat)))
        if len(frames) + n > MAX_TEMPLATE_S * FPS:   # checked before allocating: "C4:99999999" would eat the RAM
            raise ValueError(f"{label}: longer than {MAX_TEMPLATE_S} s")
        frames += [midi] * n
    return Template(np.array(frames, dtype=float), label)


def load_audio(path, max_s=MAX_TEMPLATE_S):
    """Decode the first `max_s` seconds of an audio file to 16 kHz mono samples."""
    name = os.path.basename(path)
    try:
        pcm = subprocess.run(
            # -nostdin + DEVNULL: ffmpeg must never read our stdin, it carries the frames sent by the bot.
            ["ffmpeg", "-nostdin", "-loglevel", "error", "-i", path, "-t", str(max_s),
             "-f", "s16le", "-ac", "1", "-ar", str(SR), "-"],
            check=True, capture_output=True, stdin=subprocess.DEVNULL, timeout=60,
        ).stdout
    except subprocess.CalledProcessError:
        raise ValueError(f"{name}: not a readable audio file") from None
    except subprocess.TimeoutExpired:
        raise ValueError(f"{name}: took too long to decode") from None
    return np.frombuffer(pcm, dtype=np.int16).astype(float)


def template_from_file(path):
    return Template(pitch_track(load_audio(path)), os.path.basename(path))


# --------------------------------------------------------------- matcher ----
class SpeakerState:
    def __init__(self):
        self.samples = np.empty(0)
        self.contour = np.empty(0)
        self.since_eval = 0
        self.best = {}            # sound -> best distance since last report (debug)
        self.pending = None       # [sound, distance, evals_since_improvement] under threshold, waiting for the best alignment


class MelodyMatcher:
    """Per-speaker streaming matcher. melodies: [(sound, [Template], threshold)]."""

    def __init__(self, melodies, min_steadiness=0.35):
        self.melodies = melodies
        self.min_steadiness = min_steadiness

    def push(self, state, pcm_bytes):
        """Feed 16 kHz mono int16 bytes; returns (sound, distance) on detection, else None."""
        state.samples = np.concatenate([state.samples, np.frombuffer(pcm_bytes, dtype=np.int16).astype(float)])
        usable = len(state.samples) - FRAME
        if usable < HOP:
            return None
        n = 1 + usable // HOP
        new = pitch_track(state.samples[: FRAME + (n - 1) * HOP])
        state.samples = state.samples[n * HOP:]
        state.contour = np.concatenate([state.contour, new])[-BUFFER_FRAMES:]
        state.since_eval += len(new)
        if state.since_eval < EVAL_EVERY:
            return None
        state.since_eval = 0
        return self.evaluate(state)

    def evaluate(self, state, flush=False):
        """Peak picking: once under threshold, keep evaluating while the match improves and
        fire at the best alignment (or when the speaker stops)."""
        found = self._best_match(state)
        pending = state.pending
        if found and (pending is None or found[1] < pending[1]):
            state.pending = pending = [found[0], found[1], 0]
        elif pending is not None:
            pending[2] += 1
        if pending is None or (not flush and pending[2] < HOLD_EVALS):
            return None
        state.pending = None
        state.contour = np.empty(0)   # don't re-trigger on the same notes
        return pending[0], pending[1]

    def _best_match(self, state):
        buf = state.contour
        found = None
        for sound, templates, threshold in self.melodies:
            best = math.inf
            for tpl in templates:
                for s in SCALES:
                    n = int(round(tpl.span * s))
                    if n > len(buf):
                        continue
                    win = buf[-n:]
                    voiced = win[~np.isnan(win)]
                    if len(voiced) < max(FPS * 0.6, 0.6 * tpl.coverage * n):
                        continue
                    if steadiness(voiced) < min(self.min_steadiness, 0.8 * tpl.steadiness):
                        continue
                    rng = np.percentile(voiced, 90) - np.percentile(voiced, 10)
                    if rng < 0.5 * tpl.range:
                        continue
                    q = resample(voiced)
                    best = min(best, dtw(q - np.median(q), tpl.contour))
            if best < state.best.get(sound, math.inf):
                state.best[sound] = best
            if best <= threshold and (found is None or best < found[1]):
                found = (sound, best)
        return found
