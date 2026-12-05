import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const SCHEMA_VERSION = 1;

const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_TURNS = 12;

const MAX_USER_CONTENT_CHARS = 1500;
const MAX_MODEL_CONTENT_CHARS = 2000;

const CLEANUP_BATCH_SIZE = 100;
const CLEANUP_MAX_BATCHES = 25;

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`Invalid ${name}: expected a non-empty string`);
  }

  return value.trim();
}

function normalizeTimestamp(value, name = 'timestamp') {
  const number = Number(value);

  if (!Number.isSafeInteger(number) || number < 0) {
    throw new TypeError(`Invalid ${name}: expected a non-negative safe integer`);
  }

  return number;
}

function normalizeInteger(value, fallback, name, min, max) {
  if (value === undefined || value === null) {
    return fallback;
  }

  const number = Number(value);

  if (!Number.isSafeInteger(number) || number < min || number > max) {
    throw new RangeError(
      `Invalid ${name}: expected an integer between ${min} and ${max}`
    );
  }

  return number;
}

function normalizeEvenInteger(value, fallback, name, min, max) {
  const number = normalizeInteger(value, fallback, name, min, max);

  if (number % 2 !== 0) {
    throw new RangeError(
      `Invalid ${name}: expected an even integer`
    );
  }

  return number;
}

function validateTimezone(timeZone) {
  const timezone = assertNonEmptyString(timeZone, 'timeZone');

  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format(0);
    return timezone;
  } catch {
    throw new RangeError(`Invalid IANA timezone: ${timezone}`);
  }
}

function validateDayKey(value) {
  const key = assertNonEmptyString(value, 'quotaDayKey');
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);

  if (!match) {
    throw new TypeError('Invalid quotaDayKey: expected YYYY-MM-DD');
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);

  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    throw new RangeError(`Invalid calendar date: ${key}`);
  }

  return key;
}

function getCutoffDayKey(now, retentionDays, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(now));

  const values = {};

  for (const part of parts) {
    if (part.type !== 'literal') {
      values[part.type] = Number(part.value);
    }
  }

  const date = new Date(0);
  date.setUTCFullYear(values.year, values.month - 1, values.day);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCDate(date.getUTCDate() - retentionDays);

  return validateDayKey(
    `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(
      date.getUTCMonth() + 1
    ).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`
  );
}

function wrapDbError(operation, error) {
  const wrapped = new Error(
    `SQLite ${operation} failed: ${error?.message || 'Unknown error'}`
  );

  wrapped.cause = error;

  if (error?.code) {
    wrapped.code = error.code;
  }

  return wrapped;
}

