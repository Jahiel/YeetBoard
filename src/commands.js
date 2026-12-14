// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Jahiel

import { ChannelType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder, escapeMarkdown } from 'discord.js';
import path from 'node:path';
import { config } from './config.js';
import { log } from './log.js';
import {
  AUDIO_EXTENSIONS, MAX_NAME_LENGTH, UserError, cleanName, looksLikeAudio, normalize, parseKeywords,
} from './sounds.js';
import { toWav } from './voice.js';

const manage = PermissionFlagsBits.ManageGuild;
const soundOption = (o) =>
  o.setName('sound').setDescription('Sound').setRequired(true).setAutocomplete(true).setMaxLength(MAX_NAME_LENGTH);

export const commandData = [
  new SlashCommandBuilder()
    .setName('join')
    .setDescription('Join a voice channel and start listening')
    .addChannelOption((o) =>
      o.setName('channel').setDescription('Defaults to your current voice channel')
        .addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice)),
  new SlashCommandBuilder().setName('leave').setDescription('Leave the voice channel'),
  new SlashCommandBuilder()
    .setName('listen')
    .setDescription('Pause or resume detection')
    .addBooleanOption((o) => o.setName('enabled').setDescription('on/off').setRequired(true)),
  new SlashCommandBuilder().setName('sounds').setDescription('List sounds, keywords and melodies'),
  new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a sound manually')
    .addStringOption(soundOption),
  new SlashCommandBuilder()
    .setName('addsound')
    .setDescription('Add a sound to the base')
    .setDefaultMemberPermissions(manage)
    .addStringOption((o) =>
      o.setName('name').setDescription("Unique name: letters, digits, spaces, - _ . '").setRequired(true)
        .setMaxLength(MAX_NAME_LENGTH))
    .addAttachmentOption((o) =>
      o.setName('file').setDescription(`Audio file (${AUDIO_EXTENSIONS.join(' ')}), max ${config.maxUploadMb} MB`)
        .setRequired(true))
    .addStringOption((o) =>
      o.setName('keywords').setDescription('Comma-separated. Any language by default; force one with en: / fr: (e.g. "incroyable, en:no way")')
        .setMaxLength(1000))
    .addNumberOption((o) => o.setName('volume').setDescription('0.1 – 2 (default 1)').setMinValue(0.1).setMaxValue(2))
    .addNumberOption((o) => o.setName('cooldown').setDescription('Seconds before it can replay').setMinValue(0).setMaxValue(3600)),
  new SlashCommandBuilder()
    .setName('learn')
    .setDescription('Teach a hummed / sung tune that triggers a sound (hum it in voice now, or upload a recording)')
    .setDefaultMemberPermissions(manage)
    .addStringOption(soundOption)
    .addAttachmentOption((o) =>
      o.setName('recording').setDescription(`Optional: a recording of the tune instead of humming live (max ${config.maxUploadMb} MB)`)),
  new SlashCommandBuilder()
    .setName('forget')
    .setDescription('Delete every learned tune of a sound')
    .setDefaultMemberPermissions(manage)
    .addStringOption(soundOption),
  new SlashCommandBuilder()
    .setName('removesound')
    .setDescription('Remove a sound from the base')
    .setDefaultMemberPermissions(manage)
    .addStringOption(soundOption),
].map((c) => c.toJSON());

const SOUND_COMMANDS = new Set(['play', 'learn', 'forget', 'removesound']); // the ones with a `sound` autocomplete
const DISCORD_CDN = ['cdn.discordapp.com', 'media.discordapp.net'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Escape text that we don't control (names…) before putting it in a message, so it can't add formatting or links. */
const md = (text) => escapeMarkdown(String(text));
const leftoverNote = (files) => (files.length ? `\n⚠️ ${files.length} file(s) could not be deleted, see the bot logs.` : '');

/** Download a Discord attachment: audio extension, real audio content, size limit enforced on the bytes received. */
async function download(attachment, maxMb) {
  const maxBytes = maxMb * 1024 * 1024;
  const tooBig = () => new UserError(`file too big (max ${maxMb} MB)`);
  const ext = path.extname(attachment.name ?? '').toLowerCase();
  if (!AUDIO_EXTENSIONS.includes(ext)) throw new UserError(`unsupported file type, use one of: ${AUDIO_EXTENSIONS.join(' ')}`);
  if (attachment.size > maxBytes) throw tooBig();
  const url = new URL(attachment.url);
  if (url.protocol !== 'https:' || !DISCORD_CDN.includes(url.hostname)) throw new UserError('the file must be uploaded to Discord');

  const chunks = [];
  let size = 0;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new UserError(`download failed (HTTP ${res.status})`);
    if (Number(res.headers.get('content-length')) > maxBytes) throw tooBig();
    for await (const chunk of res.body) {
      size += chunk.length;
      if (size > maxBytes) throw tooBig(); // don't trust the announced size: stop reading past the limit
      chunks.push(chunk);
    }
  } catch (err) {
    if (err instanceof UserError) throw err;
    throw new UserError(`download failed (${err.name === 'TimeoutError' ? 'timed out' : 'network error'})`);
  }
  const data = Buffer.concat(chunks);
  if (!looksLikeAudio(data, ext)) throw new UserError(`that is not a valid ${ext} audio file`);
  return { data, ext };
}

