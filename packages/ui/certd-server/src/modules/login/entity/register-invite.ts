import { Column, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

/**
 * 注册邀请。
 * token_hash 用于注册时校验，token_encrypted 仅用于管理页为尚未使用的新链接提供复制值。
 * 旧数据没有 token_encrypted/max_uses，继续按一次性邀请处理。
 */
@Entity("cd_register_invite")
export class RegisterInviteEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Index({ unique: true })
  @Column({ name: "token_hash", comment: "邀请token的SHA256哈希(hex)", length: 64 })
  tokenHash: string;

  @Column({ name: "token_encrypted", comment: "邀请token的加密值（仅新链接使用）", length: 2048, nullable: true })
  tokenEncrypted: string;

  @Column({ name: "created_by", comment: "创建人userId" })
  createdBy: number;

  @Column({ name: "expires_time", comment: "过期时间(ms)", type: "bigint" })
  expiresTime: number;

  @Column({ name: "used_time", comment: "使用时间(ms)", type: "bigint", nullable: true })
  usedTime: number;

  @Column({ name: "used_user_id", comment: "注册用户id", nullable: true })
  usedUserId: number;

  @Column({ name: "used_user_name", comment: "注册用户名(快照)", length: 100, nullable: true })
  usedUserName: string;

  @Column({ name: "max_uses", comment: "最大使用次数，0表示不限次数，空值表示旧的一次性链接", type: "integer", nullable: true })
  maxUses: number;

  @Column({ name: "use_count", comment: "已成功注册次数", type: "integer", default: 0 })
  useCount: number;

  @Column({ comment: "是否已禁用(达到使用次数后不可再禁用)", default: false })
  disabled: boolean;

  @Column({ name: "disabled_time", comment: "禁用时间(ms)", type: "bigint", nullable: true })
  disabledTime: number;

  @Column({ comment: "备注", length: 255, nullable: true })
  remark: string;

  @Column({ name: "create_time", comment: "生成时间", default: () => "CURRENT_TIMESTAMP" })
  createTime: Date;
}
