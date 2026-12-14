import { ChannelType, MessageFlags, PermissionFlagsBits, SlashCommandBuilder } from 'discord.js';
import path from 'node:path';
import { AUDIO_EXTENSIONS, normalize } from './sounds.js';
import { toWav } from './voice.js';

const manage = PermissionFlagsBits.ManageGuild;
const soundOption = (o) => o.setName('sound').setDescription('Sound').setRequired(true).setAutocomplete(true);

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
    .addStringOption((o) => o.setName('name').setDescription('Unique name').setRequired(true).setMaxLength(40))
    .addAttachmentOption((o) => o.setName('file').setDescription(`Audio file (${AUDIO_EXTENSIONS.join(' ')})`).setRequired(true))
    .addStringOption((o) =>
      o.setName('keywords').setDescription('Comma-separated. Any language by default; force one with en: / fr: (e.g. "incroyable, en:no way")'))
    .addNumberOption((o) => o.setName('volume').setDescription('0.1 – 2 (default 1)').setMinValue(0.1).setMaxValue(2))
    .addNumberOption((o) => o.setName('cooldown').setDescription('Seconds before it can replay').setMinValue(0).setMaxValue(3600)),
  new SlashCommandBuilder()
    .setName('learn')
    .setDescription('Teach a hummed / sung tune that triggers a sound (hum it in voice now, or upload a recording)')
    .setDefaultMemberPermissions(manage)
    .addStringOption(soundOption)
    .addAttachmentOption((o) => o.setName('recording').setDescription('Optional: a recording of the tune instead of humming live')),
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

const safeName = (s) => s.normalize('NFD').replace(/[^\w-]+/g, '_').toLowerCase() || 'sound';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function download(attachment, maxMb) {
  if (attachment.size > maxMb * 1024 * 1024) throw new Error(`file too big (max ${maxMb} MB)`);
  const ext = path.extname(attachment.name).toLowerCase();
  if (!AUDIO_EXTENSIONS.includes(ext)) throw new Error(`unsupported file type, use one of: ${AUDIO_EXTENSIONS.join(' ')}`);
  const res = await fetch(attachment.url);
  if (!res.ok) throw new Error(`download failed (HTTP ${res.status})`);
  return { data: Buffer.from(await res.arrayBuffer()), ext };
}

/** Wait until the melody worker has reloaded its references. */
async function melodyReloaded(pool) {
  const before = pool.melodyStatus;
  for (let i = 0; i < 50 && pool.melodyStatus === before; i++) await sleep(100);
  return pool.melodyStatus;
}

