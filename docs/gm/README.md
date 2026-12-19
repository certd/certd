# 国密证书与 ACME Profile

Certd 当前提供 **G1 单证书国密**、**G2 国密 ACME** 与 **G3 双证书叶子/KMC/ACME 双 Order** 的服务端基础实现；根 CA 仍按单张 CA 签名证书处理，双证书作用于终端叶子证书，不能把单张 SM2 证书等同于完整的国密 TLS 双证书体系。

## 支持范围

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| SM2 密钥/CSR/证书 | 支持 | SM2-with-SM3，本地 CA 支持 Root/Intermediate/Leaf |
| SM3 摘要/HMAC | 支持 | 标准向量自检；SM2-with-SM3 签名/证书 |
| SM4 加解密 | 支持 | 基础 API 支持 `ecb`、`cbc`、`ctr`、`gcm`，GCM 带认证标签 |
| SM2 CRL | 支持 | 保留吊销原因、CRL Number、签名；支持 CRL 分发 |
| TLS-ALPN-01 SM2 | 支持 | 生成包含 SAN、critical `acmeIdentifier`、digitalSignature KeyUsage 的临时自签证书 |
| SM2 ACME JWS | 支持 certd 自身约定 | 见下方 Profile；第三方互操作尚未认证 |
| SM4 存储加密 | 需显式开启 | 默认仍为 AES-256-CBC，显式配置后使用 SM4-GCM |
| PFX/DER/P7B | SM2 支持 | PFX 额外支持 `SM4-CBC` 加密 |
| JKS | SM2 不支持 | `jks-go` 不支持 SM2，转换时会跳过或明确报错 |
| 双证书/KMC | 服务端基础实现 | 提供本地 SM2 KMC、信封封装/解封、双证书配对、双证书叶子签发/吊销、ACME 双 Order 服务端流程及客户端编排入口；生产 KMC、硬件密码机和双证书部署未完成 |
| `auth-01` 草案 | 服务端可选扩展 | 订单携带 `authKey` 时创建专用 `auth-01` 授权/挑战并验证 SM2 签名；标准 Challenge 不受影响 |

## 运行环境

需要系统 `openssl` 支持 SM2、SM3、SM4（推荐 OpenSSL 3.x）。Certd 在运行时执行算法名称探测及真实自检（SM2 签名/验签、SM3 标准向量、SM4 加解密）；环境缺少对应能力时返回明确错误，不回退生成错误算法证书。SM2 密钥/CSR/签名由 OpenSSL 能力保证；SM3/SM4 基础能力由 Node/OpenSSL 提供并经过自检。

## SM2 JWS Profile（certd 约定）

当前 RFC 8555 没有统一的 SM2 JWS `alg` 注册。Certd 内部使用以下约定：

- 标准名称：`SM2-with-SM3`
- 兼容校验别名：`SM2withSM3`、`SM2`
- JWK：`kty=EC`、`crv=sm2p256v1`，`x/y` 为 32 字节 base64url
- JWS 签名编码：`r || s` 64 字节（与 ES256 类 JWS 约定一致）；服务端同时兼容 DER 输入
- SM2 用户标识：默认 `1234567812345678`，签名/验签 API 支持显式 `userId`/`distid`
- Account 密钥算法与证书 CSR 算法相互独立：RSA/SM2 账户均可配 RSA/SM2 CSR

> 该 Profile 不是 IETF 标准。对接第三方国密 ACME 服务前，必须确认对方支持的 `alg`、JWK 曲线名和签名编码，并使用独立实现做交叉验证。

## 存储加密

`Encryptor` 密文格式：

- 旧格式：`<iv>:<cipher>`，AES-256-CBC，继续兼容解密
- 新格式：`v2:sm4-gcm:<iv>:<tag>:<cipher>`，SM4-GCM（带认证标签）

默认算法保持 AES-256-CBC，避免集群节点因 OpenSSL 能力不同生成混合密文。需要 SM4-GCM 时，在所有节点统一配置：

```bash
CERTD_ENCRYPT_ALGORITHM=sm4-gcm
```

`CERTD_ENCRYPT_ALGORITHM=auto` 依赖节点能力，不适合要求一致性的集群部署。SM4-GCM 密文需要节点支持 SM4/SM3；降级到不支持的节点前需回退数据或保留支持 SM4 的节点。

## 根 CA 与中间 CA

- 根 CA 默认只持有单张 CA 签名证书，不采用“签名根证书 + 加密根证书”双证书。
- 需要同时支持 RSA/ECDSA 与 SM2 时，可在根 CA 记录中显式开启 GM 槽位，作为双算法信任锚共管；它不是国密签名/加密根双证书，两张根证书各自独立导出、CRL 和生命周期。
- 中间 CA 仍按单算法实例管理：primary 槽位签发标准中间 CA，GM 槽位签发 SM2 中间 CA；SM2 双证书叶子由 SM2 中间 CA 同时签发签名证书和加密证书。

## 当前限制

- 已覆盖本地 ACME 主流程集成测试：SM2 账户注册/EAB、订单、真实 DNS-01 与 HTTP-01 Challenge、Finalize、证书下载、吊销；续期、账户密钥轮换和吊销后 CRL 端到端验证仍未完成。
- HTTP-01 真实测试依赖 Linux mount/network namespace 隔离（无权限或环境不支持时测试会 skip）；DNS-01 使用本地 UDP DNS 测试服务器。
- 尚未使用 GmSSL、Tongsuo 或独立国密 ACME 客户端做交叉互操作验证。
- 本地 CA 服务层已验证 SM2 创建、签发、吊销；SQLite 并发 EAB 测试受当前 Node 原生驱动绑定影响，需在支持的环境中补跑。
- G3 已提供本地 KMC、SM2 信封、双证书叶子签发/证书仓库/整对吊销、CRL 槽位以及 ACME 双 Order 服务端与客户端编排入口；生产 KMC、硬件密码机、双证书专用部署适配器仍未完成。
- 未完成 Node/OpenSSL 版本矩阵、Docker/ARM64 和生产环境验收。
