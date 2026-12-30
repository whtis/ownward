# Ownward 远程访问

Ownward 默认只监听 `127.0.0.1:4517`。想让 Android / iPhone 从外网访问，需要同时满足：

1. Ownward 显式开启 `dashboard.listen=all`（绑定 `0.0.0.0`）；
2. 外层使用可信的加密入口（Tailscale Serve/Funnel、Nginx 或 Cloudflare Tunnel）；
3. 保留 Ownward 自己的 token 鉴权，不把 4517 直接暴露到公网。

## 开启远程监听

推荐从工作台「设置 → 高级 → Dashboard」修改，审阅 diff 后应用。终端方式：

```json
{
  "dashboard": { "listen": "all" }
}
```

然后运行：

```bash
bash install.sh
```

首次从手机访问时，页面会要求输入 `data/secrets/api-token.txt` 中的 token；成功后换成 HttpOnly cookie。不要把带 token 的查询地址写入日志、截图或分享给别人。怀疑泄漏时，删除该文件并重新运行 `bash install.sh`，让所有客户端重新登录。

iOS / Android 客户端的 API 请求走 `Authorization: Bearer`。在「设置 → 实验室」启用[草稿模型对比](multi-client-audit-2026-12-30.md)后，新版原生 App 只从已连接的 HTTPS 根地址取回受限的静态片段，要求非空令牌。WebView 只收到校验后的内容，禁用脚本，不注入凭据或 Cookie。使用局域网 HTTP 或旧客户端时仍用原模型列表。新客户端在配对、取目录和取页时要求使用服务的最终地址，不跟随重定向。更换需认证的主机或端口时重新输入目标主机的凭据，旧客户端请新建档案。不要把当前令牌交给未确认的地址。桌面端配对使用 `/api/auth/session`，要求服务器明确确认身份，需要鉴权时还应签发两枚 HttpOnly 会话 Cookie。反向代理需保留全部 Set-Cookie 响应头。

## 从私密分享打开另一份私密分享

用已登录工作台的浏览器打开原链接，点击页面里的本站私密分享链接即可在新标签查看。旧分享也适用，无需改权限或重新发布。如果浏览器还停在升级前打开的页面，先刷新一次来源页。

浏览器未登录时，点「登录工作台」，核对地址栏是自己的工作台域名和 `/auth/share` 后再登录。验证通过后会返回原分享和页内位置。不要在分享正文里填写工作台令牌。

正文仍在独立沙箱内运行。外层只接管本站分享链接，目标页重新验证权限。反代应保留 Cookie、`Sec-Fetch-*` 和页面各自的 CSP、嵌入与缓存策略。排查时可运行 `bun scripts/private-share-smoke.ts`，用本机 Chrome、临时配置和测试分享验证连续跳转。

## 用资料库在手机和电脑之间传文件

电脑打开「资料库 → 文件」，可多选或拖放。手机从「更多 → 资料库 → 文件」进入，可用系统文件、相册或设备支持的拍摄入口。另一端连接同一台 Ownward，进入文件页或刷新即可下载原件。文件独立保存，不会创建笔记或生成分享链接。常见图片、音频和视频可以预览，具体取决于设备解码能力。PDF、Office 文档、压缩包等可以直接下载。

- 单个原件最大 1 GiB。每次最多传 4 MiB，100 MiB 文件分 25 块。代理须接受至少 4 MiB 的请求体，保留请求长度、文件名与总大小请求头，下载时透传 Range。无需调高 daemon 的全局 32 MiB 请求限制。
- 传输时保持资料库打开。失败后点「重试」从已确认位置继续。关闭页面或退出应用后可能需要重选文件。原生应用会在本机暂存副本，请预留足够空间。
- Ownward 每个实例只有一个主人。远程访问使用工作台登录 Cookie 或客户端 Bearer，本机浏览器使用由 daemon 签发的工作台会话。仅持有分享链接或访问码无法访问文件。不要与他人共用工作台令牌。
- 完整原件和归属记录在数据根的 `library-files/` 中，备份或迁移时保留整个目录及 `owner` 文件。已完成的文件持续保存，注意主机剩余空间。超过 24 小时没有新数据的未完成上传会在下次列举时清理。

### 从会话存入交付文件

在网页版或 Mac 工作台中，点开助手回复里标有「交付文件」的文件，点「存入资料库」，核对文件名和大小后点「确认存入」。如果工作台无权读取该目录，在文件所在设备上点「选择文件存入资料库」，用系统文件选择器选中同名原件，再确认。工作台只会收到你选中的文件，无法核对它是否来自提示的目录。

存入后可点「查看资料库」。同名且内容完全一致的文件会复用已有记录，内容不同的会分别保留。打开历史会话不会自动存入文件，原件、普通引用和用户上传的附件都不会因打开会话而改变。

## Nginx 反向代理

先为域名配置有效 TLS 证书，再把请求代理到本机 daemon：

```nginx
server {
    listen 443 ssl;
    server_name ownward.example.com;

    # 避免把带 token 的首次登录地址写入日志
    access_log off;

    ssl_certificate     /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:4517;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto https;
        # 允许资料库单个 4 MiB 分块，保留少量余量
        client_max_body_size 5m;
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

`X-Forwarded-Proto: https` 会让登录 cookie 带上 `Secure`；`X-Forwarded-For` 让 Ownward 能对真实客户端 IP 做失败限速。请同时在防火墙中阻断公网直连 4517。

## Cloudflare Tunnel

Tunnel 不需要在路由器开放入站端口：

```bash
cloudflared tunnel login
cloudflared tunnel create ownward
cloudflared tunnel route dns ownward ownward.example.com
```

在 `~/.cloudflared/config.yml` 写入 Tunnel UUID 和凭据路径：

```yaml
tunnel: <TUNNEL-UUID>
credentials-file: /Users/you/.cloudflared/<TUNNEL-UUID>.json
ingress:
  - hostname: ownward.example.com
    service: http://127.0.0.1:4517
  - service: http_status:404
```

启动并验证：

```bash
cloudflared tunnel run ownward
```

确认手机可以访问后，再按 [Cloudflare 官方说明](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/create-local-tunnel/) 注册为 macOS 常驻服务。主要通过浏览器使用时，可以再叠加 Cloudflare Access；原生 Android / iOS 客户端接入前，请先确认 Access 策略与其鉴权方式兼容。

## 检查清单

- [ ] 入口是 HTTPS（或处在可信的加密 tailnet 内），而不是裸露的 HTTP
- [ ] 4517 没有对公网开放
- [ ] Ownward token 仍然启用
- [ ] 反代透传 `Host`、`X-Forwarded-For`、`X-Forwarded-Proto`
- [ ] 日志、监控和分析工具排除了带 token 的查询参数
- [ ] Agent 的文件权限和 Provider 外发范围已按当前用户的风险接受程度审阅
