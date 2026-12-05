# Sonic v2.2.0-rc.1 发布检查单

- UTC：2026-10-30T01:31:03Z
- 分支：`rc/sonic-20261031`
- 代码 SHA：`d29a32ff61caef96507176325f9b5e296360e3f4`
- 判定规则：任一硬门禁非 PASS，即 **NO-GO**；不得用“预计/应该”替代证据。

## 源码包重建与溯源门禁（2026-11-02）

以下是当前发布要求；本文其他历史 PASS 只适用于其注明的 SHA/日期，不能沿用到新包。

### 输入与信任边界

- `scripts/release-inputs.mjs` 的 `RELEASE_DIRECTORIES` / `REQUIRED_RELEASE_FILES` 是完整的显式输入策略，打包与摘要使用同一份列表。包含前后端源码、旧版 `js/` 安全测试输入、`player/build/public/scripts`、根/Player 单测与 E2E、`.github` CI、两份锁文件及包管理配置、根/Player tsconfig、Vite/Vitest/Playwright/ESLint/PostCSS/格式配置、主题 lint baseline、Dockerfile/Dockerfile.ncm/Compose/.dockerignore、发布/部署/备份恢复脚本、许可证、环境示例、运维/回滚手册。缺少必需文件或目录直接失败，不再静默跳过。
- `player/src/auto-import/imports.d.ts` 和 `components.d.ts` 必须入包/入摘要，保证先 typecheck 后 build；未被现行 lint 使用的生成文件 `eslintrc-auto-import.json` 不参与。构建若改写了已冻结声明，必须重新冻结/重建，不能忽略摘要变化。
- 仅打包列表中已核验的普通文件；不读取/复制私有 `.env*`、凭证/私钥、认证状态、历史、报告、SQLite、缓存、依赖目录或产物。只允许根及 Player 的 `.env.example`，拒绝软/硬链接。不要把秘密写入任何允许发布的源码文件；名称过滤不是秘密内容扫描器。
- `release.json` 保持原 `schemaVersion: 1` 的六个身份字段不变。`release-files.json` 保存排序路径、字节数、逐文件 SHA-256、聚合摘要及六字段身份校验值。必须同时验证，不能只看传入的 `SONIC_SOURCE_DIGEST`。摘要覆盖精确文件字节，解压后不要做换行转换。
- archive `.sha256` 需与独立受控渠道保存的值一致；包内清单/索引提供一致性检查，**不是签名/可信发布者证明**。不要仅信任与可疑压缩包一并替换的校验文件。

### 从空目录重建（Node 22.13+，pnpm 10.34.5）

发布负责人先完成全部源文件编辑并冻结，再 `npm run build`、`npm run build:engine`、`node scripts/package-release.mjs`。源文件变化后必须重建；打包脚本拒绝覆盖同名 archive。以下步骤针对该包的空目录解压副本，不读取本机秘密、不发布服务：

```bash
set -euo pipefail
# 先用独立保存的 SHA-256 核验 archive，再解压到空目录并进入该目录。
node scripts/release-inputs.mjs --verify release.json --index release-files.json
corepack enable
corepack prepare pnpm@10.34.5 --activate
npm ci
pnpm --dir player install --frozen-lockfile
npm run typecheck
npm run lint
npm test
pnpm --dir player test
npm run build
npm run build:engine
# archive 重建复用已核验的 release 身份，不需要 .git；禁止只校验 subset。
node scripts/release-inputs.mjs --verify release.json --index release-files.json
```

依赖目录/标准 build 输出可在二次核验时存在，不属于源码摘要。索引模式拒绝额外未索引文件（包括 `.env`、根日志和远端运行结果）；将操作报告/私有配置写到解压目录外。正常 checkout 的核验用 `node scripts/release-inputs.mjs --verify dist/release.json`；它仍校验全量源码但不要求 archive 索引。

### Docker / Compose 上下文

