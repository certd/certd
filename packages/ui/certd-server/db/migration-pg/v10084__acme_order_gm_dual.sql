ALTER TABLE "cd_acme_order" ADD COLUMN "include_envelope" boolean NOT NULL DEFAULT false;
ALTER TABLE "cd_acme_order" ADD COLUMN "envelope" text;
