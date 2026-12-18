# 国密证书与 ACME Profile

Certd 当前提供 **G1 单证书国密** 与 **G2 国密 ACME** 的基础实现；**G3 双证书/KMC** 尚未实现，不能把单张 SM2 证书等同于完整的国密 TLS 双证书体系。

## 支持范围

| 能力 | 状态 | 说明 |
| --- | --- | --- |
| SM2 密钥/CSR/证书 | 支持 | SM2-with-SM3，本地 CA 支持 Root/Intermediate/Leaf |
| SM3 摘要/HMAC | 支持 | Node/OpenSSL 运行时能力检测 |
| SM4 加解密 | 支持 | 基础 API 支持 `ecb`、`cbc`、`ctr`、`gcm` |
| SM2 CRL | 支持 | 保留吊销原因、CRL Number、签名 |
| TLS-ALPN-01 SM2 | 支持 | 生成包含 critical `acmeIdentifier` 的临时自签证书 |
| SM2 ACME JWS | 支持 certd 自身约定 | 见下方 Profile；第三方互操作尚未认证 |
| SM4 存储加密 | 需显式开启 | 默认仍为 AES-256-CBC |
| PFX/DER/P7B | SM2 支持 | PFX 额外支持 `SM4-CBC` 加密 |
| JKS | SM2 不支持 | `jks-go` 不支持 SM2，转换时会跳过或明确报错 |
| 双证书/KMC | 未实现 | 需要独立设计，不在单证书流程中强制 |
| `auth-01` 草案 | 仅提供签名原语 | 尚未接入真实 Challenge 状态机 |

## 运行环境

需要系统 `openssl` 支持 SM2、SM3、SM4（推荐 OpenSSL 3.x）。Certd 在运行时执行能力探测；环境缺少对应能力时返回明确错误，不回退生成错误算法证书。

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

## 当前限制

- 尚未完成真实 ACME 端到端测试（账户注册 → EAB → Challenge → Finalize → 续期 → 吊销 → CRL）。
- 尚未使用 GmSSL、Tongsuo 或独立国密 ACME 客户端做交叉互操作验证。
- 双证书（签名证书 + 加密证书）、KMC 密钥托管、`auth-01` 扩展 Order 未实现。
- 未完成 Node/OpenSSL 版本矩阵、Docker/ARM64 和生产环境验收。
