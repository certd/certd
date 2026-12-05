-- 旧版认证成功会更新 update_time；仅当 update_time 晚于 create_time 时才视为发生过成功认证。
-- 注册/管理操作只更新 update_time 的记录不能伪装成“最近使用”。
UPDATE sys_passkey
SET last_used_at = CAST(strftime('%s', update_time) AS INTEGER) * 1000
WHERE last_used_at IS NULL
  AND update_time IS NOT NULL
  AND create_time IS NOT NULL
  AND datetime(update_time) > datetime(create_time);

-- 生命周期起始时间：有可靠认证时间用认证时间，否则使用注册时间，不使用管理操作时间。
UPDATE sys_passkey
SET last_active_at = COALESCE(
  last_used_at,
  NULLIF(registered_at, 0),
  CAST(strftime('%s', create_time) AS INTEGER) * 1000
)
WHERE last_active_at IS NULL
  AND (last_used_at IS NOT NULL OR registered_at IS NOT NULL OR create_time IS NOT NULL);