1. 在完整解压目录、任何 Docker build **之前**执行带 `--index` 的核验；staging 构建脚本必须先调用此 Node-only helper。后续根目录已有运行结果时，可用 `node scripts/write-release-manifest.mjs --digest` 重新算全量源摘要，但这不能替代首次严格解压核验。
2. 从同一 `release.json` 取 `baseCommit` → `SONIC_RELEASE_COMMIT`、`sourceDigest` → `SONIC_SOURCE_DIGEST`、`releaseId` → `SONIC_RELEASE_ID`、`buildTime` → `SONIC_BUILD_TIME`、`dirty` → `SONIC_RELEASE_DIRTY`，全部传给 Docker build；参见 [回滚手册 §2](../RUNBOOK-ROLLBACK.md#2-部署前强制检查清单)。不得把新构建时间/旧 SHA 拼接成另一份身份。
3. Docker 前端 stage 只有 `player` 和 manifest helpers。`--partial-docker-stage` 明确只复制传入身份并输出警告，不冒充全源码摘要对比；普通 writer（包括 `--digest`）始终重算并核对任何传入摘要。
4. 两份 Dockerfile 使用已在 2026-11-02 staging 构建验证的同一 `node:22-alpine@sha256:fe4f6d74e20370acb04ad889077d14d0f64a9c8ea6a42bc60cddf1e844699914`。前端 frozen pnpm lock、引擎 `npm ci`。NCM 侧车从独立的 `ncm-sidecar/package-lock.json` 安装 `4.41.1` 与传递依赖。启用 `ncm` profile 时核对 Engine 报告的侧车健康状态并保留侧车镜像 digest。
5. `docker-compose.yml` 的两个 build context 都是包根目录，两份 Dockerfile 必须存在。仅做结构验证可用 `docker compose --env-file /dev/null config --no-interpolate --no-env-resolution --quiet`，不读取 `.env`。真实 build/run 需运维在源码包之外保管并按部署方式提供配置/密钥；不要把配置回打入包。
6. 构建后核对 OCI labels、前端 `release.json`、Engine health 的五个身份值。安装/编译通过不等于 UI、音频、真实上游或当前服务回滚通过；相应浏览器和运行环境证据单列。

回滚必须是**匹配的镜像 + 数据库快照**，使用 `--offline` 的恢复工具且保留新数据；隔离恢复测试与当前运行中服务的双向回滚演练分开记录，后者无证据时为 **NOT REHEARSED**。

## A. 代码与质量硬门禁

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| A1 | 已知 P0 代码层闭环（A/B/C/D） | PASS | `RC-SUMMARY.md` §3；auth/oauth/ssrf/engine 测试 |
| A2 | TypeScript 根 + Player 0 错误 | PASS | `npm run typecheck` exit 0 |
| A3 | ESLint + 主题 Lint 无新增错误 | PASS | `npm run lint` exit 0 |
| A4 | 根 jiti 套件 | PASS | gateway 60 / auth 43 / cover 15 / engine 49 |
| A5 | Vitest 安全/OAuth/SSRF/推荐 | PASS | 9 文件 129 例 |
| A6 | Player 单测 | PASS | 8 文件 38 例 |
| A7 | 浏览器 E2E（Mock 网关） | PASS | 24/24；桌面 20 + 移动 4 |
| A8 | 前端构建 | PASS | `npm run build` exit 0 |
| A9 | 引擎构建 | PASS | `npm run build:engine` exit 0 |
| A10 | 引擎鉴权 fail-closed | PASS | 200/401/401/200/401 冒烟 |
| A11 | 远端 CI（quality/Docker/Browser E2E） | PASS | run `40986077957`（`d29a32f`）三作业 success |

## B. 安全硬门禁

| # | 检查项 | 结果 | 证据/缺口 |
|---|---|---|---|
| B1 | 伪造/过期/撤销/越权 Key 拒绝 | PASS | auth 43 例、security 20 例 |
| B2 | 旧无签名 Key 拒绝 | PASS | 无兼容后门；需重新登录 |
| B3 | OAuth state 随机、一次性、PKCE S256 | PASS（Mock） | 18 例；真实账号 NOT RUN |
| B4 | 会话不在 URL/日志中泄露 | PASS（代码） | HttpOnly Cookie；no-store；日志不含 query |
| B5 | SSRF 内网/Metadata/重定向/DNS 防护 | PASS（测试） | 11 例；真实 CDN NOT RUN |
| B6 | 开放代理仅供应商音乐域 | PASS | `45b9a5e`；邮件域/后缀伪装拒绝 |
| B7 | Engine 不依赖 Host 认证 | PASS | 本地伪造 Host 仍 401 |
| B8 | 限流/配额跨 Pages 实例一致 | 待线上核验 | 本机可验证 `SONIC_RATE_LIMIT_BUCKETS` 的共享计数，发布前需核对环境绑定和线上调用 |
| B9 | 凭证/密钥未入库 | PASS（本轮范围） | 未提交真实密钥；测试用临时值已清理 |
| B10 | 路径大小写不能绕过访问/引擎门禁 | PASS（本轮新增） | `canonicalPolicyPath` 覆盖 `requireAccess`/`requiresEngineAuth`；回归用例含 `/API/...` 变体 |
| B11 | 匿名请求不可投毒全局熔断 | PASS（本轮新增） | 4xx 不再计失败；502 不再立即跳闸；身份配置错误不计熔断 |

## C. 真实环境硬门禁

| # | 检查项 | 结果 | 所需输入 |
|---|---|---|---|
| C1 | 真实 OAuth 登录/回调/刷新/退出/撤销 | NOT RUN | 测试账号 + Staging |
| C2 | 真实 CDN Range/206、Seek、暂停恢复 | PARTIAL | 历史第一方 CC0 合成源已验证 200/206/416；当前候选须逐个验收启用的获准音频源 |
| C3 | 真实 403/429/断网降级 | PASS（合成故障注入） | `syn-fault-403/429/500/timeout` 实测 403/429/502/504 |
| C4 | 逐源音源/歌词/封面授权 | 部署核验待完成 | 2026-11-05 已记录负责人批准的范围；核对归档文件、实际生产白名单和获准样本，见 [内容来源矩阵](../CONTENT-LICENSING-MATRIX.md) |
| C5 | Staging 部署与版本 SHA 一致 | PASS（agy 环境） | `sonic-staging.pages.dev`；`X-Sonic-Release`/`releaseCommit` 等于部署 SHA |
| C6 | 应用版本回滚演练（RTO/RPO） | PASS（agy 环境） | 回滚 RTO 2,406 ms、前向恢复 1,756 ms、RPO 0 |
| C7 | 监控/告警（5xx/P95/健康/存储） | PASS（agy 环境） | metrics 端点 + 脱敏 + Webhook 实测送达 |
| C8 | iOS Safari / Android Chrome 真机 | NOT RUN | 实机 |
| C9 | 桌面跨浏览器人工验收 | NOT RUN | 浏览器矩阵 |
| C10 | 无障碍人工验收 | PARTIAL | 自动化 a11y 已跑；人工未做 |

## D. 部署前检查（仅在 C 项满足后执行）

- [ ] 固定发布 SHA，并在部署产物/健康端点暴露 `SONIC_RELEASE_COMMIT`。
- [ ] 生产部署必须显式设置 `SONIC_ENV=production`；预览部署显式设置 `SONIC_ENV=preview` 或 `SONIC_ENV=staging`。
- [ ] 生产部署必须显式设置 `SONIC_ACCESS_MODE=open` 或 `SONIC_ACCESS_MODE=invite`；缺失或非法值会被 Edge 以 503 拒绝。
- [ ] 生产部署必须设置 `SONIC_CONTENT_POLICY=strict-allowlist`，且 `SONIC_ALLOWED_SOURCES` 非空并仅包含 APPROVED/CONDITIONAL 源；缺失、`default`、空名单、PROHIBITED 或未登记源都会使 Edge/Engine 返回 503 `CONTENT_POLICY_MISCONFIGURED`。
- [ ] 已记录 2026-11-05 负责人直接授权 `netease/qq/kugou/kuwo/amll/lrclib`；正式授权文件由项目方归档，见 `CHECKLIST.log`。`gdstudio/lyriva/unblock` 仍为 PROHIBITED，禁止开启。
- [ ] 生产 readiness 还必须至少解析出一个运行时启用的音频源（`effectiveSources` 中至少一个具备 `audio` 能力）；仅有 `synthetic`（生产强制关闭）、Apple 或 catalog/lyrics-only 源会返回 503 `no_runtime_enabled_sources`。
- [ ] Pages 候选预览、稳定 Staging 及采用邀请制的生产，设置 `SONIC_ACCESS_MODE=invite` 和 `SONIC_REQUIRE_DURABLE_INVITES=1`，将 `SONIC_ACCESS_BUCKETS` 绑定到独立的 SQLite Durable Object `SonicAccessStore`。使用独立随机邀请码（至少 16 字符），仅通过 `SONIC_INVITE_CODES` 服务端秘密注入。仅配置 Engine 的 `SONIC_ACCESS_DB_PATH` 不会为 Pages 提供会话存储。
- [ ] 确认重复兑换不签发 Cookie，退出后旧 Cookie 在业务 API 返回 `401`，存储故障时兑换和已有会话检查返回 `503`，并验证受保护响应无共享缓存。旧签名 Cookie 只供短 TTL 内测，不接受为发布证据。Engine 的 `revoke:invite` 仅作用于 Engine 自己的 SQLite 文件。
- [ ] Pages 环境不得设置 `SONIC_RUNTIME=linux-engine`；该变量只属于 VPS Engine。
- [ ] 多 isolate Pages 生产必须绑定 `SONIC_RATE_LIMIT_BUCKETS` 到 `SonicRateBucket`。绑定缺失或调用失败时 API 和带凭证的健康探针返回 503。正式候选的稳定 Staging 使用同类绑定和严格策略，计数空间与生产隔离。
- [ ] 交付后真实环境验收按根目录 `CHECKLIST.log` 执行；完整管理员后台、配额/封禁/审计等滥用治理由 Epomail 统一开发并签字。
- [ ] 设置 `SONIC_DEPLOY_VERIFY_URL`（生产 Pages）和 `SONIC_DEPLOY_VERIFY_ENGINE_URL`（生产 Engine），均为不同的 HTTPS origin。核对 Tunnel connector 在线和 Engine 私有健康检查，并准备读取目标 Pages 项目配置的 Cloudflare 凭据。
- [ ] 生产/内测环境配置 `SONIC_SECRET`、`SONIC_ENGINE_SECRET`（≥32 字符，随机）。
- [ ] 确认 `SONIC_ENABLE_UNBLOCK=0`、`SONIC_ENABLE_GDSTUDIO=0`、`SONIC_ENABLE_LYRIVA=0`。
- [ ] 仅启用已授权音源；未授权源不可达。
- [ ] 内测访问控制生效（Access/Basic Auth/IP 白名单），`robots`/响应头禁止索引。
- [ ] 若启用 Shijianus-Blog 随身听桥接，构建时必须设置 `VITE_SONIC_BRIDGE_ORIGINS=https://<blog-origin>`；未设置时跨站桥接按安全默认拒绝（只允许同源）。
- [ ] 公测前确认持久事件写入配额按可信客户端 IP 和已验证身份独立生效（每 IP 4,000/min、每身份 600/min，超出 429）。公开模式的事件应被忽略且不占用持久事件配额。
- [ ] OAuth 未验收时隐藏登录入口，关闭需身份的写操作。
- [ ] 备份当前 SQLite，记录备份路径与校验结果。
- [ ] 记录上一可回滚版本 SHA 与构建产物位置。
- [ ] 确认 Tunnel/DNS 变更窗口与回滚负责人。

### Pages 生产提升

限流 Worker 源码及 SQLite 迁移在 `edge-rate-limiter/`。由运维使用既有 Cloudflare 权限在批准的发布流程中预置 Worker，保持 `workers_dev` 和 `preview_urls` 关闭，为预览、稳定 Staging 和生产使用不同的 Worker 名称及 Durable Object 命名空间。Pages 以 `SONIC_RATE_LIMIT_BUCKETS` 绑定外部 Worker 的 `SonicRateBucket`。稳定 Staging 和生产均配置 `SONIC_REQUIRE_DISTRIBUTED_RATE_LIMIT=1`、`SONIC_RATE_LIMIT_FAIL_CLOSED=1`。同一环境的所有 Pages 实例应共用同一命名空间。Work 中可用 `node scripts/verify-local-edge.mjs` 核验编译后的 Pages、共享计数与故障门槛。

邀请存储沿用同一 Worker 项目并通过 `v2` 迁移新增 `SonicAccessStore`，与 `v1` 限流空间分开。预览、稳定 Staging、生产各自绑定本环境的邀请命名空间；勿把命名空间作为回滚对象，也不要启用忽略 `private, no-store` 的缓存规则。保留核销和会话撤销状态；无法保证连续性时维持门禁，换用全新命名空间、作废全部旧码和旧会话并重验。回滚前验证不会让已用码或已撤销会话重新生效。

1. 由发布负责人在获准的隔离预览验收同一候选制品，运行 `verify-staging-live.mjs --url <isolated-preview-url>`，将输出存到仓库外，用 `SONIC_STAGING_ACCEPTANCE_FILE` 指定该记录。提升脚本 `prepare-pages-preview.mjs --promote-staging --deploy` 要求预览已有单次核销、服务端撤销和隔离存储证据，使用同一份 `dist/`。上传前还会用既有项目读取权限核对稳定 Staging 的邀请配置和命名空间隔离。
2. 在稳定 Staging 启用 `SONIC_ACCESS_MODE=invite`，用专用测试邀请码运行 `node scripts/verify-staging-live.mjs --stable`。将输出存到 `SONIC_PRODUCTION_ACCEPTANCE_FILE` 指定的仓库外路径，保留所有脚本输出字段。真实音源验收须在同一产物上配置 `SONIC_STAGING_APPROVED_SOURCES`，并核对 Pages 与 Engine 的实际白名单。在 `productionChecks` 下为以下每项填写 `{ "ok": true, "file": "<验收记录文件名>.json", "sha256": "<该文件摘要>" }`。文件和验收索引放在同一受控目录。每份 JSON 应包含 `ok: true`、`checkId`、`environment: "staging"`、`reviewer`、`checkedAt`（ISO 时间）、`result`（结果与可复核证据位置），以及与索引相同的 `baseCommit`、`releaseId`、`sourceDigest`、`buildTime`、`pagesArtifactDigest`、`deploymentId`、`stagingEngineImageId`。摘要用于检测错版和更改，签字和原始证据仍由负责人审核。

   | 字段 | 验收 |
   | --- | --- |
   | `oauthLoginAndRevocation` | 真实 OAuth 登录、退出与撤销 |
   | `authorizedMediaPlaybackAndSeek` | 获准音源起播、拖动和 `Range 206/416` |
   | `lyricsSync` | 歌词随播放及拖动同步 |
   | `imageAndSqliteRollback` | 使用保留清除保护的配套镜像和可验证快照回滚，确认已清除事件、旧批次、已用码及已撤销的访问会话保持不可用 |
   | `capacityAndAlertDelivery` | 以首发流量预算压测并核对真实告警送达 |
   | `realDevicesAndAccessibility` | 真机、桌面跨浏览器及人工无障碍检查 |
   | `releaseOwnerApproval` | 负责人批准本次发布范围及逐源授权归档 |

   对生产 `SONIC_ALLOWED_SOURCES` 的每个真实来源，在 `productionChecks.sourceAcceptance` 下按来源 ID 放入同样结构的引用，验收 JSON 的 `checkId` 为 `source:<id>`。记录该源实际启用能力、曲目样本、供应商、授权归档位置和测试结果。生产预检要求每个生产来源在稳定 Staging 的 Pages 和 Engine 均列入白名单且实际启用。

3. 准备候选 Engine 并核对其编译身份和私有健康检查。设置 `CF_PAGES_PROJECT`、`CF_PAGES_BRANCH`、`CLOUDFLARE_ACCOUNT_ID`、`CLOUDFLARE_API_TOKEN` 和上述两个验证 origin。`SONIC_DEPLOY_VERIFY_URL` 使用项目默认 Pages 域名或在该项目已激活的自定义域名。保留已验收的 `dist/`，运行 `npm run deploy -- --preflight` 核对验收记录、域名归属、生产分支、Engine 绑定、访问模式、内容白名单、限流策略和 Engine 健康。该命令仅执行检查，失败输出 `BLOCK` 并以非零状态结束。看到 `GO` 后，可用 `npm run deploy` 提升同一构建，上传前会再次执行这些检查。上传后会重新验证 Engine，并确认实际 Pages 能访问同一 Engine，同时检查访问模式、白名单、分布式限流和匿名鉴权。单独运行 `npm run verify:deployed` 核验生产时同样使用 Cloudflare 项目信息校验目标地址。上传后校验失败时按回滚手册恢复兼容版本。

   同时设置 `SONIC_PRODUCTION_RATE_LIMIT_NAMESPACE_ID` 和独立的 `SONIC_STAGING_ENGINE_SECRET`。生产采用邀请制时另设 `SONIC_PRODUCTION_ACCESS_NAMESPACE_ID`。预检核对生产目标绑定并重新验证稳定 Staging 的产物、限流、邀请存储及两侧有效来源。生产 Pages/Engine 的允许来源和有效来源应同时匹配批准的生产集合。

### 本次候选的媒体放量检查

使用已有项目 `sonic-staging`，稳定分支为 `staging`。在 Cloudflare Pages 的 **Preview** 和 **Production**（稳定 Staging）两套设置中配置 `SONIC_ENV=staging`、`SONIC_ACCESS_MODE=invite`、`SONIC_REQUIRE_DURABLE_INVITES=1` 和受控的 `SONIC_INVITE_CODES`。每套环境分别绑定 `SONIC_ACCESS_BUCKETS` 到自己的 `SonicAccessStore` 命名空间、`SONIC_RATE_LIMIT_BUCKETS` 到自己的 `SonicRateBucket` 命名空间。切换配置时保持旧会话和已核销码的撤销语义，并按《REMOTE-INVITE-BETA-HANDOFF》部署和验证同一制品。

可以先用 `node scripts/verify-staging-live.mjs --invite-entry-only` 匿名检查入口是否已切换。完整验收仍需执行隔离预览与稳定 Staging 的认证检查。

1. 每个首发来源选择已批准的录音。通过受控环境提供 `SONIC_SMOKE_QUERY`（能检索该曲的关键词）、`SONIC_SMOKE_SOURCE`（白名单来源）和 `SONIC_SMOKE_TRACK_ID`（来源曲目 ID）。邀请模式另从同一域名已兑换的专用测试会话提供 `SONIC_SMOKE_ACCESS_SESSION`，仅传 Cookie 的值。预览、稳定 Staging 与生产使用各自独立的会话。
2. 在安装项目依赖与 Playwright Chromium 的 checkout 或解压目录，运行 `npm run verify:media -- https://sonic-staging.pages.dev`。在真实样本上核对搜索身份、精确字节区间、浏览器解码、起播以及 Seek 后持续推进。记录产物身份、来源与结果；按前述清单另验歌词、OAuth、真机、告警及回滚。
3. `npm run deploy -- --preflight` 在上传之前检查样本配置。正式部署脚本在验证远端版本后复测该样本；媒体检查失败会以非零状态退出，值班人员按回滚手册处理。设置既有的 `SONIC_ALERT_WEBHOOK_URL` 可将失败告警发送至值班接收端。可由既有监控低频运行 `npm run verify:media` 并将非零退出接到告警。运行机可用 `E2E_CHROMIUM_EXECUTABLE` 指向已安装的 Chromium。
4. CI 的 `sonic-dist` 制品包含可核验重建的源码包、SHA-256 和 SBOM。使用受信任代理的构建机可在 `docker build` 加上 `--secret id=proxy_ca,src=/path/to/trusted-ca.pem`，证书只在依赖安装步骤挂载。

## E. 部署后冒烟（真实 HTTP）

- [ ] `GET /` 200，静态资源 200。
- [ ] 引擎健康：无 Key 401，带 Key 200；伪造 Host 仍 401。
- [ ] **路径大小写：`/api/sonic/engine/health`、`/API/sonic/engine/health`、`/Api/Sonic/Engine/Health` 无 Key 均须 401；invite 模式下 `/api/...` 与 `/API/...` 推荐接口均须 401（Pages 路由大小写不敏感）。**
- [ ] 搜索：真实关键词返回结果，403/429/断网有明确错误态。
- [ ] 播放：真实授权曲目可播放，Range/206 与 Seek 正常。
- [ ] 歌词：逐字/普通/无歌词降级均正常。
- [ ] 收藏/队列：刷新后恢复；清空行为符合预期。
- [ ] OAuth（若开启）：登录/回调/退出/撤销全链路。
- [ ] 版本：线上健康端点 SHA 与发布 SHA 一致。
- [ ] 回滚：按预案回滚到上一 SHA 并复测健康/首页/搜索。

## F. 当前 P0 / P1 计数（2026-10-30 集成后）

- 集成 SHA：`e0adb20755f0fe38494c517addb0ce9d273fb6a6`
- Windows 复跑：`tsc` 0 错误、`npm test` 142 例通过、`npm run lint` 0、`npm run build` 成功、Playwright 24/24。
- P0 代码层未闭环：0
- P0 环境/合规未闭环：2 BLOCKED + 1 PARTIAL
  - P0-05 真实 OAuth：BLOCKED（缺凭据与测试账号）
  - P0-06 真实流：PARTIAL（第一方合成源已 PASS；商业 CDN BLOCKED）
  - P0-07 内容授权：BLOCKED（缺法务书面确认）
- P1 未完成：1（P1-05 真机与人工无障碍；自动化 a11y 已过）
- 受控内测（仅第一方合成音源）：**CONDITIONAL GO** 候选
- 对公众发布：**NO-GO**

> 「agy 环境」表示证据来自 Linux 侧一次性实测，Windows 环境未复跑；详见
> `reports/handoff/ZCODE-INTEGRATION-20261030.md` §3。

---

# 2026-10-31 公测冲刺复跑（`1cc1ac8`）

| # | 检查项 | 结果 | 证据 |
|---|---|---|---|
| A12 | 公测异常态 E2E（404/503/挂起超时） | PASS | `resilience.spec.ts` 13 例 |
| A13 | 主要路由/切换/404/无登录入口 | PASS | `routes.spec.ts` 15 例 |
| A14 | 起播挂起不再无限加载 | PASS | 15s 看门狗 + E2E；修复前 25s 无提示 |
| A15 | 播放历史持久化 | PASS | 播放 → 最近播放 → 刷新后仍在 |
| A7 | 浏览器 E2E 全量 | PASS | **43/43**（桌面 39 + 移动 4） |
| A2–A9 | typecheck/lint/root tests/player tests/build/engine | PASS | 同 SHA 复跑 |

`npm test`：jiti 167 + Vitest 142；player 38。完整记录见
`reports/handoff/evidence/public-beta-windows-20261031.log`。
C 项外部门禁（OAuth、商业 CDN、逐源授权、真机）状态未变。
