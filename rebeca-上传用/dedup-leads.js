#!/usr/bin/env node
/**
 * 线索/Vendor 重复检测 · 清理工具（安全版）
 *
 * 用法：
 *   node dedup-leads.js                          只读：列出 email/phone/whatsapp/company 的重复组（默认演练）
 *   node dedup-leads.js --field=contactEmail     只读：仅看某字段的重复组
 *   node dedup-leads.js --field=contactEmail --apply
 *                                                删除：先自动备份 DB，再对该字段每组保留 1 条、删其余
 *
 * 安全约束：
 *   - 不加 --apply 一律只读演练，不改任何数据。
 *   - --apply 必须配合单一 --field（避免跨字段误删），且会先把整库备份到 data/backups/。
 *   - 终端输出对邮箱/电话做脱敏，不打印完整 PII。
 *   - 每组「保留」策略：已激活/签约 > vendor_import > 关键字段越全 > id 越小(越早登记)。
 */
const path = require('path');
const fs = require('fs');
const sqlite3 = require('sqlite3').verbose();

const DB = path.join(__dirname, 'data', 'bd_registration.db');
const args = process.argv.slice(2);
const APPLY = args.includes('--apply');
const fieldArg = (args.find(a => a.startsWith('--field=')) || '').split('=')[1];
const idsArg = (args.find(a => a.startsWith('--ids=')) || '').split('=')[1];
const DEL_IDS = idsArg ? idsArg.split(',').map(s => parseInt(s.trim(), 10)).filter(n => Number.isInteger(n)) : null;
const VALID = ['contactEmail', 'contactPhone', 'whatsapp', 'companyName', 'contactName'];
const FIELDS = fieldArg ? [fieldArg] : ['contactEmail', 'contactPhone', 'whatsapp', 'companyName'];
for (const f of FIELDS) if (!VALID.includes(f)) { console.error('❌ 未知字段:', f, ' 可选:', VALID.join(',')); process.exit(1); }
if (APPLY && !fieldArg && !DEL_IDS) { console.error('❌ 删除模式需指定 --ids=1,2,3（推荐，精确删除）或单一 --field=...（按保留策略）'); process.exit(1); }

const db = new sqlite3.Database(DB);
const all = (q, p = []) => new Promise((res, rej) => db.all(q, p, (e, r) => e ? rej(e) : res(r)));
const run = (q, p = []) => new Promise((res, rej) => db.run(q, p, function (e) { e ? rej(e) : res(this.changes); }));

const STAGE = { 'Contract Signed': 7, 'Contract Sent': 6, 'Contract Requested': 5, 'Proposal Meeting': 4, '1st meeting': 3, 'NDA Sign': 2, 'NDA Send': 1, 'Churned': 0 };
function score(r) {
  let s = 0;
  if (r.activatedAt && String(r.activatedAt).trim()) s += 8000;          // 曾签约/激活，最该保留
  if (r.source === 'vendor_import') s += 5000;                            // 历史 Vendor
  s += (STAGE[r.negotiationProgress] || 0) * 100;                         // 进度越靠后越保留
  ['vendorCode', 'vendorId', 'bankAccount', 'casNumber', 'regFeeStatus', 'settlementRuleDate', 'contactPhone', 'contactEmail', 'handoverRM']
    .forEach(f => { if ((r[f] || '').toString().trim()) s += 5; });       // 字段越全越保留
  s -= (r.id || 0) / 1e9;                                                 // 同分取 id 小(早登记)
  return s;
}
function mask(field, v) {
  v = (v || '').toString();
  if (field === 'contactEmail') { const i = v.indexOf('@'); return i > 0 ? v.slice(0, Math.min(2, i)) + '***' + v.slice(i) : '***'; }
  if (field === 'contactPhone' || field === 'whatsapp') { return v.length > 4 ? '***' + v.slice(-4) : '***'; }
  return v; // 公司名/联系人名 非敏感，原样
}

