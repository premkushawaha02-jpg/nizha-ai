import http from 'http';
import { Client, GatewayIntentBits } from 'discord.js';

const PORT = process.env.PORT || 3000;
const DISCORD_TOKEN = process.env.DISCORD_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = 'gemini-3.5-flash';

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
const conversationHistory = new Map();
const MAX_OTHER_REPLIES = 2;
const MAX_HISTORY_TURNS = 12;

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

function getHistoryKey(channelId, userId) {
  return `${channelId}:${userId}`;
}

function getUserHistory(channelId, userId) {
  return conversationHistory.get(getHistoryKey(channelId, userId)) || [];
}

function saveUserTurn(channelId, userId, userText, assistantText) {
  const key = getHistoryKey(channelId, userId);
  const existing = conversationHistory.get(key) || [];
  const updated = [
    ...existing,
    { role: 'user', parts: [{ text: userText }] },
    { role: 'model', parts: [{ text: assistantText }] },
  ].slice(-MAX_HISTORY_TURNS * 2);

  conversationHistory.set(key, updated);
}

function buildFallbackReply(promptText, isPrivileged, remainingForOther) {
  const clean = (promptText || '').trim();
  const isEnglish = /^[a-zA-Z0-9\s.,?!'"()-]+$/.test(clean) && !/\b(kya|hai|bhai|kar|kr|bata|kaise|kahan|kyu|kyun|nahi|haan|acha|accha|bol|scene)\b/i.test(clean);

  if (isEnglish) {
    return isPrivileged
      ? 'Got it. Tell me what you want to do next.'
      : `Got it. (${remainingForOther} replies left)`;
  }

  return isPrivileged
    ? 'Samajh gaya, bata aage kya karna hai.'
    : `Samajh gaya. (${remainingForOther} replies left)`;
}

async function generateGeminiReply(promptText, authorName, channelId, userId, isPrivileged, remainingForOther) {
  const clean = (promptText || '').trim();

  if (!GEMINI_API_KEY) {
    return buildFallbackReply(clean, isPrivileged, remainingForOther);
  }

  const systemInstruction = [
    'You are NizhaAI, a direct and helpful Discord assistant.',
    'STRICT LANGUAGE RULE: If the user writes in English, reply strictly in natural English. If the user writes in Hindi or Hinglish, reply strictly in natural Hindi/Hinglish matching their style.',
    'MEMORY RULE: Remember and continue the ongoing conversation context naturally.',
    'OUTPUT RULE: Give only the direct, complete answer. Do not add filler intros, filler outros, meta commentary, or cut sentences mid-thought.',
  ].join(' ');

  const userPrompt = clean || 'Hello';
  const pastTurns = getUserHistory(channelId, userId);
  const contents = [
    ...pastTurns,
    {
      role: 'user',
      parts: [{ text: userPrompt }],
    },
  ];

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
          contents,
          generationConfig: {
            temperature: 0.7,
            maxOutputTokens: 1000,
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

    saveUserTurn(channelId, userId, userPrompt, replyText);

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
      const reply = await generateGeminiReply(
        promptText,
        authorName,
        message.channel.id,
        message.author.id,
        true,
        0
      );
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

    const reply = await generateGeminiReply(
      promptText,
      authorName,
      message.channel.id,
      message.author.id,
      false,
      remaining
    );
    await message.reply(reply);
  } catch (err) {
    console.error('Error handling messageCreate:', err);
  }
});

client.login(DISCORD_TOKEN).catch((err) => {
  console.error('Discord login failed:', err);
  process.exit(1);
});

    
