# Arkive

零构建纯静态 HTML/CSS/JS 跨平台个人保险库与 2FA 动态验证码工具，基于浏览器原生 Web Crypto API 端到端加密，并通过个人 GitHub 私有仓库同步。

## 核心特性

- **端到端加密（Scheme X）**：
  - 使用 `PBKDF2-HMAC-SHA256`（600,000 次迭代）+ `AES-256-GCM` 本地加解密。
  - GitHub 私有库仅保存全量加密后的 `vault.enc.json`；本机浏览器的 GitHub PAT 同样经主密码 AES-256-GCM 加密后存储。
- **动态码免密秒开 & 谷歌验证器双向互通**：
  - 默认首页「动态码」从本机已同步缓存离线实时计算 6/8 位 TOTP 验证码，无需密码即可查看与复制。
  - 支持手机摄像头扫码、上传/粘贴（`Ctrl+V`）二维码截图、手动粘贴密钥，兼容 `otpauth://` 与 Google Authenticator 批量导出格式 `otpauth-migration://`。
  - 支持反向生成 Google Authenticator 兼容的 `otpauth-migration://` 分批导出二维码。
- **统一侧边栏 4 大模块**：
  - **动态码**（免密默认首页）
  - **书签**（解锁查看，支持分组、搜索与浏览器 HTML 书签导入）
  - **笔记**（解锁查看，融合账号密码快捷模板、强密码生成器、自定义隐藏敏感字段与自由文案）
  - **设置**（解锁管理，含加密设备同步码、Git 冲突自动合并、历史版本恢复、加密备份与修改主密码）
- **纯静态零外部依赖**：二维码编解码库已本地化于 `vendor/`，配合 Service Worker 支持离线打开。

## 快速使用

1. 创建一个用于存放密文的 **GitHub 私有仓库**（例如 `arkive-vault`）。
2. 在 GitHub `Settings → Developer settings → Personal access tokens → Fine-grained tokens` 创建一个仅授权该私有库 `Contents: Read and write` 的 Token。
3. 打开部署好的 Arkive 页面 → 进入「设置」填入用户名、私有库名、Token 与主密码即可完成初始化。
4. 新手机或新电脑可通过「设置 → 生成加密设备同步码 / 二维码」一键接入。