function runMigrations(db) {
  const currentVersion = Number(
    db.pragma('user_version', { simple: true }) || 0
  );

  if (!Number.isSafeInteger(currentVersion) || currentVersion < 0) {
    throw new Error('Database has an invalid schema version');
  }

  if (currentVersion > SCHEMA_VERSION) {
    throw new Error(
      `Database schema ${currentVersion} is newer than supported schema ${SCHEMA_VERSION}`
    );
  }

  if (currentVersion < 1) {
    const migration = db.transaction(() => {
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

        CREATE INDEX IF NOT EXISTS idx_turns_scope_id
          ON conversation_turns (
            guild_id, channel_id, user_id, id DESC
          );

        CREATE INDEX IF NOT EXISTS idx_turns_created_at
          ON conversation_turns (created_at);

        CREATE TABLE IF NOT EXISTS user_quotas (
          guild_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          quota_day TEXT NOT NULL,
          reply_count INTEGER NOT NULL DEFAULT 0
            CHECK (reply_count >= 0),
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

      db.pragma('user_version = 1');
    });

    migration.immediate();
  }
}

function makeUniqueBackupFilename(inputPath) {
  const extension = path.extname(inputPath) || '.sqlite';
  const base = path.basename(inputPath, path.extname(inputPath));
  const timestamp = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  const random = Math.random().toString(36).slice(2, 9);

  return `${base}-${timestamp}-${random}${extension}`;
}

function isSameFileIfBothExist(firstPath, secondPath) {
  try {
    if (fs.existsSync(firstPath) && fs.existsSync(secondPath)) {
      return fs.realpathSync(firstPath) === fs.realpathSync(secondPath);
    }
  } catch {
    // Fall back to normalized path comparison below.
  }

  return path.resolve(firstPath) === path.resolve(secondPath);
}

export function initDatabase(dbPath = './data/nizha_v3.sqlite') {
  const configuredPath = assertNonEmptyString(dbPath, 'dbPath');
  const resolvedPath = path.resolve(configuredPath);

  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  let db;

  try {
    db = new Database(resolvedPath);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');

    runMigrations(db);
  } catch (error) {
    if (db?.open) {
      try {
        db.close();
      } catch {
        // Preserve the initialization error.
      }
    }

    throw wrapDbError('initDatabase', error);
  }

  let isClosing = false;
  let closePromise = null;

  const activeBackups = new Set();
  const reservedBackupPaths = new Set();

  function ensureOpen(operation) {
    if (isClosing || !db.open) {
      throw new Error(`Database is closing or closed: ${operation}`);
    }
  }

  function runOperation(operation, callback) {
    ensureOpen(operation);

    try {
      return callback();
    } catch (error) {
      throw wrapDbError(operation, error);
    }
  }

  const selectTurnsStmt = db.prepare(`
    SELECT id, role, content, created_at
    FROM conversation_turns
    WHERE guild_id = ?
      AND channel_id = ?
      AND user_id = ?
      AND created_at >= ?
    ORDER BY id DESC
    LIMIT ?
  `);

  const insertTurnStmt = db.prepare(`
    INSERT INTO conversation_turns (
      guild_id, channel_id, user_id, role, content, created_at
    )
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const selectQuotaStmt = db.prepare(`
    SELECT reply_count
    FROM user_quotas
    WHERE guild_id = ?
      AND user_id = ?
      AND quota_day = ?
  `);

  const incrementQuotaStmt = db.prepare(`
    INSERT INTO user_quotas (
      guild_id, user_id, quota_day, reply_count, updated_at
    )
    VALUES (?, ?, ?, 1, ?)
    ON CONFLICT (guild_id, user_id, quota_day)
    DO UPDATE SET
      reply_count = user_quotas.reply_count + 1,
      updated_at = excluded.updated_at
  `);

  const selectStateStmt = db.prepare(`
    SELECT state_value
    FROM bot_state
    WHERE state_key = ?
  `);

  const upsertStateStmt = db.prepare(`
    INSERT INTO bot_state (state_key, state_value, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT (state_key)
    DO UPDATE SET
      state_value = excluded.state_value,
      updated_at = excluded.updated_at
  `);

  const appendPairTransaction = db.transaction((data) => {
    const userText = String(data.userText ?? '')
      .trim()
      .slice(0, MAX_USER_CONTENT_CHARS);

    const assistantText = String(data.assistantText ?? '')
      .trim()
      .slice(0, MAX_MODEL_CONTENT_CHARS);

    if (!userText || !assistantText) {
      throw new Error('Both userText and assistantText must be non-empty');
    }

    insertTurnStmt.run(
      data.guildId,
      data.channelId,
      data.userId,
      'user',
      userText,
      data.now
    );

    insertTurnStmt.run(
      data.guildId,
      data.channelId,
      data.userId,
      'model',
      assistantText,
      data.now
    );
  });

  const quotaTransaction = db.transaction((data) => {
    const row = selectQuotaStmt.get(
      data.guildId,
      data.userId,
      data.quotaDayKey
    );

    const current = row ? Number(row.reply_count) : 0;

    if (current >= data.maxQuota) {
      return {
        allowed: false,
        count: current,
        remaining: 0,
      };
    }

    incrementQuotaStmt.run(
      data.guildId,
      data.userId,
      data.quotaDayKey,
      data.now
    );

    const nextCount = current + 1;

    return {
      allowed: true,
      count: nextCount,
      remaining: Math.max(0, data.maxQuota - nextCount),
    };
  });

  const deleteExpiredTurnsStmt = db.prepare(`
    DELETE FROM conversation_turns
    WHERE created_at < ?
  `);

  const findOverLimitScopesStmt = db.prepare(`
    SELECT guild_id, channel_id, user_id
    FROM conversation_turns
    GROUP BY guild_id, channel_id, user_id
    HAVING COUNT(*) > ?
    LIMIT ?
  `);

  const getCutoffIdStmt = db.prepare(`
    SELECT id
    FROM conversation_turns
    WHERE guild_id = ?
      AND channel_id = ?
      AND user_id = ?
    ORDER BY id DESC
    LIMIT 1 OFFSET ?
  `);

  const deleteOlderTurnsStmt = db.prepare(`
    DELETE FROM conversation_turns
    WHERE guild_id = ?
      AND channel_id = ?
      AND user_id = ?
      AND id < ?
  `);

  const deleteOldQuotasStmt = db.prepare(`
    DELETE FROM user_quotas
    WHERE quota_day < ?
  `);

  const cleanupBatchTransaction = db.transaction((maxRows) => {
    const scopes = findOverLimitScopesStmt.all(
      maxRows,
      CLEANUP_BATCH_SIZE
    );

    let prunedScopes = 0;

    for (const scope of scopes) {
      const cutoff = getCutoffIdStmt.get(
        scope.guild_id,
        scope.channel_id,
        scope.user_id,
        maxRows - 1
      );

      if (cutoff) {
        const result = deleteOlderTurnsStmt.run(
          scope.guild_id,
          scope.channel_id,
          scope.user_id,
          cutoff.id
        );

        if (result.changes > 0) {
          prunedScopes++;
        }
      }
    }

    return {
      selectedScopes: scopes.length,
      prunedScopes,
    };
  });

  const cleanupCoreTransaction = db.transaction((data) => {
    const expiredResult = deleteExpiredTurnsStmt.run(
      Math.max(0, data.now - data.maxAgeMs)
    );

    let prunedScopes = 0;
    let batchesProcessed = 0;

    for (let batch = 0; batch < CLEANUP_MAX_BATCHES; batch++) {
      const result = cleanupBatchTransaction(data.maxTurnsPerUser);

      batchesProcessed++;
      prunedScopes += result.prunedScopes;

      if (result.selectedScopes === 0) {
        break;
      }
    }

    const remaining = findOverLimitScopesStmt.get(
      data.maxTurnsPerUser,
      1
    );

    const quotaCutoff = getCutoffDayKey(
      data.now,
      data.quotaRetentionDays,
      data.timeZone
    );

    const quotaResult = deleteOldQuotasStmt.run(quotaCutoff);

    upsertStateStmt.run(
      'last_cleanup_at',
      String(data.now),
      data.now
    );

    upsertStateStmt.run(
      'last_cleanup_pruned_scopes',
      String(prunedScopes),
      data.now
    );

    upsertStateStmt.run(
      'last_cleanup_has_more',
      remaining ? 'true' : 'false',
      data.now
    );

    return {
      expiredRows: expiredResult.changes,
      prunedScopes,
      batchesProcessed,
      deletedQuotas: quotaResult.changes,
      hasMoreScopes: Boolean(remaining),
    };
  });

  function sanitizeTurnPairs(rows) {
    const result = [];
    let index = 0;

    while (index + 1 < rows.length) {
      const first = rows[index];
      const second = rows[index + 1];

      if (
        first.role === 'user' &&
        second.role === 'model' &&
        typeof first.content === 'string' &&
        typeof second.content === 'string' &&
        first.content.trim() &&
        second.content.trim()
      ) {
        result.push(
          {
            role: 'user',
            text: first.content,
            createdAt: Number(first.created_at),
          },
          {
            role: 'model',
            text: second.content,
            createdAt: Number(second.created_at),
          }
        );

        index += 2;
      } else {
        index++;
      }
    }

    return result;
  }

  function getUserTurns(
    guildId,
    channelId,
    userId,
    maxTurns = DEFAULT_MAX_TURNS,
    maxAgeMs = DEFAULT_MAX_AGE_MS,
    now = Date.now()
  ) {
    const guild = assertNonEmptyString(guildId, 'guildId');
    const channel = assertNonEmptyString(channelId, 'channelId');
    const user = assertNonEmptyString(userId, 'userId');

    const turnLimit = normalizeInteger(
      maxTurns,
      DEFAULT_MAX_TURNS,
      'maxTurns',
      1,
      200
    );

    const age = normalizeInteger(
      maxAgeMs,
      DEFAULT_MAX_AGE_MS,
      'maxAgeMs',
      0,
      365 * 24 * 60 * 60 * 1000
    );

    const timestamp = normalizeTimestamp(now, 'now');
    const cutoff = Math.max(0, timestamp - age);

    return runOperation('getUserTurns', () => {
      const rows = selectTurnsStmt.all(
        guild,
        channel,
        user,
        cutoff,
        Math.min(402, turnLimit * 2 + 2)
      );

      return sanitizeTurnPairs(rows.reverse())
        .slice(-(turnLimit * 2));
    });
  }

  function appendUserTurn({
    guildId,
    channelId,
    userId,
    userText,
    assistantText,
    now = Date.now(),
  }) {
    const data = {
      guildId: assertNonEmptyString(guildId, 'guildId'),
      channelId: assertNonEmptyString(channelId, 'channelId'),
      userId: assertNonEmptyString(userId, 'userId'),
      userText,
      assistantText,
      now: normalizeTimestamp(now, 'now'),
    };

    return runOperation('appendUserTurn', () => {
      appendPairTransaction(data);
    });
  }

  function getDailyQuotaCount(guildId, userId, quotaDayKey) {
    const guild = assertNonEmptyString(guildId, 'guildId');
    const user = assertNonEmptyString(userId, 'userId');
    const day = validateDayKey(quotaDayKey);

    return runOperation('getDailyQuotaCount', () => {
      const row = selectQuotaStmt.get(guild, user, day);
      return row ? Number(row.reply_count) : 0;
    });
  }

  function incrementDailyQuota(
    guildId,
    userId,
    quotaDayKey,
    maxQuota,
    now = Date.now()
  ) {
    const guild = assertNonEmptyString(guildId, 'guildId');
    const user = assertNonEmptyString(userId, 'userId');
    const day = validateDayKey(quotaDayKey);

    const limit = normalizeInteger(
      maxQuota,
      2,
      'maxQuota',
      0,
      100000
    );

    const timestamp = normalizeTimestamp(now, 'now');

    return runOperation('incrementDailyQuota', () => {
      return quotaTransaction.immediate({
        guildId: guild,
        userId: user,
        quotaDayKey: day,
        maxQuota: limit,
        now: timestamp,
      });
    });
  }

  function cleanupExpiredMemory({
    maxAgeMs = DEFAULT_MAX_AGE_MS,
    maxTurnsPerUser = DEFAULT_MAX_TURNS * 2,
    quotaRetentionDays = 7,
    timeZone = 'UTC',
    now = Date.now(),
  } = {}) {
    const age = normalizeInteger(
      maxAgeMs,
      DEFAULT_MAX_AGE_MS,
      'maxAgeMs',
      0,
      365 * 24 * 60 * 60 * 1000
    );

    const maxRows = normalizeEvenInteger(
      maxTurnsPerUser,
      DEFAULT_MAX_TURNS * 2,
      'maxTurnsPerUser',
      2,
      500
    );

    const retention = normalizeInteger(
      quotaRetentionDays,
      7,
      'quotaRetentionDays',
      1,
      365
    );

    const timezone = validateTimezone(timeZone);
    const timestamp = normalizeTimestamp(now, 'now');

    return runOperation('cleanupExpiredMemory', () => {
      return cleanupCoreTransaction.immediate({
        maxAgeMs: age,
        maxTurnsPerUser: maxRows,
        quotaRetentionDays: retention,
        timeZone: timezone,
        now: timestamp,
      });
    });
  }

  function getBotState(key) {
    const cleanKey = assertNonEmptyString(key, 'key');

    return runOperation('getBotState', () => {
      const row = selectStateStmt.get(cleanKey);
      return row ? row.state_value : null;
    });
  }

  function setBotState(key, value, now = Date.now()) {
    const cleanKey = assertNonEmptyString(key, 'key');

    if (value === undefined || value === null) {
      throw new TypeError('Bot state value cannot be null or undefined');
    }

    const timestamp = normalizeTimestamp(now, 'now');

    return runOperation('setBotState', () => {
      upsertStateStmt.run(cleanKey, String(value), timestamp);
    });
  }

  async function backupDatabase(backupFilePath) {
    ensureOpen('backupDatabase');

    const input = assertNonEmptyString(
      backupFilePath,
      'backupFilePath'
    );

    const resolvedInput = path.resolve(input);

    if (isSameFileIfBothExist(resolvedInput, resolvedPath)) {
      throw new Error('Backup target cannot be the active database');
    }

    let targetPath = resolvedInput;

    const isDirectory =
      input.endsWith('/') ||
      input.endsWith('\\') ||
      (fs.existsSync(resolvedInput) &&
        fs.statSync(resolvedInput).isDirectory());

    if (isDirectory) {
      fs.mkdirSync(resolvedInput, { recursive: true });
      targetPath = path.join(
        resolvedInput,
        makeUniqueBackupFilename('nizha_v3-backup.sqlite')
      );
    } else {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });

      if (fs.existsSync(targetPath)) {
        targetPath = path.join(
          path.dirname(targetPath),
          makeUniqueBackupFilename(targetPath)
        );
      }
    }

    for (let attempt = 0; attempt < 20; attempt++) {
      if (!reservedBackupPaths.has(targetPath) && !fs.existsSync(targetPath)) {
        break;
      }

      targetPath = path.join(
        path.dirname(targetPath),
        makeUniqueBackupFilename(targetPath)
      );
    }

    if (reservedBackupPaths.has(targetPath) || fs.existsSync(targetPath)) {
      throw new Error('Unable to reserve a unique backup filename');
    }

    reservedBackupPaths.add(targetPath);

    let backupPromise;

    try {
      backupPromise = db.backup(targetPath);
      activeBackups.add(backupPromise);

      await backupPromise;
      return targetPath;
    } catch (error) {
      try {
        fs.rmSync(targetPath, { force: true });
      } catch {
        // Keep the original backup error.
      }

      throw wrapDbError('backupDatabase', error);
    } finally {
      if (backupPromise) {
        activeBackups.delete(backupPromise);
      }

      reservedBackupPaths.delete(targetPath);
    }
  }

  function closeDatabase() {
    if (closePromise) {
      return closePromise;
    }

    if (!db.open) {
      isClosing = true;
      return Promise.resolve({ closed: true });
    }

    isClosing = true;

    closePromise = (async () => {
      try {
        while (activeBackups.size > 0) {
          await Promise.allSettled([...activeBackups]);
        }

        if (db.open) {
          try {
            db.pragma('wal_checkpoint(TRUNCATE)');
          } catch {
            // Proceed to close even if checkpoint fails during shutdown.
          }

          db.close();
        }

        return { closed: true };
      } catch (error) {
        closePromise = null;
        throw wrapDbError('closeDatabase', error);
      }
    })();

    return closePromise;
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

    backupDatabase,
    closeDatabase,
  };
}
