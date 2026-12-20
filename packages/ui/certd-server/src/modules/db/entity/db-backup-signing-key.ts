import { Column, Entity, PrimaryGeneratedColumn } from "typeorm";

/**
 * 数据库备份签名密钥：
 * - encryptedPrivateKey 非空：当前实例签名密钥（私钥仅保存 EncryptService 密文，接口层不得返回）；
 * - encryptedPrivateKey 为空：其他实例的信任签名公钥，可维护备注。
 */
@Entity("cd_db_backup_signing_key")
export class DbBackupSigningKeyEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ name: "local_slot", comment: "本机签名密钥唯一槽位固定为1，其他实例公钥为NULL", type: "integer", nullable: true })
  localSlot: number | null;

  @Column({ name: "instance_id", comment: "实例标识，密钥轮换时保持不变", length: 64, nullable: true })
  instanceId: string;

  @Column({ name: "encrypted_private_key", comment: "签名私钥密文，为空表示其他实例公钥", type: "text", nullable: true })
  encryptedPrivateKey: string;

  @Column({ name: "public_key_pem", comment: "签名公钥PEM", type: "text" })
  publicKeyPem: string;

  @Column({ name: "key_id", comment: "签名公钥指纹", length: 64 })
  keyId: string;

  @Column({ comment: "签名者(CN=Certd Backup + 随机编号)", length: 100, default: "CN=Certd Backup" })
  signer: string;

  @Column({ name: "key_usage", comment: "公钥用途：signature=签名校验，encryption=备份加密", length: 20, default: "signature" })
  keyUsage: string;

  @Column({ comment: "备注", length: 500, default: "" })
  remark: string;

  @Column({ name: "create_time", comment: "创建时间", default: () => "CURRENT_TIMESTAMP" })
  createTime: Date;

  @Column({ name: "update_time", comment: "修改时间", default: () => "CURRENT_TIMESTAMP" })
  updateTime: Date;
}
