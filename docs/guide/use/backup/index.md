# 数据库备份与恢复

Certd 支持 SQLite、MySQL（含 MariaDB）和 PostgreSQL。专业版管理员创建「数据库备份」流水线任务后，任务会自动读取当前 Certd 使用的数据库配置，按数据库类型生成对应备份，无需手动选择数据库类型：

| 当前数据库 | 使用的备份方式 | 包内数据库文件 |
| --- | --- | --- |
| SQLite | SQLite Online Backup API（一致性副本，`.sqlite` 文件） | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_SQLite.sqlite` |
| MySQL / MariaDB | `mysqldump` 或 `mariadb-dump` | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_MySQL.sql` / `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_MariaDB.sql` |
| PostgreSQL | `pg_dump` | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_PostgreSQL.sql` |

所有数据库备份使用统一的文件名和封装格式：`Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_{数据库类型}`，其中 `{version}` 会自动读取当前 Certd 版本号（例如当前为 1.48.0 时生成 `v1.48.0`）。按加密状态区分最终扩展名：

| 加密方式 | 最终文件名示例 | 说明 |
| --- | --- | --- |
| 未加密 | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_SQLite.zip` | 普通 ZIP 备份包，内含数据库导出文件、`manifest.json` 和 `upload/` |
| ZIP密码 | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_SQLite-encrypt.zip` | WinZip AES-256 加密ZIP，直接输入密码解压 |
| RSA公钥 | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_SQLite-encrypt.zip.enc` | RSA公钥封装 + AES-256-GCM 认证加密文件，使用私钥解密 |

SQLite 备份不是普通文件拷贝，也不是 `.bak`，而是通过 SQLite Online Backup API（优先 `better-sqlite3`，不可用时使用 `sqlite3 .backup`）生成的一致性 `.sqlite` 数据库文件，兼容 WAL 模式。MySQL/MariaDB 使用单事务一致性导出；如果检测到非 InnoDB 表会在日志中给出警告，请尽量确保业务表使用 InnoDB。PostgreSQL 导出为纯文本 SQL。

备份凭据通过权限为 `0600` 的临时配置文件传递给客户端，并在任务结束后清理；不会写入命令行参数或日志，也不会继承宿主机的 `PG*`/`MYSQL_*` 连接环境变量。PostgreSQL/MySQL 的 SSL 私钥文件要求仅当前运行用户可读（例如 `0600`），过宽权限会被拒绝。

备份命令失败、数据库不可连接、子进程超时或备份文件未生成时任务会直接失败，不会把失败当成成功。运行环境需要安装对应的数据库客户端工具，官方 Docker 镜像已内置 `mariadb-client` 和 `postgresql-client`；源码或其他方式部署时，请通过系统包管理器安装 `mysqldump`/`mariadb-dump` 或 `pg_dump`。MySQL 9.x 使用原生 `mysqldump` 时，备份账号需具备 `RELOAD` 或 `FLUSH_TABLES` 权限以完成一致性快照。开启「附加上传文件」时，`data/upload` 下的普通文件会递归写入 ZIP 的 `upload-yyyymmdd/` 目录（符号链接会被跳过）。

