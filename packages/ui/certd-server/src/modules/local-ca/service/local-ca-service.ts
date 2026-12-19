import crypto from "node:crypto";
import net from "node:net";
import * as x509 from "@peculiar/x509";
import { logger } from "@certd/basic";
import { runTransaction } from "../../db/db-transaction.js";
import fs from "node:fs";
import path from "node:path";
import { Inject, Provide, Scope, ScopeEnum } from "@midwayjs/core";
import { InjectEntityModel } from "@midwayjs/typeorm";
import { EntityManager, In, IsNull, Like, Repository } from "typeorm";
import { AccessEntity, BaseService, EncryptService, PageReq, SysSettingsService, ValidateException } from "@certd/lib-server";
import { LocalCaEntity } from "../entity/local-ca.js";
import { GmCertificatePairEntity } from "../../gm/entity/gm-certificate-pair.js";
import { GmDualCertificateService } from "../../gm/service/gm-dual-certificate-service.js";
import { getGmKmcProvider } from "@certd/plugin-lib";
import { LocalCaAdminEntity } from "../entity/local-ca-admin.js";
import { LocalCaGrantEntity } from "../entity/local-ca-grant.js";
import { AcmeAccountEntity, AcmeEabEntity, AcmeOrderEntity } from "../../acme-server/entity/acme-server.js";
import { CertInfoService } from "../../monitor/service/cert-info-service.js";
import { CertRevocationService } from "./cert-revocation-service.js";
import { CertStatus } from "../../monitor/entity/cert-info.js";
import { PipelineEntity } from "../../pipeline/entity/pipeline.js";
import { LocalCaAccessService, LocalCaScope } from "./local-ca-access-service.js";
import { LocalCaCrlService, normalizeBaseUrl } from "./local-ca-crl-service.js";
import { LocalCaAcmeService } from "./local-ca-acme-service.js";
import { LocalCaProviderSyncService } from "./local-ca-provider-sync-service.js";
import { localCaMutex, caConfigKey } from "./local-ca-mutex.js";
import {
  createIntermediateCa,
  createRootCa,
  decryptCaPrivateKey,
  getBasicConstraints,
  getCertSerialNumber,
  getCrlDistributionUrls,
  getPublicKeyPem,
  isSelfSignedCa,
  issueLeafCertificate,
  LocalCaKeyType,
  LocalCaSubject,
  LocalCaUsage,
  matchAllowedDomains,
  normalizeAllowedDomains,
  parseAllowedDomains,
  verifyCertIssuedBy,
  signCsr,
  sha256Hex,
  validateImportedIntermediateCa,
  validateImportedRootCa,
} from "./local-ca-crypto.js";

export type { LocalCaScope } from "./local-ca-access-service.js";

function isUniqueConstraintError(e: any) {
  const code = String(e?.code || "");
  const message = String(e?.message || "");
  return ["SQLITE_CONSTRAINT", "23505", "ER_DUP_ENTRY"].includes(code) || /UNIQUE constraint failed|duplicate key|Duplicate entry/i.test(message);
}

function hashAlgorithmOf(keyType?: string) {
  if (keyType === "sm2") {
    return "SM3";
  }
  return "SHA256";
}

/**
 * 从fullchain PEM解析叶子证书（首张证书）的NotAfter毫秒时间戳。
 * ACME Order的expiresTime是订单TTL（数天），不是证书有效期；吊销记录/CRL与归档检查必须用证书NotAfter，
 * 否则订单过期后吊销条目会被CRL过滤、归档会误判证书已过期。无法解析时返回null（调用方须保守处理）。
 */
export function leafCertNotAfterFromChain(certPem?: string | null): number | null {
  if (!certPem) {
    return null;
  }
  const match = certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/);
  if (!match) {
    return null;
  }
  try {
    const cert = new crypto.X509Certificate(match[0]);
    const t = new Date(cert.validTo).getTime();
    return Number.isFinite(t) ? t : null;
  } catch {
    return null;
  }
}

export type LocalCaGenerateReq = {
  userId: number;
  projectId?: number;
  /** 创建标准根CA时额外生成一张SM2根证书/密钥 */
  generateGmKey?: boolean;
  name: string;
  subject: LocalCaSubject;
  keyType?: LocalCaKeyType;
  validityYears?: number;
  usage?: LocalCaUsage;
  allowedDomains?: string[];
  maxValidityDays?: number;
  baseUrl?: string;
  remark?: string;
  exportDisabled?: boolean;
  dnsServer?: string;
  notBefore?: number;
  notAfter?: number;
};

export type LocalCaIntermediateReq = Omit<LocalCaScope, "id"> & {
  rootId: number;
  name: string;
  subject: LocalCaSubject;
  keyType?: LocalCaKeyType;
  validityYears?: number;
  usage?: LocalCaUsage;
  allowedDomains?: string[];
  maxValidityDays?: number;
  baseUrl?: string;
  remark?: string;
  exportDisabled?: boolean;
  dnsServer?: string;
  notBefore?: number;
  notAfter?: number;
};

export type LocalCaImportReq = {
  userId: number;
  projectId?: number;
  parentId?: number;
  name: string;
  certPem: string;
  privateKeyPem: string;
  usage?: LocalCaUsage;
  allowedDomains?: string[];
  maxValidityDays?: number;
  baseUrl?: string;
  remark?: string;
  exportDisabled?: boolean;
  allowDuplicate?: boolean;
  allowExternalCrl?: boolean;
  dnsServer?: string;
};

export type LocalCaIssueReq = LocalCaScope & {
  domains: string[];
  keyType?: LocalCaKeyType;
  validityDays?: number;
  usage?: LocalCaUsage;
  notBefore?: number;
  notAfter?: number;
};

export type LocalCaSignCsrReq = LocalCaScope & {
  csrPem: string;
  validityDays?: number;
  usage?: LocalCaUsage;
  keyUsage?: string;
  internal?: boolean;
  notBefore?: number;
  notAfter?: number;
};

export type LocalCaSafe = Omit<LocalCaEntity, "privateKeyEncrypted" | "privateKeyHash" | "gmPrivateKeyEncrypted" | "gmPrivateKeyHash">;

/**
 * 本地CA对外统一入口（facade）：保留CA生命周期、签发与查询编排，
 * ACL/授权委托 LocalCaAccessService，CRL/Base URL委托 LocalCaCrlService，ACME视图/EAB委托 LocalCaAcmeService。
 * 依赖方向：facade → access/crl/acme；crl/acme → access；子服务之间不互相依赖。
 */
function normalizeDnsServerInput(value: any): string | null {
  const text = String(value || "").trim();
  if (!text) return null;
  const items = text
    .split(/[,，\s]+/)
    .map(item => item.trim())
    .filter(Boolean);
  if (items.length > 5) {
    throw new ValidateException("DNS服务器最多配置5个");
  }
  for (const item of items) {
    let host = item;
    let port = "";
    if (item.startsWith("[")) {
      const match = item.match(/^\[([^\]]+)\](?::(\d+))?$/);
      if (!match || !net.isIP(match[1])) throw new ValidateException(`DNS服务器IPv6格式错误: ${item}`);
      host = match[1];
      port = match[2] || "";
    } else if (net.isIP(item)) {
      host = item;
    } else {
      const lastColon = item.lastIndexOf(":");
      if (lastColon > 0) {
        const maybePort = item.slice(lastColon + 1);
        const maybeHost = item.slice(0, lastColon);
        if (/^\d+$/.test(maybePort) && net.isIP(maybeHost) !== 6) {
          host = maybeHost;
          port = maybePort;
        }
      }
      if (!net.isIP(host) && !/^[a-zA-Z0-9._-]+$/.test(host)) {
        throw new ValidateException(`DNS服务器地址格式错误: ${item}`);
      }
    }
    if (port && (Number(port) < 1 || Number(port) > 65535)) {
      throw new ValidateException(`DNS服务器端口超出范围: ${item}`);
    }
  }
  return items.join(",");
}

// 撤销CA授权并停用账户时，追加到 ACME 授权名称后的标记（用户可在“我的授权”中自行删除该授权）
const ACCESS_DISABLED_SUFFIX = "（已停用）";

class CaLockTargetChangedError extends Error {}

@Provide()
@Scope(ScopeEnum.Request, { allowDowngrade: true })
export class LocalCaService extends BaseService<LocalCaEntity> {
  @InjectEntityModel(LocalCaEntity)
  repository: Repository<LocalCaEntity>;

  @InjectEntityModel(GmCertificatePairEntity)
  gmPairRepository: Repository<GmCertificatePairEntity>;

  @InjectEntityModel(PipelineEntity)
  pipelineRepository: Repository<PipelineEntity>;

  @InjectEntityModel(LocalCaAdminEntity)
  adminRepository: Repository<LocalCaAdminEntity>;

  // 授权/EAB业务已移至子服务；保留注入以兼容既有测试与调用方的直接赋值
  @InjectEntityModel(LocalCaGrantEntity)
  grantRepository: Repository<LocalCaGrantEntity>;

  @InjectEntityModel(AcmeEabEntity)
  acmeEabRepository: Repository<AcmeEabEntity>;

  @InjectEntityModel(AcmeOrderEntity)
  acmeOrderRepository: Repository<AcmeOrderEntity>;

  @Inject()
  encryptService: EncryptService;

  @Inject()
  certInfoService: CertInfoService;

  @Inject()
  certRevocationService: CertRevocationService;

  // Base URL解析已移至CRL服务；保留注入以兼容既有测试的直接赋值
  @Inject()
  sysSettingsService: SysSettingsService;

  @Inject()
  accessService: LocalCaAccessService;

  @Inject()
  crlService: LocalCaCrlService;

  @Inject()
  acmeService: LocalCaAcmeService;

  @Inject()
  providerSync: LocalCaProviderSyncService;

  //@ts-ignore
  getRepository() {
    return this.repository;
  }

  async page(pageReq: PageReq<LocalCaEntity>) {
    const { query = {}, page } = pageReq;
    for (const key of Object.keys(query)) {
      if ((query as any)[key] == null) {
        delete (query as any)[key];
      }
    }
    if ((page as any).offset == null) {
      (page as any).offset = 0;
    }
    if ((page as any).limit == null) {
      (page as any).limit = 20;
    }
    const qb = this.repository.createQueryBuilder("main");
    if (Object.keys(query).length > 0) {
      qb.where(query);
    }
    if (pageReq.buildQuery) {
      pageReq.buildQuery(qb);
    }
    qb.andWhere("main.deleted = :deleted", { deleted: false });
    // 根CA按根分组；根在前，中间CA紧跟其父级
    qb.addOrderBy("CASE WHEN main.parent_id IS NULL THEN main.id ELSE main.parent_id END", "DESC");
    qb.addOrderBy("CASE WHEN main.parent_id IS NULL THEN 0 ELSE 1 END", "ASC");
    qb.addOrderBy("main.id", "ASC");
    qb.offset((page as any).offset).limit((page as any).limit);
    const records = await qb.getMany();
    const total = await qb.getCount();
    for (const item of records) {
      const safe = item as any;
      delete safe.privateKeyEncrypted;
      delete safe.privateKeyHash;
      delete safe.gmPrivateKeyEncrypted;
      delete safe.gmPrivateKeyHash;
      // acmeConfig含密码哈希/内部凭证，列表只暴露派生的acmeMode，配置走专用脱敏接口
      const config = this.readAcmeConfig(safe.acmeConfig);
      safe.acmeMode = this.acmeService.resolveAcmeMode(config);
      delete safe.acmeConfig;
    }
    await this.attachParentNames(records as any[]);
    return {
      records,
      total,
      offset: (page as any).offset,
      limit: (page as any).limit,
    };
  }

  async listSafe(req: { adminUserId: number; searchKey?: string; includeAll?: boolean }) {
    // 系统管理员管理视图返回全部CA；includeAll由controller在assertSystemAdmin后置 true
    let list: LocalCaEntity[];
    if (req.includeAll) {
      list = await this.find({ where: { deleted: false }, order: { id: "DESC" } });
    } else {
      const accesses = await this.adminRepository.find({ where: { adminUserId: req.adminUserId } });
      const ids = accesses.map(item => item.caId);
      list = ids.length ? await this.find({ where: { id: In(ids), deleted: false }, order: { id: "DESC" } }) : [];
    }
    const searchKey = String(req.searchKey || "")
      .trim()
      .toLowerCase();
    const safeList = list
      .filter(item => {
        if (!searchKey) {
          return true;
        }
        return item.name.toLowerCase().includes(searchKey) || item.subjectCn.toLowerCase().includes(searchKey);
      })
      .map(item => this.toSafe(item));
    // 返回服务端实际解析出的访问地址，避免前端用自己的origin猜测ACME/CRL地址
    for (const item of safeList) {
      (item as any).effectiveBaseUrl = await this.crlService.resolveBaseUrl(item as any);
    }
    await this.attachParentNames(safeList as any[]);
    return safeList;
  }

  /** 有效DNS服务器：根CA配置优先覆盖中间CA自身配置（不删除中间CA记录）。 */
  async resolveEffectiveDnsServer(ca: LocalCaEntity): Promise<string | null> {
    if (ca.parentId != null) {
      const parent = await this.repository.findOne({ where: { id: ca.parentId } });
      if (parent?.dnsServer) {
        return parent.dnsServer;
      }
    }
    return ca.dnsServer || null;
  }

