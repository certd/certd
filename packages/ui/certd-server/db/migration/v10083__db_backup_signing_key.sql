-- 数据库备份签名密钥表：
-- 有 encrypted_private_key 的记录为当前实例签名密钥（私钥仅保存 EncryptService 密文，接口层不得返回）；
-- encrypted_private_key 为空的记录为其他实例的信任签名公钥，可维护备注。
CREATE TABLE "cd_db_backup_signing_key"
(
  "id"                    integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  "local_slot"            integer,
  "instance_id"           varchar(64),
  "encrypted_private_key" text,
  "public_key_pem"        text         NOT NULL,
  "key_id"                varchar(64)  NOT NULL,
  "signer"                varchar(100) NOT NULL DEFAULT 'CN=Certd Backup',
  "remark"                varchar(500) NOT NULL DEFAULT '',
  "key_usage"             varchar(20)  NOT NULL DEFAULT 'signature',
  "create_time"           datetime     NOT NULL DEFAULT (CURRENT_TIMESTAMP),
  "update_time"           datetime     NOT NULL DEFAULT (CURRENT_TIMESTAMP)
);
CREATE UNIQUE INDEX "index_db_backup_signing_key_key_id" ON "cd_db_backup_signing_key" ("key_id");
-- local_slot 对本机密钥固定为1，对信任公钥为NULL；SQLite/MySQL/PostgreSQL 的唯一索引均允许多个NULL，从而在数据库层保证最多一条本机密钥记录
CREATE UNIQUE INDEX "index_db_backup_signing_key_local_slot" ON "cd_db_backup_signing_key" ("local_slot");
