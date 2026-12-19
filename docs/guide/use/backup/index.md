# 数据库备份与恢复

Certd 支持 SQLite、MySQL（含 MariaDB）和 PostgreSQL。专业版管理员创建「数据库备份」流水线任务后，任务会自动读取当前 Certd 使用的数据库配置，按数据库类型生成对应备份，无需手动选择数据库类型：

| 当前数据库 | 使用的备份方式 | 压缩包内文件 |
| --- | --- | --- |
| SQLite | 复制数据库文件 | `db_backup_时间_sqlite` |
| MySQL / MariaDB | `mysqldump` 或 `mariadb-dump` | `db_backup_时间_mysql.sql` / `db_backup_时间_mariadb.sql` |
| PostgreSQL | `pg_dump` | `db_backup_时间_postgres.sql` |

MySQL/MariaDB 备份默认使用单事务一致性导出，PostgreSQL 导出为纯文本 SQL。备份命令失败、数据库不可连接或备份文件未生成时任务会直接失败，不会把失败当成成功。运行环境需要安装对应的数据库客户端工具，官方 Docker 镜像已内置 `mariadb-client` 和 `postgresql-client`；源码或其他方式部署时，请通过系统包管理器安装 `mysqldump`/`mariadb-dump` 或 `pg_dump`。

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

- **SQLite**：解压 ZIP，把备份中的 SQLite 文件恢复到服务所用的数据库路径，默认文件名为 `db.sqlite`。如压缩包包含上传目录，也一并恢复。授权加密密钥应来自同一实例的数据备份。
- **MySQL / MariaDB**：在目标数据库执行 `mysql -u <用户> -p <数据库名> < db_backup_时间_mysql.sql`（MariaDB 可使用 `mariadb` 客户端），再按需恢复上传文件和数据目录。
- **PostgreSQL**：在目标数据库执行 `psql -U <用户> -d <数据库名> -f db_backup_时间_postgres.sql`，再按需恢复上传文件和数据目录。

3. 恢复后先在隔离环境启动恢复后的实例，检查登录、证书和授权，再启用定时任务。若授权读取失败，核对加密密钥文件是否与该数据库配套。