每个备份包都包含 `manifest.json`，记录备份格式版本、数据库类型、Certd 版本与程序提交号（`certd_commit`）、备份来源标记（`backup_source`：`pipeline` 表示流水线执行、`manual` 表示系统设置页手动执行、`prerestore` 表示数据库恢复前自动备份）、创建时间、数据库系统摘要，以及数据库导出文件和上传文件的 SHA-256、大小；恢复前可解压并使用 `manifest.json` 校验文件完整性。首次启动时会自动生成实例级签名密钥对（`CN=Certd`，RSA 3072）。私钥使用 Certd 系统加密密钥加密后保存在数据库独立表 `cd_db_backup_signing_key` 中（不写入数据目录或普通文件，不通过任何接口返回，也不写入日志），仅在 Certd 进程签名时解密使用；公钥可导出；导入的其他实例公钥以无密钥记录保存在该表，可填写备注并随时编辑或删除，不同实例默认互不信任。备份完成时使用实例私钥以 RSA-SHA256 对 `manifest.json` 签名（仅签名、不额外加密），签名信息写入 `manifest.signature`，签名算法、签名者、签名公钥指纹、签名时间及 manifest 内容均纳入签名保护。不同 Certd 实例默认互不信任，可在系统设置页导出本实例公钥，并在其他实例导入为信任公钥和填写备注。预览和恢复时使用当前实例公钥及已导入的信任公钥校验：校验通过可直接恢复；签名公钥不受信任、校验失败或旧版无签名备份会给出提示，用户必须显式勾选“我已了解风险，仍要继续恢复”后才能继续恢复。由于签名私钥密文和系统加密密钥均保存在数据库中，请妥善保护数据库备份文件（建议使用 ZIP密码或 RSA 公钥加密），避免泄露。数据库摘要 `database_summary` 从实际备份数据查询，包含数据库版本、系统运行模式（`admin_mode`：`enterprise` 企业项目管理 / `saas` SaaS模式）、用户数与启用数、项目数与启用数、流水线总数与启用数、最后一次流水线成功运行时间（ISO 时间，无记录为 `null`）、证书总数及 active/inactive/revoked 数量和 30 天内到期数量；摘要查询失败时记录警告日志并将对应字段留为 `null`，不影响备份主流程。`certd_commit` 优先读取运行/构建环境变量 `CERTD_GIT_COMMIT`（官方镜像通过构建参数 `GIT_COMMIT` 注入），源码部署时自动读取 `.git` 中的当前 HEAD；无法获取时为 `null`。日志中也会输出备份 ZIP 的 SHA-256。

### 备份加密（两个等级，二选一）

备份任务提供两个加密等级，通常只需填写其中一个；同时填写 ZIP 密码和 RSA 公钥时优先使用 RSA 公钥加密，RSA 公钥加密失败且已填写 ZIP 密码时自动降级为 ZIP 密码加密并记录告警：

1. **ZIP密码（AES-256，兼容模式）**：生成标准 **WinZip AES-256** 加密 ZIP，输出仍为 `.zip`。在 Windows、macOS、Linux 上使用支持 AES-256 ZIP 的常见解压工具（如 7-Zip、WinRAR 等）直接输入密码即可解压；不使用不安全的传统 ZipCrypto。注意：WinZip AES-256 标准固定使用 PBKDF2-SHA1 1000次派生，AES-256 密钥长度不等于密码强度，请使用高熵随机密码（建议16位以上）；高敏感备份建议使用 RSA 公钥模式。忘记密码无法恢复。
2. **RSA公钥加密（高等级，公钥加密/私钥解密）**：填写或生成 RSA 公钥（或证书）PEM/公钥文件路径。备份任务只使用公钥，将随机数据密钥用 RSA-OAEP-SHA256 封装，再用 AES-256-GCM 认证加密整份 ZIP，输出 `-encrypt.zip.enc`。恢复时使用对应私钥解密，备份服务器只保存公钥，不保存私钥。

在任务配置中点击「生成RSA密钥对」会在浏览器本地生成密钥对（私钥不会发送到服务器），并选择是否填写私钥保护口令：留空生成无口令私钥，填写后生成口令保护的私钥；私钥仅在生成时显示一次，请立即下载并离线妥善保管，服务器只保存公钥。也可以填写自己的RSA公钥，并点击「校验公私钥匹配」选择性输入私钥和口令进行匹配验证；私钥仅用于本次校验，不会保存或记录。两种加密配置都不填写时输出未加密备份，不启用加密。

也可以在服务器外使用 OpenSSL 生成带口令保护的 RSA 密钥对（至少2048位，推荐4096位）：

```shell
openssl genpkey -algorithm RSA -aes-256-cbc -pkeyopt rsa_keygen_bits:4096 -out private.pem
openssl pkey -in private.pem -pubout -out public.pem
```

请确保：私钥不进入 Certd 服务器，不放入普通备份目录，单独离线保存；私钥保护口令与私钥分开管理；定期进行密钥轮换和恢复演练。

RSA 公钥加密的备份使用独立脚本和私钥解密（需要 Node.js）：

```shell
node scripts/decrypt-db-backup.mjs --input Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_SQLite-encrypt.zip.enc --output Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_SQLite.zip --private-key-file private.pem --private-key-passphrase-file passphrase.txt
```

