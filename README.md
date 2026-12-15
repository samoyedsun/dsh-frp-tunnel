# 用 frp 让任意浏览器远程访问本机 DSH Harness

把只监听 `127.0.0.1` 的 **DeepSeek Harness Web GUI**，安全地暴露成一个可以用手机/平板/任何电脑浏览器访问的 HTTPS 地址。

适用场景：人不在电脑前，想用手机继续和 harness 里的 agent 对话。

> 文中 `99.99.99.99` 是公网 IP 的占位符，`example.com` 同理；请替换成你自己的值。

---

## 1. 原理

```
浏览器（手机 / 任意设备）
   │  HTTPS
   ▼
公网 frps  <公网IP>:17011            ← 只做 TCP 转发，看到的是 TLS 密文
   │
   ▼  frp tcp 隧道（frpc 主动出站）
本机 frpc（Windows 服务，自动启动）
   │
   ▼
本机反向代理  127.0.0.1:18443
   │  ① 终止 TLS（自签证书）
   │  ② 校验 HTTP Basic Auth
   │  ③ 把 Host / Origin 改写为 127.0.0.1:14251
   │  ④ 注入 DSH 会话 cookie（浏览器接触不到）
   ▼
DSH Web GUI  127.0.0.1:14251
```

三层防线：

1. **TLS**：公网链路加密，frps 无法读取内容。
2. **Basic Auth**：没有账号密码进不来。
3. **DSH 会话 cookie**：由代理在服务端注入，浏览器不持有；DSH 本身仍只监听回环地址。

### 为什么需要本地代理，不能直接映射 14251

DSH 的浏览器层有 Host/Origin 信任栅栏（Host 必须是回环/监听 IP/`trustedHosts`，且 `Origin` 的 authority 必须与 Host 一致），会话 cookie 也按 `host:port` 签名。直接把 14251 暴露到公网会用公网域名作 Host，被 403 拒绝。

本地代理把请求「重新归位」到 `127.0.0.1:14251`，于是 DSH 的校验天然满足，无需修改 DSH 任何配置——这也是本方案的前提。

---

## 2. 前置条件