  private async attachParentNames(list: any[]) {
    const parentIds = [...new Set(list.map(item => item.parentId).filter(id => id != null))];
    if (parentIds.length === 0) {
      return list;
    }
    const parents = await this.repository.find({
      where: { id: In(parentIds) },
      select: { id: true, name: true, subjectCn: true, dnsServer: true },
    });
    const nameMap = new Map(parents.map(item => [item.id, item.name]));
    const dnsMap = new Map(parents.map(item => [item.id, item.dnsServer || null]));
    for (const item of list) {
      (item as any).parentDnsServer = item.parentId != null ? dnsMap.get(item.parentId) || null : null;
      item.parentName = item.parentId != null ? nameMap.get(item.parentId) || "" : "";
      item.caPath = item.parentName ? `${item.parentName} / ${item.name}` : item.name;
      item.level = item.parentId != null ? 1 : 0;
    }
    return list;
  }

  async getUserCa(req: LocalCaScope) {
    const ca = await this.followRotation(await this.accessService.getGrantedCa(req), req);
    const safe = this.toSafe(ca);
    (safe as any).effectiveBaseUrl = await this.crlService.resolveBaseUrl(safe as any);
    // 仅本地ACME档的内部凭证只经服务端getter下发给插件，不进入任何HTTP DTO（toSafe已删acmeConfig）
    const config = this.readAcmeConfig(ca.acmeConfig);
    if (this.acmeService.resolveAcmeMode(config) === "local" && config.internalToken) {
      (safe as any).localAcmeToken = config.internalToken;
    }
    (safe as any).acmeMode = this.acmeService.resolveAcmeMode(config);
    (safe as any).effectiveDnsServer = await this.resolveEffectiveDnsServer(ca);
    return safe;
  }

