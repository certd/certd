CREATE TABLE `cd_db_backup_signing_key`
(
  `id`                    bigint PRIMARY KEY AUTO_INCREMENT NOT NULL,
  `local_slot`            bigint,
  `instance_id`           varchar(64),
  `encrypted_private_key` longtext,
  `public_key_pem`        longtext     NOT NULL,
  `key_id`                varchar(64)  NOT NULL,
  `signer`                varchar(100) NOT NULL DEFAULT 'CN=Certd Backup',
  `remark`                varchar(500) NOT NULL DEFAULT '',
  `key_usage`             varchar(20)  NOT NULL DEFAULT 'signature',
  `create_time`           timestamp    NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `update_time`           timestamp    NOT NULL DEFAULT CURRENT_TIMESTAMP
) ENGINE = InnoDB ROW_FORMAT = DYNAMIC;
CREATE UNIQUE INDEX `index_db_backup_signing_key_key_id` ON `cd_db_backup_signing_key` (`key_id`);
CREATE UNIQUE INDEX `index_db_backup_signing_key_local_slot` ON `cd_db_backup_signing_key` (`local_slot`);
