-- 邀请和钱包表统一使用 InnoDB，使 MySQL 备份可以使用一致性快照。
ALTER TABLE `cd_invite_code` ENGINE = InnoDB;
ALTER TABLE `cd_invite_commission_log` ENGINE = InnoDB;
ALTER TABLE `cd_invite_level` ENGINE = InnoDB;
ALTER TABLE `cd_invite_relation` ENGINE = InnoDB;
ALTER TABLE `cd_invite_user_plan` ENGINE = InnoDB;
ALTER TABLE `cd_user_wallet` ENGINE = InnoDB;
ALTER TABLE `cd_user_wallet_log` ENGINE = InnoDB;
ALTER TABLE `cd_user_wallet_withdraw` ENGINE = InnoDB;
