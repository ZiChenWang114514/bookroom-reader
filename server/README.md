# 阅读状态同步端

部署前，在 bookroom-sync 目录运行 npx wrangler secret put AUTH_DIGEST。它的值是 sync key 的 SHA-256 小写十六进制摘要。sync key 由客户端以 HKDF-SHA256 从个人链接的 32 字节书稿密钥导出，salt 为 bookroom-reader/sync/v1，info 为 authorization，长度为 32 字节，再进行 base64url 编码。随后运行 npx wrangler deploy。

服务只接收来自 https://zichenwang114514.github.io 的请求，并只保存客户端 AES-GCM 加密后的状态包和单调版本号。客户端以条件写入处理并发修改。
