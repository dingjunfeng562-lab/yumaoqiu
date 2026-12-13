# AI 赛事助手一期联调

本文适用于 `codex/ai-assistant-phase1` 的隔离环境。测试基线为 `99a0b0d`。请使用独立工作树、Node.js 24、独立的依赖目录和临时 MariaDB。先确认 `DATABASE_URL` 指向测试库，再生成 Prisma Client 或执行迁移。

## 功能开关

| 配置 | 测试用途 |
| --- | --- |
| `AI_BILLED_CHAT_ENABLED=true` | 开启普通聊天的积分报价、审核和结算 |
| `AI_BILLED_EVENT_ENABLED=true` | 开启赛事问答、报告和调度建议的独立计费 |
| `AI_TOURNAMENT_CREATION_ENABLED=true` | 开启对话建赛，成功结果为待审核、未发布 |
| `AI_DAILY_GENERATION_LIMIT` | 全站每天受理的生成次数，默认 600，按北京时间零点换日 |
| `AI_OPCPAY_CATALOG_ENABLED=true` | 读取 AI 专用一人付项目的套餐目录 |
| `AI_OPCPAY_API_KEY` | AI 专用项目的服务端凭据，须与赛事报名缴费凭据分开 |
| `AI_OPCPAY_PROJECT_ID` | 一人付项目编号，须与供应商返回的项目编号匹配 |
| `AI_OPCPAY_POINT_SKUS` | 逗号分隔的 AI 积分包 SKU |
| `AI_OPCPAY_POINTS_PER_YUAN` | 首次发布前的兑换比例，默认每元 30 点。发布后使用项目对应的最新版本 |
| `AI_OPCPAY_PURCHASE_ENABLED=true` | 开启购点订单和悬浮窗购买入口 |
| `AI_OPCPAY_PAID_CHAT_ENABLED=true` | 允许普通聊天使用付费点数及提交核销 |
| `AI_OPCPAY_PAID_EVENT_ENABLED=true` | 允许赛事问答、报告和调度建议使用付费点数 |
| `AI_MODEL_STREAM_ENABLED=true` | 使用已验证模型的上游 SSE 协议。关闭时使用整段响应 |

关闭新购点及付费核销开关后，已有订单、付费余额和核销回执仍可查询。查询依赖项目身份校验和对应的供应商能力。

当前代码的计费、建赛及购点开关只在非生产运行模式生效。自动测试使用模拟模型、模拟支付和临时数据库，真实支付联调需独立测试项目。

## 数据库验证

从基线结构初始化临时数据库，再按目录名称顺序运行一期的 13 条 AI 增量迁移。限频索引的目录为 `20261207_ai_request_rate_limit`，应排在积分表迁移 `20261207_ai_gift_points` 之后。旧目录名称只出现在此前的开发副本中，测试时使用新建临时库，避开旧迁移名的登记差异。

此增量路径在 MariaDB 上通过。空库全量重放历史迁移目前会卡在 `20260518_draw_versioning` 的 `draw_bracket` 外键创建，错误为 `P3018 / 1005`。这发生在 AI 迁移之前。

两套集成测试各自使用一个空的 `yd_ai_test` 测试库，起步结构相同。脚本要求测试服务使用 `/tmp/yd-ai-db.<随机串>/maria.sock`，连接参数只用于临时 MariaDB 实例。

```bash
# 在独立开发副本的 apps/backend 下执行
pnpm exec prisma generate
pnpm exec tsc --noEmit --incremental false -p tsconfig.build.json
pnpm exec jest --runInBand src/ai-chat src/scheduling/scheduling.service.spec.ts src/tournaments/tournaments-ai-create.spec.ts

# 任选一套，每次测试前重建临时数据库及 AI 表
AI_POINTS_TEST_SOCKET="$fixture_socket" node test/ai-gift-points.integration.cjs
AI_POINTS_TEST_SOCKET="$fixture_socket" node test/ai-point-purchase.integration.cjs
```

```bash
# 在独立开发副本的 apps/frontend 下执行
pnpm exec tsc --noEmit --incremental false
node --test components/home/ai-request-recovery.test.mjs \
  app/nicaiyixiahh/ai-config/model-usage-summary.test.mjs
```

## 浏览器与供应商验收

1. 使用测试超管开启 AI 助手、给测试账号开启积分并配置功能报价。保存当前供应商和模型的成本费率后发起普通聊天，确认用户积分与超管用量页的成本分别记录。费率变更应只影响新请求。
2. 用授权和未授权账号分别查询赛事。检查报告复制与下载、权限撤销、同账号切换赛事以及手机窄屏布局。建赛用测试赛事名称，确认重复请求只产生一条待审核、未发布记录。
3. 在 AI 专用一人付测试项目核对 SKU、人民币金额、`POINT` 单位、兑换比例和项目编号。确认金额和点数后创建一笔测试订单，关闭悬浮窗后查询原订单。覆盖待付款、已核验、退款、报价变化和链接过期。
4. 测试赠送余额足额时优先使用赠送积分。余额不足且付费权益足额时，核对发送前显示的扣点来源。模拟模型审核拒绝、支付响应丢失、回执不匹配和重复查询，检查只有匹配的成功回执才能交付回复，赠送流水保持一致。
5. 超管在「批量发放赠送积分」核对收件账号、每人点数和原因。模拟提交中断后重试原批次，核对每个账号只有一条关联该批次的发放流水。选择会超过余额上限的账号时，核对所有账号余额保持原值。

超管可在 AI 配置页核对套餐并发布兑换比例，历史记录显示变更前后数值、操作者和生效时间。普通聊天、赛事问答、赛事报告和调度建议支持付费核销，建赛使用赠送积分。赛事权限在提交核销前再次校验。撤权时，尚未提交的请求释放并清除暂存结果，已经提交的请求保留原编号供对账。超管可在 AI 配置页的「付费积分对账」核对待确认请求。匹配的成功回执可确认结算，用户仍须通过赛事权限校验后才能读取结果。

普通和赛事会话可新建、切换和删除。断线续传按原请求编号和事件序号恢复已审核、已结算的结果。前后端类型检查、128 项后端测试、9 项前端测试及两套隔离数据库积分集成测试已通过。还需执行浏览器端验收，以及实际模型、代理和一人付测试项目联调。
