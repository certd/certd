import { Column, Entity, PrimaryColumn } from "typeorm";

@Entity("cd_gm_certificate_pair")
export class GmCertificatePairEntity {
  @PrimaryColumn({ length: 64 })
  id: string;

  @Column({ name: "user_id" })
  userId: number;

  @Column({ name: "project_id", nullable: true })
  projectId: number;

  @Column({ name: "ca_id", nullable: true })
  caId: number;

  @Column({ type: "text" })
  domains: string;

  @Column({ length: 20, default: "pending" })
  status: string;

  @Column({ name: "signature_serial", length: 100, nullable: true })
  signatureSerial: string;

  @Column({ name: "encryption_serial", length: 100, nullable: true })
  encryptionSerial: string;

  @Column({ name: "signature_cert_info_id", nullable: true })
  signatureCertInfoId: number;

  @Column({ name: "encryption_cert_info_id", nullable: true })
  encryptionCertInfoId: number;

  @Column({ name: "signature_cert_pem", type: "text", nullable: true })
  signatureCertPem: string;

  @Column({ name: "encryption_cert_pem", type: "text", nullable: true })
  encryptionCertPem: string;

  @Column({ name: "kmc_id", length: 50, nullable: true })
  kmcId: string;

  @Column({ name: "create_time", type: "bigint" })
  createTime: number;

  @Column({ name: "update_time", type: "bigint" })
  updateTime: number;
}
