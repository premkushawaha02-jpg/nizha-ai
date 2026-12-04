import http from 'http';
import { Client, GatewayIntentBits } from 'discord.js';

const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('NizhaAI is online!');
}).listen(PORT, () => {
  console.log(`Health server listening on port ${PORT}`);
});

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});

const ALLOWED_CHANNELS = ['general', 'screenshots'];
const PRIVILEGED_ROLES = ['Owner', 'Leader', 'Member'];
const userCounts = new Map();
const MAX_OTHER_REPLIES = 2;

const BLOCKED_WORDS = [
  /\bnuke\b/i,
  /\braid\b/i,
  /\bwizz\b/i,
  /\bdox\b/i,
  /@everyone/i,
  /@here/i,
];

function isThreatOrSpam(text) {
  if (!text) return false;
  if (BLOCKED_WORDS.some((r) => r.test(text))) return true;
  if (/(.)\1{14,}/.test(text)) return true;
  return false;
}

function isOwnerOrMember(member) {
  if (!member) return false;
  if (member.guild.ownerId === member.id) return true;
  return member.roles.cache.some((role) => PRIVILEGED_ROLES.includes(role.name));
}

client.once('ready', () => {
  console.log(`NizhaAI live as ${client.user.tag}`);
});

client.on('messageCreate', async (message) => {
  if (message.author.bot || !message.guild) return;

  const chName = message.channel.name?.toLowerCase() || '';
  if (!ALLOWED_CHANNELS.includes(chName)) return;

  if (!message.mentions.has(client.user)) return;

  if (isThreatOrSpam(message.content)) return;

  const privileged = isOwnerOrMember(message.member);

  if (!privileged) {
    const used = userCounts.get(message.author.id) || 0;
    if (used >= MAX_OTHER_REPLIES) return;
    userCounts.set(message.author.id, used + 1);
  }

  try {
    if (privileged) {
      await message.reply(
        `NizhaAI online for **SPAWN KNIGHT SQUAD**. Ready for orders, **${message.author.username}**.`
      );
    } else {
      const current = userCounts.get(message.author.id) || 1;
      await message.reply(
        `NizhaAI active. Limited mode (${current}/${MAX_OTHER_REPLIES}).`
      );
    }
  } catch (err) {
    console.error('Error sending reply:', err);
  }
});

client.login(process.env.DISCORD_TOKEN);
