# 字段写库验证存档

> 验证日期：2026-06-19 · 版本 v6.27.6
> 方法：通过**真实接口**写入测试值 → **直接从 SQLite 数据库文件**（`data/bd_registration.db`）读回比对 → 还原原值。不是只看前端，是确认真正落库。测试记录 id=333，全部已逐字还原。

## 结论

**全部字段均确认可写库并持久化**（共 32 个：Vendor 5 + 入驻跟进 14 + 线索编辑 12 + 交接RM 1）。因为是真写进 DB，所以 30s 自动同步 / 刷新后不会丢、不会回滚。

---

## 1. Vendor 清单详情（PUT /api/records/:id）— v6.27.6 验证
| 字段 | 列名 | 落库 |
|------|------|:--:|
| E-Mail | contactEmail | ✅ |
| Contract No.(CAS) | casNumber | ✅ |
| Doc Link · Entry File | entryFileLink | ✅ |
| Doc Link · Contract | contractLink | ✅ |
| Bank Account | bankAccount | ✅ |

## 2. 入驻跟进详情（POST /api/update-onboarding，字段白名单内）
| 字段 | 列名 | 落库 |
|------|------|:--:|
| Period | period | ✅ |
| Vendor Code | vendorCode | ✅ |
| Vendor ID | vendorId | ✅ |
| 银行账号 | bankAccount | ✅ |
| 注册费金额 | regFeeAmount | ✅ |
| 押金金额 | depositAmount | ✅ |
| 注册费是否延期 | regFeeDeferAgreed | ✅ |
| 押金是否延期 | depositDeferAgreed | ✅ |
| 注册费状态 | regFeeStatus | ✅ |
| 押金状态 | depositStatus | ✅ |
| 注册费DDL | regFeeDdl | ✅ |
| 押金DDL | depositDdl | ✅ |
| 采购注册状态 | procurementStatus | ✅ |
| 结算规则生效日期 | settlementRuleDate | ✅ |

## 3. 线索编辑弹窗（PUT /api/records/:id）— v6.27.5 修复后
| 字段 | 列名 | 落库 |
|------|------|:--:|
| VM姓名 | vmName | ✅ |
| 供应商类型 | supplierType | ✅ |
| 公司名称 | companyName | ✅ |
| 联系人姓名 | contactName | ✅ |
| 联系人电话 | contactPhone | ✅ |
| WhatsApp | whatsapp | ✅ |
| 联系人邮箱 | contactEmail | ✅ |
| 计划运营城市 | city | ✅ |
| 计划运营区域 | zone | ✅ |
| 入驻文件链接 | entryFileLink | ✅ |
| 合同链接 | contractLink | ✅ |
| 已修改标记 | edited | ✅ |

## 4. 交接RM
| 字段 | 列名 | 落库 |
|------|------|:--:|
| 交接RM | handoverRM | ✅ |

> 注：验证用 PUT 写列以避免触发 DChat 通知；UI 实际走 `POST /api/handover/update`，同样是 `UPDATE leads SET handoverRM=...`，并在 RM 变更时给该 RM + leader 发 DChat 提醒。

---

## 备注
- 写库三条路径：`PUT /api/records/:id`（任意列，直接覆盖）、`POST /api/update-onboarding`（字段白名单）、`POST /api/handover/update`（交接RM + 计划日期 + 通知）。
- 历史 bug：v6.27.5 之前「线索编辑弹窗」只改前端内存、未落库（同步即丢），已修复。
- 复测方法见本仓库 git 历史或让维护者重跑写库验证脚本。
