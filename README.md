# Yeetboard

A self-hosted Discord bot that sits in a voice channel, **listens to everyone**, and **plays a sound when someone says a trigger keyword — in French or English — or hums / sings / chants a tune it has learned** — a hands-free replacement for Discord's premium soundboard.

- 🔒 **100 % local speech recognition** ([Vosk](https://alphacephei.com/vosk/)) — no cloud API, no subscription, audio is never recorded or sent anywhere.
- 🇫🇷🇬🇧 **French and English at the same time**: one recognizer per language runs in parallel on its own CPU core.
- 🎵 **Tunes without words** (e.g. humming the Dune "Desert Chant"): pitch-contour matching against references you teach with `/learn` — any key, any octave, faster or slower.
- 🪶 Light: runs on any small Linux machine, x86_64 or ARM64 (~430 MB RAM total with FR + EN + tunes).
- 🎯 Keyword-only grammar mode for accuracy + per-word confidence threshold against false triggers.
- 📁 Your own sound base: drop files in `sounds/` and edit `sounds/sounds.json` (hot-reloaded), or use `/addsound` from Discord.
- 🔐 Supports Discord's DAVE end-to-end voice encryption (`@discordjs/voice` 0.19 + `@snazzah/davey`).

## How it works

```
Discord voice (Opus, per speaker)
  └─ @discordjs/voice receiver ─ opus decode ─ 48 kHz stereo → 16 kHz mono ─┬─ worker.py speech fr  (Vosk)
                                                                            ├─ worker.py speech en  (Vosk)
                                                                            └─ worker.py melody     (pitch + DTW)
        keyword / tune match ─ cooldowns ─ AudioPlayer ▶
```

The bot (Node.js) handles Discord; one Python process per analyser (so they use separate cores), talking over stdin/stdout.

## 1. Create the Discord bot

1. <https://discord.com/developers/applications> → **New Application**.
2. **Bot** tab → **Reset Token** → copy it (that's `DISCORD_TOKEN`). No privileged intents needed.
3. **General Information** → copy **Application ID** (`DISCORD_CLIENT_ID`).
4. **OAuth2 → URL Generator**: scopes `bot` + `applications.commands`; permissions **View Channels**, **Connect**, **Speak**, **Send Messages**, **Use Voice Activity**. Open the URL and add the bot to your server.
5. In Discord, enable *Developer Mode* (Settings → Advanced), right-click your server → **Copy Server ID** (`DISCORD_GUILD_ID`).

## 2. Host

Any always-on machine works (server, VM, single-board computer…), x86_64 or ARM64: **≥ 1 GB RAM** (2 GB comfortable), 2+ CPU cores, ~4 GB disk.

> It only needs outbound internet (Discord gateway + voice UDP). No port forwarding required.

Requirements: Node.js ≥ 20, Python 3 with `vosk` and `numpy`, `ffmpeg`, and one [Vosk model](https://alphacephei.com/vosk/models) per language (use **small** ones: light, and they support keyword grammars).

## 3. Install

Manual install (any OS):

```bash
cd YeetBoard
npm install --omit=dev
python3 -m venv .venv && .venv/bin/pip install vosk numpy    # Windows: .venv\Scripts\pip; or set PYTHON_BIN
# download and unzip the speech models into models/, e.g. vosk-model-small-fr-0.22 and vosk-model-small-en-us-0.15
cp .env.example .env              # then set DISCORD_TOKEN, DISCORD_CLIENT_ID, DISCORD_GUILD_ID, VOSK_MODELS
npm run check                     # diagnostics (all ✅ expected)
npm start
```

Or, on Debian/Ubuntu-like systems with systemd, the helper script does all of the above and installs a service:

```bash
sudo ./deploy/install.sh          # Node 22, ffmpeg, Python venv + Vosk + numpy, FR + EN models, systemd unit
nano .env                         # DISCORD_TOKEN, DISCORD_CLIENT_ID, DISCORD_GUILD_ID
npm run check
sudo systemctl start yeetboard
journalctl -u yeetboard -f
```

More languages? Add a model per language and list it in `VOSK_MODELS` (with the script: `sudo VOSK_MODELS_TO_INSTALL="fr=vosk-model-small-fr-0.22 en=vosk-model-small-en-us-0.15 es=vosk-model-small-es-0.42" ./deploy/install.sh`). Each language costs ~150 MB RAM and CPU per speaker.

## 4. Populate your sound base

`sounds/sounds.json` (reloaded automatically when saved):

```json
{
  "sounds": [
    { "name": "airhorn",  "file": "airhorn.mp3",  "keywords": ["incroyable", "c'est pas possible", "en:no way"] },
    { "name": "sad",      "file": "sad-trombone.ogg", "keywords": ["perdu", "en:game over"], "volume": 0.6, "cooldown": 30 },
    { "name": "dune",     "file": "dune-horn.mp3", "keywords": ["en:spice"],
      "melodies": ["melodies/dune-val.wav", "melodies/dune-max.wav"], "melody_threshold": 0.5 },
    { "name": "rimshot",  "file": "rimshot.wav",  "keywords": ["blague"], "enabled": false }
  ]
}
```

| field | |
|---|---|
| `name` | unique id (used by `/play`): 1–40 letters, digits, spaces and `- _ . '` |
| `file` | path relative to `sounds/` — mp3, ogg, opus, wav, flac, m4a, webm |
| `keywords` | words or phrases; case/punctuation ignored. Heard in every language that knows the words; prefix `en:` / `fr:` to restrict to one. Max 20 per sound, 60 characters each |
| `melodies` | hummed/sung references (files under `sounds/`, usually made by `/learn`) or note lists like `"D4 F4 E4:0.5 D4:0.5 A3:2"`. Max 10 per sound; only the first 30 s of a recording are used |
| `melody_threshold` | optional, per-sound tune threshold (default `MELODY_THRESHOLD`) |
| `volume` | optional, 0.1 – 2 (× `MASTER_VOLUME`) |
| `cooldown` | optional seconds, default `DEFAULT_COOLDOWN` |
| `enabled` | optional, `false` to disable |

Or from Discord: `/addsound name:airhorn keywords:incroyable, en:no way file:<upload>`. Uploads (`/addsound`, `/learn recording:`) must be real audio files in one of these formats, at most `MAX_UPLOAD_MB` (5 MB by default).

### French + English

Every keyword goes to each language model whose vocabulary contains all its words. `game over` exists in both vocabularies, so either recognizer can fire it; `en:game over` restricts it to English. Use the prefix when a word exists in both languages but you only mean one pronunciation, or when one language keeps mishearing it (each extra language is another chance for a false trigger).

### Tunes without words (humming, chanting, whistling)

Speech recognition can't help when someone hums the Dune *Desert Chant*: there are no words. For that the bot has a second detector that compares **pitch contours**:

1. `/addsound name:dune file:<the sound to play>` (keywords optional).
2. In voice, run `/learn sound:dune` and hum/chant the motif right away (3–10 s; it stops after 1.5 s of silence). Or attach a recording: `/learn sound:dune recording:<file>`.
3. Repeat with 2–3 people / attempts: more references = more reliable.

How it matches: pitch is tracked 50×/s (YIN), turned into semitones, centred (so **any key or octave** works), then aligned with DTW allowing **0.5×–2× tempo** and local timing freedom. It fires at the best alignment once the distance is under the threshold (≈0.5–1 s after the tune ends). Speech is filtered out because it glides instead of holding notes.

Calibrating (do it once with your group):
- `LOG_MELODY_SCORES=true` → after each phrase the log shows `dune=0.42`-style distances (lower = closer).
- Hum the tune a few times (note the values), then talk / hum other songs (note those) → set `MELODY_THRESHOLD` (or `melody_threshold` per sound) between the two. Same offline: `npm run check -- hum1.m4a other-song.m4a talking.m4a`.
- Rough guide: the same tune is usually < 0.5, other tunes > 0.9.

⚠️ **Discord noise suppression (Krisp) removes humming and singing.** People who want to trigger tunes must set *Voice & Video → Noise Suppression* to **None** (or Standard), and the input sensitivity must let quiet humming through.

### Choosing good keywords

- Keywords must exist in the model's vocabulary. Unknown words are reported in the logs, in `/sounds` (⚠️) and when you `/addsound`. For names/slang (`bazinga`) add a spelling made of real words that sound the same (`bas zinga`).
- Prefer **distinctive words or 2–3 word phrases** (`"c'est pas possible"`) over very short common words (`"oui"`, `"non"`), which trigger constantly.
- Test without Discord: record yourself, then `npm run check -- ma-voix.mp3` shows what is heard and which sounds would play.

## Commands

| command | |
|---|---|
| `/join [channel]` | join your (or the given) voice channel and start listening |
| `/leave` | leave |
| `/listen enabled:false` | pause / resume detection |
| `/sounds` | list sounds + keywords (flags unknown words) |
| `/play name` | play a sound manually |
| `/addsound` / `/removesound` | manage the base |
| `/learn sound [recording]` | teach a hummed/sung tune — live in voice, or from an uploaded recording |
| `/forget sound` | delete all learned tunes of a sound |

`/addsound`, `/learn`, `/forget`, `/removesound` require *Manage Server* by default; change it in Server Settings → Integrations.

Commands only work in a server, never in DMs (Discord checks no permission there), and only in `DISCORD_GUILD_ID` when it is set. `/join` only goes to a voice channel the caller can join. `/removesound` stops the sound if it is playing, then deletes its audio file and learned tunes; `/forget` deletes the tunes. Only audio files inside `sounds/` that no other sound uses are ever deleted.

`AUTO_JOIN_CHANNEL_ID` makes the bot join a channel at startup and come back whenever someone enters it; `AUTO_LEAVE` makes it leave 15 s after the last human.

## Tuning (`.env`)

| setting | default | effect |
|---|---|---|
| `MIN_CONFIDENCE` | 0.75 | raise (0.85) if false triggers, lower (0.6) if it misses you |
| `USE_GRAMMAR` | true | `false` = full transcription; combine with `LOG_TRANSCRIPTS=true` to debug what it hears |
| `TRIGGER_ON_PARTIAL` | false | `true` = plays while you are still talking (faster, less accurate) |
| `SILENCE_MS` | 400 | silence that ends a sentence; lower = faster reaction |
| `INTERRUPT` | true | new sound cuts the current one |
| `DEFAULT_COOLDOWN` / `GLOBAL_COOLDOWN` | 10 / 1.5 s | anti-spam |
| `IGNORE_BOTS` | true | don't react to music bots |
| `VOSK_MODELS` | fr + en | `lang=path` list of speech models |
| `MELODY_THRESHOLD` | 0.6 | tune distance to fire; lower = stricter |
| `MELODY_MIN_STEADINESS` | 0.35 | raise if speech triggers tunes |
| `LOG_MELODY_SCORES` | false | log tune distances to calibrate |
| `MELODY_ENABLED` | true | turn the tune detector off to save CPU |
| `MAX_UPLOAD_MB` | 5 | max size of an uploaded sound or recording (up to 25) |

Latency is roughly `SILENCE_MS` + ~100–300 ms for keywords, ≈ 0.5–1 s after the end of a tune.

### Tricky cases handled

- **Keyword inside a sentence** ("franchement c'est incroyable ce truc") → spotted anywhere in the phrase.
- **Same keyword said twice in a row** → per-sound cooldown + global cooldown, no machine-gun.
- **Mixed-language speech** → both recognizers run on every voice; whichever hears the keyword fires (only once thanks to the cooldown).
- **Tune hummed in another key, an octave lower, slower/faster, with vibrato** → centred contour + DTW.
- **Tune hummed between two sentences** → the detector scans a sliding 12 s window, speech around it doesn't matter.
- **Only the start of the tune** → partial matches score worse than the full motif; the bot waits for the best alignment before firing.
- **Several people talking at once** → each voice is analysed separately.
- **Words the model doesn't know** (names, slang) → flagged; write them with sound-alike real words.

## Privacy

The bot hears everyone in the channel. Recognition happens on your own machine, nothing is stored, and `/join` posts a notice. Still, **tell your server members** (privacy laws such as the GDPR apply to voice even when processed locally) and use `/listen enabled:false` when someone asks.

## Troubleshooting

- **Joins but never triggers** → `LOG_TRANSCRIPTS=true`, restart, speak: no lines = no audio received (check the bot isn't server-deafened, and that it has *Connect*); lines without your keyword = vocabulary/confidence issue.
- **Tune never triggers** → `LOG_MELODY_SCORES=true`. No score lines at all = no pitch heard (noise suppression on? too quiet?); scores just above the threshold = raise it a bit or `/learn` another reference.
- **False triggers in English while people speak French** → raise `MIN_CONFIDENCE`, or prefix ambiguous keywords with `fr:` / `en:`.
- **`@discordjs/opus` failed to build** → harmless, `opusscript` (pure JS) is used instead. For lower CPU, install a C/C++ toolchain and Python 3, then `npm install @discordjs/opus`.
- **Voice connection timed out** → the host must reach Discord voice servers over outbound UDP (check your firewall).
- `npm run check` prints a full dependency report.

## Layout

```
src/index.js        bot entry: Discord client, sessions, auto-join/leave
src/voice.js        voice connection, audio receive + downsampling, trigger & playback
src/recognizer.js   manages the Python workers (one per language + melody, auto-restart)
src/sounds.js       sound base (sounds.json, hot reload, matching, add/remove)
src/commands.js     slash commands
src/check.js        diagnostics + offline test with a recording
recognizer/worker.py  analysis worker: Vosk speech (per language) or melody
recognizer/melody.py  pitch tracking (YIN) + contour matching (DTW)
deploy/             optional install script (Debian/Ubuntu) + systemd unit
test/               tests: npm test (Node), python -m unittest discover -s test -p "test_*.py" (Python)
```

## Security

Found a vulnerability? Please report it privately, see [SECURITY.md](SECURITY.md).

## License

Copyright (C) 2026 Jahiel.

YeetBoard is free software under the [GNU Affero General Public License v3.0](LICENSE) (`AGPL-3.0-only`). You may use, study, modify and share it, provided that:

- any copy or modified version you distribute stays under the AGPL-3.0, with its source code and this copyright notice;
- if you run a **modified** version for other people (for example a public bot), you offer those users its source code.

It comes with no warranty. Contributions are accepted under the same license. Sounds and speech models you add are not part of YeetBoard and keep their own licenses.
