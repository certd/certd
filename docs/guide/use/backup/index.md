# 数据库备份与恢复

Certd 支持 SQLite、MySQL（含 MariaDB）和 PostgreSQL。专业版管理员创建「数据库备份」流水线任务后，任务会自动读取当前 Certd 使用的数据库配置，按数据库类型生成对应备份，无需手动选择数据库类型：

| 当前数据库 | 使用的备份方式 | 包内数据库文件 |
| --- | --- | --- |
| SQLite | SQLite Online Backup API（一致性副本，`.sqlite` 文件） | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_SQLite.sqlite` |
| MySQL / MariaDB | `mysqldump` 或 `mariadb-dump` | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_MySQL.sql` / `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_MariaDB.sql` |
| PostgreSQL | `pg_dump` | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_PostgreSQL.sql` |

所有数据库备份使用统一的文件名和封装格式：`{前缀}_{来源}_YYYYMMDD_HHmmss_<任务标识>_v{version}_{数据库类型}`，其中来源取值为 `pipeline`（定时备份）、`manual`（手动备份）或 `prerestore`（恢复前备份），`{version}` 会自动读取当前 Certd 版本号（例如当前为 1.48.0 时生成 `v1.48.0`）。例如 `Certd_db_backup_pipeline_...zip`、`Certd_db_backup_manual_...zip`、`Certd_db_backup_prerestore_...zip.enc`。按加密状态区分最终扩展名：

| 加密方式 | 最终文件名示例 | 说明 |
| --- | --- | --- |
| 未加密 | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_SQLite.zip` | 普通 ZIP 备份包，内含数据库导出文件、`manifest.json` 和 `upload/` |
| ZIP密码 | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_SQLite-encrypt.zip` | WinZip AES-256 加密ZIP，直接输入密码解压 |
| RSA公钥 | `Certd_db_backup_YYYYMMDD_HHmmss_<任务标识>_v{version}_SQLite-encrypt.zip.enc` | RSA公钥封装 + AES-256-GCM 认证加密文件，使用私钥解密 |

SQLite 备份不是普通文件拷贝，也不是 `.bak`，而是通过 SQLite Online Backup API（优先 `better-sqlite3`，不可用时使用 `sqlite3 .backup`）生成的一致性 `.sqlite` 数据库文件，兼容 WAL 模式。MySQL/MariaDB 使用单事务一致性导出；如果检测到非 InnoDB 表会在日志中给出警告，请尽量确保业务表使用 InnoDB。PostgreSQL 导出为纯文本 SQL。

备份凭据通过权限为 `0600` 的临时配置文件传递给客户端，并在任务结束后清理；不会写入命令行参数或日志，也不会继承宿主机的 `PG*`/`MYSQL_*` 连接环境变量。PostgreSQL/MySQL 的 SSL 私钥文件要求仅当前运行用户可读（例如 `0600`），过宽权限会被拒绝。

备份命令失败、数据库不可连接、子进程超时或备份文件未生成时任务会直接失败，不会把失败当成成功。运行环境需要安装对应的数据库客户端工具，官方 Docker 镜像已内置 `mariadb-client` 和 `postgresql-client`；源码或其他方式部署时，请通过系统包管理器安装 `mysqldump`/`mariadb-dump` 或 `pg_dump`。MySQL 9.x 使用原生 `mysqldump` 时，备份账号需具备 `RELOAD` 或 `FLUSH_TABLES` 权限以完成一致性快照。开启「附加上传文件」时，`data/upload` 下的普通文件会递归写入 ZIP 的 `upload-yyyymmdd/` 目录（符号链接会被跳过）。

每个备份包都包含 `manifest.json`，记录备份格式版本、数据库类型、Certd 版本与程序提交号（`certd_commit`）、备份来源标记（`backup_source`：`pipeline` 表示流水线执行、`manual` 表示系统设置页手动执行、`prerestore` 表示数据库恢复前自动备份）、创建时间、数据库系统摘要，以及数据库导出文件和上传文件的 SHA-256、大小；恢复前可解压并使用 `manifest.json` 校验文件完整性。首次流水线备份或手动备份时会自动生成实例级签名密钥对（RSA 3072，签名者标识为 `CN=Certd Backup <8位随机编号>`，用于区分不同实例密钥），已存在则继续复用；如首次操作是恢复前自动备份也会按需生成。私钥使用 Certd 系统加密密钥加密后保存在数据库独立表 `cd_db_backup_signing_key` 中（不写入数据目录或普通文件，不通过任何接口返回，也不写入日志），仅在 Certd 进程签名或自动备份加解密时使用；数据库通过唯一槽位索引保证最多只有一条本机签名密钥记录，`instance_id` 标识实例、`key_id` 为公钥 DER 的完整 SHA-256 指纹（64位十六进制）并纳入签名保护（`signer` 为 `CN=Certd Backup <8位随机编号>`）；公钥可导出；导入的其他实例公钥以无密钥记录保存在该表，可填写备注并随时编辑或删除，不同实例默认互不信任。所有备份文件都会使用实例私钥以 RSA-SHA256 对 `manifest.json` 进行数字签名，签名信息写入 `manifest.signature`，签名算法、签名者、签名公钥指纹、签名时间及 manifest 内容均纳入签名保护。恢复前自动备份还会使用同一实例密钥对的 RSA 公钥加密并由 Certd 自动解密，用户无需配置或输入任何密钥。注意区分：实例签名密钥对仅由后端自动管理，用于所有备份的签名校验和恢复前自动备份；手动/流水线备份配置中填写的 RSA 公钥是用户自己的加密公钥，仅用于加密备份文件、恢复时需用户提供对应私钥解密，不用于校验备份签名来源；导入的信任公钥也仅用于校验其他实例的签名，不用于解密密文。不同 Certd 实例默认互不信任，可在系统设置页导出本实例签名公钥，并在其他实例导入为信任公钥和填写备注。预览和恢复时自动使用当前实例公钥及已导入的信任公钥校验签名，校验过程对用户无感；签名校验不通过（公钥不受信任、内容被篡改或缺少签名）会拒绝恢复。未受信任备份在预览弹窗中展示公钥指纹、签名者、实例标识及公钥 PEM，核对后需等待5秒倒计时结束，点击「添加证书到信任」并完成二次验证即可加入信任；公钥下载、导入和备注管理也在系统设置的「签名公钥管理」中提供。由于签名私钥密文和系统加密密钥均保存在数据库中，请妥善保护数据库备份文件（建议使用 ZIP密码或 RSA 公钥加密），避免泄露。数据库摘要 `database_summary` 从实际备份数据查询，包含数据库版本、系统运行模式（`admin_mode`：`enterprise` 企业项目管理 / `saas` SaaS模式）、用户数与启用数、项目数与启用数、流水线总数与启用数、最后一次流水线成功运行时间（ISO 时间，无记录为 `null`）、证书总数及 active/inactive/revoked 数量和 30 天内到期数量；摘要查询失败时记录警告日志并将对应字段留为 `null`，不影响备份主流程。`certd_commit` 优先读取运行/构建环境变量 `CERTD_GIT_COMMIT`（官方镜像通过构建参数 `GIT_COMMIT` 注入），源码部署时自动读取 `.git` 中的当前 HEAD；无法获取时为 `null`。日志中也会输出备份 ZIP 的 SHA-256。

### 备份加密（两个等级，二选一）

备份任务提供两个加密等级，通常只需填写其中一个；同时填写 ZIP 密码和 RSA 公钥时优先使用 RSA 公钥加密，RSA 公钥加密失败且已填写 ZIP 密码时自动降级为 ZIP 密码加密并记录告警：

1. **ZIP密码（AES-256，兼容模式）**：生成标准 **WinZip AES-256** 加密 ZIP，输出仍为 `.zip`。在 Windows、macOS、Linux 上使用支持 AES-256 ZIP 的常见解压工具（如 7-Zip、WinRAR 等）直接输入密码即可解压；不使用不安全的传统 ZipCrypto。注意：WinZip AES-256 标准固定使用 PBKDF2-SHA1 1000次派生，AES-256 密钥长度不等于密码强度，请使用高熵随机密码（建议16位以上）；高敏感备份建议使用 RSA 公钥模式。忘记密码无法恢复。
2. **RSA公钥加密（仅用于加密备份文件，公钥加密/私钥解密）**：填写或生成用户自己的 RSA 公钥（或证书）PEM/公钥文件路径。该公钥仅用于加密备份文件，不是签名校验公钥。备份任务使用公钥将随机数据密钥用 RSA-OAEP-SHA256 封装，再用 AES-256-GCM 认证加密整份 ZIP，输出 `-encrypt.zip.enc`。恢复时使用对应私钥解密，备份服务器只保存公钥，不保存私钥。所有备份（无论是否配置此加密公钥）都会额外使用后端实例签名密钥进行 manifest 签名。

在任务配置中点击「生成加密用RSA密钥对」会在浏览器本地生成用户加密密钥对（私钥不会发送到服务器），并选择是否填写私钥保护口令：留空生成无口令私钥，填写后生成口令保护的私钥；私钥仅在生成时显示一次，请立即下载并离线妥善保管，服务器只保存公钥。也可以填写自己的RSA公钥，并点击「校验加密公私钥匹配」选择性输入私钥和口令进行匹配验证；私钥仅用于本次校验，不会保存或记录。两种加密配置都不填写时输出未加密备份，不启用文件加密（仍会有实例签名）。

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

1. 修改并应用当前备份目录（默认 `certd_backup`，相对路径位于数据目录 `data/` 下，也可填写绝对路径）。备份列表使用 Fast Crud 表格，支持按文件名、加密方式、备份来源和签名来源筛选以及分页，并显示签名来源标签：本机（本实例签名密钥）、可信（已导入信任公钥）或未知（未签名、校验失败或公钥未导入；需要密码/用户私钥加密的备份在预览解密前无法校验时也显示未知）。
2. 点击「立即备份」会先自动检测当前数据库类型；选项包括文件前缀、附加上传文件、ZIP密码、RSA公钥，以及仅在 PostgreSQL 未检测到可用 `pg_dump` 时显示的 `pg_dump` 路径。手动备份不支持设置保留天数，也不允许跳过 MySQL 一致性检查；备份将直接保存到当前目录，无需重复填写路径。`backup_source` 会标记为 `manual`（流水线任务为 `pipeline`）。手动备份无需 2FA/Passkey 验证；未填写任何加密配置时必须显式确认允许生成未加密备份，成功提示会显示实际使用的加密方式。备份目录不能位于网站公开静态目录（如 `public`）或上传目录（如 `data/upload`）及其子目录内。
3. 点击「定时备份」可直接在系统设置中配置系统级定时任务：填写 Cron 表达式（留空关闭）、文件前缀、附加上传文件、ZIP 密码或 RSA 公钥（定时备份必须配置加密）、`pg_dump` 路径、删除超过多少天的备份以及最多保留备份数量。定时备份使用当前配置的备份目录，保存时需完成 2FA/Passkey 验证，生成文件来源仍标记为 `pipeline`；数据库恢复维护期间 Cron 服务会暂停，恢复结束后自动恢复调度。原有流水线「数据库备份」插件继续保留兼容。
4. 点击备份文件的「恢复」按钮：系统会根据文件内容（RSA 加密文件头 `CDBKKEY1`、ZIP AES 加密标记）自动判断是普通 ZIP、ZIP 密码加密还是 RSA 密钥加密，不依赖文件名；未加密文件可直接预览，加密文件需输入密码或私钥（弹窗顶部展示备份文件基础信息）。解密后展示 `manifest.json` 中的数据库摘要和内部文件列表，并使用当前实例签名公钥和已导入的信任公钥校验签名；可在「公钥管理」中导出本实例签名公钥及导入其他实例签名公钥；这里导入的签名公钥仅用于校验签名来源，不用于解密 RSA 加密的备份文件。浏览器生成的 RSA 加密公钥会自动记录到「公钥管理」并标记为本机、备注生成时间，仅作记录和导出公钥使用，不参与签名校验，对应私钥不会上传服务器。签名校验自动进行且对用户无感；公钥不受信任/校验失败或无签名时会拒绝恢复并提示先导入对应实例公钥。确认后再执行恢复。
5. 数据库恢复必须完成 2FA 或 Passkey 二次验证（一次性新鲜令牌）。恢复前系统会自动生成一份包含数据库和上传文件的恢复前备份，文件名前缀为 `Certd_db_backup_prerestore_`：该自动备份使用本实例签名密钥对签名并使用其 RSA 公钥加密（`-encrypt.zip.enc`），不需要生成或保存额外密码；备份完成后会立即校验是否能由实例私钥解密且签名有效，失败则取消恢复。该密钥对及自动备份的解密过程对用户完全无感，无需在恢复弹窗输入私钥。备份包中的上传文件目录为 `upload-yyyymmdd`（备份日期）：恢复时默认解压到唯一的 `data/upload-yyyymmdd`（同日重复恢复使用 `-1` 等唯一后缀且不覆盖已有文件）供手动复制，不覆盖现有 `data/upload`；如勾选“覆盖现有上传文件”则直接恢复到 `data/upload` 并覆盖同名文件。上传文件先完整解压并校验哈希，数据库恢复成功后再发布；数据库恢复失败会自动尝试用恢复前备份回滚。恢复完成后请重启 Certd 服务以确保数据库连接和缓存生效。
6. 备份签名私钥（经系统加密后保存于数据库独立表 `cd_db_backup_signing_key`）与信任公钥同样保存在数据库中，不会写入数据目录，接口和页面只返回公钥与指纹，不返回私钥。迁移或重建实例时如需继续校验历史备份签名或预览/恢复历史自动备份，请一并迁移数据库；否则需先在系统设置中导入对应实例的签名公钥后再恢复。恢复前自动备份不再生成 `.db-backup-prerestore-password` 密码文件，其加密与解密均由实例密钥对自动完成；用户自己的 RSA 加密备份仍需保管对应私钥。

### 流水线备份保留策略
- 流水线备份任务支持「删除过期备份（天数）」和「最多保留备份数量」；两个清理策略都只会清理 `pipeline` 来源的备份，手动备份、恢复前自动备份等其他来源不会被清理。
- 设置「最多保留备份数量」后，每次流水线备份完成会按修改时间保留最新的指定数量流水线备份，超出数量的最旧流水线备份会被删除；留空或 0 表示不限制。

### 系统设置中的删除与导出
- 备份列表支持逐条删除（不支持批量删除），点击删除会先展示文件名、大小、修改时间、加密方式、备份来源和签名来源等信息，确认并完成 2FA/Passkey 验证后删除。
- 使用 ZIP 密码或 RSA 密钥加密的备份提供「导出下载」按钮，确认提示并完成 2FA/Passkey 验证后下载到客户端，请务必妥善保存备份文件及对应的密码或私钥。
- 未加密备份不显示导出按钮；后端下载接口也会按文件实际内容识别加密状态，即使将未加密备份改名为 `.zip.enc` 等后缀也无法通过系统设置下载，请自行到备份目录复制。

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
