ALTER TABLE `cd_local_ca` ADD COLUMN `gm_cert_pem` text;
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_private_key_encrypted` text;
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_key_encrypt_version` varchar(20);
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_private_key_hash` varchar(64);
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_fingerprint_sha256` varchar(64);
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_not_before` bigint;
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_not_after` bigint;