/** ctx = { sessions, library, pool, config, joinChannel } */
export async function handleCommand(interaction, ctx) {
  const { sessions, library, pool, config } = ctx;
  const session = sessions.get(interaction.guildId);
  const reply = (content, ephemeral = true) =>
    interaction.reply({ content, flags: ephemeral ? MessageFlags.Ephemeral : undefined });

  switch (interaction.commandName) {
    case 'join': {
      const channel = interaction.options.getChannel('channel') ?? interaction.member?.voice?.channel;
      if (!channel) return reply('Join a voice channel first, or pass one with `channel:`.');
      await interaction.deferReply();
      try {
        await ctx.joinChannel(channel);
        const kw = library.sounds.reduce((n, s) => n + s.keywords.length, 0);
        const mel = library.sounds.filter((s) => s.melodies.length).length;
        return interaction.editReply(
          `🎙️ Listening in **${channel.name}** — ${kw} keyword(s) (${pool.languages.join(' + ')}) and ${mel} tune(s).\n` +
          '-# Voices are analysed locally on the bot host; no audio is recorded or sent anywhere.');
      } catch (err) {
        return interaction.editReply(`❌ Could not join: ${err.message}`);
      }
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
        return `${s.enabled ? '🔊' : '🔇'} **${s.name}** — ${kws.join(', ') || '_no keyword_'}${mel}`;
      });
      const miss = Object.entries(missing);
      if (miss.length) {
        lines.push('', '⚠️ Cannot be heard: ' + miss.map(([k, why]) => `\`${k}\` (${why})`).join('; '),
          'Tip: write it with real words that sound alike (`bazinga` → `bas zinga`) or force the other language (`en:` / `fr:`).');
      }
      if (pool.melodyStatus.errors.length) lines.push('', '⚠️ Tune references ignored: ' + pool.melodyStatus.errors.join('; '));
      return reply(lines.join('\n').slice(0, 1990));
    }

    case 'play': {
      if (!session) return reply('Use `/join` first.');
      const sound = library.get(interaction.options.getString('sound'));
      if (!sound) return reply('Unknown sound.');
      session.play(sound, `/play by ${interaction.member?.displayName ?? interaction.user.username}`, { force: true });
      return reply(`▶ ${sound.name}`);
    }

    case 'addsound': {
      const name = interaction.options.getString('name').trim();
      const keywords = (interaction.options.getString('keywords') ?? '').split(',').map((k) => k.trim()).filter((k) => normalize(k));
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      try {
        const { data, ext } = await download(interaction.options.getAttachment('file'), config.maxUploadMb);
        library.add({
          name, keywords, data,
          fileName: `${safeName(name)}-${Date.now().toString(36)}${ext}`,
          volume: interaction.options.getNumber('volume'),
          cooldown: interaction.options.getNumber('cooldown'),
        });
        await sleep(1500); // let the recognizers report unknown words
        const missing = pool.missingKeywords(library);
        const bad = library.get(name).keywords.filter((k) => missing[k.display]);
        return interaction.editReply(
          `✅ Added **${name}**` +
          (keywords.length ? ` → ${library.get(name).keywords.map((k) => `\`${k.display}\``).join(', ')}` : '') +
          (bad.length ? `\n⚠️ Will never trigger: ${bad.map((k) => `\`${k.display}\` (${missing[k.display]})`).join(', ')}` : '') +
          `\n🎵 To trigger it with a hummed/sung tune: \`/learn sound:${name}\``);
      } catch (err) {
        return interaction.editReply(`❌ ${err.message}`);
      }
    }

    case 'learn': {
      const name = interaction.options.getString('sound');
      if (!library.get(name)) return reply('Unknown sound — create it first with `/addsound`.');
      const upload = interaction.options.getAttachment('recording');
      let data;
      let ext = '.wav';
      if (upload) {
        await interaction.deferReply({ flags: MessageFlags.Ephemeral });
        try {
          ({ data, ext } = await download(upload, config.maxUploadMb));
        } catch (err) {
          return interaction.editReply(`❌ ${err.message}`);
        }
      } else {
        const voiceChannel = interaction.member?.voice?.channel;
        if (!session || voiceChannel?.id !== session.channel.id) {
          return reply('Join my voice channel first (or attach a `recording:`).');
        }
        await interaction.reply({
          content: `🎤 **Go!** Hum / sing the tune for **${name}** now (up to ${config.learnMaxSeconds}s, I stop after 1.5s of silence)…`,
          flags: MessageFlags.Ephemeral,
        });
        try {
          const pcm = await session.learn(interaction.user.id, { maxS: config.learnMaxSeconds });
          data = toWav(pcm);
        } catch (err) {
          return interaction.editReply(`❌ ${err.message}`);
        }
      }
      try {
        const file = `${safeName(name)}-${Date.now().toString(36)}${ext}`;
        const pending = melodyReloaded(pool);
        library.addMelody(name, file, data);
        const status = await pending;
        const err = status.errors.find((e) => e.includes(file));
        if (err) {
          return interaction.editReply(`⚠️ Saved, but unusable: ${err}. Try again louder, closer to the mic, with less noise.`);
        }
        const n = status.loaded[name] ?? 0;
        return interaction.editReply(
          `✅ Learned! **${name}** now has ${n} tune reference(s).` +
          (n < 3 ? ' Add 1–2 more (other people, other keys) for reliable detection.' : ''));
      } catch (err) {
        return interaction.editReply(`❌ ${err.message}`);
      }
    }

    case 'forget':
      try {
        const n = library.clearMelodies(interaction.options.getString('sound'));
        return reply(`🗑️ Deleted ${n} tune reference(s).`);
      } catch (err) {
        return reply(`❌ ${err.message}`);
      }

    case 'removesound':
      try {
        library.remove(interaction.options.getString('sound'));
        return reply(`🗑️ Removed **${interaction.options.getString('sound')}**`);
      } catch (err) {
        return reply(`❌ ${err.message}`);
      }
  }
}

export async function handleAutocomplete(interaction, { library }) {
  const q = normalize(interaction.options.getFocused());
  const choices = library.sounds
    .filter((s) => normalize(s.name).includes(q) || s.keywords.some((k) => k.text.includes(q)))
    .slice(0, 25)
    .map((s) => ({ name: s.name, value: s.name }));
  await interaction.respond(choices);
}
