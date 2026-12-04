import http from 'http';
import { Client, GatewayIntentBits } from 'discord.js';

const PORT = process.env.PORT || 3000;
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = 'gemini-2.5-flash';

if (!DISCORD_TOKEN) {
  console.error('Missing DISCORD_TOKEN environment variable.');
  process.exit(1);
}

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

const ALLOWED_CHANNELS = ['announcements', 'general'];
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

function stripBotMention(content, botId) {
  return content.replace(new RegExp(`<@!?${botId}>`, 'g'), '').trim();
}

function buildFallbackReply(promptText, isPrivileged, remainingForOther) {
  const clean = (promptText || '').trim();
  const lower = clean.toLowerCase();

  if (!clean || ['hi', 'hlo', 'hello', 'hey', 'yo'].includes(lower)) {
    return isPrivileged
      ? 'Bol bhai, kya scene hai?'
      : `Yo! Kya chal raha hai? (${remainingForOther} replies left)`;
  }

  if (lower.includes('party')) {
    return isPrivileged
      ? 'Party time shuru karo bhai, main yahan hoon.'
      : `Party mode on! (${remainingForOther} replies left)`;
  }

  return isPrivileged
    ? `Samajh gaya bhai: "${clean}" — bata aage kya karna hai?`
    : `"${clean}" — samajh gaya. (${remainingForOther} replies left)`;
}

async function generateGeminiReply(promptText, authorName, isPrivileged, remainingForOther) {
  const clean = (promptText || '').trim();

  if (!GEMINI_API_KEY) {
    return buildFallbackReply(clean, isPrivileged, remainingForOther);
  }

  const systemInstruction = [
    'You are NizhaAI, a smart, chill, natural Discord assistant for a gaming and community server.',
    'Reply in natural Hinglish or English matching the user.',
    'Never repeat the user back mechanically with "Sun liya bhai: ...".',
    'Keep answers concise, helpful, and conversational (under 1200 characters).',
  ].join(' ');

  const userPrompt = clean || `User ${authorName} mentioned you with a greeting.`;

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: systemInstruction }],
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: userPrompt }],
            },
          ],
          generationConfig: {
            temperature: 0.8,
            maxOutputTokens: 350,
          },
        }),
      }
    );

    if (!response.ok) {
      const errText = await response.text();
      console.error('Gemini API HTTP error:', response.status, errText);
      return buildFallbackReply(clean, isPrivileged, remainingForOther);
    }

    const data = await response.json();
    const replyText = data?.candidates?.[0]?.content?.parts
      ?.map((p) => p?.text || '')
      .join('')
      .trim();

    if (!replyText) {
      return buildFallbackReply(clean, isPrivileged, remainingForOther);
    }

    const trimmedReply = replyText.slice(0, 1850);
    return isPrivileged
      ? trimmedReply
      : `${trimmedReply}\n-# (${remainingForOther} replies left)`;
  } catch (err) {
    console.error('Gemini request failed:', err);
    return buildFallbackReply(clean, isPrivileged, remainingForOther);
  }
}

client.once('ready', () => {
  console.log(`NizhaAI live as ${client.user.tag}`);
});

client.on('messageCreate', async (message) => {
  try {
    if (message.author.bot || !message.guild) return;

    const chName = message.channel?.name?.toLowerCase() || '';
    const isAllowedChannel = ALLOWED_CHANNELS.some((name) => chName.includes(name));
    if (!isAllowedChannel) return;

    if (!client.user || !message.mentions.has(client.user)) return;

    const promptText = stripBotMention(message.content, client.user.id);
    if (isThreatOrSpam(promptText)) {
      await message.reply('Blocked: Spam or restricted keyword detected.');
      return;
    }

    const member = message.member || (await message.guild.members.fetch(message.author.id).catch(() => null));
    const privileged = isOwnerOrMember(member);
    const authorName = member?.displayName || message.author.username;

    if (privileged) {
      const reply = await generateGeminiReply(promptText, authorName, true, 0);
      await message.reply(reply);
      return;
    }

    const currentCount = userCounts.get(message.author.id) || 0;
    if (currentCount >= MAX_OTHER_REPLIES) {
      await message.reply(`Limit reached (${MAX_OTHER_REPLIES}/${MAX_OTHER_REPLIES}). Only Owner, Leader, or Member can chat freely.`);
      return;
    }

    const nextCount = currentCount + 1;
    userCounts.set(message.author.id, nextCount);
    const remaining = MAX_OTHER_REPLIES - nextCount;

    const reply = await generateGeminiReply(promptText, authorName, false, remaining);
    await message.reply(reply);
  } catch (err) {
    console.error('Error handling messageCreate:', err);
  }
});

client.login(DISCORD_TOKEN).catch((err) => {
  console.error('Discord login failed:', err);
  process.exit(1);
});