async function backupAndDelete(ids, label) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const bdir = path.join(__dirname, 'data', 'backups'); fs.mkdirSync(bdir, { recursive: true });
  const bak = path.join(bdir, 'prededup_' + stamp + '.db'); fs.copyFileSync(DB, bak);
  console.log('🗂️ 已备份整库 →', bak);
  const changes = await run('DELETE FROM leads WHERE id IN (' + ids.map(() => '?').join(',') + ')', ids);
  console.log('✅ 已删除 ' + changes + ' 条（' + label + '）。回滚：用该备份覆盖 ' + path.basename(DB) + ' 后重启 PM2。');
}

(async () => {
  console.log('数据库:', DB);
  // ---- 精确按 ID 删除（最安全，推荐）----
  if (DEL_IDS) {
    const rows = await all('SELECT id,vmName,companyName,negotiationProgress,source FROM leads WHERE id IN (' + DEL_IDS.map(() => '?').join(',') + ')', DEL_IDS);
    const found = rows.map(r => r.id);
    const missing = DEL_IDS.filter(i => !found.includes(i));
    console.log('指定删除 ID:', DEL_IDS.join(','), APPLY ? '  【模式：删除并落库】' : '  【模式：只读演练】');
    rows.forEach(r => console.log('   - id=' + r.id + ' | 公司=' + (r.companyName || '-') + ' | 进度=' + (r.negotiationProgress || '-') + ' | 来源=' + (r.source || 'lead')));
    if (missing.length) console.log('   ⚠️ 不存在的 id:', missing.join(','));
    if (!APPLY) { console.log('\n（演练）确认后加 --apply 执行（会先自动备份）：node dedup-leads.js --ids=' + DEL_IDS.join(',') + ' --apply'); db.close(); return; }
    if (found.length) await backupAndDelete(found, '按指定 ID'); else console.log('无可删除记录。');
    db.close(); return;
  }
  console.log('检测字段:', FIELDS.join(', '), APPLY ? '  【模式：删除并落库】' : '  【模式：只读演练，不改数据】');
  const delIds = new Set();
  let totalGroups = 0;
  for (const f of FIELDS) {
    const groups = await all(`SELECT LOWER(TRIM(${f})) AS k, COUNT(*) AS c FROM leads WHERE TRIM(${f})!='' GROUP BY LOWER(TRIM(${f})) HAVING c>1 ORDER BY c DESC`);
    totalGroups += groups.length;
    console.log('\n===== 字段 ' + f + '：' + groups.length + ' 组重复 =====');
    for (const g of groups) {
      const rows = await all(`SELECT * FROM leads WHERE LOWER(TRIM(${f}))=? ORDER BY id`, [g.k]);
      let keep = rows[0]; for (const r of rows) if (score(r) > score(keep)) keep = r;
      console.log('\n  ◆ ' + f + ' = "' + mask(f, rows[0][f]) + '"  (' + rows.length + ' 条)');
      for (const r of rows) {
        const isKeep = r.id === keep.id;
        if (!isKeep) delIds.add(r.id);
        console.log('     ' + (isKeep ? '★ 保留' : '✗ 删除') + '  id=' + r.id +
          ' | VM=' + (r.vmName || '-') + ' | 公司=' + (r.companyName || '-') +
          ' | 进度=' + (r.negotiationProgress || '-') + ' | 来源=' + (r.source || 'lead') +
          ' | 登记=' + (r.timestamp || '-'));
      }
    }
  }
  console.log('\n— 汇总：' + totalGroups + ' 组重复，按保留策略拟删除 ' + delIds.size + ' 条 —');
  if (!delIds.size) { console.log('✅ 无重复需处理。'); db.close(); return; }
  if (!APPLY) {
    console.log('（演练模式，未改动任何数据）');
    console.log('确认无误后执行删除（会先自动备份整库）：');
    console.log('   node dedup-leads.js --field=contactEmail --apply');
    db.close(); return;
  }
  // --apply：先备份，再删除（仅当前单一字段的重复，按保留策略）
  await backupAndDelete([...delIds], '字段 ' + fieldArg + ' 按保留策略去重');
  db.close();
})().catch(e => { console.error('出错:', e.message); db.close(); process.exit(1); });
