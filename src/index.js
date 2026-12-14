import { Client, Events, GatewayIntentBits, REST, Routes } from 'discord.js';
import { config } from './config.js';
import { log } from './log.js';
import { SoundLibrary } from './sounds.js';
import { RecognizerPool } from './recognizer.js';
import { GuildSession, speakerSessions } from './voice.js';
import { commandData, handleAutocomplete, handleCommand } from './commands.js';

if (!config.token) {
  log.error('DISCORD_TOKEN is missing. Copy .env.example to .env and fill it in.');
  process.exit(1);
}

// ---- sound base + speech recognizer -----------------------------------------
const library = new SoundLibrary(config.soundsDir, { melodyThreshold: config.melodyThreshold });
const recognizer = new RecognizerPool(config);
log.info(`Speech languages: ${recognizer.languages.join(', ')} · melody detection: ${config.melodyEnabled ? 'on' : 'off'}`);

library.on('change', () => recognizer.configure(library));
let lastReport = '';
recognizer.on('status', () => {
  // Log problems once per change, after all workers have reported.
  const missing = recognizer.missingKeywords(library);
  const report = JSON.stringify([missing, recognizer.melodyStatus.errors]);
  if (report === lastReport) return;
  lastReport = report;
  for (const [k, why] of Object.entries(missing)) log.warn(`Keyword "${k}" can't be heard: ${why}`);
  for (const e of recognizer.melodyStatus.errors) log.warn(`Tune reference ignored: ${e}`);
  const tunes = Object.entries(recognizer.melodyStatus.loaded);
  if (tunes.length) log.info(`Tunes: ${tunes.map(([s, n]) => `${s} (${n} ref)`).join(', ')}`);
});
recognizer.on('result', (msg) => speakerSessions.get(msg.user)?.handleResult(msg));
recognizer.on('melody', (msg) => speakerSessions.get(msg.user)?.handleMelody(msg));
recognizer.on('melody_score', ({ user, scores }) => {
  const s = speakerSessions.get(user);
  const name = s?.guild.members.cache.get(user)?.displayName ?? user;
  log.info(`🎵 ${name} tune distances: ${Object.entries(scores).map(([k, v]) => `${k}=${v}`).join(' ')}`);
});

library.load();
library.watch();
recognizer.start();

// ---- discord ----------------------------------------------------------------
const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
const sessions = new Map(); // guildId -> GuildSession

async function joinChannel(channel) {
  const existing = sessions.get(channel.guild.id);
  if (existing?.channel.id === channel.id) return existing;
  existing?.destroy();
  const session = new GuildSession({
    channel, recognizer, library, config,
    onDestroy: (s) => sessions.get(s.guild.id) === s && sessions.delete(s.guild.id),
  });
  sessions.set(channel.guild.id, session);
  try {
    await session.ready();
  } catch (err) {
    session.destroy();
    throw new Error('voice connection timed out (check the bot has Connect + Speak permissions)');
  }
  log.info(`[${channel.guild.name}] joined #${channel.name}`);
  return session;
}

async function registerCommands() {
  const rest = new REST().setToken(config.token);
  const appId = config.clientId || client.application.id;
  if (config.guildId) {
    await rest.put(Routes.applicationGuildCommands(appId, config.guildId), { body: commandData });
    log.info(`Slash commands registered on guild ${config.guildId}`);
  } else {
    await rest.put(Routes.applicationCommands(appId), { body: commandData });
    log.info('Slash commands registered globally (may take a while to appear)');
  }
}

client.once(Events.ClientReady, async () => {
  log.info(`Logged in as ${client.user.tag}`);
  await registerCommands().catch((err) => log.error(`Command registration failed: ${err.message}`));

  if (config.autoJoinChannelId) {
    try {
      const channel = await client.channels.fetch(config.autoJoinChannelId);
      await joinChannel(channel);
    } catch (err) {
      log.error(`Auto-join failed: ${err.message}`);
    }
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  const ctx = { sessions, library, pool: recognizer, config, joinChannel };
  try {
    if (interaction.isAutocomplete()) await handleAutocomplete(interaction, ctx);
    else if (interaction.isChatInputCommand()) await handleCommand(interaction, ctx);
  } catch (err) {
    log.error(`Interaction failed: ${err.stack ?? err}`);
  }
});

// Leave when only bots remain; re-join the auto-join channel when someone comes back.
const leaveTimers = new Map();
client.on(Events.VoiceStateUpdate, (oldState, newState) => {
  const guildId = newState.guild.id;
  const session = sessions.get(guildId);

  if (config.autoLeave && session) {
    const humans = session.channel.members.filter((m) => !m.user.bot).size;
    clearTimeout(leaveTimers.get(guildId));
    if (humans === 0) leaveTimers.set(guildId, setTimeout(() => session.destroy(), 15_000));
  }

  if (!session && config.autoJoinChannelId && newState.channelId === config.autoJoinChannelId && !newState.member.user.bot) {
    joinChannel(newState.channel).catch((err) => log.error(`Auto-join failed: ${err.message}`));
  }
  // Forget speakers that left the session's channel.
  if (oldState.channelId && oldState.channelId !== newState.channelId) speakerSessions.delete(newState.id);
});

const shutdown = () => {
  log.info('Shutting down…');
  for (const s of sessions.values()) s.destroy();
  recognizer.stop();
  client.destroy().finally(() => process.exit(0));
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

client.login(config.token).catch((err) => {
  log.error(`Discord login failed: ${err.message}`);
  recognizer.stop();
  process.exit(1);
});
