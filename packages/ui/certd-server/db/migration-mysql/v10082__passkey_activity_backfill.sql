-- 旧版认证成功会更新 update_time，用它回填历史最后使用时间，避免升级后误停用旧Passkey
UPDATE sys_passkey
SET last_used_at = CAST(UNIX_TIMESTAMP(update_time) * 1000 AS UNSIGNED)
WHERE last_used_at IS NULL
  AND update_time IS NOT NULL;

UPDATE sys_passkey
SET last_active_at = last_used_at
WHERE last_active_at IS NULL
  AND last_used_at IS NOT NULL;