| 项 | 说明 |
|---|---|
| DSH Desktop | 本机运行中，Web GUI 监听 `127.0.0.1:14251` |
| frp | 本机 `frpc.exe` + `nssm.exe`（[fatedier/frp](https://github.com/fatedier/frp)），一台有公网 IP 的 `frps` |
| Node.js | 18+（代理、签发与测试脚本均为纯标准库，无第三方依赖） |
| OpenSSL | 生成自签证书（Git for Windows 自带） |
| 管理员权限 | 注册/重启 Windows 服务需要 UAC |

文中命令使用以下变量（PowerShell）：

```powershell
$TUNNEL = 'C:\path\to\frp-tunnel'          # 本项目目录
$FRP    = 'C:\path\to\frp'                 # frp 解压目录（含 frpc.exe、nssm.exe）
$NODE   = 'C:\path\to\node.exe'
```

---

## 3. 快速开始（5 步）

```powershell
# 1) 机密文件目录
New-Item -ItemType Directory -Force "$TUNNEL\secrets" | Out-Null
Copy-Item "$TUNNEL\users.example.json" "$TUNNEL\secrets\users.json"

# 2) 自签证书
& 'C:\Program Files\Git\mingw64\bin\openssl.exe' req -x509 -newkey rsa:2048 -nodes `
  -keyout "$TUNNEL\secrets\server.key" -out "$TUNNEL\secrets\server.crt" -days 730 `
  -subj "/CN=99.99.99.99" -addext "subjectAltName=IP:99.99.99.99"

# 3) 改密码（编辑 secrets\users.json）

# 4) 签发 DSH 会话 cookie
& $NODE "$TUNNEL\mint-session-cookie.js" 127.0.0.1:14251 30

# 5) 注册代理服务 + 配 frp（见下文第 4 节）
```

---

## 4. 详细步骤

### 4.1 确认 harness 监听地址

```powershell
netstat -ano | Select-String ':14251'
```

应看到 `127.0.0.1:14251 LISTENING`。

### 4.2 生成自签证书

证书的 CN / SAN 必须与浏览器访问时使用的地址一致（这里是公网 IP），否则除了「不受信任」还会报「名称不匹配」。

```powershell
& 'C:\Program Files\Git\mingw64\bin\openssl.exe' req -x509 -newkey rsa:2048 -nodes `
  -keyout "$TUNNEL\secrets\server.key" -out "$TUNNEL\secrets\server.crt" -days 730 `
  -subj "/CN=99.99.99.99" -addext "subjectAltName=IP:99.99.99.99"
```

生成过程中 OpenSSL 会往 stderr 打印大量 `+` 号进度，属正常现象。

> 想彻底避免证书警告，可用域名 + 可信证书（Let's Encrypt / Cloudflare 等）替换这两个文件，并同步修改 4.7 的访问地址。

### 4.3 配置 Basic Auth 账号

`secrets/users.json` 是 JSON 数组，每项 `"用户名:密码"`：

```json
["admin:换成你的随机强密码"]
```

生成随机密码：

```powershell
$pw = & $NODE -e "console.log(require('crypto').randomBytes(12).toString('base64url'))"
('["admin:' + $pw + '"]') | Set-Content "$TUNNEL\secrets\users.json" -Encoding utf8
```

注意必须是**数组**；写成单个字符串会导致代理启动失败。

### 4.4 签发 DSH 会话 cookie（关键）

DSH 的浏览器认证（`@deepseek-ai/dsh-client-connection`）：

- 每个进程生成一个随机**启动 token**，首次访问 `/?token=...` 时换取**签名 cookie**；
- cookie 绑定 `host:port`、有效期 30 天、`HttpOnly`；
- 签名密钥持久化在 `%USERPROFILE%\.dsh\.credentials.yaml` 的
  `client-connection/browser-session` 记录中。

启动 token 只存在于进程内存，无法通过隧道复用；但签名密钥在磁盘上，所以可以在本机**等价签发**，交给代理注入：

```powershell
& $NODE "$TUNNEL\mint-session-cookie.js" 127.0.0.1:14251 30
```

输出 `secrets/session-cookie.txt`：

```
name=dsh-auth-xxxx
value=v1.xxxx.xxxx
cookie=dsh-auth-xxxx=v1.xxxx.xxxx
```

> 该文件等价于「owner 权限的 30 天免登录凭证」，与密码同等敏感。
> DSH 端口或签名密钥变化后需要重新签发。

### 4.5 本地代理做什么

`proxy.js` 监听 `127.0.0.1:18443`：

1. 用 `server.crt` / `server.key` 提供 HTTPS；
2. 校验 `users.json` 中的 Basic Auth；
3. 将 `Host` / `Origin` 改写为 `127.0.0.1:14251`；
4. 注入 `session-cookie.txt` 里的 cookie；
5. 转发 HTTP 与 WebSocket（`/api/remote.mux` 等）。

可配置环境变量：

| 变量 | 默认 | 含义 |
|---|---|---|
| `DSH_PROXY_PORT` | `18443` | 监听端口 |
| `DSH_UPSTREAM` | `127.0.0.1:14251` | 上游 DSH GUI |
| `DSH_TLS_CERT` / `DSH_TLS_KEY` | `secrets/server.crt|key` | 证书与私钥 |
| `DSH_PROXY_USERS` | 空 | `user:pass;user2:pass2`，不设则读 `secrets/users.json` |

`secrets/` 不存在时，代理会退回在当前目录寻找这些文件（方便本地测试）。

语法自检：

```powershell
& $NODE --check "$TUNNEL\proxy.js"
```

### 4.6 注册为 Windows 服务（开机自启）

```powershell
$nssm = Join-Path $FRP 'nssm.exe'
$name = 'DshWebProxy'

& $nssm install $name $NODE "$TUNNEL\proxy.js"
& $nssm set $name AppDirectory $TUNNEL
& $nssm set $name AppStdout "$TUNNEL\proxy-service.log"
& $nssm set $name AppStderr "$TUNNEL\proxy-service.log"
& $nssm set $name AppRotateFiles 1
& $nssm set $name AppRotateOnline 1
& $nssm set $name AppRotateBytes 1048576
& $nssm set $name AppExit Default Restart
& $nssm set $name Start SERVICE_AUTO_START
& $nssm start $name
```

检查：

```powershell
Get-Service DshWebProxy      # Running / Automatic
netstat -ano | Select-String ':18443'
```

### 4.7 配置 frpc

在 `frpc.toml` 中追加：

```toml
[[proxies]]
name = "dsh-https"
type = "tcp"
localIP = "127.0.0.1"
localPort = 18443
remotePort = 17011   # 需在 frps 与云安全组放行
```

校验并重启 frpc：

```powershell
& (Join-Path $FRP 'frpc.exe') verify -c (Join-Path $FRP 'frpc.toml')
Restart-Service Frpc
Get-Content (Join-Path $FRP 'frpc.log') -Tail 10
```

看到 `proxy added: [... dsh-https]` 与 `[dsh-https] start proxy success` 即成功。

### 4.8 验证

```powershell
& $NODE "$TUNNEL\test.js" 18443 127.0.0.1
```

期望四行 `PASS`：`401`（无密码）、`200`（有密码）、`101`（WebSocket）、`404`（POST 带请求体）。

浏览器打开 `https://99.99.99.99:17011/`，接受一次自签证书警告，输入账号密码即可。

---

## 5. 日常运维

| 操作 | 命令 |
|---|---|
| 查看/重启代理 | `Get-Service DshWebProxy` / `Restart-Service DshWebProxy` |
| 代理日志 | `Get-Content "$TUNNEL\proxy-service.log" -Tail 50` |
| 重启 frp | `Restart-Service Frpc` |
| frp 日志 | `Get-Content "$FRP\frpc.log" -Tail 50` |
| 刷新 cookie | 重新运行 4.4 → 重启 `DshWebProxy` |
| 改密码 | 编辑 `secrets/users.json` → 重启 `DshWebProxy` |
| 换证书 | 替换 `secrets/server.{crt,key}` → 重启 `DshWebProxy` |
| 临时关闭 | `Stop-Service DshWebProxy` |

---

## 6. 安全须知

1. **公网入口等于 owner 权限**：拿到 Basic 密码的人可以在本机执行命令、读写文件。
2. **必须保密**：`secrets/users.json`、`secrets/session-cookie.txt`、`secrets/server.key`。
   仓库已用 `.gitignore` 排除 `secrets/`，仍建议提交前跑一遍第 8 节检查清单。
3. **自签证书只保证加密，不证明身份**，手机提示「连接不安全」是预期行为；
   要消除提示需域名 + 可信证书。
4. **frps 的 `auth.token` 要足够强**：它不能让外人读到本隧道（TLS 在主机侧终止），
   但持有者可以注册/抢占代理名。
5. **不要顺手把 RDP 暴露到公网**；如果确有需要，至少限制来源 IP。
6. **吊销**（任一即可）：
   - 停止并删除 `DshWebProxy` 服务；
   - 从 `frpc.toml` 删除 `dsh-https` 并重启 `Frpc`；
   - 删除 `%USERPROFILE%\.dsh\.credentials.yaml` 里
     `client-connection/browser-session` 记录并重启 DSH（使所有已签发 cookie 失效）。

---

## 7. 常见问题

| 现象 | 可能原因 | 处理 |
|---|---|---|
| 公网连不上 | frps 未放行端口 / frpc 未映射 | 查安全组、`frpc.log` |
| `502 Bad Gateway` | 代理在跑但 14251 不通 | 确认 DSH 运行、端口正确 |
| `401 authentication required` | 代理层认证失败 | 核对 `secrets/users.json`，重启服务 |
| `401 dsh web authentication required` | cookie 未注入/过期 | 重新签发 4.4，重启 `DshWebProxy` |
| `403` | Host/Origin 未归位 | 确认代理改写了 `Host`/`Origin` |
| 页面能开但对话不动 | WebSocket 未升级 | 检查代理的 Upgrade 分支与网络 |
| 服务起不来 | 端口占用 / `users.json` 格式错 | 看 `proxy-service.log` |
| 浏览器提示证书错误 | 自签证书或 SAN 不匹配 | 重新生成（4.2）或换可信证书 |

---

## 8. 开源前检查清单

```powershell
git status --short
# 期望看不到 secrets/、*.key、users.json、session-cookie.txt
```

- [ ] `secrets/` 未提交（`.gitignore` 已覆盖）
- [ ] README 中的 IP / 域名 / 用户名 / 密码都是占位符
- [ ] 日志（`*.log`）未提交
- [ ] `frpc.toml` 里的 `auth.token` 若含真实值，已替换成占位符
- [ ] 没有把 `%USERPROFILE%\.dsh\.credentials.yaml` 或 `sessions/` 带进仓库

---

## 9. 仓库结构

```
frp-tunnel/
├─ proxy.js                  # TLS + Basic Auth 反向代理（纯 Node 标准库）
├─ mint-session-cookie.js    # 签发 DSH 会话 cookie
├─ test.js                   # 冒烟测试：401 / 200 / WebSocket 101 / POST
├─ users.example.json        # 账号格式示例（复制到 secrets/users.json）
├─ README.md
└─ secrets/                  # 本地生成，已被 .gitignore 排除
   ├─ server.crt / server.key
   ├─ users.json
   └─ session-cookie.txt
```

`proxy.js` 的实现要点：

- `http` / `https` 模块处理 HTTP 分帧与 `Upgrade`，无需手写解析；
- `server.on('upgrade')` 用原始 socket 双向管道转发 WebSocket；
- 每个请求把 `Host` / `Origin` 重写到 `127.0.0.1:14251` 并注入 cookie；
- 上游连接失败返回 `502`，不会退出进程。
