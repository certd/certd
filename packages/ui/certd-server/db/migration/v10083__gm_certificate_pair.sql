CREATE TABLE "cd_gm_certificate_pair"
(
  "id"                  varchar(64) PRIMARY KEY NOT NULL,
  "user_id"             integer NOT NULL,
  "project_id"          integer,
  "ca_id"               integer,
  "domains"             text NOT NULL,
  "status"              varchar(20) NOT NULL DEFAULT 'pending',
  "signature_serial"    varchar(100),
  "encryption_serial"   varchar(100),
  "signature_cert_info_id" integer,
  "encryption_cert_info_id" integer,
  "signature_cert_pem"  text,
  "encryption_cert_pem" text,
  "kmc_id"              varchar(50),
  "create_time"         bigint NOT NULL,
  "update_time"         bigint NOT NULL
);
