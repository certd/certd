-- 注册邀请支持多次/无限次使用，并为新链接保存加密令牌供管理页复制
ALTER TABLE "cd_register_invite" ADD COLUMN "token_encrypted" varchar(2048);
ALTER TABLE "cd_register_invite" ADD COLUMN "max_uses" integer;
ALTER TABLE "cd_register_invite" ADD COLUMN "use_count" integer NOT NULL DEFAULT 0;