出于安全考虑，脚本仅支持通过 `--private-key-file` 和 `--private-key-passphrase-file`（0600权限）读取私钥及口令，不允许通过命令行参数或环境变量直接传递私钥内容。输出文件默认不得覆盖已有文件，如确认覆盖需显式添加 `--overwrite`；解密先写入输出目录下的 0700 临时目录，GCM 认证通过后再原子发布到目标路径，认证失败不会保留明文，也不会覆盖原始加密备份；输入和输出不能指向同一文件。解密后按前述方式校验 `manifest.json` 并恢复数据库。

密码或私钥都不会写入备份包，请单独妥善保管；忘记后无法恢复备份。同时填写 ZIP 密码和 RSA 公钥时优先使用 RSA 公钥加密；若 RSA 公钥加密失败且已填写 ZIP 密码，则自动降级为 ZIP 密码加密并记录告警。未填写任何加密配置时输出未加密的 `.zip` 备份包（内含 `manifest.json`）。

## 系统设置页手动备份与恢复

管理员可在「系统管理 → 系统设置 → 备份与恢复」中：

1. 修改并应用当前备份目录（默认 `certd_backup`，相对路径位于数据目录 `data/` 下，也可填写绝对路径），页面会展示该目录中的 `.zip` / `.zip.enc` / `.dump` 备份文件。
2. 点击「立即备份」打开与流水线数据库备份任务相同的选项（文件前缀、附加上传文件、ZIP密码、RSA公钥、pg_dump路径、MySQL一致性检查开关、保留天数），备份将直接保存到当前目录，无需重复填写路径。`backup_source` 会标记为 `manual`（流水线任务为 `pipeline`）。手动备份与恢复一样需要完成 2FA/Passkey 二次验证；未填写任何加密配置时必须显式确认允许生成未加密备份，成功提示会显示实际使用的加密方式。备份目录不能位于网站公开静态目录（如 `public`）或上传目录（如 `data/upload`）及其子目录内。
3. 点击备份文件的「恢复」按钮：系统会根据文件内容（RSA 加密文件头 `CDBKKEY1`、ZIP AES 加密标记）自动判断是普通 ZIP、ZIP 密码加密还是 RSA 密钥加密，不依赖文件名；未加密文件可直接预览，加密文件需输入密码或私钥。解密后展示 `manifest.json` 中的数据库摘要和内部文件列表，并使用当前实例签名公钥和已导入的信任公钥校验签名；可在右上角「签名公钥」管理本实例公钥导出及其他实例公钥导入。签名校验通过可直接恢复，公钥不受信任/校验失败或无签名时需勾选“我已了解风险，仍要继续恢复”后才会继续。确认后再执行恢复。
4. 数据库恢复必须完成 2FA 或 Passkey 二次验证（一次性新鲜令牌）。恢复前系统会自动使用持久化随机密码（保存在数据目录 `.db-backup-prerestore-password`，权限 0600；已有则复用）生成一份包含数据库和上传文件的加密恢复前备份，文件名前缀为 `Certd_db_backup_prerestore_`，且强制要求为 ZIP 密码加密，加密失败会取消恢复，防止误恢复导致数据丢失。备份包中的上传文件目录为 `upload-yyyymmdd`（备份日期）：恢复时默认解压到唯一的 `data/upload-yyyymmdd`（同日重复恢复使用 `-1` 等唯一后缀且不覆盖已有文件）供手动复制，不覆盖现有 `data/upload`；如勾选“覆盖现有上传文件”则直接恢复到 `data/upload` 并覆盖同名文件。上传文件先完整解压并校验哈希，数据库恢复成功后再发布；数据库恢复失败会自动尝试用恢复前备份回滚。恢复完成后请重启 Certd 服务以确保数据库连接和缓存生效。
5. 备份签名私钥（经系统加密后保存于数据库独立表 `cd_db_backup_signing_key`）与信任公钥同样保存在数据库中，不会写入数据目录，接口和页面只返回公钥与指纹，不返回私钥。迁移或重建实例时如需继续校验历史备份签名，请一并迁移数据库或在预览中导入公钥/勾选接受风险继续恢复。恢复前自动备份的随机密码保存在数据目录 `.db-backup-prerestore-password`（权限 0600，随数据卷持久化；已有则继续复用）。该密码不会明文写入 Docker 日志或审计日志，日志仅记录备份文件路径；在本系统页面预览/恢复该自动备份时会自动尝试该内部密码，无需手工输入。如服务部署在容器中，请确保数据目录挂载到持久化卷，避免容器重建后丢失密码文件导致历史自动备份无法解密。

