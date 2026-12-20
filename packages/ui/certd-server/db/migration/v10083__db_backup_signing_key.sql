-- 数据库备份签名密钥表：
-- 有 encrypted_private_key 的记录为当前实例签名密钥（私钥仅保存 EncryptService 密文，接口层不得返回）；
-- encrypted_private_key 为空的记录为其他实例的信任签名公钥，可维护备注。
CREATE TABLE "cd_db_backup_signing_key"
(
  "id"                    integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "encrypted_private_key" text,
  "public_key_pem"        text         NOT NULL,
  "key_id"                varchar(64)  NOT NULL,
  "signer"                varchar(100) NOT NULL DEFAULT 'CN=Certd',
  "remark"                varchar(500) NOT NULL DEFAULT '',
  "create_time"           datetime     NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  "update_time"           datetime     NOT NULL DEFAULT (CURRENT_TIMESTAMP)
);
CREATE UNIQUE INDEX "index_db_backup_signing_key_key_id" ON "cd_db_backup_signing_key" ("key_id");