/** Wait until the melody worker has reloaded its references. */
async function melodyReloaded(pool) {
  const before = pool.melodyStatus;
  for (let i = 0; i < 50 && pool.melodyStatus === before; i++) await sleep(100);
  return pool.melodyStatus;
}

/**
 * ctx = { sessions, library, pool, config, joinChannel }. Only called for server interactions (see index.js).
 * UserError messages are shown to the user; any other error is logged and replaced by a generic message,
 * so file paths and other internals never reach Discord.
 */
export async function handleCommand(interaction, ctx) {
  try {
    await runCommand(interaction, ctx);
  } catch (err) {
    const ours = err instanceof UserError;
    if (!ours) log.error(`/${interaction.commandName} failed: ${err.stack ?? err}`);
    const content = `❌ ${ours ? err.message : 'Something went wrong, see the bot logs.'}`;
    if (interaction.deferred || interaction.replied) await interaction.editReply({ content });
    else await interaction.reply({ content, flags: MessageFlags.Ephemeral });
  }
}

async function runCommand(interaction, ctx) {
  const { sessions, library, pool } = ctx;
  const session = sessions.get(interaction.guildId);
  const reply = (content, ephemeral = true) =>
    interaction.reply({ content, flags: ephemeral ? MessageFlags.Ephemeral : undefined });

  switch (interaction.commandName) {
    case 'join': {
      const channel = interaction.options.getChannel('channel') ?? interaction.member.voice.channel;
      if (!channel) return reply('Join a voice channel first, or pass one with `channel:`.');
      // The bot hears everyone: only bring it where the caller could go and listen too.
      if (!channel.permissionsFor?.(interaction.member)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect])) {
        return reply('You can only bring me to a voice channel you can join yourself.');
      }
      await interaction.deferReply();
      await ctx.joinChannel(channel);
      const kw = library.sounds.reduce((n, s) => n + s.keywords.length, 0);
      const mel = library.sounds.filter((s) => s.melodies.length).length;
      return interaction.editReply(
        `🎙️ Listening in **${md(channel.name)}** — ${kw} keyword(s) (${pool.languages.join(' + ')}) and ${mel} tune(s).\n` +
        '-# Voices are analysed locally on the bot host; no audio is recorded or sent anywhere.');
    }

    case 'leave':
      if (!session) return reply('I am not in a voice channel.');
      session.destroy();
      return reply('👋 Bye!', false);

    case 'listen':
      if (!session) return reply('I am not in a voice channel.');
      session.listening = interaction.options.getBoolean('enabled');
      return reply(session.listening ? '👂 Detection **on**' : '🙉 Detection **paused**', false);

    case 'sounds': {
      if (!library.sounds.length) return reply('The sound base is empty. Use `/addsound` or edit `sounds/sounds.json`.');
      const missing = pool.missingKeywords(library);
      const lines = library.sounds.map((s) => {
        const kws = s.keywords.map((k) => (missing[k.display] ? `~~${k.display}~~ ⚠️` : `\`${k.display}\``));
        const tunes = pool.melodyStatus.loaded[s.name] ?? 0;
        const mel = s.melodies.length ? ` · 🎵 ${tunes}/${s.melodies.length} tune ref(s)` : '';
        return `${s.enabled ? '🔊' : '🔇'} **${md(s.name)}** — ${kws.join(', ') || '_no keyword_'}${mel}`;
      });
      const miss = Object.entries(missing);
      if (miss.length) {
        lines.push('', '⚠️ Cannot be heard: ' + miss.map(([k, why]) => `\`${k}\` (${why})`).join('; '),
          'Tip: write it with real words that sound alike (`bazinga` → `bas zinga`) or force the other language (`en:` / `fr:`).');
      }
      if (pool.melodyStatus.errors.length) lines.push('', '⚠️ Tune references ignored: ' + md(pool.melodyStatus.errors.join('; ')));
      return reply(lines.join('\n').slice(0, 1990));
    }

    case 'play': {
      if (!session) return reply('Use `/join` first.');
      const sound = library.get(interaction.options.getString('sound'));
      if (!sound) return reply('Unknown sound.');
      session.play(sound, `/play by ${interaction.member.displayName}`, { force: true });
      return reply(`▶ ${md(sound.name)}`);
    }

    case 'addsound': {
      const name = cleanName(interaction.options.getString('name'));
      if (!name) {
        throw new UserError(`invalid name: use 1-${MAX_NAME_LENGTH} letters, digits, spaces or - _ . ' (starting with a letter or a digit)`);
      }
      if (library.get(name)) throw new UserError(`a sound named **${md(name)}** already exists`);
      const { keywords, errors } = parseKeywords((interaction.options.getString('keywords') ?? '').split(','));
      if (errors.length) throw new UserError(`keywords: ${errors.join('; ')}`);
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const { data, ext } = await download(interaction.options.getAttachment('file'), config.maxUploadMb);
      library.add({
        name, ext, data,
        keywords: keywords.map((k) => k.display),
        volume: interaction.options.getNumber('volume'),
        cooldown: interaction.options.getNumber('cooldown'),
      });
      await sleep(1500); // let the recognizers report unknown words
      const missing = pool.missingKeywords(library);
      const added = library.get(name)?.keywords ?? [];
      const bad = added.filter((k) => missing[k.display]);
      return interaction.editReply(
        `✅ Added **${md(name)}**` +
        (added.length ? ` → ${added.map((k) => `\`${k.display}\``).join(', ')}` : '') +
        (bad.length ? `\n⚠️ Will never trigger: ${bad.map((k) => `\`${k.display}\` (${missing[k.display]})`).join(', ')}` : '') +
        `\n🎵 To trigger it with a hummed/sung tune: \`/learn sound:${name}\``);
    }

    case 'learn': {
      const name = interaction.options.getString('sound');
      if (!library.get(name)) return reply('Unknown sound — create it first with `/addsound`.');
      const upload = interaction.options.getAttachment('recording');
      let data;
      let ext = '.wav';
      if (upload) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        ({ data, ext } = await download(upload, config.maxUploadMb));
      } else {
        const voiceChannel = interaction.member.voice.channel;
        if (!session || voiceChannel?.id !== session.channel.id) {
          return reply('Join my voice channel first (or attach a `recording:`).');
        }
        await interaction.reply({
          content: `🎤 **Go!** Hum / sing the tune for **${md(name)}** now (up to ${config.learnMaxSeconds}s, I stop after 1.5s of silence)…`,
          flags: MessageFlags.Ephemeral,
        });
        data = toWav(await session.learn(interaction.user.id, { maxS: config.learnMaxSeconds }));
      }
      const pending = melodyReloaded(pool);
      const rel = library.addMelody(name, ext, data);
      const status = await pending;
      const err = status.errors.find((e) => e.includes(path.basename(rel)));
      if (err) {
        library.removeMelody(name, rel); // don't keep an unusable recording around
        return interaction.editReply(`⚠️ Unusable recording, not kept: ${md(err)}. Try again louder, closer to the mic, with less noise.`);
      }
      const n = status.loaded[name] ?? 0;
      return interaction.editReply(
        `✅ Learned! **${md(name)}** now has ${n} tune reference(s).` +
        (n < 3 ? ' Add 1–2 more (other people, other keys) for reliable detection.' : ''));
    }

    case 'forget': {
      const name = interaction.options.getString('sound');
      if (!library.get(name)) return reply('Unknown sound.');
      const { count, leftovers } = library.clearMelodies(name);
      return reply(`🗑️ Deleted ${count} tune reference(s) of **${md(name)}**.${leftoverNote(leftovers)}`);
    }

    case 'removesound': {
      const name = interaction.options.getString('sound');
      if (!library.get(name)) return reply('Unknown sound.');
      // Stop it first: a removed sound shouldn't keep playing, and Windows can't delete a file being played.
      let stopped = false;
      for (const s of sessions.values()) stopped = s.stopSound(name) || stopped;
      if (stopped) await sleep(300);
      const { leftovers } = library.remove(name);
      return reply(`🗑️ Removed **${md(name)}**${leftoverNote(leftovers)}`);
    }

    default:
      log.warn(`Unknown command /${interaction.commandName} (left over from an older version?)`);
      return reply('❌ Unknown command.');
  }
}

export async function handleAutocomplete(interaction, { library }) {
  if (!SOUND_COMMANDS.has(interaction.commandName)) return interaction.respond([]);
  const q = normalize(interaction.options.getFocused());
  const choices = library.sounds
    .filter((s) => normalize(s.name).includes(q) || s.keywords.some((k) => k.text.includes(q)))
    .slice(0, 25)
    .map((s) => ({ name: s.name, value: s.name }));
  await interaction.respond(choices);
}
