import { Column, Entity, Index, PrimaryGeneratedColumn } from "typeorm";

/**
 * 本地CA/ACME 证书吊销记录（非通用证书吊销表）。
 * 仅记录由本地CA签发或经本地ACME服务直签的证书，供 CRL 长期保留吊销状态；
 * cert_info 删除后本记录仍需保留，因此不建外键，按 CA + 序列号唯一。
 */
@Entity("cd_local_ca_cert_revocation")
@Index("index_cert_revocation_ca_serial", ["caId", "serialNumber"], { unique: true })
export class CertRevocationEntity {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ name: "ca_id", comment: "本地CA id" })
  caId: number;

  @Column({ name: "user_id", comment: "用户id" })
  userId: number;

  @Column({ name: "project_id", comment: "项目id", nullable: true })
  projectId: number;

  @Column({ name: "cert_info_id", comment: "证书记录id（仅追溯，不建外键）", nullable: true })
  certInfoId: number;

  @Column({ name: "serial_number", comment: "证书序列号", length: 100 })
  serialNumber: string;

  @Column({ name: "revoked_time", comment: "吊销时间(ms)", type: "bigint" })
  revokedTime: number;

  @Column({ name: "reason", comment: "吊销原因", length: 50, default: "unspecified" })
  reason: string;

  @Column({ name: "expires_time", comment: "证书过期时间(ms)", type: "bigint", nullable: true })
  expiresTime: number;

  @Column({ name: "cert_pem", comment: "被吊销证书PEM（供查看证书信息）", type: "text", nullable: true })
  certPem: string;

  @Column({
    name: "create_time",
    comment: "创建时间",
    default: () => "CURRENT_TIMESTAMP",
  })
  createTime: Date;
}
