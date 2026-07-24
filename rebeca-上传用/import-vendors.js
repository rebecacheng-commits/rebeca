// 历史 Vendor 清单导入：按表头名称识别字段，写入 leads 表
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const ExcelJS = require('exceljs');

const DB_PATH = path.join(__dirname, 'data', 'bd_registration.db');

function dbQuery(method, sql, params = []) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE, (err) => {
            if (err) { reject(err); return; }
            db.run('PRAGMA busy_timeout=5000', (err2) => {
                if (err2) { db.close(); reject(err2); return; }
                db[method](sql, params, function (err3, result) {
                    db.close();
                    if (err3) reject(err3);
                    else resolve(method === 'run' ? { id: this.lastID, changes: this.changes } : result);
                });
            });
        });
    });
}
const dbRun = (sql, p) => dbQuery('run', sql, p);
const dbAll = (sql, p) => dbQuery('all', sql, p);

// 字段 -> 可能的表头别名（小写、去空格后比较）
const FIELD_ALIASES = {
    vendorActive:        ['是否活跃', 'active', 'isactive', '活跃'],
    city:                ['城市', 'city'],
    vendorCode:          ['vendor code', 'vendorcode', 'vendor码'],
    vmName:              ['初登记vm', 'vm', 'vm姓名', '初登记 vm', '初登记'],
    handoverRM:          ['交接rm', 'rm', 'handover rm', 'handoverrm'],
    zone:                ['op zone', 'zone', '区域', 'opzone'],
    companyName:         ['supplier name', 'suppliername', '公司名称', '公司', 'supplier'],
    contactName:         ['contact name', 'contactname', '联系人', '联系人姓名'],
    contactPhone:        ['contact phone', 'contactphone', '联系人电话', '电话', 'phone', 'tel'],
    contactEmail:        ['e-mail', 'email', '邮箱', '联系人邮箱', 'e mail'],
    casNumber:           ['contract no.(cas)', 'contract no', 'contractno', 'cas', '合同流程号', '合同流程号(cas)'],
    negotiationProgress: ['contract status', 'contractstatus', '合同状态', '谈判进度', 'status'],
    entryFileLink:       ['doc link', 'doclink', '文档链接', '入驻文件链接', 'doc'],
    bankAccount:         ['bank account', 'bankaccount', '银行账号', '银行'],
    procurementStatus:   ['procurement', '采购', '采购注册状态'],
    regFeeStatus:        ['sign up status', 'signup status', 'signupstatus', '注册费状态', 'sign up'],
    depositStatus:       ['deposit status', 'depositstatus', '押金状态', 'deposit']
};

function norm(s) { return String(s == null ? '' : s).trim().toLowerCase().replace(/\s+/g, ' '); }

function cellValue(cell) {
    if (!cell || cell.value === null || cell.value === undefined) return '';
    const v = cell.value;
    if (typeof v === 'object') {
        if (v.result !== undefined) return v.result;
        if (v.text !== undefined) return v.text;
        if (v.hyperlink !== undefined) return v.hyperlink;
        if (v instanceof Date) return v.toISOString();
        return String(v);
    }
    if (v instanceof Date) return v.toISOString();
    return String(v);
}
const safeStr = (v) => (v == null ? '' : (v instanceof Date ? v.toISOString() : String(v).trim()));

function mapActive(v) {
    const s = norm(v);
    if (!s) return 'active'; // 历史已完成入驻，默认活跃
    if (['不活跃', 'inactive', '否', 'no', '0', 'false', '停用'].some(k => s.includes(k))) return 'inactive';
    return 'active';
}
function mapContractStatus(v) {
    const s = norm(v);
    if (!s) return 'Contract Signed'; // 历史 Vendor，默认已签约
    const map = { 'contract signed': 'Contract Signed', 'contract sent': 'Contract Sent', 'contract requested': 'Contract Requested', 'proposal meeting': 'Proposal Meeting', '1st meeting': '1st meeting', 'nda sign': 'NDA Sign', 'nda send': 'NDA Send', 'churned': 'Churned' };
    for (const [k, val] of Object.entries(map)) if (s.includes(k)) return val;
    return 'Contract Signed';
}
function mapProcurement(v) {
    const s = norm(v);
    if (['已完成', 'completed', 'complete', 'done'].some(k => s.includes(k))) return 'completed';
    if (['进行中', 'in_progress', 'in progress', 'progress'].some(k => s.includes(k))) return 'in_progress';
    return 'pending';
}
function mapPaid(v) {
    const s = norm(v);
    if (['已缴', 'paid', '已付', '是', 'yes'].some(k => s.includes(k))) return 'paid';
    return 'unpaid';
}

