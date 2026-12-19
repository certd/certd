-- GM support: dual certificate pair, ACME dual order, local CA GM root and CRL slots

CREATE TABLE `cd_gm_certificate_pair`
(
  `id`                  varchar(64) PRIMARY KEY NOT NULL,
  `user_id`             bigint NOT NULL,
  `project_id`          bigint,
  `ca_id`               bigint,
  `domains`             longtext NOT NULL,
  `status`              varchar(20) NOT NULL DEFAULT 'pending',
  `signature_serial`    varchar(100),
  `encryption_serial`   varchar(100),
  `signature_cert_info_id` integer,
  `encryption_cert_info_id` integer,
  `signature_cert_pem`  longtext,
  `encryption_cert_pem` longtext,
  `kmc_id`              varchar(50),
  `create_time`         bigint NOT NULL,
  `update_time`         bigint NOT NULL
);

ALTER TABLE `cd_acme_order` ADD COLUMN `include_envelope` boolean NOT NULL DEFAULT 0;
ALTER TABLE `cd_acme_order` ADD COLUMN `envelope` text;

ALTER TABLE `cd_local_ca` ADD COLUMN `gm_cert_pem` text;
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_private_key_encrypted` text;
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_key_encrypt_version` varchar(20);
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_private_key_hash` varchar(64);
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_fingerprint_sha256` varchar(64);
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_not_before` bigint;
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_not_after` bigint;

ALTER TABLE `cd_local_ca` ADD COLUMN `parent_key_slot` varchar(20) NOT NULL DEFAULT 'primary';
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_crl_number` bigint NOT NULL DEFAULT 0;
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_last_crl_pem` text;
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_last_crl_time` bigint;
