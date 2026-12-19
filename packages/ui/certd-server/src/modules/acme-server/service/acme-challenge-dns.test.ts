import assert from "node:assert/strict";
import crypto from "node:crypto";
import dgram from "node:dgram";
import { AcmeServerService } from "./acme-server-service.js";

function readName(buf: Buffer, offset: number): { name: string; next: number } {
  const labels: string[] = [];
  let pos = offset;
  while (pos < buf.length) {
    const len = buf[pos++];
    if (len === 0) {
      break;
    }
    labels.push(buf.subarray(pos, pos + len).toString("utf8"));
    pos += len;
  }
  return { name: labels.join("."), next: pos };
}

async function startTxtDnsServer(records: Map<string, string[]>) {
  const server = dgram.createSocket("udp4");
  server.on("message", (msg, rinfo) => {
    try {
      const id = msg.readUInt16BE(0);
      const { name, next } = readName(msg, 12);
      const qtype = msg.readUInt16BE(next);
      const qEnd = next + 4;
      const question = msg.subarray(12, qEnd);
      const values = qtype === 16 ? records.get(name.toLowerCase()) || [] : [];
      const answers: Buffer[] = [];
      for (const value of values) {
        const data = Buffer.from(value, "utf8");
        const rdata = Buffer.concat([Buffer.from([data.length]), data]);
        const answer = Buffer.alloc(12);
        answer.writeUInt16BE(0xc00c, 0);
        answer.writeUInt16BE(16, 2);
        answer.writeUInt16BE(1, 4);
        answer.writeUInt32BE(60, 6);
        answer.writeUInt16BE(rdata.length, 10);
        answers.push(answer, rdata);
      }
      const header = Buffer.alloc(12);
      header.writeUInt16BE(id, 0);
      header.writeUInt16BE(0x8180, 2);
      header.writeUInt16BE(1, 4);
      header.writeUInt16BE(values.length, 6);
      server.send(Buffer.concat([header, question, ...answers]), rinfo.port, rinfo.address);
    } catch (e) {
      // ignore malformed test query
    }
  });
  await new Promise<void>(resolve => server.bind(0, "127.0.0.1", resolve));
  const address = server.address();
  return { server, port: address.port };
}

describe("ACME DNS-01 真实 DNS 查询", function (this: any) {
  this.timeout(30000);

  it("使用本地 DNS 服务器验证正确、错误、多条和缺失 TXT 记录", async () => {
    const records = new Map<string, string[]>();
    const { server, port } = await startTxtDnsServer(records);
    const dnsServer = `127.0.0.1:${port}`;
    const service: any = new AcmeServerService();
    const challenge = { type: "dns-01", token: "token-1", keyAuthorization: "token-1.thumbprint" };
    const authz = { identifierValue: "dns-acme-test.example" };
    const recordName = "_acme-challenge.dns-acme-test.example";
    const expected = crypto.createHash("sha256").update(challenge.keyAuthorization).digest("base64url");
    try {
      records.set(recordName, [expected]);
      await service.performValidation(challenge, authz, dnsServer);

      records.set(recordName, ["wrong-value"]);
      await assert.rejects(() => service.performValidation(challenge, authz, dnsServer), /DNS TXT记录不匹配/);

      records.set(recordName, ["wrong-value", expected]);
      await service.performValidation(challenge, authz, dnsServer);

      records.delete(recordName);
      await assert.rejects(() => service.performValidation(challenge, authz, dnsServer), /DNS TXT查询失败/);
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
