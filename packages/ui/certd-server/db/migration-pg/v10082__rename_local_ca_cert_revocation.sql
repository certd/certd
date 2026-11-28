-- 本地CA/ACME 证书吊销表命名收敛，避免与通用证书吊销语义混淆
ALTER TABLE "cd_cert_revocation" RENAME TO "cd_local_ca_cert_revocation";
