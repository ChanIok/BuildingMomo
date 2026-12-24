# Cloudflare Pages 部署

首次部署先按下方说明配置域名和密钥。之后从仓库根目录发布到 `MOMO_PAGES_PROJECT` 生产环境（生产分支为 `main`）：

```powershell
$env:VITE_ENABLE_SECURE_MODE = 'true'
pnpm run build
if ($LASTEXITCODE -eq 0) { pnpm run upload:cloudflare }
```

需要已登录的 Wrangler。上传命令先生成本目录中被 Git 忽略的 `wrangler.jsonc`，再从这里部署 Functions 和根目录的 `dist`。不要手动修改生成文件。公开版保留原有构建流程。

## 配置

在仓库根目录的 `.env.local` 填写以下三项，已有环境变量优先：

```dotenv
MOMO_PAGES_PROJECT=example-project
MOMO_PUBLIC_ORIGIN=https://editor.example.com
MOMO_ORIGIN_URL=https://origin.example.com
```

- Pages 自定义域名绑定 `MOMO_PUBLIC_ORIGIN` 中的域名，Go 服务端的 `MOMO_PUBLIC_ORIGIN` 与它一致。默认 pages.dev 域名不提供业务 API。
- 在服务器上将 [回源模板](../deploy/buildingmomo-origin.caddy) 中的 `origin.example.com` 换成 `MOMO_ORIGIN_URL` 的主机名，直接解析至 Caddy，不参与地域分流。
- 仅在 Pages 生产环境设置加密变量 `MOMO_ORIGIN_TOKEN`。在 Caddy 主配置中导入 `/etc/caddy/buildingmomo-origin.caddy`；由 root 管理的 `/etc/caddy/buildingmomo-origin.matcher` 仅包含一行 `header X-Momo-Origin-Token <同一随机值>`，属组 caddy，权限 0640。不要把实际值写入仓库。
- Go 会话密钥留在服务器。资源请求由边缘调用 Go 的 `/internal/auth` 验证，每个实例仅复用成功结果，最长五分钟，不超过会话到期时间。
- Pages Functions 达到配额时应拒绝访问（Fail closed），避免绕过资源鉴权。发布前检查配额和自定义域证书状态。

## 验收和回退

用国内、海外两条线路打开同一正式域名。确认无缓存、未登录时模型请求返回 403，登录后模型可加载，WebSocket 返回 101，双方可加入同一测试方案并看到对方编辑，断线后可重新加入。

异常时先在华为云将海外线路指回国内 Caddy，保留当前 Go 数据库。若需要撤下回源入口，待 DNS 缓存过期后只移除主配置中的独立回源 import，校验配置再 reload。不要把旧 Durable Objects 版本当作同一套云方案的回滚目标。
