# 联合资助凭据的跨机构核销与重复归属

本地资料供登记核对使用。姓名、机构、稿件、材料与凭据引用均为合成代号。每份 JSON 为对象数组，`id` 在对应文件内唯一。时间用相对分钟表示。资格到期分钟不计入有效时段，记录时间和实际发生时间按各自字段读取。

- `representatives.json` 存放机构主体核验关系与代表资助方办理资格。
- `evidence.json` 存放签发方提供的原始贡献编号与校区别名。
- `claims.json` 存放拟报送对象与另一凭据的历史结算。

使用 Node.js 22.23.4，无需安装第三方依赖。在项目目录运行：

```sh
npm test
npm run inventory
```

登记索引列出每份资料的原编号。通过 `npm run inventory -- --source <来源名>` 只查看指定资料，可用 `--directory` 指定另一份相同格式的资料目录。

## 跨机构结算模型

`settlement.cjs` 在登记资料之上提供结算登记，`settle.cjs` 按场景文件回放操作：

```sh
npm run settle -- --scenario scenarios/demo.json
```

- `submit({ claim, party, requestId, certificateIssuer?, amount? })`：经办提交核销。`party` 为申请里指定的资助渠道机构；`requestId` 相同即重传，返回第一次的结果。`certificateIssuer` 用于同名别名由不同签发方登记时指定签发方。
- `getReceipt(receiptId, { party })`：按回执查询结果。非本方回执一律返回 `{ found: false }`。
- `describeClaim(claimId, { party })`：本方申请视图，给出 `missing`（缺哪份证明）、`blockedBy`（`valid-claim` / `certificate-limit` / `disputed`）、`retryable`、`retryAt` 与 `releasedBy`（需要撤销还是复核才能重办）。
- `inspectSharedWindow({ alias | certificate | claim, certificateIssuer? })`：跨机构共享窗口，只回 `{ available, status }`（`open` / `occupied` / `settled` / `needs_review`），不含金额、姓名或其他未公开结算内容。
- `markPaid` / `revoke`：仅本方且资格有效时可办；已支付项不能撤销。未支付项撤销后，另一合法渠道可接手同一凭据。
- `correctMapping({ alias, prior, current, at, issuer })`：签发方更正别名映射。受影响的已支付项保留原依据并转为 `pending_review`；原凭据与更正后凭据在复核结束前均按 `disputed` 处理，不会被静默释放。
- `resolveReview(receiptId, { decision })` / `resolveCorrection(amendmentId, { decision })`：`upheld` 接受更正，`reinstated` 维持原依据。

资格判定经 `representatives.json` 的已核验人员映射把不同校区的人员编号连成同一人，再由各机构分别确认的 `issuer` + `fund` 授权判断；`until` 分钟本身不算有效。`evidence.json` 中以 `alias` 记录的对象为更正记录，按 `at` 分钟生效。所有编号、机构与回执均为合成资料。