  private readAcmeConfig(value?: string): any {
    if (!value) {
      return {};
    }
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === "object") {
        return parsed;
      }
      return {};
    } catch {
      return {};
    }
  }

  /** 轮换后签发自动指向新CA（与ACME重定向一致），保证引用旧CA的流水线无缝续期。 */
  private async followRotation(ca: LocalCaEntity, req?: LocalCaScope, manager?: EntityManager): Promise<LocalCaEntity> {
    const repository = manager ? manager.getRepository(LocalCaEntity) : this.repository;
    const visited = new Set<number>([ca.id]);
    while (ca.rotatedToId && !visited.has(ca.rotatedToId)) {
      const next = await repository.findOne({ where: { id: ca.rotatedToId, deleted: false } });
      if (!next) {
        break;
      }
      visited.add(next.id);
      ca = req && !(req as any).internal ? await this.accessService.getGrantedCa({ ...req, id: next.id }) : next;
    }
    return ca;
  }

  /** 收集CA所在轮换链的全部ID（祖先+自身+后继）。 */
  async collectRotationChain(caId: number, manager?: EntityManager): Promise<number[]> {
    return await this.accessService.collectRotationChain(caId);
  }

  async infoSafe(req: LocalCaScope) {
    const ca = await this.accessService.getOwnedCa(req);
    const safe = this.toSafe(ca);
    delete (safe as any).dnsServer;
    (safe as any).effectiveBaseUrl = await this.crlService.resolveBaseUrl(safe as any);
    (safe as any).effectiveDnsServer = await this.resolveEffectiveDnsServer(ca);
    (safe as any).parentDnsServer = ca.parentId != null ? (await this.repository.findOne({ where: { id: ca.parentId } }))?.dnsServer || null : null;
    return safe;
  }

  /**
   * 授权用户（或管理员）读取CA的公开配置，供流水线域名校验等场景使用。
   */
  async infoForUse(req: LocalCaScope) {
    const safe = this.toSafe(await this.accessService.getGrantedCa(req));
    delete (safe as any).dnsServer;
    (safe as any).effectiveBaseUrl = await this.crlService.resolveBaseUrl(safe as any);
    return safe;
  }

  private toOptionList(list: LocalCaEntity[]) {
    return list.map(item => ({
      id: item.id,
      name: item.name,
      subjectCn: item.subjectCn,
      caType: item.caType,
      parentId: item.parentId,
      acmeEnabled: item.acmeEnabled,
      disabled: item.disabled,
      revoked: item.revoked,
      rotatedToId: item.rotatedToId,
      allowDirectSign: item.allowDirectSign === true,
      notAfter: item.notAfter,
      baseUrl: (item as any).effectiveBaseUrl,
    }));
  }

  async listOptions(req: { userId: number; projectId?: number; searchKey?: string }) {
    const grants = await this.accessService.listApplicableGrants(req);
    const accesses = req.userId > 0 ? await this.adminRepository.find({ where: { adminUserId: req.userId } }) : [];
    const allowedIds = [...new Set([...grants.map(item => item.caId), ...accesses.map(item => item.caId)])];
    if (allowedIds.length === 0) {
      return [];
    }
    const list = await this.find({ where: { id: In(allowedIds), caType: "intermediate", deleted: false }, order: { id: "DESC" } });
    // 选择器仅展示可用中间CA：排除已轮换退役/禁用/归档的CA
    const usable = list.filter(item => !item.disabled && !item.rotatedToId && !item.revoked);
    const filtered = usable.filter(item => !req.searchKey || item.name.toLowerCase().includes(req.searchKey.toLowerCase()) || item.subjectCn.toLowerCase().includes(req.searchKey.toLowerCase()));
    const safeList = filtered.map(item => this.toSafe(item));
    for (const item of safeList) {
      (item as any).effectiveBaseUrl = await this.crlService.resolveBaseUrl(item as any);
    }
    return this.toOptionList(safeList as any);
  }

  async listAdminOptions(req: { adminUserId: number; searchKey?: string; includeAll?: boolean }) {
    // 管理端页签（权限/签发证书/导入父CA）需要根CA与禁用/已轮换CA；可用性过滤由前端按页签语义执行
    const list = await this.listSafe({ adminUserId: req.adminUserId, searchKey: req.searchKey, includeAll: req.includeAll });
    const searchKey = String(req.searchKey || "")
      .trim()
      .toLowerCase();
    // 已归档但已轮换的CA保留legacy管理入口（旧EAB/账户/吊销管理）
    if (req.includeAll) {
      const archivedRotated = await this.find({ where: { deleted: true, caType: "intermediate" } });
      const retired = archivedRotated.filter(item => !!item.rotatedToId && (!searchKey || item.name.toLowerCase().includes(searchKey)));
      return this.toOptionList([...list, ...retired] as any);
    }
    const accesses = await this.adminRepository.find({ where: { adminUserId: req.adminUserId } });
    const ids = accesses.map(item => item.caId);
    if (ids.length) {
      const archivedRotated = await this.find({ where: { id: In(ids), deleted: true, caType: "intermediate" } });
      const retired = archivedRotated.filter(item => !!item.rotatedToId);
      const filtered = retired.filter(item => !searchKey || item.name.toLowerCase().includes(searchKey));
      return this.toOptionList([...list, ...filtered] as any);
    }
    return this.toOptionList(list as any);
  }

  async getOptionsByIds(req: { ids: number[]; userId: number; projectId?: number }) {
    const ids = this.filterIds(req.ids || []);
    if (ids.length === 0) {
      return [];
    }
    const grants = await this.accessService.listApplicableGrants(req);
    const accesses = req.userId > 0 ? await this.adminRepository.find({ where: { adminUserId: req.userId } }) : [];
    const allowedIds = new Set([...grants.map(item => item.caId), ...accesses.map(item => item.caId)]);
    // 已轮换CA折叠到最新后继：选择器/回显统一展示最新CA，签发亦沿轮换链指向最新
    const resolvedIds = new Set<number>();
    for (const id of ids) {
      if (!allowedIds.has(id)) {
        continue;
      }
      let cursor = await this.findOne({ where: { id } });
      const visited = new Set<number>([id]);
      while (cursor?.rotatedToId && !visited.has(cursor.rotatedToId)) {
        const next = await this.findOne({ where: { id: cursor.rotatedToId, deleted: false } });
        if (!next) {
          break;
        }
        visited.add(next.id);
        cursor = next;
      }
      if (cursor) {
        resolvedIds.add(cursor.id);
      }
    }
    const list = await this.find({
      where: {
        id: In([...resolvedIds]),
        caType: "intermediate",
        deleted: false,
      },
    });
    const safeList = list.map(item => this.toSafe(item));
    for (const item of safeList) {
      (item as any).effectiveBaseUrl = await this.crlService.resolveBaseUrl(item as any);
    }
    return this.toOptionList(safeList as any);
  }

  async generateCa(req: LocalCaGenerateReq) {
    await this.assertNameAvailable(req);
    const keyType = req.keyType || "rsa2048";
    const material = await createRootCa({
      subject: req.subject,
      keyType,
      validityYears: req.validityYears || 10,
      notBefore: req.notBefore,
      notAfter: req.notAfter,
    });
    let gmMaterial: any = null;
    if (keyType !== "sm2" && req.generateGmKey === true) {
      gmMaterial = await createRootCa({
        subject: req.subject,
        keyType: "sm2",
        validityYears: req.validityYears || 10,
        notBefore: req.notBefore,
        notAfter: req.notAfter,
      });
    }
    const bean = new LocalCaEntity();
    bean.name = req.name.trim();
    bean.source = "generated";
    bean.caType = "root";
    bean.parentId = null;
    bean.keyType = keyType;
    bean.keySize = material.keySize;
    bean.hashAlgorithm = hashAlgorithmOf(keyType);
    bean.subject = JSON.stringify(material.subject);
    bean.subjectCn = material.subjectCn;
    bean.certPem = material.certPem;
    bean.privateKeyEncrypted = this.encryptService.encrypt(material.privateKeyPem);
    bean.privateKeyHash = sha256Hex(material.privateKeyPem);
    bean.keyEncryptVersion = "1";
    bean.fingerprintSha256 = material.fingerprintSha256;
    bean.notBefore = material.notBefore;
    bean.notAfter = material.notAfter;
    if (gmMaterial) {
      bean.gmCertPem = gmMaterial.certPem;
      bean.gmPrivateKeyEncrypted = this.encryptService.encrypt(gmMaterial.privateKeyPem);
      bean.gmKeyEncryptVersion = "1";
      bean.gmPrivateKeyHash = sha256Hex(gmMaterial.privateKeyPem);
      bean.gmFingerprintSha256 = gmMaterial.fingerprintSha256;
      bean.gmNotBefore = gmMaterial.notBefore;
      bean.gmNotAfter = gmMaterial.notAfter;
    }
    bean.usage = req.usage || "server";
    const list = normalizeAllowedDomains(req.allowedDomains);
    bean.allowedDomains = list.length ? JSON.stringify(list) : null;
    const rootMaxDays = req.maxValidityDays || 0;
    const rootCertLimit = Math.max(1, Math.floor((req.validityYears || 10) * 365));
    if (rootMaxDays > rootCertLimit) {
      throw new ValidateException(`根CA的最大签发天数不能超过根CA证书有效期(${rootCertLimit}天)`);
    }
    bean.maxValidityDays = rootMaxDays;
    bean.acmeEnabled = false;
    bean.acmeConfig = null;
    bean.baseUrl = normalizeBaseUrl(req.baseUrl);
    bean.pathLength = 1;
    bean.disabled = false;
    bean.remark = req.remark || "";
    bean.exportDisabled = req.exportDisabled === true;
    bean.deleted = false;
    bean.revoked = false;
    const res = await this.add(bean);
    await this.accessService.addAdminAccess(res.id, req.userId, "owner");
    logger.info(`[local-ca] root generated ca=${res.id} admin=${req.userId} key=${keyType}`);
    return { id: res.id };
  }

  async generateGmKey(req: { id: number; userId: number; projectId?: number }) {
    const root = await this.accessService.getOwnedCa({ id: req.id, userId: req.userId, projectId: req.projectId }, true);
    if (root.caType !== "root") {
      throw new ValidateException("只有根CA可以生成国密密钥");
    }
    if (root.disabled || root.deleted || root.revoked) {
      throw new ValidateException("根CA已禁用、归档或吊销，不能生成国密密钥");
    }
    if (root.keyType === "sm2") {
      throw new ValidateException("当前根CA已是SM2根CA");
    }
    if (root.gmCertPem && root.gmPrivateKeyEncrypted) {
      throw new ValidateException("该根CA已生成国密密钥，不能重复生成");
    }
    const subject = JSON.parse(root.subject) as LocalCaSubject;
    const gmMaterial = await createRootCa({
      subject,
      keyType: "sm2",
      validityYears: Math.max(1, Math.ceil((Number(root.notAfter) - Number(root.notBefore)) / (365 * 24 * 3600 * 1000))),
      notBefore: Number(root.notBefore),
      notAfter: Number(root.notAfter),
    });
    await this.repository.update(
      { id: root.id },
      {
        gmCertPem: gmMaterial.certPem,
        gmPrivateKeyEncrypted: this.encryptService.encrypt(gmMaterial.privateKeyPem),
        gmKeyEncryptVersion: "1",
        gmPrivateKeyHash: sha256Hex(gmMaterial.privateKeyPem),
        gmFingerprintSha256: gmMaterial.fingerprintSha256,
        gmNotBefore: gmMaterial.notBefore,
        gmNotAfter: gmMaterial.notAfter,
      }
    );
    logger.info(`[local-ca] root gm key generated ca=${root.id} admin=${req.userId}`);
    return { id: root.id, gmFingerprintSha256: gmMaterial.fingerprintSha256 };
  }

  async generateIntermediateCa(req: LocalCaIntermediateReq) {
    await this.assertNameAvailable(req);
    const root = await this.accessService.getOwnedCa({ id: req.rootId, userId: req.userId, projectId: req.projectId }, true);
    if (root.caType !== "root") {
      throw new ValidateException("只有根CA可以签发中间CA");
    }
    if (root.disabled) {
      throw new ValidateException("根CA已禁用，不能签发中间CA");
    }
    const rootIsGm = root.keyType === "sm2";
    const requestedKeyType = req.keyType || "rsa2048";
    let rootCertPem = root.certPem;
    const primaryRootKey = this.decryptCaPrivateKey(root);
    let rootPrivateKey = primaryRootKey;
    if (requestedKeyType === "sm2") {
      if (!rootIsGm) {
        if (!root.gmCertPem || !root.gmPrivateKeyEncrypted) {
          throw new ValidateException("根CA未生成国密密钥/证书，不能签发国密中间CA，请先为根CA生成国密密钥");
        }
        rootCertPem = root.gmCertPem;
        rootPrivateKey = decryptCaPrivateKey({ privateKeyEncrypted: root.gmPrivateKeyEncrypted, privateKeyHash: root.gmPrivateKeyHash }, value => this.encryptService.decrypt(value));
      }
    } else if (rootIsGm) {
      throw new ValidateException("SM2根CA只能签发SM2中间CA");
    }
    const crlSlot = requestedKeyType === "sm2" && !rootIsGm ? "gm" : "primary";
    const material = await createIntermediateCa({
      rootCertPem,
      rootPrivateKeyPem: rootPrivateKey,
      subject: req.subject,
      keyType: requestedKeyType,
      validityYears: req.validityYears,
      crlDistributionPoint: await this.crlService.getCrlUrl(root, crlSlot),
      notBefore: req.notBefore,
      notAfter: req.notAfter,
    });
    const bean = new LocalCaEntity();
    bean.name = req.name.trim();
    bean.source = "generated";
    bean.caType = "intermediate";
    bean.parentId = root.id;
    bean.parentKeySlot = crlSlot;
    bean.keyType = material.keyType || "rsa2048";
    bean.keySize = material.keySize;
    bean.hashAlgorithm = hashAlgorithmOf(bean.keyType);
    bean.subject = JSON.stringify(material.subject);
    bean.subjectCn = material.subjectCn;
    bean.certPem = material.certPem;
    bean.privateKeyEncrypted = this.encryptService.encrypt(material.privateKeyPem);
    bean.privateKeyHash = sha256Hex(material.privateKeyPem);
    bean.keyEncryptVersion = "1";
    bean.fingerprintSha256 = material.fingerprintSha256;
    bean.notBefore = material.notBefore;
    bean.notAfter = material.notAfter;
    bean.usage = req.usage || root.usage;
    const childAllowedDomains = await this.resolveChildAllowedDomains(req.allowedDomains, root);
    bean.allowedDomains = childAllowedDomains.length ? JSON.stringify(childAllowedDomains) : null;
    const childMaxDays = await this.resolveChildMaxValidity(req.maxValidityDays, root);
    const childCertLimit = Math.max(1, Math.floor((req.validityYears || 5) * 365));
    if (childMaxDays > childCertLimit) {
      throw new ValidateException(`中间CA的最大签发天数不能超过中间CA证书有效期(${childCertLimit}天)`);
    }
    bean.maxValidityDays = childMaxDays;
    bean.acmeEnabled = false;
    bean.acmeConfig = null;
    bean.baseUrl = normalizeBaseUrl(req.baseUrl) || root.baseUrl || (await this.crlService.resolveBaseUrl(root));
    bean.dnsServer = normalizeDnsServerInput(req.dnsServer);
    bean.pathLength = 0;
    bean.disabled = false;
    bean.remark = req.remark || "";
    bean.exportDisabled = req.exportDisabled === true;
    bean.deleted = false;
    bean.revoked = false;
    await this.crlService.refreshRootCrlCache(root, crlSlot === "primary" ? primaryRootKey : undefined, crlSlot);
    const res = await this.add(bean);
    await this.accessService.addAdminAccess(res.id, req.userId, "owner");
    await this.crlService.markBaseUrlLocked(root.id);
    logger.info(`[local-ca] intermediate generated ca=${res.id} root=${root.id} admin=${req.userId}`);
    return { id: res.id };
  }

  /**
   * 轮换中间CA：生成全新密钥对的新中间CA，复制授权/管理员/策略；旧中间CA停止签发但暂不吊销，
   * 已签发的叶证书仍可用旧中间CA验证，直到自然过期或完成重签。
   */
  async rotateIntermediateCa(req: { id: number; userId: number; name?: string; subject?: LocalCaSubject; keyType?: LocalCaKeyType; validityYears?: number }) {
    const old = await this.accessService.getOwnedCa({ id: req.id, userId: req.userId }, true);
    if (old.caType !== "intermediate" || !old.parentId) {
      throw new ValidateException("只有中间CA可以轮换");
    }
    if (old.revoked) {
      throw new ValidateException("该中间CA已吊销，不能轮换");
    }
    if (old.rotatedToId) {
      throw new ValidateException("该中间CA已轮换，仅允许最新一代CA执行轮换");
    }
    const root = await this.accessService.getOwnedCa({ id: old.parentId, userId: req.userId }, true);
    if (root.caType !== "root" || root.disabled) {
      throw new ValidateException("上级根CA不可用，不能轮换");
    }
    const baseName = old.name
      .replace(/\s*G\d+$/, "")
      .replace(/-rotated$/, "")
      .trim();
    const siblings = await this.getRepository().find({ where: { deleted: false, name: Like(`${baseName}%`) } });
    let generation = 1;
    for (const c of siblings) {
      const m = c.name.match(/\sG(\d+)$/);
      if (m) generation = Math.max(generation, Number(m[1]));
    }
    const name = (req.name || `${baseName} G${generation + 1}`).trim();
    await this.assertNameAvailable({ userId: req.userId, name });
    const rootPrivateKey = this.decryptCaPrivateKey(root);
    const subject = req.subject || (JSON.parse(old.subject) as LocalCaSubject);
    const rotatedKeyType = req.keyType || (old.keyType as LocalCaKeyType);
    const rotatedSlot = old.parentKeySlot === "gm" && rotatedKeyType === "sm2" ? "gm" : "primary";
    const material = await createIntermediateCa({
      rootCertPem: rotatedSlot === "gm" ? root.gmCertPem : root.certPem,
      rootPrivateKeyPem: rotatedSlot === "gm" ? decryptCaPrivateKey({ privateKeyEncrypted: root.gmPrivateKeyEncrypted, privateKeyHash: root.gmPrivateKeyHash }, value => this.encryptService.decrypt(value)) : rootPrivateKey,
      subject,
      keyType: rotatedKeyType,
      validityYears: req.validityYears || Math.max(1, Math.round((Number(old.notAfter) - Number(old.notBefore)) / (365 * 24 * 3600 * 1000))),
      crlDistributionPoint: await this.crlService.getCrlUrl(root, rotatedSlot),
    });
    const bean = new LocalCaEntity();
    bean.name = name;
    bean.source = "generated";
    bean.caType = "intermediate";
    bean.parentId = root.id;
    bean.parentKeySlot = rotatedSlot;
    bean.keyType = material.keyType || old.keyType;
    bean.keySize = material.keySize;
    bean.hashAlgorithm = hashAlgorithmOf(bean.keyType);
    bean.subject = JSON.stringify(material.subject);
    bean.subjectCn = material.subjectCn;
    bean.certPem = material.certPem;
    bean.privateKeyEncrypted = this.encryptService.encrypt(material.privateKeyPem);
    bean.privateKeyHash = sha256Hex(material.privateKeyPem);
    bean.keyEncryptVersion = "1";
    bean.fingerprintSha256 = material.fingerprintSha256;
    bean.notBefore = material.notBefore;
    bean.notAfter = material.notAfter;
    bean.usage = old.usage;
    bean.allowedDomains = old.allowedDomains;
    bean.maxValidityDays = old.maxValidityDays;
    bean.acmeEnabled = old.acmeEnabled;
    bean.acmeConfig = old.acmeConfig;
    bean.baseUrl = old.baseUrl || root.baseUrl || null;
    // 继承Base URL锁定状态：避免新CA首次签发时在finalize事务外更新已被事务锁定的CA行（PG锁等待闭环）
    bean.baseUrlLocked = old.baseUrlLocked;
    bean.dnsServer = old.dnsServer;
    bean.pathLength = 0;
    bean.disabled = false;
    bean.remark = `轮换自CA(ID:${old.id})`;
    bean.exportDisabled = old.exportDisabled;
    bean.allowDirectSign = old.allowDirectSign === true;
    bean.deleted = false;
    bean.revoked = false;
    await this.crlService.refreshRootCrlCache(root, rotatedSlot === "primary" ? rootPrivateKey : undefined, rotatedSlot);
    // 原子轮换：事务内锁定旧CA行并复查rotatedToId，条件更新保证并发轮换只有一个成功，避免产生两个后继
    const manager = this.getRepository().manager;
    if (!manager?.transaction) {
      throw new ValidateException("数据库事务不可用，无法安全轮换");
    }
    let newId = 0;
    // 与直接签发共用旧CA的per-CA锁；数据库事务/行锁仍保留，负责数据库层面的并发一致性
    await localCaMutex.runExclusive(caConfigKey(old.id), async () => {
      const fresh = await this.repository.findOne({ where: { id: old.id } });
      if (!fresh || fresh.rotatedToId) {
        throw new ValidateException("该中间CA已轮换，仅允许最新一代CA执行轮换");
      }
      if (fresh.revoked) {
        throw new ValidateException("该中间CA已吊销，不能轮换");
      }
      await runTransaction(manager, async tx => {
        const repository = tx.getRepository(LocalCaEntity);
        const driverType = String(tx.connection?.options?.type || "");
        const useLock = !driverType.includes("sqlite");
        const lockedOld = await repository.findOne({
          where: { id: old.id },
          ...(useLock ? { lock: { mode: "pessimistic_write" as const } } : {}),
        });
        if (!lockedOld || lockedOld.rotatedToId) {
          throw new ValidateException("该中间CA已轮换，仅允许最新一代CA执行轮换");
        }
        const res = await repository.save(bean);
        newId = res.id;
        await this.accessService.copyAdminsAndGrants(old.id, res.id, req.userId, tx);
        const updated = await repository.update({ id: old.id, rotatedToId: IsNull() }, { disabled: true, rotatedToId: res.id, remark: `已轮换到新CA(ID:${res.id})，ACME自动指向新CA`, updateTime: new Date() });
        if (!updated.affected) {
          throw new ValidateException("该中间CA已轮换，仅允许最新一代CA执行轮换");
        }
      });
    });
    await this.crlService.markBaseUrlLocked(root.id);
    await this.providerSync.onRotated(old.id, newId).catch(e => logger.error(`[local-ca] provider rotate sync failed ${old.id}->${newId}: ${e?.message || e}`));
    logger.info(`[local-ca] intermediate rotated old=${old.id} new=${newId} root=${root.id} admin=${req.userId}`);
    return { id: newId, oldId: old.id };
  }

  async checkImportDuplicate(req: { userId: number; projectId?: number; parentId?: number; certPem: string }) {
    let fingerprint: string;
    let selfSigned: boolean;
    try {
      fingerprint = new crypto.X509Certificate(req.certPem).fingerprint256.replaceAll(":", "").toLowerCase();
      selfSigned = isSelfSignedCa(req.certPem);
    } catch (e: any) {
      throw new ValidateException(`证书解析失败：${e.message}`);
    }
    const duplicated = await this.repository.findOne({
      where: { fingerprintSha256: fingerprint },
      select: { id: true, name: true },
    });
    const base = duplicated ? { duplicated: true, id: duplicated.id, name: duplicated.name } : { duplicated: false };
    if (selfSigned || req.parentId == null) {
      return base;
    }
    const parent = await this.accessService.getOwnedCa({ id: req.parentId, userId: req.userId, projectId: req.projectId });
    const expectedCrlUrl = await this.crlService.getCrlUrl(parent);
    const expected = new URL(expectedCrlUrl).toString().replace(/\/+$/, "");
    const urls = getCrlDistributionUrls(req.certPem).filter(url => {
      try {
        return ["http:", "https:"].includes(new URL(url).protocol);
      } catch (e) {
        return false;
      }
    });
    let matchedLocalCrl = false;
    let externalCrl = false;
    let mismatchCrl = false;
    for (const value of urls) {
      const url = new URL(value);
      const looksLikeLocal = url.pathname.includes("/api/sys/local-ca/crl");
      if (url.origin === new URL(expected).origin || looksLikeLocal) {
        if (url.toString().replace(/\/+$/, "") !== expected) {
          mismatchCrl = true;
        } else {
          matchedLocalCrl = true;
        }
      } else {
        externalCrl = true;
      }
    }
    return {
      ...base,
      expectedCrlUrl,
      missingCrl: urls.length === 0,
      mismatchCrl,
      externalCrl: externalCrl && !matchedLocalCrl,
    };
  }

  async importCa(req: LocalCaImportReq) {
    await this.assertNameAvailable(req);
    let selfSigned: boolean;
    try {
      selfSigned = isSelfSignedCa(req.certPem);
    } catch (e: any) {
      throw new ValidateException(`证书解析失败：${e.message}`);
    }
    let parent: LocalCaEntity | null = null;
    let material;
    if (selfSigned) {
      material = await validateImportedRootCa({
        certPem: req.certPem,
        privateKeyPem: req.privateKeyPem,
      });
    } else {
      if (!req.parentId) {
        throw new ValidateException("导入中间CA时必须选择上级根CA");
      }
      parent = await this.accessService.getOwnedCa({ id: req.parentId, userId: req.userId, projectId: req.projectId });
      if (!parent) {
        throw new ValidateException("上级根CA不存在");
      }
      if (parent.caType !== "root") {
        throw new ValidateException("选中证书的上级必须是根CA");
      }
      material = await validateImportedIntermediateCa({
        certPem: req.certPem,
        privateKeyPem: req.privateKeyPem,
        parentCertPem: parent.certPem,
        expectedCrlUrl: await this.crlService.getCrlUrl(parent),
        allowExternalCrl: req.allowExternalCrl === true,
      });
      // 重新导入不能绕过父CA的吊销记录
      const serialNumber = getCertSerialNumber(material.certPem);
      const revoked = await this.certRevocationService.findBySerial(parent.id, serialNumber);
      if (revoked) {
        throw new ValidateException("该中间CA已被上级根CA吊销，不能导入");
      }
    }
    const duplicated = await this.repository.findOne({
      where: { fingerprintSha256: material.fingerprintSha256 },
    });
    if (duplicated && req.allowDuplicate !== true) {
      throw new ValidateException(`该CA证书已在「${duplicated.name}」中登记。重复记录可能无法妥善管理，建议新建一个；如仍需继续导入，请确认后重试`);
    }
    if (duplicated) {
      logger.warn(`[local-ca] duplicate ca import allowed ca=${duplicated.id} user=${req.userId} project=${req.projectId ?? "-"}`);
    }
    const bean = new LocalCaEntity();
    bean.name = req.name.trim();
    bean.source = "imported";
    bean.caType = selfSigned ? "root" : "intermediate";
    bean.parentId = parent?.id ?? null;
    bean.keyType = material.keyType || "rsa2048";
    bean.keySize = material.keySize;
    bean.hashAlgorithm = hashAlgorithmOf(bean.keyType);
    bean.subject = JSON.stringify(material.subject);
    bean.subjectCn = material.subjectCn;
    bean.certPem = material.certPem;
    bean.privateKeyEncrypted = this.encryptService.encrypt(material.privateKeyPem);
    bean.privateKeyHash = sha256Hex(material.privateKeyPem);
    bean.keyEncryptVersion = "1";
    bean.fingerprintSha256 = material.fingerprintSha256;
    bean.notBefore = material.notBefore;
    bean.notAfter = material.notAfter;
    bean.usage = req.usage || parent?.usage || "server";
    if (selfSigned) {
      const list = normalizeAllowedDomains(req.allowedDomains);
      bean.allowedDomains = list.length ? JSON.stringify(list) : null;
    } else {
      const list = await this.resolveChildAllowedDomains(req.allowedDomains, parent);
      bean.allowedDomains = list.length ? JSON.stringify(list) : null;
    }
    if (selfSigned) {
      bean.maxValidityDays = req.maxValidityDays != null ? this.normalizeMaxValidityDays(req.maxValidityDays) : 0;
    } else {
      bean.maxValidityDays = await this.resolveChildMaxValidity(req.maxValidityDays, parent);
    }
    bean.acmeEnabled = false;
    bean.acmeConfig = null;
    bean.baseUrl = normalizeBaseUrl(req.baseUrl) || parent?.baseUrl || null;
    bean.dnsServer = normalizeDnsServerInput(req.dnsServer);
    bean.pathLength = material.pathLength ?? (selfSigned ? (getBasicConstraints(material.certPem).pathLength ?? 1) : 0);
    bean.disabled = false;
    bean.remark = req.remark || "";
    bean.exportDisabled = req.exportDisabled === true;
    bean.deleted = false;
    bean.revoked = false;
    let res;
    try {
      res = await this.add(bean);
    } catch (e: any) {
      if (isUniqueConstraintError(e)) {
        throw new ValidateException("该CA证书已登记，不能重复导入");
      }
      throw e;
    }
    await this.accessService.addAdminAccess(res.id, req.userId, "owner");
    if (parent) {
      await this.crlService.markBaseUrlLocked(parent.id);
    }
    logger.info(`[local-ca] ca imported ca=${res.id} type=${bean.caType} parent=${bean.parentId ?? "-"} admin=${req.userId}`);
    return { id: res.id };
  }

  /**
   * CA 签发核心：流水线插件、独立签发、未来 ACME finalize 都走这里。
   */
  async signCsr(req: LocalCaSignCsrReq, manager?: EntityManager) {
    const ca = await this.followRotation(
      req.internal ? await (manager ? manager.getRepository(LocalCaEntity) : this.repository).findOne({ where: { id: req.id, deleted: false } }) : await this.accessService.getGrantedCa(req),
      req,
      manager
    );
    if (!ca) {
      throw new ValidateException("本地CA不存在或无访问权限");
    }
    if (ca.caType !== "intermediate") {
      throw new ValidateException("根CA不能直接签发叶子证书，请选择中间CA");
    }
    if (ca.revoked) {
      throw new ValidateException("该本地CA已被父CA吊销，不能签发");
    }
    if (ca.disabled) {
      throw new ValidateException("该本地CA已禁用");
    }
    if (!req.internal && !ca.allowDirectSign) {
      throw new ValidateException("该CA未开启本地直签，请改用本地ACME签发，或联系管理员开启本地直签");
    }
    await this.crlService.assertCaNotRevokedByParent(ca);
    const maxValidityDays = await this.resolveEffectiveMaxValidityDays(ca);
    if (maxValidityDays <= 0) {
      throw new ValidateException("中间CA必须设置有限的最大签发天数");
    }
    const privateKeyPem = this.decryptCaPrivateKey(ca);
    const result = await signCsr({
      caCertPem: ca.certPem,
      caPrivateKeyPem: privateKeyPem,
      csrPem: req.csrPem,
      validityDays: req.validityDays,
      maxValidityDays,
      allowedDomains: parseAllowedDomains(ca.allowedDomains),
      usage: (req.usage || ca.usage) as LocalCaUsage,
      keyUsage: req.keyUsage,
      crlDistributionPoint: await this.crlService.getCrlUrl(ca),
      notBefore: req.notBefore,
      notAfter: req.notAfter,
    });
    await this.assertCaStillUsable(ca.id, manager);
    if (!ca.baseUrlLocked) {
      await this.markBaseUrlLocked(ca.id, manager);
      ca.baseUrlLocked = true;
    }
    logger.info(`[local-ca] leaf issued ca=${ca.id} serial=${result.serialNumber} user=${req.userId} project=${req.projectId ?? "-"}`);
    return result;
  }

  async issueLeaf(req: LocalCaIssueReq, manager?: EntityManager) {
    // 轮换可能发生在“解析CA”和“取得锁”之间：锁内发现有效CA已变化时，释放旧锁并按新CA重新加锁校验
    for (let attempt = 0; attempt < 5; attempt++) {
      const initial = await this.followRotation(await this.accessService.getGrantedCa(req), req, manager);
      try {
        return await localCaMutex.runExclusive(caConfigKey(initial.id), async () => {
          const granted = await this.followRotation(await this.accessService.getGrantedCa(req), req, manager);
          if (Number(granted.id) !== Number(initial.id)) {
            throw new CaLockTargetChangedError();
          }
          const repository = manager ? manager.getRepository(LocalCaEntity) : this.repository;
          const ca = await repository.findOne({ where: { id: granted.id, deleted: false } });
          if (!ca) {
            throw new ValidateException("本地CA不存在或无访问权限");
          }
          if (ca.caType !== "intermediate") {
            throw new ValidateException("根CA不能直接签发叶子证书，请选择中间CA");
          }
          if (ca.rotatedToId) {
            throw new ValidateException("该CA已轮换，旧一代CA只读，请使用最新一代CA签发");
          }
          if (ca.revoked) {
            throw new ValidateException("该本地CA已被父CA吊销，不能签发");
          }
          if (ca.disabled) {
            throw new ValidateException("该本地CA已禁用");
          }
          if (!ca.allowDirectSign) {
            throw new ValidateException("该CA未开启本地直签，请改用本地ACME签发，或联系管理员开启本地直签");
          }
          await this.crlService.assertCaNotRevokedByParent(ca);
          const maxValidityDays = await this.resolveEffectiveMaxValidityDays(ca);
          if (maxValidityDays <= 0) {
            throw new ValidateException("中间CA必须设置有限的最大签发天数");
          }
          const allowedDomains = parseAllowedDomains(ca.allowedDomains);
          const privateKeyPem = this.decryptCaPrivateKey(ca);
          const result = await issueLeafCertificate({
            caCertPem: ca.certPem,
            caPrivateKeyPem: privateKeyPem,
            domains: req.domains,
            keyType: req.keyType || (ca.keyType as LocalCaKeyType),
            validityDays: req.validityDays,
            maxValidityDays,
            allowedDomains,
            usage: (req.usage || ca.usage) as LocalCaUsage,
            crlDistributionPoint: await this.crlService.getCrlUrl(ca),
            notBefore: req.notBefore,
            notAfter: req.notAfter,
          });
          await this.assertCaStillUsable(ca.id, manager);
          if (!ca.baseUrlLocked) {
            await this.markBaseUrlLocked(ca.id, manager);
          }
          logger.info(`[local-ca] leaf issued ca=${ca.id} serial=${result.serialNumber} domains=${req.domains.length} user=${req.userId} project=${req.projectId ?? "-"}`);
          return result;
        });
      } catch (e: any) {
        if (e instanceof CaLockTargetChangedError) {
          continue;
        }
        throw e;
      }
    }
    throw new ValidateException("CA轮换状态频繁变化，请稍后重试");
  }

  /**
   * 使用 SM2 中间CA签发一张签名证书和一张加密证书，并返回本地KMC信封。
   */
  async issueDualLeaf(req: LocalCaScope & { id: number; domains: string[]; validityDays?: number }) {
    for (let attempt = 0; attempt < 5; attempt++) {
      const initial = await this.followRotation(await this.accessService.getGrantedCa(req), req);
      try {
        return await localCaMutex.runExclusive(caConfigKey(initial.id), async () => {
          const granted = await this.followRotation(await this.accessService.getGrantedCa(req), req);
          if (Number(granted.id) !== Number(initial.id)) {
            throw new CaLockTargetChangedError();
          }
          const ca = await this.repository.findOne({ where: { id: granted.id, deleted: false } });
          if (!ca) {
            throw new ValidateException("本地CA不存在或无访问权限");
          }
          if (ca.caType !== "intermediate") {
            throw new ValidateException("根CA不能直接签发叶子证书，请选择中间CA");
          }
          if (ca.keyType !== "sm2") {
            throw new ValidateException("双证书叶子必须由 SM2 中间CA签发");
          }
          if (ca.rotatedToId) {
            throw new ValidateException("该CA已轮换，旧一代CA只读，请使用最新一代CA签发");
          }
          if (ca.revoked || ca.disabled) {
            throw new ValidateException("该本地CA当前不可签发");
          }
          if (!ca.allowDirectSign) {
            throw new ValidateException("该CA未开启本地直签，请改用本地ACME签发，或联系管理员开启本地直签");
          }
          await this.crlService.assertCaNotRevokedByParent(ca);
          const domains = (req.domains || []).map(item => String(item).trim().toLowerCase()).filter(Boolean);
          if (domains.length === 0) {
            throw new ValidateException("双证书签发域名不能为空");
          }
          const allowedDomains = parseAllowedDomains(ca.allowedDomains);
          matchAllowedDomains(domains, allowedDomains);
          const maxValidityDays = await this.resolveEffectiveMaxValidityDays(ca);
          if (maxValidityDays <= 0) {
            throw new ValidateException("中间CA必须设置有限的最大签发天数");
          }
          const requestedDays = Math.max(1, Math.floor(req.validityDays || 365));
          const validityDays = Math.min(requestedDays, maxValidityDays);
          const privateKeyPem = this.decryptCaPrivateKey(ca);
          const service = new GmDualCertificateService({ repository: this.gmPairRepository });
          const result = await service.issueDual({
            userId: req.userId,
            projectId: req.projectId,
            caId: ca.id,
            caCertPem: ca.certPem,
            caPrivateKeyPem: privateKeyPem,
            domains,
            validityDays,
            kmc: getGmKmcProvider(),
          });
          await this.assertCaStillUsable(ca.id);
          if (!ca.baseUrlLocked) {
            await this.markBaseUrlLocked(ca.id);
          }
          let signatureCertInfoId: number | undefined;
          let encryptionCertInfoId: number | undefined;
          if (this.certInfoService && typeof (this.certInfoService as any).recordLocalCaCert === "function") {
            const sigInfo = await this.certInfoService.recordLocalCaCert({
              userId: req.userId,
              projectId: req.projectId,
              localCaId: ca.id,
              certPem: result.signature.fullchainPem,
              keyPem: result.signature.privateKeyPem,
              serialNumber: result.signature.serialNumber,
              fromType: "local-ca-dual",
            });
            const encInfo = await this.certInfoService.recordLocalCaCert({
              userId: req.userId,
              projectId: req.projectId,
              localCaId: ca.id,
              certPem: result.encryption.fullchainPem,
              serialNumber: result.encryption.serialNumber,
              fromType: "local-ca-dual",
            });
            signatureCertInfoId = sigInfo?.id;
            encryptionCertInfoId = encInfo?.id;
            if (this.gmPairRepository) {
              await this.gmPairRepository.update(
                { id: result.pairId },
                { signatureCertInfoId, encryptionCertInfoId } as any
              );
            }
          }
          logger.info(`[local-ca] dual leaf issued ca=${ca.id} pair=${result.pairId} sig=${result.signature.serialNumber} enc=${result.encryption.serialNumber}`);
          return result;
        });
      } catch (e: any) {
        if (e instanceof CaLockTargetChangedError) {
          continue;
        }
        throw e;
      }
    }
    throw new ValidateException("CA轮换状态频繁变化，请稍后重试");
  }

  async revokeDualLeaf(req: LocalCaScope & { pairId: string; reason?: string }) {
    if (!this.gmPairRepository) {
      throw new ValidateException("双证书配对仓库不可用");
    }
    const pair = await this.gmPairRepository.findOne({ where: { id: req.pairId } });
    if (!pair) {
      throw new ValidateException("双证书配对记录不存在");
    }
    if (pair.userId !== req.userId || (req.projectId != null && pair.projectId !== req.projectId)) {
      throw new ValidateException("无权吊销该双证书配对");
    }
    const ca = await this.findOne({ where: { id: pair.caId, deleted: false } });
    if (!ca) {
      throw new ValidateException("签发双证书的本地CA不存在");
    }
    const revokedTime = Date.now();
    const expiresTime = new Date(Number(ca.notAfter || Date.now())).getTime();
    const certInfoIds: Record<string, number | undefined> = {
      [String(pair.signatureSerial)]: pair.signatureCertInfoId,
      [String(pair.encryptionSerial)]: pair.encryptionCertInfoId,
    };
    for (const serialNumber of [pair.signatureSerial, pair.encryptionSerial].filter(Boolean)) {
      const certInfoId = certInfoIds[String(serialNumber)];
      if (certInfoId && this.certInfoService && typeof (this.certInfoService as any).applyLocalRevocation === "function") {
        await this.certInfoService.applyLocalRevocation({
          certInfoId,
          caId: pair.caId,
          userId: req.userId,
          projectId: req.projectId,
          serialNumber,
          expiresTime,
          reason: req.reason || "unspecified",
        });
      } else {
        await this.certRevocationService.record({
          caId: pair.caId,
          userId: req.userId,
          projectId: req.projectId,
          serialNumber,
          revokedTime,
          expiresTime,
          reason: req.reason || "unspecified",
        } as any);
      }
    }
    pair.status = "revoked";
    pair.updateTime = Date.now();
    await this.gmPairRepository.save(pair);
    return { pairId: pair.id, status: "revoked", serialNumbers: [pair.signatureSerial, pair.encryptionSerial].filter(Boolean) };
  }

  /**
   * 签名期间CA可能被并发禁用/吊销；返回证书前再次确认，避免把已失效CA新签的证书交给调用方。
   */
  private async assertCaStillUsable(caId: number, manager?: EntityManager) {
    const ca = await (manager ? manager.getRepository(LocalCaEntity) : this.repository).findOne({ where: { id: caId, deleted: false } });
    if (!ca || ca.disabled || ca.revoked) {
      throw new ValidateException("本地CA已被禁用或吊销，本次签发已取消");
    }
    if (ca.notAfter && ca.notAfter < Date.now()) {
      throw new ValidateException("本地CA已过期，本次签发已取消");
    }
    await this.crlService.assertCaNotRevokedByParent(ca);
  }

  async getAcmeCa(id: number) {
    return await this.acmeService.getAcmeCa(id);
  }

  /**
   * 吊销接口允许CA已禁用：否则CA关闭后其历史证书将无法撤销，也无法安全归档删除。
   */
  async getCaForAcmeRevocation(id: number) {
    return await this.acmeService.getCaForAcmeRevocation(id);
  }

  /**
   * finalize 时在事务内重新读取并锁定CA行，确保关闭直签/收紧域名范围与签发不会交错。
   */
  async getAcmeAccessView(id: number) {
    return await this.acmeService.getAcmeAccessView(id);
  }

  async getAcmeCaForUpdate(id: number, manager: EntityManager) {
    return await this.acmeService.getAcmeCaForUpdate(id, manager);
  }

  async markBaseUrlLocked(caId: number, manager?: EntityManager) {
    return await this.crlService.markBaseUrlLocked(caId, manager);
  }

  /**
   * ACME直签编排入口：组合ACME视图校验与签发核心。
   * 保留在facade以避免ACME子服务反向依赖LocalCaService造成循环。
   */
  async signCsrForAcme(caId: number, csrPem: string, validityDays = 90, manager?: EntityManager, keyUsage?: string) {
    const ca = await this.acmeService.getAcmeCa(caId);
    return await this.signCsr(
      {
        id: ca.id,
        userId: 0,
        csrPem,
        validityDays,
        keyUsage,
        internal: true,
      },
      manager
    );
  }

  async setAcmeEnabled(req: LocalCaScope & { enabled: boolean; validityDays?: number; mode?: "local" | "standard" }) {
    return await this.acmeService.setAcmeEnabled(req);
  }

  async getAcmeAccess(req: LocalCaScope & { caId: number }) {
    return await this.acmeService.getAcmeAccess(req);
  }

  async setAcmeAccess(req: LocalCaScope & { caId: number; ipAllowlist?: any; basicAuth?: any; requiredHeaders?: any; clientIpSource?: string; clientIpHeader?: string; trustProxyCidrs?: any }) {
    return await this.acmeService.setAcmeAccess(req);
  }

  async rotateInternalToken(req: LocalCaScope & { caId: number }) {
    return await this.acmeService.rotateInternalToken(req);
  }

  async resolveEabSslProvider(caId: number) {
    return await this.acmeService.resolveEabSslProvider(caId);
  }

  async listEabAccounts(req: { caId: number; eabId: string; userId: number; projectId?: number }) {
    return await this.acmeService.listEabAccounts(req);
  }

  async leakRevokeEab(req: { caId: number; eabId: string; accountIds: string[]; userId: number; projectId?: number }) {
    const result = await this.acmeService.leakRevokeEab(req);
    let revokedCerts = 0;
    for (const order of result.orders || []) {
      const serialNumber = String(order.serialNumber).toUpperCase();
      // 轮换后证书可能保存在链上有效CA名下，按整条轮换链查询，避免漏吊销
      const chain = await this.accessService.collectRotationChain(order.caId);
      const cert = await this.certInfoService.findOne({ where: { localCaId: In(chain), serialNumber } });
      if (cert) {
        if (cert.status !== "revoked") {
          await this.certInfoService.applyLocalRevocation({
            certInfoId: cert.id,
            caId: cert.localCaId,
            userId: cert.userId,
            projectId: cert.projectId,
            serialNumber,
            expiresTime: cert.expiresTime,
            reason: "EAB泄漏应急处置",
          });
          revokedCerts++;
        }
        continue;
      }
      // 系统级证书无cd_cert_info记录：复用系统证书吊销路径写入CRL（与正常ACME吊销一致）
      const effectiveCa = await this.getAcmeCa(order.caId).catch(() => null);
      // 吊销记录有效期用叶子证书NotAfter（非订单TTL），确保证书剩余有效期内吊销条目不被CRL过滤
      const certNotAfter = leafCertNotAfterFromChain(order.certPem);
      await this.recordSystemCertRevocation({
        caId: effectiveCa?.id ?? order.caId,
        serialNumber,
        expiresTime: certNotAfter ?? order.expiresTime,
        userId: order.userId ?? 0,
        projectId: order.projectId,
        certPem: order.certPem,
        reason: "EAB泄漏应急处置",
      });
      revokedCerts++;
    }
    return { disabledAccounts: result.disabledAccounts, revokedCerts };
  }

  async createAcmeEab(
    req: Omit<LocalCaScope, "id"> & { caId: number; name: string; maxUses?: number; expiresDays?: number; allowedDomains?: string[]; remark?: string; privileged?: boolean; mode?: "local" | "standard" }
  ) {
    return await this.acmeService.createAcmeEab(req);
  }

  async updateAcmeEab(req: Omit<LocalCaScope, "id"> & { caId: number; eabId: string; name?: string; remark?: string; allowedDomains?: string[]; maxUses?: number; expiresDays?: number }) {
    return await this.acmeService.updateAcmeEab(req);
  }

  async setAcmeEabDisabled(req: Omit<LocalCaScope, "id"> & { caId: number; eabId: string; disabled: boolean }) {
    return await this.acmeService.setAcmeEabDisabled(req);
  }

  async listAcmeEab(req: Omit<LocalCaScope, "id"> & { caId: number }) {
    return await this.acmeService.listAcmeEab(req);
  }

  async getAcmeEabSecret(caId: number, kid: string) {
    return await this.acmeService.getAcmeEabSecret(caId, kid);
  }

  async getAcmeEabForAssign(eabId: string) {
    return await this.acmeService.getAcmeEabForAssign(eabId);
  }

  assertEabAssignCapacity(eab: AcmeEabEntity) {
    return this.acmeService.assertEabAssignCapacity(eab);
  }

  async updateAcmeAccountOwner(req: { accountId: string; eabId: string; eabCaId: number; userId: number; projectId?: number }) {
    return await this.acmeService.updateAcmeAccountOwner(req);
  }

  async rollbackAcmeAccountAssignment(accountId: string) {
    return await this.acmeService.rollbackAcmeAccountAssignment(accountId);
  }

  async getAcmeEabProfile(id: string, manager?: EntityManager) {
    return await this.acmeService.getAcmeEabProfile(id, manager);
  }

  async consumeAcmeEab(id: string, manager?: EntityManager) {
    return await this.acmeService.consumeAcmeEab(id, manager);
  }

  async getCrl(id: number, slot?: string) {
    return await this.crlService.getCrl(id, slot);
  }

  async getCrlInfo(req: LocalCaScope, slot?: string) {
    return await this.crlService.getCrlInfo(req, slot);
  }

  async getCaBaseUrl(caId: number) {
    return await this.crlService.getCaBaseUrl(caId);
  }

  async refreshAllCrls() {
    return await this.crlService.refreshAllCrls();
  }

  async refreshRootCrl(req: LocalCaScope) {
    return await this.crlService.refreshRootCrl(req);
  }

  /**
   * 已归档Root只允许做CRL维护，不允许重新启用或签发。
   */
  async refreshArchivedRootCrl(req: LocalCaScope) {
    return await this.crlService.refreshArchivedRootCrl(req);
  }

  async requiresStepUpForUpdate(req: LocalCaScope & { usage?: string; maxValidityDays?: number; allowedDomains?: string[]; baseUrl?: string; exportDisabled?: boolean; dnsServer?: string; allowDirectSign?: boolean }) {
    const ca = await this.accessService.getOwnedCa(req);
    if (req.allowedDomains != null) {
      try {
        if (JSON.stringify(normalizeAllowedDomains(req.allowedDomains)) !== JSON.stringify(parseAllowedDomains(ca.allowedDomains))) {
          return true;
        }
      } catch (e) {
        return true;
      }
    }
    if (req.maxValidityDays != null && this.normalizeMaxValidityDays(req.maxValidityDays) !== (Number(ca.maxValidityDays) || 0)) {
      return true;
    }
    if (req.usage != null && req.usage !== ca.usage) {
      return true;
    }
    if (req.baseUrl != null && normalizeBaseUrl(req.baseUrl) !== normalizeBaseUrl(ca.baseUrl)) {
      return true;
    }
    if (req.exportDisabled === false && ca.exportDisabled === true) {
      return true;
    }
    if (req.allowDirectSign === true && !ca.allowDirectSign) {
      return true;
    }
    if (req.dnsServer != null && normalizeDnsServerInput(req.dnsServer) !== (ca.dnsServer || null)) {
      return true;
    }
    return false;
  }

  async listGrants(req: LocalCaScope) {
    return await this.accessService.listGrants(req);
  }

  async addGrant(req: { id: number; userId: number; grantUserId?: number; grantProjectId?: number }) {
    return await this.accessService.addGrant(req);
  }

  async setGrantDisabledForCompensation(req: { caId: number; grantId: number; disabled: boolean }) {
    return await this.accessService.setGrantDisabled(req);
  }

  async removeGrant(req: { id: number; userId: number; grantId: number; disableAccounts?: boolean }): Promise<{ disabledAccounts: number; markedAccess: number }> {
    const ca = await this.accessService.getOwnedCa({ id: req.id, userId: req.userId }, true);
    const manager = this.repository.manager;
    if (!manager?.transaction) {
      throw new ValidateException("数据库事务不可用，无法撤销授权");
    }
    let disabledAccounts = 0;
    let markedAccess = 0;
    // 撤销授权与禁用EAB同事务，并对Grant加行锁（与createAcmeEab一致），避免并发创建EAB残留可用凭证
    await runTransaction(manager, async tx => {
      const grantRepository = tx.getRepository(LocalCaGrantEntity);
      const driverType = String(tx.connection?.options?.type || "");
      const useLock = !driverType.includes("sqlite");
      const lockOpt = useLock ? { lock: { mode: "pessimistic_write" as const } } : {};
      const grant = await grantRepository.findOne({ where: { id: req.grantId, caId: ca.id }, ...lockOpt });
      if (!grant) {
        throw new ValidateException("授权不存在");
      }
      // 按id升序加锁，保证多Grant锁定顺序一致，避免死锁
      const duplicates = await grantRepository.find({ where: { caId: ca.id, userId: grant.userId, projectId: grant.projectId }, order: { id: "ASC" }, ...lockOpt });
      const grantIds = duplicates.map(item => item.id);
      const eabs = await tx.getRepository(AcmeEabEntity).find({ where: { grantId: In(grantIds) }, select: { id: true } });
      await tx.getRepository(AcmeEabEntity).update({ grantId: In(grantIds) }, { disabled: true, updateTime: new Date() } as any);
      await this.acmeService.invalidateDirectOrdersByEabIds(
        tx,
        eabs.map(item => item.id),
        "用户授权已撤销，EAB凭证已禁用，请重新创建订单"
      );
      await grantRepository.delete({ id: In(grantIds) } as any);
      // 跨轮换链统一撤销：链上所有CA的同对象授权一并删除，绑定EAB全部禁用，
      // 避免只操作链中某一CA时其余复制授权/旧EAB仍可用
      const chain = await this.collectRotationChain(ca.id, tx);
      for (const chainCaId of chain) {
        if (chainCaId === ca.id) {
          continue;
        }
        const chainGrants = await grantRepository.find({ where: { caId: chainCaId, userId: grant.userId, projectId: grant.projectId }, order: { id: "ASC" }, ...lockOpt });
        if (chainGrants.length) {
          const chainGrantIds = chainGrants.map(item => item.id);
          const chainEabs = await tx.getRepository(AcmeEabEntity).find({ where: { grantId: In(chainGrantIds) }, select: { id: true } });
          await tx.getRepository(AcmeEabEntity).update({ grantId: In(chainGrantIds) }, { disabled: true, updateTime: new Date() } as any);
          await this.acmeService.invalidateDirectOrdersByEabIds(
            tx,
            chainEabs.map(item => item.id),
            "用户授权已撤销，EAB凭证已禁用，请重新创建订单"
          );
          await grantRepository.delete({ id: In(chainGrantIds) } as any);
        }
      }
      // 联动停用目标在该CA轮换链下的ACME账户，并给对应授权名称加“已停用”标记（不删除授权记录）
      if (req.disableAccounts) {
        const chainProviders = chain.map(id => `local-ca-${id}`);
        const matchOwner = (item: any) => (grant.userId > 0 ? Number(item.userId) === Number(grant.userId) && !Number(item.projectId) : Number(item.projectId) === Number(grant.projectId) && Number(grant.projectId) > 0);
        const accountRepo = tx.getRepository(AcmeAccountEntity);
        const accounts = await accountRepo.find({ where: { caId: In(chain) } });
        const targetAccountIds = accounts.filter(matchOwner).map(item => item.id);
        if (targetAccountIds.length) {
          await accountRepo.update({ id: In(targetAccountIds) } as any, { status: "deactivated", updateTime: new Date() } as any);
          disabledAccounts = targetAccountIds.length;
        }
        const accessRepo = tx.getRepository(AccessEntity);
        const accesses = await accessRepo.find({ where: { type: "acmeAccount", subtype: In(chainProviders) } });
        for (const item of accesses.filter(matchOwner)) {
          const name = String(item.name || "");
          if (name.endsWith(ACCESS_DISABLED_SUFFIX)) {
            continue;
          }
          await accessRepo.update({ id: item.id }, { name: name + ACCESS_DISABLED_SUFFIX, updateTime: new Date() } as any);
          markedAccess += 1;
        }
      }
    });
    return { disabledAccounts, markedAccess };
  }

  /** 账户启停后同步 ACME 授权名称的“已停用”标记（best-effort，目标级）。 */
  async syncAccessDisabledMarker(req: { caId: number; accountId: string }) {
    try {
      const manager = this.repository.manager;
      const accountRepo = manager.getRepository(AcmeAccountEntity);
      const account = await accountRepo.findOne({ where: { id: req.accountId } });
      if (!account) {
        return;
      }
      const chain = await this.collectRotationChain(account.caId);
      const chainProviders = chain.map(id => `local-ca-${id}`);
      const isUserOwner = Number(account.userId) > 0;
      const sameOwner = (item: any) => (isUserOwner ? Number(item.userId) === Number(account.userId) && !Number(item.projectId) : Number(item.projectId) === Number(account.projectId) && Number(account.projectId) > 0);
      const accounts = await accountRepo.find({ where: { caId: In(chain) } });
      const hasValid = accounts.some(item => sameOwner(item) && item.status === "valid");
      const accessRepo = manager.getRepository(AccessEntity);
      const accesses = await accessRepo.find({ where: { type: "acmeAccount", subtype: In(chainProviders) } });
      for (const item of accesses.filter(sameOwner)) {
        const name = String(item.name || "");
        const hasSuffix = name.endsWith(ACCESS_DISABLED_SUFFIX);
        if (hasValid && hasSuffix) {
          await accessRepo.update({ id: item.id }, { name: name.slice(0, -ACCESS_DISABLED_SUFFIX.length), updateTime: new Date() } as any);
        } else if (!hasValid && !hasSuffix) {
          await accessRepo.update({ id: item.id }, { name: name + ACCESS_DISABLED_SUFFIX, updateTime: new Date() } as any);
        }
      }
    } catch (e: any) {
      logger.warn(`[local-ca] sync access disabled marker failed account=${req.accountId}: ${e?.message || e}`);
    }
  }

  async listAdmins(req: LocalCaScope) {
    return await this.accessService.listAdmins(req);
  }

  async addCaAdmin(req: { id: number; userId: number; adminUserId: number; role?: string }) {
    return await this.accessService.addCaAdmin(req);
  }

  async removeCaAdmin(req: { id: number; userId: number; adminUserId: number }) {
    return await this.accessService.removeCaAdmin(req);
  }

  async updateMeta(
    req: LocalCaScope & {
      name?: string;
      remark?: string;
      usage?: LocalCaUsage;
      maxValidityDays?: number;
      allowedDomains?: string[];
      baseUrl?: string;
      exportDisabled?: boolean;
      dnsServer?: string;
      allowDirectSign?: boolean;
    }
  ) {
    const owned = await this.accessService.getOwnedCa(req);
    // 配置写操作统一走 per-CA 锁：锁内 fresh read，只更新明确字段，避免并发覆盖 acmeConfig 等字段
    await localCaMutex.runExclusive(caConfigKey(owned.id), async () => {
      const ca = await this.repository.findOne({ where: { id: owned.id } });
      if (!ca) {
        throw new ValidateException("本地CA不存在");
      }
      if (ca.deleted) {
        throw new ValidateException("该CA已归档，不可修改");
      }
      if (ca.rotatedToId) {
        throw new ValidateException("该CA已轮换，旧一代CA只读，请在新一代CA上管理");
      }
      const patch: any = {};
      if (req.name != null && req.name.trim() !== ca.name) {
        await this.assertNameAvailable({
          userId: req.userId,
          projectId: req.projectId,
          name: req.name,
        });
        patch.name = req.name.trim();
      }
      if (req.remark != null) {
        patch.remark = req.remark;
      }
      if (req.usage != null) {
        if (!["server", "client", "both"].includes(req.usage)) {
          throw new ValidateException("CA用途不合法");
        }
        patch.usage = req.usage;
      }
      if (req.maxValidityDays != null) {
        const days = this.normalizeMaxValidityDays(req.maxValidityDays);
        if (ca.caType === "intermediate" && ca.parentId) {
          const parent = await this.findOne({ where: { id: ca.parentId, deleted: false } });
          if (!parent) {
            throw new ValidateException("上级CA不存在，无法设置最大签发天数");
          }
          const parentLimit = await this.resolveParentMaxValidityDays(parent);
          this.assertChildMaxValidity(days, parentLimit);
        }
        patch.maxValidityDays = days;
      }
      if (req.allowedDomains != null) {
        let list = normalizeAllowedDomains(req.allowedDomains);
        if (ca.caType === "intermediate" && ca.parentId) {
          const parent = await this.findOne({ where: { id: ca.parentId } });
          if (!parent) {
            throw new ValidateException("上级CA不存在，无法设置允许域名");
          }
          list = await this.resolveChildAllowedDomains(list, parent);
        } else if (ca.caType === "root" && list.length > 0) {
          await this.assertRootAllowedDomainsCoverChildren(ca, list);
        }
        patch.allowedDomains = list.length ? JSON.stringify(list) : null;
      }
      if (req.baseUrl != null) {
        const nextBaseUrl = normalizeBaseUrl(req.baseUrl) || null;
        const currentBaseUrl = normalizeBaseUrl(ca.baseUrl) || null;
        if (nextBaseUrl !== currentBaseUrl) {
          if (ca.caType === "intermediate") {
            throw new ValidateException("中间CA的Base URL不可修改，证书内CRL/ACME地址已固定；如需变更请新建中间CA");
          }
          if (ca.baseUrlLocked) {
            throw new ValidateException("该CA的访问地址已用于签发证书或创建ACME账户，修改会导致历史CRL/ACME地址失效，已禁止变更");
          }
          if (ca.acmeEnabled) {
            throw new ValidateException("该CA的ACME服务已启用，修改访问地址会影响现有Directory URL，请先停用ACME服务");
          }
        }
        patch.baseUrl = nextBaseUrl;
      }
      if (req.dnsServer != null) {
        const effectiveParentDns = ca.parentId != null ? (await this.repository.findOne({ where: { id: ca.parentId } }))?.dnsServer : null;
        if (effectiveParentDns) {
          throw new ValidateException("根CA已配置DNS服务器，中间CA强制继承，不可单独修改");
        }
        patch.dnsServer = normalizeDnsServerInput(req.dnsServer);
      }
      if (req.exportDisabled != null) {
        patch.exportDisabled = req.exportDisabled === true;
      }
      if (req.allowDirectSign !== undefined) {
        patch.allowDirectSign = req.allowDirectSign === true;
      }
      if (Object.keys(patch).length > 0) {
        patch.updateTime = new Date();
        await this.repository.update({ id: ca.id }, patch);
      }
    });
    await this.providerSync.syncForCa(owned.id).catch(e => logger.error(`[local-ca] provider sync failed ca=${owned.id}: ${e?.message || e}`));
  }

  async listIssuedCerts(req: LocalCaScope) {
    const ca = await this.accessService.getOwnedCa(req, false, true);
    // 轮换链集中展示：旧CA签发的证书归最新CA视图，标注实际签发CA
    const chain = await this.accessService.collectRotationChain(ca.id);
    const chainCas = await this.repository.find({ where: { id: In(chain) } });
    const caNameMap = new Map(chainCas.map(item => [item.id, item.name]));
    const list = await this.certInfoService.find({
      where: { localCaId: In(chain) },
      order: { id: "DESC" },
    });
    const children = await this.find({ where: { parentId: ca.id, deleted: false }, order: { id: "DESC" } });
    const childRows = children.map(item => ({
      id: item.id,
      type: "ca",
      caType: item.caType,
      domain: item.subjectCn,
      domains: item.subjectCn,
      serialNumber: getCertSerialNumber(item.certPem),
      status: item.disabled ? "inactive" : "active",
      effectiveTime: item.notBefore,
      expiresTime: item.notAfter,
      applyTime: item.createTime ? new Date(item.createTime).getTime() : undefined,
      fromType: "ca",
      revokeTime: undefined,
    }));
    const leafRows = list.map(item => ({
      id: item.id,
      type: "leaf",
      caId: item.localCaId,
      caName: caNameMap.get(item.localCaId) || null,
      userId: item.userId,
      projectId: item.projectId,
      caType: undefined,
      domain: item.domain,
      domains: item.domains,
      serialNumber: item.serialNumber,
      status: item.status,
      effectiveTime: item.effectiveTime,
      expiresTime: item.expiresTime,
      applyTime: item.applyTime,
      fromType: item.fromType,
      revokeTime: item.revokeTime,
      crt: (() => {
        try {
          return JSON.parse(item.certInfo || "{}").crt || null;
        } catch {
          return null;
        }
      })(),
    }));
    return [...childRows, ...leafRows];
  }

  /** 按序列号查证书PEM（供CRL/订单查看证书信息）。
   * 根CA的CRL条目是其下级中间CA签发的证书，故需在本CA及全部下级CA范围内查找；
   * 允许已归档CA（CRL永久公开，查看证书信息不受deleted限制）。 */
  async getCertPemBySerial(req: { id: number; userId: number; serial: string }): Promise<string | null> {
    const serial = String(req.serial || "")
      .trim()
      .replace(/[:\s]/g, "")
      .toUpperCase();
    if (!serial) {
      return null;
    }
    const ca = await this.findOne({ where: { id: req.id } });
    if (!ca) {
      throw new ValidateException("本地CA不存在");
    }
    await this.accessService.assertAdminCa(req.id, req.userId);
    const ids = [ca.id];
    const children = await this.find({ where: { parentId: ca.id } });
    ids.push(...children.map(item => item.id));
    const order = await this.acmeOrderRepository.findOne({ where: { caId: In(ids), serialNumber: serial } });
    if (order?.certPem) {
      return order.certPem;
    }
    const cert = await this.certInfoService.findOne({ where: { localCaId: In(ids), serialNumber: serial } });
    if (cert?.certInfo) {
      try {
        const crt = JSON.parse(cert.certInfo).crt;
        if (crt) {
          return crt;
        }
      } catch {
        // ignore
      }
    }
    const revocation = await this.certRevocationService.findBySerial(ca.id, serial);
    return revocation?.certPem || null;
  }

  async revokeIssuedCert(req: LocalCaScope & { certId: number }) {
    const ca = await this.accessService.getOwnedCa(req, false, true);
    // 轮换链集中展示后，旧CA签发的证书归最新CA视图；吊销须按整条链查找，并归实际签发CA写入CRL
    const chain = await this.accessService.collectRotationChain(ca.id);
    const cert = await this.certInfoService.findOne({ where: { id: req.certId, localCaId: In(chain) } });
    if (!cert) {
      throw new ValidateException("证书记录不存在或无访问权限");
    }
    if (cert.status === CertStatus.revoked) {
      throw new ValidateException("证书已吊销");
    }
    if (!cert.serialNumber) {
      throw new ValidateException("证书序列号缺失，无法写入吊销记录");
    }
    await this.certInfoService.applyLocalRevocation({
      certInfoId: cert.id,
      caId: cert.localCaId,
      userId: cert.userId,
      projectId: cert.projectId,
      serialNumber: cert.serialNumber,
      expiresTime: cert.expiresTime,
    });
  }

  /**
   * ACME系统级证书（未绑定用户仓库）也需要写入CRL；此入口只允许ACME服务在完成协议授权后调用。
   */
  async recordSystemCertRevocation(req: { caId: number; serialNumber: string; expiresTime?: number; userId?: number; projectId?: number; reason?: string; certPem?: string }) {
    const ca = await this.findOne({ where: { id: req.caId } });
    if (!ca) {
      throw new ValidateException("本地CA不存在");
    }
    const existing = await this.certRevocationService.findBySerial(ca.id, req.serialNumber);
    if (existing) {
      return existing.revokedTime;
    }
    const manager = this.repository.manager;
    if (!manager?.transaction) {
      throw new ValidateException("数据库事务不可用，无法安全吊销证书");
    }
    const revokedTime = Date.now();
    await runTransaction(manager, async tx => {
      await this.certRevocationService.record(
        {
          caId: ca.id,
          userId: req.userId ?? 0,
          projectId: req.projectId,
          serialNumber: req.serialNumber,
          revokedTime,
          expiresTime: req.expiresTime,
          reason: req.reason,
          certPem: req.certPem,
        },
        tx
      );
      await tx
        .getRepository(LocalCaEntity)
        .createQueryBuilder()
        .update()
        .set({ lastCrlTime: -1, crlNumber: () => "crl_number + 1" } as any)
        .where("id = :id", { id: ca.id })
        .execute();
    });
    return revokedTime;
  }

  /**
   * 计算CA层级中实际生效的最大签发天数。
   * 0 表示不限制，但中间CA最终必须得到有限值。
   */
  private async resolveEffectiveMaxValidityDays(ca: LocalCaEntity) {
    let limit = Number(ca.maxValidityDays) || 0;
    let parentId = ca.parentId;
    const seen = new Set<number>();
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = await this.findOne({ where: { id: parentId, deleted: false } });
      if (!parent) {
        break;
      }
      const parentLimit = Number(parent.maxValidityDays) || 0;
      if (parentLimit > 0) {
        limit = limit > 0 ? Math.min(limit, parentLimit) : parentLimit;
      }
      parentId = parent.parentId;
    }
    return limit;
  }

  private async resolveParentMaxValidityDays(parent: LocalCaEntity) {
    return await this.resolveEffectiveMaxValidityDays(parent);
  }

  private normalizeMaxValidityDays(value: number) {
    const days = Number(value);
    if (!Number.isFinite(days) || days < 0) {
      throw new ValidateException("最大签发天数不合法");
    }
    return Math.floor(days);
  }

  private assertChildMaxValidity(requested: number, parentLimit: number) {
    if (parentLimit > 0 && requested > parentLimit) {
      throw new ValidateException(`中间CA的最大签发天数不能超过上级CA的${parentLimit}天`);
    }
    if (parentLimit === 0 && requested === 0) {
      throw new ValidateException("上级CA未限制签发天数时，中间CA必须设置有限的最大签发天数");
    }
  }

  private async resolveChildMaxValidity(requested: number | undefined, parent: LocalCaEntity) {
    const parentLimit = await this.resolveParentMaxValidityDays(parent);
    const value = requested != null ? this.normalizeMaxValidityDays(requested) : parentLimit;
    this.assertChildMaxValidity(value, parentLimit);
    return value;
  }

  async listArchivedRoots(req: Omit<LocalCaScope, "id">) {
    let roots: LocalCaEntity[];
    if (this.accessService.isSystemAdmin()) {
      roots = await this.find({ where: { deleted: true }, order: { id: "DESC" } });
    } else {
      const accesses = await this.adminRepository.find({ where: { adminUserId: req.userId } });
      const ids = accesses.map(item => item.caId);
      roots = ids.length ? await this.find({ where: { id: In(ids), deleted: true }, order: { id: "DESC" } }) : [];
    }
    return roots.map(root => {
      let nextUpdate: number | undefined;
      try {
        nextUpdate = root.lastCrlPem ? new x509.X509Crl(root.lastCrlPem).nextUpdate?.getTime() : undefined;
      } catch (e) {
        nextUpdate = undefined;
      }
      return {
        id: root.id,
        name: root.name,
        caType: root.caType,
        subjectCn: root.subjectCn,
        keyType: root.keyType,
        source: root.source,
        notBefore: root.notBefore,
        notAfter: root.notAfter,
        fingerprintSha256: root.fingerprintSha256,
        revoked: root.revoked,
        crlNextUpdate: nextUpdate,
      };
    });
  }

  /** 管理员查看已归档CA详情（含证书PEM），用于归档表格的查看详细信息。 */
  async getArchivedCaInfo(req: { id: number; userId: number }) {
    await this.accessService.assertAdminCa(req.id, req.userId);
    const ca = await this.findOne({ where: { id: req.id, deleted: true } });
    if (!ca) {
      throw new ValidateException("该CA未归档或不存在");
    }
    return this.toSafe(ca);
  }

  async revokeIntermediate(req: LocalCaScope & { reason?: string }) {
    const ca = await this.accessService.getOwnedCa(req, true);
    if (ca.caType !== "intermediate" || !ca.parentId) {
      throw new ValidateException("只能吊销中间CA");
    }
    const root = await this.findOne({ where: { id: ca.parentId, deleted: false } });
    if (!root || root.caType !== "root") {
      throw new ValidateException("中间CA的上级根CA不存在");
    }
    const parentSlot = ca.parentKeySlot === "gm" ? "gm" : "primary";
    const rootIssuerCertPem = parentSlot === "gm" && root.gmCertPem ? root.gmCertPem : root.certPem;
    if (!verifyCertIssuedBy(ca.certPem, rootIssuerCertPem)) {
      throw new ValidateException("中间CA证书不是由该根CA签发，拒绝吊销");
    }
    const serialNumber = getCertSerialNumber(ca.certPem);
    const revokedTime = Date.now();
    let crlNumber: number;
    // 与直签共用同一旧CA锁：吊销状态写入与CRL更新都在签发临界区外/内形成明确边界
    await localCaMutex.runExclusive(caConfigKey(ca.id), async () => {
      const fresh = await this.repository.findOne({ where: { id: ca.id } });
      if (!fresh) {
        throw new ValidateException("本地CA不存在");
      }
      const manager = this.repository.manager;
      if (!manager?.transaction) {
        throw new ValidateException("数据库事务不可用，无法安全吊销中间CA");
      }
      // 先持久化不可逆吊销状态与吊销记录，再生成CRL；CRL失败也不能恢复签发能力
      await runTransaction(manager, async tx => {
        await tx.getRepository(LocalCaEntity).update({ id: ca.id }, { disabled: true, revoked: true });
        // 递增对应Root槽位的CRL序号，防止并发的旧Root CRL覆盖包含本次吊销的新CRL
        const crlSet =
          parentSlot === "gm"
            ? ({ gmLastCrlTime: -1, gmCrlNumber: () => "gm_crl_number + 1" } as any)
            : ({ lastCrlTime: -1, crlNumber: () => "crl_number + 1" } as any);
        await tx.getRepository(LocalCaEntity).createQueryBuilder().update().set(crlSet).where("id = :id", { id: root.id }).execute();
        await this.certRevocationService.record(
          {
            caId: root.id,
            userId: req.userId,
            projectId: req.projectId,
            serialNumber,
            revokedTime,
            expiresTime: fresh.notAfter,
            reason: req.reason || "unspecified",
          },
          tx
        );
      });
      // 这是显式的 Root 私钥使用操作：只在吊销中间CA时解密一次，生成并缓存Root CRL
      try {
        crlNumber = await this.crlService.refreshRootCrlCache(root, undefined, parentSlot);
      } catch (e: any) {
        logger.warn(`[local-ca] intermediate revoke crl refresh failed ca=${ca.id} root=${root.id}: ${e?.message || e}`);
        // 只更新缓存标记，避免用事务前的旧实体覆盖已经递增的CRL序号
        await this.repository.update({ id: root.id }, parentSlot === "gm" ? ({ gmLastCrlTime: -1 } as any) : ({ lastCrlTime: -1 } as any));
        throw e;
      }
    });
    await this.providerSync.removeForCa(ca.id).catch(e => logger.error(`[local-ca] provider sync remove failed ca=${ca.id}: ${e?.message || e}`));
    await this.archiveExtinctAncestors(ca.id);
    logger.info(`[local-ca] intermediate revoked ca=${ca.id} root=${root.id} serial=${serialNumber} crl=${crlNumber!} user=${req.userId}`);
    return { serialNumber, crlNumber: crlNumber! };
  }

  async getPublicKey(req: LocalCaScope) {
    const ca = await this.accessService.getOwnedCa(req);
    return {
      filename: `local-ca-${ca.id}-public-key.pem`,
      pem: getPublicKeyPem(ca.certPem),
      ...(ca.gmCertPem ? { gmPem: getPublicKeyPem(ca.gmCertPem) } : {}),
    };
  }

  private getExportDir() {
    return path.join(process.cwd(), "data", "local-ca-export");
  }

  /** 清理超过24小时的CA导出明文文件。 */
  async cleanupExpiredExports() {
    const dir = this.getExportDir();
    let entries: string[] = [];
    try {
      entries = await fs.promises.readdir(dir);
    } catch {
      return;
    }
    const cutoff = Date.now() - 24 * 3600 * 1000;
    for (const name of entries) {
      if (!name.endsWith(".pem")) continue;
      const file = path.join(dir, name);
      try {
        const stat = await fs.promises.stat(file);
        if (stat.mtimeMs < cutoff) {
          await fs.promises.unlink(file);
          logger.info(`[local-ca] expired export removed file=${name}`);
        }
      } catch {
        // ignore
      }
    }
  }

  async exportCa(req: LocalCaScope) {
    const ca = await this.accessService.getOwnedCa(req, true);
    if (ca.exportDisabled) {
      throw new ValidateException("该CA已禁止导出");
    }
    const privateKeyPem = this.decryptCaPrivateKey(ca);
    const lines = [
      "# Certd Local CA export",
      `# Name: ${ca.name}`,
      `# CN: ${ca.subjectCn}`,
      `# Fingerprint SHA-256: ${ca.fingerprintSha256}`,
      `# Not After: ${new Date(Number(ca.notAfter)).toISOString()}`,
      "# Keep this file secure. The private key can issue trusted certificates.",
      "",
      "# Primary CA Certificate",
      ca.certPem.trim(),
      "",
      "# Primary CA Private Key",
      privateKeyPem.trim(),
      "",
    ];
    if (ca.gmCertPem || ca.gmPrivateKeyEncrypted) {
      if (!ca.gmCertPem || !ca.gmPrivateKeyEncrypted) {
        throw new ValidateException("根CA国密证书或私钥不完整，无法完整导出");
      }
      const gmPrivateKeyPem = decryptCaPrivateKey({ privateKeyEncrypted: ca.gmPrivateKeyEncrypted, privateKeyHash: ca.gmPrivateKeyHash }, value => this.encryptService.decrypt(value));
      lines.push(
        "# GM SM2 Root Certificate",
        ca.gmCertPem.trim(),
        "",
        "# GM SM2 Root Private Key",
        gmPrivateKeyPem.trim(),
        ""
      );
    }
    const filename = `local-ca-${ca.id}-${ca.subjectCn.replace(/[^a-zA-Z0-9._-]/g, "_")}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.pem`;
    // 导出到专用临时目录，0600权限，最多保留24小时，由定时任务清理
    const exportDir = this.getExportDir();
    await fs.promises.mkdir(exportDir, { recursive: true, mode: 0o700 });
    await this.cleanupExpiredExports();
    const filePath = path.join(exportDir, filename);
    await fs.promises.writeFile(filePath, lines.join("\n"), { encoding: "utf8", mode: 0o600, flag: "wx" });
    await fs.promises.chmod(filePath, 0o600);
    logger.info(`[local-ca] private key exported ca=${ca.id} admin=${req.userId} ttl=24h`);
    return { filename, path: filePath, expiresAt: Date.now() + 24 * 3600 * 1000 };
  }

  async setDisabled(req: LocalCaScope & { disabled: boolean }) {
    if (typeof req.disabled !== "boolean") {
      throw new ValidateException("disabled必须是布尔值");
    }
    const owned = await this.accessService.getOwnedCa(req);
    await localCaMutex.runExclusive(caConfigKey(owned.id), async () => {
      const ca = await this.repository.findOne({ where: { id: owned.id } });
      if (!ca) {
        throw new ValidateException("本地CA不存在");
      }
      if (!req.disabled && ca.revoked) {
        throw new ValidateException("该本地CA已被父CA吊销，不能重新启用");
      }
      if (!req.disabled && ca.rotatedToId) {
        throw new ValidateException("该CA已轮换到新CA，旧CA密钥已退役，不能重新启用，请使用新CA签发");
      }
      await this.repository.update({ id: ca.id }, { disabled: req.disabled, updateTime: new Date() });
    });
    await this.providerSync.syncForCa(owned.id).catch(e => logger.error(`[local-ca] provider sync failed ca=${owned.id}: ${e?.message || e}`));
    logger.info(`[local-ca] ca ${req.disabled ? "disabled" : "enabled"} ca=${owned.id} user=${req.userId} project=${req.projectId ?? "-"}`);
  }

  async archiveCa(req: LocalCaScope & { force?: boolean }) {
    return await localCaMutex.runExclusive(caConfigKey(req.id), () => this.archiveCaUnlocked(req));
  }

  private async archiveCaUnlocked(req: LocalCaScope & { force?: boolean }) {
    const ca = await this.accessService.getOwnedCa(req, true);
    const pipelines = await this.pipelineRepository.find({
      where: {
        content: Like("%CertApplyLocalCa%"),
      },
      select: { id: true, title: true, content: true },
    });
    const referenced = pipelines.find(item => this.pipelineUsesCa(item.content, ca.id));
    if (referenced && !req.force) {
      throw new ValidateException(`该本地CA已被流水线「${referenced.title}」引用，不能归档，请先修改流水线`);
    }
    if (referenced && req.force) {
      logger.warn(`[local-ca] force archive ca=${ca.id} despite pipeline reference「${referenced.title}」 user=${req.userId}`);
    }
    if (!ca.disabled) {
      throw new ValidateException("请先禁用该本地CA，再归档");
    }
    if (ca.caType === "intermediate" && !ca.revoked && !ca.rotatedToId) {
      throw new ValidateException("请先吊销该中间CA，再归档");
    }
    const children = await this.find({ where: { parentId: ca.id, deleted: false } });
    if (children.length > 0) {
      throw new ValidateException("该CA下仍有未归档的中间CA，请先归档中间CA");
    }
    const issued = await this.certInfoService.find({
      where: { localCaId: ca.id },
      select: { id: true, status: true, expiresTime: true },
    });
    const now = Date.now();
    const blocking = issued.filter(item => item.status !== CertStatus.revoked && (!item.expiresTime || item.expiresTime > now));
    // 已轮换CA不豁免证书检查：归档前仍须吊销或等待过期，保证生命周期边界一致
    if (blocking.length > 0) {
      throw new ValidateException("该本地CA仍有未吊销且未过期的证书，不能归档，请先吊销这些证书");
    }
    // 未绑定用户仓库的ACME系统级证书不在cd_cert_info中，也需要按订单记录阻止归档
    {
      const issuedSerials = new Set(issued.map(item => String(item.serialNumber || "").toUpperCase()));
      const validOrders = await this.acmeOrderRepository.find({
        where: { caId: ca.id, status: "valid" },
        select: { serialNumber: true, expiresTime: true, certPem: true },
      });
      for (const order of validOrders || []) {
        const serial = String(order.serialNumber || "").toUpperCase();
        if (!serial || issuedSerials.has(serial)) {
          continue;
        }
        // 用叶子证书NotAfter判断证书是否仍有效（订单expiresTime是订单TTL，不能代表证书有效期）
        const certNotAfter = leafCertNotAfterFromChain(order.certPem);
        if (certNotAfter == null) {
          // 保守策略：有效订单缺少/无法解析certPem时不能当作已过期，阻止归档并报告异常
          throw new ValidateException(`该本地CA存在无法解析有效期的ACME证书(${serial})，为安全起见不能归档，请人工核查`);
        }
        if (certNotAfter <= now) {
          continue;
        }
        const revoked = await this.certRevocationService.findBySerial(ca.id, serial);
        if (!revoked) {
          throw new ValidateException(`该本地CA仍有未吊销且未过期的ACME证书(${serial})，不能归档，请先吊销这些证书`);
        }
      }
    }
    await this.repository.update({ id: ca.id }, { deleted: true, disabled: true, updateTime: new Date() });
    await this.providerSync.removeForCa(ca.id).catch(e => logger.error(`[local-ca] provider sync remove failed ca=${ca.id}: ${e?.message || e}`));
    await this.archiveExtinctAncestors(ca.id);
    logger.info(`[local-ca] ca archived ca=${ca.id} user=${req.userId} project=${req.projectId ?? "-"}`);
  }

  /**
   * 绝迹链级联归档：当某CA被归档/吊销导致轮换链末端绝迹时，
   * 链上已轮换退役的祖先中间CA一并归档（其签发能力早已停用，证书仍有效至过期，
   * 吊销与CRL服务对归档CA保留，故不扩大风险）。
   */
  private async archiveExtinctAncestors(caId: number) {
    const visited = new Set<number>();
    let cursor: number | null = caId;
    while (cursor != null && !visited.has(cursor)) {
      visited.add(cursor);
      const parent = await this.repository.findOne({ where: { rotatedToId: cursor } as any });
      if (!parent) {
        break;
      }
      cursor = parent.id;
      if (parent.deleted || parent.caType !== "intermediate" || !parent.rotatedToId) {
        continue;
      }
      // 判断该祖先的后继链末端是否绝迹（归档或吊销）
      let end: any = parent;
      const downVisited = new Set<number>([parent.id]);
      while (end?.rotatedToId && !downVisited.has(end.rotatedToId)) {
        downVisited.add(end.rotatedToId);
        const next = await this.repository.findOne({ where: { id: end.rotatedToId } });
        if (!next) {
          break;
        }
        end = next;
      }
      if (end && (end.deleted || end.revoked)) {
        await localCaMutex.runExclusive(caConfigKey(parent.id), async () => {
          const fresh = await this.repository.findOne({ where: { id: parent.id } });
          if (!fresh || fresh.deleted || fresh.caType !== "intermediate" || !fresh.rotatedToId) {
            return;
          }
          // 锁内复核后继链末端是否仍绝迹，避免与签发/恢复并发时误归档
          let freshEnd: any = fresh;
          const freshVisited = new Set<number>([fresh.id]);
          while (freshEnd?.rotatedToId && !freshVisited.has(freshEnd.rotatedToId)) {
            freshVisited.add(freshEnd.rotatedToId);
            const next = await this.repository.findOne({ where: { id: freshEnd.rotatedToId } });
            if (!next) {
              break;
            }
            freshEnd = next;
          }
          if (!freshEnd || (!freshEnd.deleted && !freshEnd.revoked)) {
            return;
          }
          await this.repository.update({ id: fresh.id }, { deleted: true, disabled: true, updateTime: new Date() });
          await this.providerSync.removeForCa(fresh.id).catch(e => logger.error(`[local-ca] provider sync remove failed ca=${fresh.id}: ${e?.message || e}`));
          logger.info(`[local-ca] extinct-chain ancestor archived ca=${fresh.id} trigger=${caId}`);
        });
      }
    }
  }

  private pipelineUsesCa(content: string, caId: number) {
    if (!content) {
      return false;
    }
    try {
      const pipeline = JSON.parse(content);
      for (const stage of pipeline.stages || []) {
        for (const task of stage.tasks || []) {
          for (const step of task.steps || []) {
            if (step.type === "CertApplyLocalCa" && Number(step.input?.caId) === caId) {
              return true;
            }
            // 通用CertApply经local-ca颁发机构或旧账号引用该CA
            if (step.input?.sslProvider === `local-ca-${caId}`) {
              return true;
            }
          }
        }
      }
    } catch (e) {
      return false;
    }
    return false;
  }

  async getCaCertPem(req: LocalCaScope) {
    const ca = await this.accessService.getOwnedCa(req);
    return {
      filename: `local-ca-${ca.id}.pem`,
      pem: ca.certPem,
      ...(ca.gmCertPem ? { gmPem: ca.gmCertPem } : {}),
    };
  }

  async assertCaOwner(req: LocalCaScope, includeDeleted = false) {
    await this.accessService.getOwnedCa(req, false, includeDeleted);
  }

  async assertAdminCa(caId: number, adminUserId: number, requireOwner = false, includeDeleted = false) {
    return await this.accessService.assertAdminCa(caId, adminUserId, requireOwner);
  }

  async findAdminAccess(caId: number, adminUserId: number) {
    return await this.accessService.findAdminAccess(caId, adminUserId);
  }

  async addAdminAccess(caId: number, adminUserId: number, role = "owner") {
    return await this.accessService.addAdminAccess(caId, adminUserId, role);
  }

  private decryptCaPrivateKey(ca: LocalCaEntity) {
    return decryptCaPrivateKey(ca, value => this.encryptService.decrypt(value));
  }

  private async resolveChildAllowedDomains(reqList: string[] | undefined, parent: LocalCaEntity) {
    const parentList = parseAllowedDomains(parent.allowedDomains);
    const childList = normalizeAllowedDomains(reqList);
    if (childList.length === 0) {
      return parentList;
    }
    if (parentList.length > 0) {
      matchAllowedDomains(childList, parentList);
    }
    return childList;
  }

  private async assertRootAllowedDomainsCoverChildren(ca: LocalCaEntity, rootAllowedDomains: string[]) {
    const children = await this.find({ where: { parentId: ca.id, deleted: false } });
    for (const child of children) {
      let childList: string[];
      try {
        childList = parseAllowedDomains(child.allowedDomains);
      } catch (e) {
        throw new ValidateException(`子CA「${child.name}」的允许域名配置损坏，无法修改根CA范围`);
      }
      if (childList.length === 0) {
        throw new ValidateException(`子CA「${child.name}」当前未限制允许域名，请先为子CA设置范围`);
      }
      try {
        matchAllowedDomains(childList, rootAllowedDomains);
      } catch (e) {
        throw new ValidateException(`子CA「${child.name}」的允许域名超出新的根CA范围`);
      }
    }
  }

  private async assertNameAvailable(req: { userId: number; projectId?: number; name: string }) {
    if (!req.name || !req.name.trim()) {
      throw new ValidateException("名称不能为空");
    }
    const old = await this.findOne({
      where: {
        name: req.name.trim(),
        deleted: false,
      },
    });
    if (old) {
      throw new ValidateException(`本地CA名称「${req.name}」已存在`);
    }
  }

  private toSafe(item: LocalCaEntity): LocalCaSafe {
    const copy: any = { ...item };
    delete copy.privateKeyEncrypted;
    delete copy.privateKeyHash;
    delete copy.gmPrivateKeyEncrypted;
    delete copy.gmPrivateKeyHash;
    // acmeConfig 含 Basic密码哈希/自定义头密钥/IP白名单，禁止经DTO泄漏；访问控制配置走专用脱敏接口getAcmeAccess
    delete copy.acmeConfig;
    return copy;
  }
}
