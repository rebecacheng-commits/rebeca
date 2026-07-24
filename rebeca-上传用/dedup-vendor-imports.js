// 清理 vendor_import 批量导入造成的重复记录
// 规则：按 vendorCode 分组，标准组 = 1 条真实线索(source 非 vendor_import) + 1 条 vendor_import 副本
//   1) 把副本里"真实线索为空"的字段补合并到真实线索(跳过空值与 'NA' 占位)
//   2) 删除该 vendor_import 副本
// 默认 dry-run；加 --apply 才会写库。--apply 前请先备份数据库。
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const DB_PATH = path.join(__dirname, 'data', 'bd_registration.db');
const APPLY = process.argv.includes('--apply');

// 候选合并字段（仅在真实线索为空、副本有值时补入）
const FIELDS = ['vendorId','contractLink','entryFileLink','bankAccount','casNumber','regFeeStatus','depositStatus',
  'procurementStatus','settlementRuleDate','regFeeAmount','depositAmount','handoverRM','plannedOperationDate',
  'contactPhone','whatsapp','contactEmail','city','zone','comment'];

const isMeaningful = v => { const s = (v == null ? '' : String(v)).trim(); return s !== '' && s.toUpperCase() !== 'NA'; };
const isEmpty = v => (v == null ? '' : String(v)).trim() === '';

function dbAll(db, sql, p = []) { return new Promise((res, rej) => db.all(sql, p, (e, r) => e ? rej(e) : res(r))); }
function dbRun(db, sql, p = []) { return new Promise((res, rej) => db.run(sql, p, function (e) { e ? rej(e) : res(this); })); }

(async () => {
  const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READWRITE);
  await dbRun(db, 'PRAGMA busy_timeout=15000');
  const rows = await dbAll(db, "SELECT * FROM leads WHERE vendorCode IS NOT NULL AND TRIM(vendorCode)!=''");
  const byCode = {};
  rows.forEach(r => { (byCode[r.vendorCode] = byCode[r.vendorCode] || []).push(r); });

  let groups = 0, deleted = 0, merged = 0, weird = 0;
  for (const [code, arr] of Object.entries(byCode)) {
    if (arr.length < 2) continue;
    groups++;
    const imports = arr.filter(r => r.source === 'vendor_import');
    const reals = arr.filter(r => r.source !== 'vendor_import');
    if (!(arr.length === 2 && imports.length === 1 && reals.length === 1)) {
      weird++;
      console.log(`⚠️ 跳过非标准组 vendorCode=${code} ids=${arr.map(r => r.id + '(' + (r.source || '-') + ')').join(',')}`);
      continue;
    }
    const imp = imports[0], real = reals[0];
    const sets = [], vals = [], gapNotes = [];
    for (const f of FIELDS) {
      if (isEmpty(real[f]) && isMeaningful(imp[f])) { sets.push(f + '=?'); vals.push(imp[f]); gapNotes.push(`${f}=${imp[f]}`); }
    }
    console.log(`vendorCode=${code} 保留 ${real.id} 删 ${imp.id}` + (gapNotes.length ? ' | 合并: ' + gapNotes.join('; ') : ' | 无需合并'));
    if (APPLY) {
      if (sets.length) {
        vals.push(real.id);
        await dbRun(db, 'UPDATE leads SET ' + sets.join(',') + ', updated_at=CURRENT_TIMESTAMP WHERE id=?', vals);
        merged++;
      }
      const note = `去重合并：删除重复副本 id ${imp.id}（vendor_import，vendorCode ${code}）` + (gapNotes.length ? `；合并字段 ${gapNotes.join('; ')}` : '；副本无额外数据');
      await dbRun(db, 'INSERT INTO comments (recordId, content, author, progressStatus, createdAt) VALUES (?,?,?,?,?)',
        [String(real.id), note, '系统', '', new Date().toISOString()]);
      await dbRun(db, "DELETE FROM leads WHERE id=? AND source='vendor_import' AND vendorCode=?", [imp.id, code]);
      deleted++;
    }
  }
  console.log(`\n${APPLY ? '✅ 已执行' : '🔍 DRY-RUN'} | 重复组:${groups} 删副本:${APPLY ? deleted : '(' + groups + ')'} 合并字段的组:${APPLY ? merged : '-'} 非标准组:${weird}`);
  if (!APPLY) console.log('（这是预演，未写库。加 --apply 才执行）');
  db.close();
})().catch(e => { console.error('失败:', e.message); process.exit(1); });
