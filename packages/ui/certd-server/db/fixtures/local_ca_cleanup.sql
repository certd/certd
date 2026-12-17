-- 本地CA EAB强制前旧账户清理逻辑（数据安全回归 fixture）
-- 仅清理本地CA下未绑定EAB的旧账户及其订单/授权/挑战，不影响其他CA或已绑定EAB账户。
DELETE FROM cd_acme_challenge
WHERE account_id IN (
  SELECT a.id FROM cd_acme_account a
  JOIN cd_local_ca c ON c.id = a.ca_id
  WHERE a.eab_id IS NULL
);

DELETE FROM cd_acme_authz
WHERE account_id IN (
  SELECT a.id FROM cd_acme_account a
  JOIN cd_local_ca c ON c.id = a.ca_id
  WHERE a.eab_id IS NULL
);

DELETE FROM cd_acme_order
WHERE account_id IN (
  SELECT a.id FROM cd_acme_account a
  JOIN cd_local_ca c ON c.id = a.ca_id
  WHERE a.eab_id IS NULL
);

DELETE FROM cd_acme_account
WHERE eab_id IS NULL
  AND ca_id IN (SELECT id FROM cd_local_ca);
