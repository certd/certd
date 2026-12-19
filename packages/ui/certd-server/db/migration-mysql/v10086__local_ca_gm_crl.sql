ALTER TABLE `cd_local_ca` ADD COLUMN `parent_key_slot` varchar(20) NOT NULL DEFAULT 'primary';
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_crl_number` bigint NOT NULL DEFAULT 0;
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_last_crl_pem` text;
ALTER TABLE `cd_local_ca` ADD COLUMN `gm_last_crl_time` bigint;
