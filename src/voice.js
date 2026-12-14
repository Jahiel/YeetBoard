// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Jahiel

import {
  AudioPlayerStatus,
  EndBehaviorType,
  NoSubscriberBehavior,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
} from '@discordjs/voice';
import prism from 'prism-media';
import { log } from './log.js';
import { UserError } from './sounds.js';

/** 48 kHz stereo s16le -> 16 kHz mono s16le (average of 3 frames x 2 channels). */
export function downsample(pcm) {
  const frames = Math.floor(pcm.length / 12); // 3 stereo frames of 4 bytes
  const out = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) {
    const o = i * 12;
    const sum =
      pcm.readInt16LE(o) + pcm.readInt16LE(o + 2) +
      pcm.readInt16LE(o + 4) + pcm.readInt16LE(o + 6) +
      pcm.readInt16LE(o + 8) + pcm.readInt16LE(o + 10);
    out.writeInt16LE(Math.round(sum / 6), i * 2);
  }
  return out;
}

/** 16 kHz mono s16le PCM -> WAV file bytes. */
export function toWav(pcm, rate = 16000) {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

/** Which session is listening to which speaker (a user is in one voice channel at a time). */
export const speakerSessions = new Map();

/** One voice connection + player per guild. */
export class GuildSession {
  constructor({ channel, recognizer, library, config, onDestroy }) {
    this.guild = channel.guild;
    this.channel = channel;
    this.recognizer = recognizer;
    this.library = library;
    this.config = config;
    this.onDestroy = onDestroy;
    this.listening = true;
    this.lastPlayed = new Map(); // sound name -> timestamp
    this.lastAny = 0;
    this.utterances = new Map(); // userId -> Set of keywords already fired in current utterance
    this.learning = new Map(); // userId -> recording in progress (/learn)
    this.destroyed = false;

    this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
    this.player.on('error', (err) => log.error(`[${this.guild.name}] playback error: ${err.message}`));

    this.connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false, // must hear people
      selfMute: false,
    });
    this.connection.subscribe(this.player);
    this.#wireConnection();
    this.#wireReceiver();
  }

  async ready() {
    await entersState(this.connection, VoiceConnectionStatus.Ready, 20_000);
  }

  #wireConnection() {
    this.connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        // Moved to another channel or a short network hiccup: Discord reconnects by itself.
        await Promise.race([
          entersState(this.connection, VoiceConnectionStatus.Signalling, 5_000),
          entersState(this.connection, VoiceConnectionStatus.Connecting, 5_000),
        ]);
      } catch {
        this.destroy(); // really disconnected (kicked, channel deleted…)
      }
    });
    this.connection.on(VoiceConnectionStatus.Destroyed, () => this.destroy());
    this.connection.on('error', (err) => log.error(`[${this.guild.name}] voice error: ${err.message}`));
  }

  #wireReceiver() {
    const receiver = this.connection.receiver;
    receiver.speaking.on('start', (userId) => {
      if ((!this.listening && !this.learning.has(userId)) || receiver.subscriptions.has(userId)) return;
      const member = this.guild.members.cache.get(userId);
      if (this.config.ignoreBots && member?.user.bot) return;

      speakerSessions.set(userId, this);
      const opus = receiver.subscribe(userId, {
        end: { behavior: EndBehaviorType.AfterSilence, duration: this.config.silenceMs },
      });
      const decoder = new prism.opus.Decoder({ rate: 48000, channels: 2, frameSize: 960 });
      decoder.on('data', (pcm) => {
        const pcm16 = downsample(pcm);
        const rec = this.learning.get(userId);
        if (rec) return rec.push(pcm16); // learning a melody: don't trigger meanwhile
        if (this.listening) this.recognizer.feed(userId, pcm16);
      });
      decoder.on('error', (err) => log.warn(`opus decode (${userId}): ${err.message}`));
      opus.on('error', (err) => log.warn(`receive stream (${userId}): ${err.message}`));
      opus.once('end', () => {
        opus.unpipe(decoder);
        decoder.destroy();
        this.recognizer.end(userId);
      });
      opus.pipe(decoder);
    });
  }

  /** Called with every recognizer result for a speaker in this session. */
  handleResult({ user, final, text, words, lang }) {
    if (!this.listening) return;
    if (this.config.logTranscripts) {
      const name = this.guild.members.cache.get(user)?.displayName ?? user;
      if (final) log.info(`[${this.guild.name}] (${lang}) ${name}: "${text}"`);
    }
    if (!final && !this.config.triggerOnPartial) return;

    const fired = this.utterances.get(user) ?? new Set();
    const hits = this.library.match(text, final ? words : null, final ? this.config.minConfidence : 0, lang);
    for (const hit of hits) {
      if (fired.has(hit.keyword)) continue; // already fired from a partial of this utterance
      fired.add(hit.keyword);
      const name = this.guild.members.cache.get(user)?.displayName ?? user;
      if (this.play(hit.sound, `"${hit.keyword}" by ${name} (conf ${hit.conf.toFixed(2)})`)) break; // one sound per hit batch
    }
    if (final) this.utterances.delete(user);
    else this.utterances.set(user, fired);
  }

  /** Melody worker recognised a hummed / sung tune. */
  handleMelody({ user, sound: soundName, distance }) {
    if (!this.listening) return;
    const sound = this.library.get(soundName);
    if (!sound?.enabled) return;
    const name = this.guild.members.cache.get(user)?.displayName ?? user;
    this.play(sound, `melody hummed by ${name} (distance ${distance.toFixed(2)})`);
  }

  /**
   * Record the next thing `userId` hums/sings (stops after `silenceS` of silence or `maxS`).
   * @returns Promise<Buffer> 16 kHz mono PCM
   */
  learn(userId, { maxS = 15, silenceS = 1.5, waitS = 20 } = {}) {
    if (this.learning.has(userId)) return Promise.reject(new UserError('already recording you'));
    return new Promise((resolve, reject) => {
      const chunks = [];
      let first = 0;
      let last = 0;
      const started = Date.now();
      const rec = { push: (pcm) => { const now = Date.now(); first ||= now; last = now; chunks.push(pcm); } };
      this.learning.set(userId, rec);
      const timer = setInterval(() => {
        const now = Date.now();
        const done = first && (now - last > silenceS * 1000 || now - first > maxS * 1000);
        const idle = !first && now - started > waitS * 1000;
        if (!done && !idle && !this.destroyed) return;
        clearInterval(timer);
        this.learning.delete(userId);
        if (!first) reject(new UserError("I didn't hear anything (are you muted? is noise suppression eating your humming?)"));
        else resolve(Buffer.concat(chunks));
      }, 200);
    });
  }

  /** @returns true if the sound started */
  play(sound, reason = 'manual', { force = false } = {}) {
    const now = Date.now();
    const cooldown = (sound.cooldown ?? this.config.defaultCooldown) * 1000;
    if (!force) {
      if (now - (this.lastPlayed.get(sound.name) ?? 0) < cooldown) return false;
      if (now - this.lastAny < this.config.globalCooldown * 1000) return false;
      if (!this.config.interrupt && this.player.state.status === AudioPlayerStatus.Playing) return false;
    }
    try {
      const resource = createAudioResource(sound.filePath, { inlineVolume: true, metadata: { name: sound.name } });
      resource.volume.setVolume(Math.max(0, Math.min(2, (sound.volume ?? 1) * this.config.masterVolume)));
      this.player.play(resource);
      this.lastPlayed.set(sound.name, now);
      this.lastAny = now;
      log.info(`[${this.guild.name}] ▶ ${sound.name} — ${reason}`);
      return true;
    } catch (err) {
      log.error(`[${this.guild.name}] cannot play ${sound.name}: ${err.message}`);
      return false;
    }
  }

  /** Stop playback if `name` is the sound playing (e.g. it is being removed). @returns true if it was */
  stopSound(name) {
    if (this.player.state.resource?.metadata?.name !== name) return false;
    this.player.stop(true);
    return true;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.player.stop(true);
    for (const [userId, s] of speakerSessions) if (s === this) speakerSessions.delete(userId);
    if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) this.connection.destroy();
    this.onDestroy?.(this);
    log.info(`[${this.guild.name}] left voice`);
  }
}
