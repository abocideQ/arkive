# Arkive

## 网页端用法

1. 准备一个用于存放数据的 GitHub 私有仓库。
2. 创建一个仅授权该私有仓库 `Contents: Read and write` 权限的 Fine-grained PAT。
3. 打开网页进入 **设置**，填入 GitHub 用户名、私有仓库名、Token 与主密码完成初始化。
4. 新设备接入时，在已登录设备的 **设置** 中生成设置同步码/二维码，扫码或粘贴并输入主密码即可同步。

## 电脑端书签栏自动同步扩展

1. 下载本仓库，打开 Chrome / Edge 扩展管理页面（`chrome://extensions` 或 `edge://extensions`）。
2. 开启右上角 **开发者模式** → 点击 **加载已解压的扩展程序** → 选择本仓库的 `extension` 文件夹。
3. 点开扩展图标填入用户名、私有仓库名与 Fine-grained PAT 并保存，即可在打开浏览器时自动同步书签栏。
