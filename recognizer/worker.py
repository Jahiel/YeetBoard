#!/usr/bin/env python3
# SPDX-License-Identifier: AGPL-3.0-only
# Copyright (C) 2026 Jahiel
"""
Audio analysis worker for Yeetboard. One process per role, so they run on separate cores:

    worker.py speech <model_dir> <lang>   Vosk keyword spotting for one language
    worker.py melody                      hum / chant / whistle detection (melody.py)

stdin  (binary frames):  [u8 type][u8 idLen][id bytes][u32 BE payloadLen][payload]
    type 1 = AUDIO   payload = 16 kHz mono s16le PCM for speaker <id>
    type 2 = END     speaker <id> stopped talking
    type 3 = CONFIG  payload = UTF-8 JSON
                     speech: {"phrases": [...], "use_grammar": bool}
                     melody: {"melodies": [{"sound", "threshold", "templates": [{"file"}|{"notes","bpm"}]}],
                              "min_steadiness": float, "debug": bool}

stdout (JSON lines):
    {"type":"ready"}
    {"type":"grammar","lang","active":[...],"missing":{"phrase":["word",...]}}
    {"type":"result","lang","user","final":bool,"text","words":[{"word","conf"}]}
    {"type":"melody_config","loaded":{"sound":n},"errors":[...]}
    {"type":"melody","user","sound","distance"}
    {"type":"melody_score","user","scores":{"sound":distance}}     (debug)
    {"type":"log","msg"}
"""
import json
import math
import os
import struct
import sys
import time

AUDIO, END, CONFIG = 1, 2, 3


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def log(msg):
    emit({"type": "log", "msg": msg})


def read_exact(stream, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = stream.read(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def frames(stream):
    while True:
        head = read_exact(stream, 2)
        if head is None:
            return
        ftype, id_len = head[0], head[1]
        user = read_exact(stream, id_len).decode("ascii") if id_len else ""
        (length,) = struct.unpack(">I", read_exact(stream, 4))
        payload = read_exact(stream, length) if length else b""
        yield ftype, user, payload


# ============================================================== speech =====
class SpeechWorker:
    def __init__(self, model_path, lang):
        from vosk import KaldiRecognizer, Model, SetLogLevel

        SetLogLevel(-1)
        if not os.path.isdir(model_path):
            log(f"Vosk model not found at {model_path}")
            sys.exit(2)
        self.KaldiRecognizer = KaldiRecognizer
        self.model = Model(model_path)
        self.lang = lang
        self.grammar = None
        self.use_grammar = True
        self.has_phrases = False
        self.recognizers = {}
        self.last_partial = {}

    def configure(self, cfg):
        phrases = [p.strip().lower() for p in cfg.get("phrases", []) if p.strip()]
        self.use_grammar = bool(cfg.get("use_grammar", True))
        active, missing = [], {}
        for phrase in dict.fromkeys(phrases):
            unknown = [w for w in phrase.split() if self.model.vosk_model_find_word(w) < 0]
            (missing.__setitem__(phrase, unknown) if unknown else active.append(phrase))
        self.has_phrases = bool(active)
        self.grammar = json.dumps(active + ["[unk]"], ensure_ascii=False) if self.use_grammar else None
        self.recognizers.clear()
        self.last_partial.clear()
        emit({"type": "grammar", "lang": self.lang, "active": active, "missing": missing})

    def recognizer_for(self, user):
        rec = self.recognizers.get(user)
        if rec is None:
            args = (self.model, 16000) + ((self.grammar,) if self.grammar is not None else ())
            rec = self.KaldiRecognizer(*args)
            rec.SetWords(True)
            self.recognizers[user] = rec
        return rec

    def emit_final(self, user, raw):
        res = json.loads(raw)
        words = [{"word": w["word"], "conf": round(w.get("conf", 1.0), 3)} for w in res.get("result", [])]
        text = res.get("text", "").strip()
        self.last_partial.pop(user, None)
        if text and set(text.split()) != {"[unk]"}:
            emit({"type": "result", "lang": self.lang, "user": user, "final": True, "text": text, "words": words})

    def audio(self, user, pcm):
        if self.use_grammar and not self.has_phrases:
            return
        rec = self.recognizer_for(user)
        if rec.AcceptWaveform(pcm):
            self.emit_final(user, rec.Result())
        else:
            text = json.loads(rec.PartialResult()).get("partial", "").strip()
            if text and text != self.last_partial.get(user):
                self.last_partial[user] = text
                emit({"type": "result", "lang": self.lang, "user": user, "final": False, "text": text, "words": []})

    def end(self, user):
        rec = self.recognizers.get(user)
        if rec is not None:
            self.emit_final(user, rec.FinalResult())


# ============================================================== melody =====
class MelodyWorker:
    GAP_RESET_S = 2.5   # forget the tune if the speaker was silent longer than this

    def __init__(self):
        import melody

        self.m = melody
        self.matcher = None
        self.states = {}
        self.last_seen = {}
        self.debug = False

    def configure(self, cfg):
        m = self.m
        self.debug = bool(cfg.get("debug"))
        melodies, loaded, errors = [], {}, []
        for mel in cfg.get("melodies", []):
            templates = []
            for t in mel.get("templates", []):
                try:
                    if "notes" in t:
                        templates.append(m.template_from_notes(t["notes"], t.get("bpm", 100), f"{mel['sound']} notes"))
                    else:
                        templates.append(m.template_from_file(t["file"]))
                except Exception as err:  # noqa: BLE001 - report and keep going
                    errors.append(f"{mel['sound']}: {err}")
            if templates:
                melodies.append((mel["sound"], templates, float(mel.get("threshold", 0.6))))
                loaded[mel["sound"]] = len(templates)
        self.matcher = m.MelodyMatcher(melodies, float(cfg.get("min_steadiness", 0.35))) if melodies else None
        self.states.clear()
        emit({"type": "melody_config", "loaded": loaded, "errors": errors})

    def audio(self, user, pcm):
        if self.matcher is None:
            return
        now = time.monotonic()
        if now - self.last_seen.get(user, 0) > self.GAP_RESET_S:
            self.states[user] = self.m.SpeakerState()
        self.last_seen[user] = now
        self.report(user, self.matcher.push(self.states[user], pcm))

    def end(self, user):
        state = self.states.get(user)
        if self.matcher is None or state is None:
            return
        if state.since_eval or state.pending:
            state.since_eval = 0
            self.report(user, self.matcher.evaluate(state, flush=True))
        if self.debug and state.best:
            scores = {k: round(v, 2) for k, v in state.best.items() if v != math.inf}
            if scores:
                emit({"type": "melody_score", "user": user, "scores": scores})
            state.best = {}

    def report(self, user, hit):
        if hit:
            emit({"type": "melody", "user": user, "sound": hit[0], "distance": round(hit[1], 3)})


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "speech"
    if mode == "melody":
        worker = MelodyWorker()
    else:
        worker = SpeechWorker(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else "fr")
    emit({"type": "ready"})
    for ftype, user, payload in frames(sys.stdin.buffer):
        if ftype == CONFIG:
            worker.configure(json.loads(payload.decode("utf-8")))
        elif ftype == AUDIO:
            worker.audio(user, payload)
        elif ftype == END:
            worker.end(user)


if __name__ == "__main__":
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
