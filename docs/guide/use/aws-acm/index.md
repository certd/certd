# AWS ACM 证书申请

AWS Certificate Manager（ACM）提供 ACME 端点，可为 AWS 之外的服务器签发 Amazon 公网可信证书。Certd 把它作为内置颁发机构 **AWS ACM**。它采用预验证：域名由管理员事先在 AWS 侧验证，Certd 申请证书时不需要任何 DNS 或 HTTP 授权。

## 前置条件

以下操作都在 AWS 侧完成，按 AWS 官方文档进行。Certd 不会替你创建或检查这些资源。

1. 创建 ACME 端点，记下它的 `EndpointUrl`。见 [ACME endpoints](https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-endpoints.html)。
2. 为要申请的域名创建 ACME 域名验证，在 DNS 中添加 AWS 给出的 CNAME 记录，等待状态变为 `VALID`。验证范围（精确域名、子域名、泛域名）要覆盖待申请的域名。这条 CNAME 记录需要一直保留，删除后预验证会失效。见 [ACME domain validation](https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-domain-validation.html)。
3. 准备一个允许签发证书的 IAM 角色，需要在 Certd 中吊销证书时还要允许吊销。用它创建外部账号绑定（EAB），记下 Key ID 与 MAC Key。见 [External account bindings](https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-eab.html#acm-acme-eab-iam-role)。

整体流程可参考 [ACME certificate automation](https://docs.aws.amazon.com/acm/latest/userguide/acm-acme.html)。

## 生成 AWS ACM 的 ACME 账号

1. 在 Certd 打开 **设置 → 授权管理**，新增 **ACME账号** 授权，颁发机构选 **AWS ACM**。
2. 在 **ACME端点 Directory URL** 中原样粘贴端点的 `EndpointUrl`，格式为 `https://acm-acme-enroll.<区域>.api.aws/<端点UUID>/directory`。URL 中的 UUID 与端点 ARN 里的 ID 不同，不要自行拼接。
3. 填写邮箱，把 Key ID 填到 **EAB KID**，把 MAC Key 填到 **EAB HMAC Key**。
4. 点击 **生成ACME账号**，然后保存授权。

账号只在本次填写的端点上有效。每个端点各生成一个账号；换端点时新建一个授权。账号注册后与 EAB 的有效期无关。

## 创建申请流水线

1. 在流水线列表点击 **创建证书流水线**，填写已在 AWS 完成预验证的域名。
2. **证书颁发机构** 选 **AWS ACM**。**域名验证方式** 会自动变为 **预验证（仅 AWS ACM）** 并锁定，DNS 相关输入随之隐藏。
3. **ACME账号** 选择上一节生成的 AWS ACM 账号。AWS ACM 的任务只能搭配 AWS ACM 的账号。
4. **加密算法** 选端点允许的算法。Certd 不在本地限制算法，选了端点不允许的算法会在提交签发时被 AWS 拒绝。
5. 保存并手动运行一次。日志中出现「全部授权已为 valid（预验证）」，随后直接提交签发，通常几十秒内拿到证书。

## 批量切换颁发机构

在流水线列表勾选流水线后，可以用 **批量修改证书申请参数** 切换颁发机构：

- 切换到 AWS ACM 时，同时选择一个 AWS ACM 账号。验证方式会自动设为预验证并一起提交。
- 不要选入包含本地 CA 证书申请任务的流水线。所选账号会被写到这些任务上，这是批量修改的既有行为。
- 从 AWS ACM 批量改回其他颁发机构时，同时选择新的验证方式，例如 **自动匹配**。否则任务上留着预验证，运行时会提示「预验证仅适用于 AWS ACM」，需要再逐个修改。

## 限制

- **私钥算法：** 以端点允许的算法为准，Certd 不做本地限制。AWS 支持哪些算法、端点如何限制，见 [Issuing certificates through ACME](https://docs.aws.amazon.com/acm/latest/userguide/acm-acme-issuance.html)。
- **有效期：** AWS 签发的证书有效期为 45 天。保留默认的到期更新天数即可按时续期。
- **IP 证书：** 不支持。AWS 的域名验证只针对域名。
- **签发耗时：** AWS 要求客户端至少等待 2 分钟。AWS ACM 下 **检查解析重试次数** 同时决定签发结果的查询次数，低于 9 时按 9 处理（约 3 分钟）。
- **失败处理：** 预验证申请失败后不会重新下单，即使配置了 **证书申请失败重试次数**。按错误信息修正后重新运行。
- **限流：** AWS 对提交签发限速。多条流水线同时运行时，被限流的那条会在同一订单上等待几秒后重试，最多 3 次。仍失败时错开这些流水线的定时时间。见 [Quotas](https://docs.aws.amazon.com/acm/latest/userguide/acm-limits.html)。
- **费用：** ACME API 调用超出 AWS 的免费额度后按量计费，见 [AWS Certificate Manager 定价](https://aws.amazon.com/certificate-manager/pricing/)。
- **OpenAPI 自动申请：** 不支持使用 AWS ACM。
- **吊销：** 证书通过 ACME 账号吊销。需要吊销 AWS ACM 证书时，一条流水线里只放一个证书申请任务。否则证书记录可能关联到别的任务的账号，吊销会失败。

## 升级说明

升级后，系统会把 AWS ACM 加入颁发机构列表，不改动其他颁发机构的配置。

如果升级前已在 **系统设置 → 流水线设置 → 自定义ACME管理** 添加过标识为 `awsacm` 的自定义颁发机构，它会被转为内置的 AWS ACM，原先填写的 Directory URL 等配置不再保留。升级前请记下这个条目的配置。

- 原先指向 AWS ACM 端点的账号可以继续使用。
- 原先指向其他 CA 的账号会因端点地址格式不符而无法使用。请用另一个标识重新添加为自定义 ACME，重新生成账号，再修改相关流水线。

## 常见错误

| 错误信息 | 原因与处理 |
| --- | --- |
| `AWS ACM 需要填写 ACME 端点 Directory URL` | 生成账号时没有填写端点地址。填写端点的 `EndpointUrl` 后重新生成。 |
| `Directory URL 不是 AWS ACM ACME 端点地址` | 地址格式不对。原样复制 `EndpointUrl`，不要使用端点 ARN 或控制台页面地址。 |
| `ACME账号的颁发机构…与证书颁发机构…不匹配` | 任务与账号不配套。AWS ACM 的任务选择 AWS ACM 的账号，其他颁发机构的任务不要选 AWS ACM 的账号。 |
| `No valid domain validation for identifiers`（HTTP 403，`rejectedIdentifier`） | 域名没有在这个端点上完成预验证，或验证范围不覆盖它。在 ACM 控制台检查域名验证状态与范围，确认账号对应的是同一个端点。 |
| `以下域名的授权不是 valid 状态` | 同上。错误中列出的就是未通过的域名，泛域名以 `*.example.com` 列出。 |
| 订单变为 `invalid`，原因中提到 DNS 或 CNAME | 预验证用的 CNAME 记录被删除或改动。恢复记录，等待域名验证重新变为 `VALID` 后再运行。 |
| `badCSR`（提交签发时 HTTP 400，或订单变为 `invalid`） | 证书请求被拒，与域名验证无关。检查加密算法是否被端点允许，对照 [排障文档](https://docs.aws.amazon.com/acm/latest/userguide/troubleshooting-acme.html)。 |
| 提交签发时被拒绝，原因提到 IAM 权限（如 explicit deny） | 加密算法不被端点允许，或 EAB 关联的 IAM 角色缺少权限。改用端点允许的算法，或检查角色策略，对照 [排障文档](https://docs.aws.amazon.com/acm/latest/userguide/troubleshooting-acme.html)。 |
| 等待签发结果超时 | 签发仍在进行。调大 **检查解析重试次数** 后重新运行。 |
| `提交签发被颁发机构限流（HTTP 429）` | 同一时间运行的流水线过多。稍后重新运行，或错开定时时间。 |
| `预验证仅适用于 AWS ACM` | 非 AWS ACM 的任务上留着预验证。重新选择域名验证方式。 |

更多排查方法见 AWS 的 [Troubleshoot ACME certificate automation](https://docs.aws.amazon.com/acm/latest/userguide/troubleshooting-acme.html)。