async function importVendors(filePath) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(filePath);
    const ws = wb.worksheets[0];
    const results = { total: 0, imported: 0, skipped: 0, errors: [], skippedDetails: [] };
    if (!ws || ws.rowCount < 2) return results;

    // 第 1 行为表头，建立 表头名 -> 列号 映射
    const headerRow = ws.getRow(1);
    const colByField = {};
    headerRow.eachCell((cell, colNumber) => {
        const h = norm(cellValue(cell));
        if (!h) return;
        for (const [field, aliases] of Object.entries(FIELD_ALIASES)) {
            if (colByField[field]) continue;
            if (aliases.some(a => h === norm(a))) { colByField[field] = colNumber; break; }
        }
    });
    if (!colByField.companyName) {
        results.errors.push({ row: 1, error: '未识别到 Supplier Name / 公司名称 列，无法导入' });
        return results;
    }

    const get = (row, field) => colByField[field] ? safeStr(cellValue(row.getCell(colByField[field]))) : '';

    // 去重：按 公司名 / vendorCode / 真实CAS号 任一匹配（键 → 已有记录 { id, companyName }，便于报告"与谁重复"）
    // 历史教训：仅按公司名去重时，同一供应商公司名写法不同会漏判而重复入库，故补充 vendorCode/CAS 键
    const cnMap = new Map(), vcMap = new Map(), casMap = new Map();
    const isRealCas = v => { const s = (v == null ? '' : String(v)).trim().toUpperCase(); return s !== '' && s.includes('CAS'); }; // 排除 PENDING/NA/deactivate 等占位值
    const existing = await dbAll('SELECT id, companyName, vendorCode, casNumber FROM leads');
    existing.forEach(r => {
        const ref = { id: r.id, companyName: r.companyName || '' };
        if (r.companyName) cnMap.set(String(r.companyName).toLowerCase(), ref);
        if (r.vendorCode && String(r.vendorCode).trim()) vcMap.set(String(r.vendorCode).trim().toLowerCase(), ref);
        if (isRealCas(r.casNumber)) casMap.set(String(r.casNumber).trim().toLowerCase(), ref);
    });

    const ts = new Date().toLocaleString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });

    for (let i = 2; i <= ws.rowCount; i++) {
        const row = ws.getRow(i);
        const companyName = get(row, 'companyName');
        if (!companyName) continue;
        results.total++;

        const rowVendorCode = get(row, 'vendorCode');
        const rowCas = get(row, 'casNumber');
        let vdup = null, vfield = 'company';
        if (cnMap.has(companyName.toLowerCase())) { vdup = cnMap.get(companyName.toLowerCase()); vfield = 'company'; }
        else if (rowVendorCode && vcMap.has(rowVendorCode.trim().toLowerCase())) { vdup = vcMap.get(rowVendorCode.trim().toLowerCase()); vfield = 'vendorCode'; }
        else if (isRealCas(rowCas) && casMap.has(rowCas.trim().toLowerCase())) { vdup = casMap.get(rowCas.trim().toLowerCase()); vfield = 'cas'; }
        if (vdup) { results.skipped++; results.skippedDetails.push({ row: i, company: companyName, field: vfield, matchedCompany: vdup.companyName, matchedId: vdup.id }); continue; }

        const vmName = get(row, 'vmName') || '-';
        const supplierType = companyName === companyName.toUpperCase() ? 'Individual' : 'Corporate';
        const negotiationProgress = mapContractStatus(get(row, 'negotiationProgress'));
        const progressTimestamp = negotiationProgress === 'Contract Signed' ? ts : '';

        try {
            const insV = await dbRun(
                `INSERT INTO leads (vmName, supplierType, companyName, contactName, contactPhone, contactEmail, city, zone,
                    vendorCode, handoverRM, negotiationProgress, progressTimestamp, casNumber, entryFileLink,
                    bankAccount, procurementStatus, regFeeStatus, depositStatus, vendorActive, source, timestamp)
                 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [
                    vmName, supplierType, companyName,
                    get(row, 'contactName'),
                    get(row, 'contactPhone'),
                    get(row, 'contactEmail').toLowerCase(),
                    get(row, 'city'),
                    get(row, 'zone'),
                    get(row, 'vendorCode'),
                    get(row, 'handoverRM'),
                    negotiationProgress, progressTimestamp,
                    get(row, 'casNumber'),
                    get(row, 'entryFileLink'),
                    get(row, 'bankAccount'),
                    mapProcurement(get(row, 'procurementStatus')),
                    mapPaid(get(row, 'regFeeStatus')),
                    mapPaid(get(row, 'depositStatus')),
                    mapActive(get(row, 'vendorActive')),
                    'vendor_import',
                    ts
                ]
            );
            results.imported++;
            // 把本次新增行也加入三套去重映射，避免同一表格内部重复
            const newRef = { id: insV && insV.id, companyName };
            cnMap.set(companyName.toLowerCase(), newRef);
            if (rowVendorCode && rowVendorCode.trim()) vcMap.set(rowVendorCode.trim().toLowerCase(), newRef);
            if (isRealCas(rowCas)) casMap.set(rowCas.trim().toLowerCase(), newRef);
        } catch (e) {
            results.errors.push({ row: i, company: companyName, error: e.message });
        }
    }
    return results;
}

module.exports = { importVendors };
