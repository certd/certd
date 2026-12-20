import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type { DbBackupConfig } from "./config.js";

function escapeMysqlOptionValue(value: string) {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll("\"", "\\\"")
    .replaceAll("\n", "\\n")
    .replaceAll("\r", "\\r")
    .replaceAll("\t", "\\t");
}

export async function writeMysqlCredentialsFile(dir: string, password: string | undefined): Promise<string> {
  const filePath = path.join(dir, "client.cnf");
  let content = "[client]\n";
  if (password !== undefined && password !== null) {
    content += `password="${escapeMysqlOptionValue(String(password))}"\n`;
  }
  await fs.promises.writeFile(filePath, content, { mode: 0o600 });
  await fs.promises.chmod(filePath, 0o600);
  return filePath;
}

function escapePgpassField(value: string, fieldName: string) {
  if (value.includes("\n") || value.includes("\r")) {
    throw new Error(`数据库凭据字段包含不支持的换行符：${fieldName}`);
  }
  return value.replaceAll("\\", "\\\\").replaceAll(":", "\\:");
}

export async function writePgCredentialsFile(dir: string, config: DbBackupConfig): Promise<string> {
  const filePath = path.join(dir, ".pgpass");
  let content = "";
  if (config.password !== undefined && config.password !== null) {
    const host = config.host || "localhost";
    const port = String(config.port || 5432);
    const database = config.database;
    const username = config.username || os.userInfo().username;
    const fields = [host, port, database, username, String(config.password)].map((value, index) =>
      escapePgpassField(value, ["host", "port", "database", "username", "password"][index])
    );
    content = `${fields.join(":")}\n`;
  }
  await fs.promises.writeFile(filePath, content, { mode: 0o600 });
  await fs.promises.chmod(filePath, 0o600);
  return filePath;
}