## 自动备份

<!-- 截图占位：数据库备份流水线任务配置，遮盖远程主机、对象存储桶和授权标识。 -->
专业版管理员可创建空白流水线，添加「数据库备份」任务。选择备份方式、存放目录和保留天数，按需开启「附加上传文件」。本地方式默认保存到数据目录下的 `certd_backup`，远程方式可使用对象存储或文件传输服务。

使用 MySQL、MariaDB 或 PostgreSQL 时，请同时保存 Certd 的数据目录和部署配置（尤其是授权加密密钥和数据库连接配置）。

### 用 SCP 存到另一台服务器

1. 在「授权管理」创建并测试 SCP 授权，确认连接用户能写入备份目录。
2. 在备份任务中选择「OSS 上传（推荐）」，将「OSS 类型」设为 SCP，再选该授权并填写远端目录。
3. 手动运行一次，到远端确认 ZIP 文件能下载和解压。成功后添加定时触发器和失败通知。

备份文件包含敏感数据。请把备份保存到仅有授权人员可读的位置，并单独保存完整数据目录备份。

## 恢复

1. 停止 Certd，并保留当前数据目录的备份。
2. 按备份类型恢复：

- 未加密 `.zip`、ZIP密码 `-encrypt.zip` 解密后、RSA `-encrypt.zip.enc` 私钥解密后，得到的都是同一个备份包格式：解压后先查看 `manifest.json`，按其中的 `size` 和 `sha256` 校验数据库导出文件及 `upload-yyyymmdd/` 文件。
- **SQLite**：把备份中的 SQLite 文件恢复到服务所用的数据库路径，默认文件名为 `db.sqlite`。如压缩包包含 `upload-yyyymmdd/` 目录，按需手动复制到 `data/upload` 或使用系统设置页面恢复上传文件。授权加密密钥应来自同一实例的数据备份。
- **MySQL / MariaDB**：在目标数据库执行 `mysql -u <用户> -p <数据库名> < Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_MySQL.sql`（MariaDB 可使用 `mariadb` 客户端），再按需恢复 `upload-yyyymmdd/` 目录和数据目录。
- **PostgreSQL**：在目标数据库执行 `psql -U <用户> -d <数据库名> -f Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_PostgreSQL.sql`，再按需恢复 `upload-yyyymmdd/` 目录和数据目录。Certd 页面恢复 PostgreSQL 要求客户端 `psql` 17.6 或更高版本（使用 `\restrict` 限制元命令），并在导入前通过跨行 SQL 词法分析（正确处理注释、字符串、美元引用和 COPY 数据）拒绝 `DO` 匿名块/动态 SQL、`CREATE/ALTER FUNCTION/PROCEDURE/LANGUAGE/EXTENSION`、`COPY PROGRAM`、`ALTER SYSTEM`、`SET ROLE/AUTHORIZATION` 以及服务端文件/命令函数；同时仅允许 `COPY ... FROM stdin` 数据块。词法检查不能替代数据库权限隔离，恢复账号应遵循最小权限原则，避免使用数据库超级用户；高风险环境建议先恢复到隔离的临时数据库实例校验后再导入生产。自定义 `pg_dump`/`psql` 必须为可信的绝对路径且不可被组/其他用户写入。MySQL/MariaDB 开启 SSL 且校验证书时默认要求主机名校验（`VERIFY_IDENTITY`），仅显式关闭 `verifyIdentity` 时才使用 `VERIFY_CA`。ZIP 校验与解压会强制限制条目数量、中央目录大小、单文件/总解压大小、压缩比和整体超时，可通过 `CERTD_BACKUP_ZIP_MAX_*` 环境变量调整上限。

3. 恢复后先在隔离环境启动恢复后的实例，检查登录、证书和授权，再启用定时任务。若授权读取失败，核对加密密钥文件是否与该数据库配套。
