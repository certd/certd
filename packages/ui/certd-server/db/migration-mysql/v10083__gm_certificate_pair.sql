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
