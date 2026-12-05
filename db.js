import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

export function initDatabase(dbPath = './data/nizha_v3.sqlite') {
  const resolvedPath = path.resolve(dbPath);
  const dirPath = path.dirname(resolvedPath);
  fs.mkdirSync(dirPath, { recursive: true });

  const db = new Database(resolvedPath);

  db.pragma('journal_mode = WAL');
  db.pragma('synchronous = NORMAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');

  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_turns (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'model')),
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_turns_scope_time
      ON conversation_turns (guild_id, channel_id, user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS user_quotas (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      quota_day TEXT NOT NULL,
      reply_count INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id, quota_day)
    );

    CREATE INDEX IF NOT EXISTS idx_quotas_day
      ON user_quotas (quota_day);

    CREATE TABLE IF NOT EXISTS bot_state (
      state_key TEXT PRIMARY KEY,
      state_value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const selectTurnsStmt = db.prepare(`
    SELECT role, content, created_at
    FROM conversation_turns
    WHERE guild_id = ?
      AND channel_id = ?
      AND user_id = ?
      AND created_at >= ?
    ORDER BY id DESC
    LIMIT ?
  `);

  const insertTurnStmt = db.prepare(`
    INSERT INTO conversation_turns (guild_id, channel_id, user_id, role, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const deleteExpiredTurnsStmt = db.prepare(`
    DELETE FROM conversation_turns
    WHERE created_at < ?
  `);

  const listTurnScopesStmt = db.prepare(`
    SELECT DISTINCT guild_id, channel_id, user_id
    FROM conversation_turns
  `);

  const pruneScopeExcessStmt = db.prepare(`
    DELETE FROM conversation_turns
    WHERE guild_id = ?
      AND channel_id = ?
      AND user_id = ?
      AND id NOT IN (
        SELECT id
        FROM conversation_turns
        WHERE guild_id = ?
          AND channel_id = ?
          AND user_id = ?
        ORDER BY id DESC
        LIMIT ?
      )
  `);

  const selectQuotaStmt = db.prepare(`
    SELECT reply_count
    FROM user_quotas
    WHERE guild_id = ?
      AND user_id = ?
      AND quota_day = ?
  `);

  const upsertIncrementQuotaStmt = db.prepare(`
    INSERT INTO user_quotas (guild_id, user_id, quota_day, reply_count, updated_at)
    VALUES (?, ?, ?, 1, ?)
    ON CONFLICT (guild_id, user_id, quota_day)
    DO UPDATE SET
      reply_count = user_quotas.reply_count + 1,
      updated_at = excluded.updated_at
  `);

  const deleteOldQuotasStmt = db.prepare(`
    DELETE FROM user_quotas
    WHERE quota_day < ?
  `);

  const selectBotStateStmt = db.prepare(`
    SELECT state_value FROM bot_state WHERE state_key = ?
  `);

  const upsertBotStateStmt = db.prepare(`
    INSERT INTO bot_state (state_key, state_value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT (state_key)
    DO UPDATE SET
      state_value = excluded.state_value,
      updated_at = excluded.updated_at
  `);

  const appendTurnTransaction = db.transaction(
    ({ guildId, channelId, userId, userText, assistantText, now }) => {
      const clippedUser = String(userText || '').slice(0, 1500);
      const clippedAssistant = String(assistantText || '').slice(0, 2000);
      if (clippedUser) {
        insertTurnStmt.run(guildId, channelId, userId, 'user', clippedUser, now);
      }
      if (clippedAssistant) {
        insertTurnStmt.run(guildId, channelId, userId, 'model', clippedAssistant, now);
      }
    }
  );

  const incrementQuotaTransaction = db.transaction(
    ({ guildId, userId, quotaDayKey, maxQuota, now }) => {
      const existing = selectQuotaStmt.get(guildId, userId, quotaDayKey);
      const current = existing ? Number(existing.reply_count) : 0;

      if (current >= maxQuota) {
        return {
          allowed: false,
          count: current,
          remaining: 0,
        };
      }

      upsertIncrementQuotaStmt.run(guildId, userId, quotaDayKey, now);
      const nextCount = current + 1;
      return {
        allowed: true,
        count: nextCount,
        remaining: Math.max(0, maxQuota - nextCount),
      };
    }
  );

  const cleanupTransaction = db.transaction(({ maxAgeMs, maxTurnsPerUser, now }) => {
    const cutoffTs = now - maxAgeMs;
    deleteExpiredTurnsStmt.run(cutoffTs);

    const scopes = listTurnScopesStmt.all();
    for (const scope of scopes) {
      pruneScopeExcessStmt.run(
        scope.guild_id,
        scope.channel_id,
        scope.user_id,
        scope.guild_id,
        scope.channel_id,
        scope.user_id,
        maxTurnsPerUser
      );
    }

    const sevenDaysAgo = new Date(now - 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    deleteOldQuotasStmt.run(sevenDaysAgo);

    upsertBotStateStmt.run('last_cleanup_at', String(now), now);
  });

  function getUserTurns(guildId, channelId, userId, maxTurns = 12, maxAgeMs = 604800000) {
    const cutoffTs = Date.now() - maxAgeMs;
    const rows = selectTurnsStmt.all(
      guildId,
      channelId,
      userId,
      cutoffTs,
      Math.max(1, maxTurns * 2)
    );
    return rows.reverse().map((r) => ({
      role: r.role,
      text: r.content,
      createdAt: r.created_at,
    }));
  }

  function appendUserTurn({ guildId, channelId, userId, userText, assistantText, now = Date.now() }) {
    appendTurnTransaction({ guildId, channelId, userId, userText, assistantText, now });
  }

  function getDailyQuotaCount(guildId, userId, quotaDayKey) {
    const row = selectQuotaStmt.get(guildId, userId, quotaDayKey);
    return row ? Number(row.reply_count) : 0;
  }

  function incrementDailyQuota(guildId, userId, quotaDayKey, maxQuota, now = Date.now()) {
    return incrementQuotaTransaction({ guildId, userId, quotaDayKey, maxQuota, now });
  }

  function cleanupExpiredMemory({ maxAgeMs, maxTurnsPerUser, now = Date.now() }) {
    cleanupTransaction({ maxAgeMs, maxTurnsPerUser, now });
  }

  function getBotState(key) {
    const row = selectBotStateStmt.get(key);
    return row ? row.state_value : null;
  }

  function setBotState(key, value, now = Date.now()) {
    upsertBotStateStmt.run(key, String(value), now);
  }

  function closeDatabase() {
    if (db.open) {
      db.close();
    }
  }

  return {
    db,
    getUserTurns,
    appendUserTurn,
    getDailyQuotaCount,
    incrementDailyQuota,
    cleanupExpiredMemory,
    getBotState,
    setBotState,
    closeDatabase,
  };
}
