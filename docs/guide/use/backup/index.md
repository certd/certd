# 数据库备份与恢复

Certd 支持 SQLite、MySQL（含 MariaDB）和 PostgreSQL。专业版管理员创建「数据库备份」流水线任务后，任务会自动读取当前 Certd 使用的数据库配置，按数据库类型生成对应备份，无需手动选择数据库类型：

| 当前数据库 | 使用的备份方式 | 压缩包内数据库文件 |
| --- | --- | --- |
| SQLite | SQLite Online Backup API（一致性副本，`.sqlite` 文件） | `db_backup_时间_sqlite.sqlite` |
| MySQL / MariaDB | `mysqldump` 或 `mariadb-dump` | `db_backup_时间_mysql.sql` / `db_backup_时间_mariadb.sql` |
| PostgreSQL | `pg_dump` | `db_backup_时间_postgres.sql` |

无论哪种数据库，最终都会自动压缩为通用 ZIP 格式，压缩包内包含数据库导出文件、`manifest.json` 以及开启「附加上传文件」后的 `upload/` 目录。SQLite 备份不是普通文件拷贝，也不是 `.bak`，而是通过 SQLite Online Backup API（优先 `better-sqlite3`，不可用时使用 `sqlite3 .backup`）生成的一致性 `.sqlite` 数据库文件，兼容 WAL 模式。MySQL/MariaDB 使用单事务一致性导出；如果检测到非 InnoDB 表会在日志中给出警告，请尽量确保业务表使用 InnoDB。PostgreSQL 导出为纯文本 SQL。

备份凭据通过权限为 `0600` 的临时配置文件传递给客户端，并在任务结束后清理；不会写入命令行参数或日志，也不会继承宿主机的 `PG*`/`MYSQL_*` 连接环境变量。PostgreSQL/MySQL 的 SSL 私钥文件要求仅当前运行用户可读（例如 `0600`），过宽权限会被拒绝。

备份命令失败、数据库不可连接、子进程超时或备份文件未生成时任务会直接失败，不会把失败当成成功。运行环境需要安装对应的数据库客户端工具，官方 Docker 镜像已内置 `mariadb-client` 和 `postgresql-client`；源码或其他方式部署时，请通过系统包管理器安装 `mysqldump`/`mariadb-dump` 或 `pg_dump`。开启「附加上传文件」时，`data/upload` 下的普通文件会递归写入 ZIP 的 `upload/` 目录（符号链接会被跳过）。

每个 ZIP 备份都包含 `manifest.json`，记录备份格式版本、数据库类型、创建时间，以及数据库导出文件和上传文件的 SHA-256、大小；恢复前可解压并使用 `manifest.json` 校验文件完整性。日志中也会输出备份 ZIP 的 SHA-256。

### 备份加密（两个等级，二选一）

备份任务提供两个认证加密等级，只能填写其中一个：

1. **备份加密密码**：使用 scrypt 派生独立数据密钥，再通过 AES-256-GCM 进行认证加密，输出 `.zip.enc`。适合使用口令保护备份；忘记密码无法恢复。
2. **备份加密密钥（高等级）**：直接使用32字节密钥（64位十六进制或Base64字符串，可用 `openssl rand -hex 32` 生成）进行 AES-256-GCM 认证加密，输出 `.zip.enc`。适合将高熵密钥单独保管的场景。

上述两种方式都是对称认证加密（AES-256-GCM），不是 RSA 公钥加密；密文被修改、截断或密码/密钥错误时都会认证失败并拒绝解密。明文 ZIP 在加密完成后会立即删除。密码或密钥不会写入备份包，请单独妥善保管；同时填写加密密码和加密密钥时任务会直接报错。未填写时输出普通 `.zip`。

解密可使用仓库中的独立脚本（需要 Node.js）：

```shell
# 使用密码文件，避免在命令行参数中暴露密码
node scripts/decrypt-db-backup.mjs --input db_backup_时间_数据库.zip.enc --output db_backup_时间_数据库.zip --password-file password.txt

# 或使用密钥文件/密钥
node scripts/decrypt-db-backup.mjs --input db_backup_时间_数据库.zip.enc --output db_backup_时间_数据库.zip --key-file key.txt
```

脚本也支持 `--password` 和 `--key` 参数。解密失败时不会保留不完整的输出文件；解密成功后按前述方式校验 `manifest.json` 并恢复数据库。后续如需“备份服务器只持有公钥、私钥离线保存”的公钥加密能力，应作为独立功能引入成熟封装（例如 age），不要与当前对称加密字段混用。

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

- 解压 ZIP 后先查看 `manifest.json`，按其中的 `size` 和 `sha256` 校验数据库导出文件及 `upload/` 文件。
- **SQLite**：把备份中的 SQLite 文件恢复到服务所用的数据库路径，默认文件名为 `db.sqlite`。如压缩包包含 `upload/` 目录，也一并恢复。授权加密密钥应来自同一实例的数据备份。
- **MySQL / MariaDB**：在目标数据库执行 `mysql -u <用户> -p <数据库名> < db_backup_时间_mysql.sql`（MariaDB 可使用 `mariadb` 客户端），再按需恢复 `upload/` 目录和数据目录。
- **PostgreSQL**：在目标数据库执行 `psql -U <用户> -d <数据库名> -f db_backup_时间_postgres.sql`，再按需恢复 `upload/` 目录和数据目录。

3. 恢复后先在隔离环境启动恢复后的实例，检查登录、证书和授权，再启用定时任务。若授权读取失败，核对加密密钥文件是否与该数据库配套。
