# 辅助器具服务站

供基层服务站办理器具适配与借用。受理人员登记申请，评估人员录入尺寸和承载需求，库管检查设备，工作人员可以用一笔预约同时锁定器具与试配时段。试配完成后登记交接回单。归还后的器具需通过检查才能再次预约。已发出停用通知的器具在退回后留在维修区，主管解除通知后还需由库管复检。

已经约好试配的家庭临时无法到站时，主管可以办理**带原预约的转站**：原站发出限期转站请求并随附原评估与原预约，接收站只看到判断和安排试配所需的资料。接收站用本站器具和时段提出一份具体安排并单独占住这份名额；家属确认前申请仍归原站、原预约仍可办理。家属接受的必须是看过的那份安排，切换成功后接收站按原评估办理试配，原站释放原器具和未开始的时段。未预约的申请仍可使用普通转介。

## 运行

需要 Node.js 22 或更高版本。构建环境用锁文件安装依赖，执行 `npm run build` 后以 `npm start` 启动服务。服务默认只监听 `127.0.0.1:8080`。

- `STATION_STAFF_FILE` 指向部署者提供的 JSON 数组。每项有 `id`、`station`、`role` 和 `token`；同站编号唯一，令牌由部署者安全生成和保管。角色为 `intake`、`assessor`、`stock`、`dispatch`、`supervisor`。
- `STATION_JOURNAL` 指向站点数据文件，默认 `var/station.json`。将文件放在服务账户独占的本地磁盘上。一个数据文件由一个进程持有，运维时应使用一致的文件路径。
- 除 `GET /health` 外，各路径要求 `Authorization: Bearer …`。令牌绑定站点和角色，业务记录按站点隔离。

## 操作

所有写入使用 `POST /commands/<操作名>` 和 JSON 请求体。每个请求携带客户端生成的 `requestId`。同一工作人员以相同编号重试同一请求时收到原回执。带版本号的操作必须使用当前记录版本，冲突时重新读取业务记录。时间统一使用含毫秒的 UTC ISO 格式。创建申请和器具时的内部编号与实际交接回单编号可以分别管理。

| 业务 | 操作 | 主要字段 |
| --- | --- | --- |
| 受理申请 | `openCase` | `id`、`applicant`（`reference`、`contactChannel`、`district`）、`requestedKind`、`priority`、`targetAt` |
| 记录评估 | `assess` | `caseId`、`caseVersion`、`profile`（`kind`、`minWidthMm`、`maxWidthMm`、`loadKg`、`requiredFeatures`）、`evidence` |
| 登记与检查 | `registerAsset`、`inspect` | 登记时提供 `id`、`serial`、`kind`、`widthMm`、`loadKg`、`features`。检查时提供 `assetId`、`assetVersion`、`passed`、`note`。 |
| 开放时段 | `addSlot` | `id`、`specialist`、`kinds`、`startsAt`、`endsAt` |
| 办理预约 | `reserve` | 申请、器具和时段的编号及版本，即 `caseId`、`caseVersion`、`assetId`、`assetVersion`、`slotId`、`slotVersion`。 |
| 试配和交接 | `fit`、`handover` | 试配记录结果 `satisfactory` 和依据 `evidence`；交接记录 `serial`、`dueAt` 和 `receipt`。两者均携带申请编号和版本。 |
| 归还和清点 | `acceptReturn`、`clearReturn` | 归还核对 `serial`，登记 `receipt` 和 `condition`。清点填写 `passed` 和 `note`。 |
| 停用和解除 | `withdrawAsset`、`clearWithdrawal` | `assetId`、`assetVersion`、`notice`、`reason` |
| 修改、转介和释放 | `correctCase`、`redirect`、`release`、`expire`、`cancelFitting` | 携带申请编号和版本。修改填新截止时间、优先级、联系渠道和原因。转介填接收站与原因。取消与释放记录原因。 |

### 带原预约的转站

| 业务 | 操作 | 主要字段 |
| --- | --- | --- |
| 发出限期转站请求 | `requestTransfer` | `id`、`caseId`、`caseVersion`、`destinationStation`、`expiresAt`、`reason`。申请须已有评估和预约，限期不得超过原预约到达窗口。 |
| 查询本站可用安排 | `GET /transfers/<id>/plans` | 接收站按原评估列出本站适配的器具与时段组合，并给出未安排的原因；只读不占用。 |
| 提出具体安排 | `proposeTransfer` | `transferId`、`transferVersion`、`assetId`、`assetVersion`、`slotId`、`slotVersion`、`note`。接收站若已有同一家庭同类器具的在办申请则不能另占名额。 |
| 撤下安排 | `withdrawTransferProposal` | 接收站主动撤回，请求保持有效，可再提新版本。器具停用、退役或时段取消时安排自动撤下并通知两站。 |
| 家属接受 | `acceptTransfer` | `transferId`、`transferVersion`、`caseId`、`caseVersion`、`proposalRevision`、`reason`。`proposalRevision` 必须等于家属看过的安排版本；原预约已试配、失效或评估换版时旧确认不能切换。 |
| 家属拒绝 | `declineTransfer` | 释放接收站占用，原站预约保持有效。 |
| 到期处理 | `expireTransfer` | 超过请求限期后办理，释放接收站占用，原站承诺不受影响。 |
| 撤回请求 | `withdrawTransfer` | 原站主管在家属决定前撤回。 |

转站期间接收站的器具和时段以 `transferId` 单独占住，其他预约只能使用真正释放后的资源。拒绝、超时、撤回以及重试都不会误释放新占用；命令回执沿用 `requestId` 幂等机制。

器具类别为 `walker`、`wheelchair`、`bathing-chair`，优先级为 `routine` 和 `urgent`。本服务保存工作人员提交的适配参数，具体参数由站点人员确定。

## 查询与检查

`/desk` 按角色给出待办，并在 `transfers` 中列出本站相关转站的下一步与限期。`/transfers` 列出本站参与的转站，`/transfers/<id>` 查看转站详情（接收站看不到家属联系渠道和原站资源编号），`/transfers/<id>/plans` 查询适配候选，`/transfers/<id>/history` 回查本站在这次交接中的记录；切换成功后原站虽失去申请办理权限，仍可核对自己的交接记录。`/exceptions` 的 `transferDeadlines` 列出已到期未处理的转站。

`/cases/<id>` 查看申请，`/cases/<id>/plans` 查看适配候选，`/schedule/preview` 用当前库存与时段生成排班预览。预览不占用资源，预约通过写入命令确认。`/stock` 和 `/stock/capacity` 查看器具状态及数量（转站占用以 `transferId` 标示），`/calendar?from=…&until=…` 查看时段，`/custody` 按回单追踪交接和归还，`/custody/receipts/<id>` 按编号查询。主管可回查申请或器具记录，以及 `/reports/activity?from=…&until=…` 的办理变化。报表区间左闭右开，当前待办按当前已提交数据计算。

执行 `npm test` 检查业务边界及冲突处理。完成构建后，`npm run accept` 使用临时站点数据走一遍 HTTP 流程，核对预约、停用、退回以及关停重开后的回执。
