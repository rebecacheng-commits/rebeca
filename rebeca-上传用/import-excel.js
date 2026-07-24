const express = require('express');
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();
const ExcelJS = require('exceljs');

// 配置
const DB_PATH = path.join(__dirname, 'data', 'bd_registration.db');

// 数据库操作
function dbQuery(method, sql, params = []) {
    return new Promise((resolve, reject) => {
        const db = new sqlite3.Database(DB_PATH, sqlite3.OPEN_READWRITE | sqlite3.OPEN_CREATE, (err) => {
            if (err) { reject(err); return; }
            db.run('PRAGMA busy_timeout=5000', (err2) => {
                if (err2) { db.close(); reject(err2); return; }
                db[method](sql, params, function(err3, result) {
                    db.close();
                    if (err3) reject(err3);
                    else resolve(method === 'run' ? { id: this.lastID, changes: this.changes } : result);
                });
            });
        });
    });
}
function dbRun(sql, params) { return dbQuery('run', sql, params); }
function dbAll(sql, params) { return dbQuery('all', sql, params); }
function dbGet(sql, params) { return dbQuery('get', sql, params); }

// 将Excel中的LeadStatus/GeneralStatus映射为系统中的negotiationProgress
function mapNegotiationProgress(leadStatus, generalStatus) {
    const gs = (generalStatus || '').toString().trim();
    const ls = (leadStatus || '').toString().trim();
    
    // 按优先级从高到低匹配
    const statusMap = {
        'Contract signed': 'Contract Signed',
        'Contract requested': 'Contract Requested',
        'Contract sent': 'Contract Sent',
        'Proposal meeting': 'Proposal Meeting',
        '1st meeting': '1st meeting',
        'NDA sign': 'NDA Sign',
        'NDA sent': 'NDA Send',
        'CHURNED': 'Churned',
    };
    
    // 先匹配GeneralStatus（更准确）
    for (const [key, value] of Object.entries(statusMap)) {
        if (gs.toLowerCase().includes(key.toLowerCase())) return value;
    }
    // 再匹配LeadStatus
    for (const [key, value] of Object.entries(statusMap)) {
        if (ls.toLowerCase().includes(key.toLowerCase())) return value;
    }
    return '';
}

// 将GeneralStatus映射为settlementProgress
function mapSettlementProgress(generalStatus) {
    const gs = (generalStatus || '').toString().trim().toLowerCase();
    if (gs.includes('account') && gs.includes('created')) return 'EW account created';
    if (gs.includes('account') && gs.includes('requested')) return 'EW account requested';
    if (gs.includes('started operation') || gs.includes('trained') || gs.includes('docs collected')) return 'settlement set';
    return '';
}

// 解析Excel单元格值
function cellValue(cell) {
if (!cell || cell.value === null || cell.value === undefined) return '';
const v = cell.value;
if (typeof v === 'object') {
if (v.result !== undefined) return v.result;
if (v.text !== undefined) return v.text;
if (v instanceof Date) return v.toISOString();
return String(v);
}
if (v instanceof Date) return v.toISOString();
return String(v);
}

function safeStr(val) {
    if (val === null || val === undefined) return '';
    if (val instanceof Date) return val.toISOString();
    return String(val).trim();
}

// 解析日期值
function parseDate(val) {
    if (!val) return '';
    const s = String(val).trim();
    if (!s) return '';
    // 尝试解析各种日期格式
    const d = new Date(s);
    if (!isNaN(d.getTime())) return d.toISOString().split('T')[0];
    return '';
}

async function importExcel(filePath) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(filePath);
    const ws = wb.worksheets[0];
    
    const results = { total: 0, imported: 0, skipped: 0, errors: [], skippedDetails: [] };

    // 获取现有记录用于去重：键(小写值) → 已有记录 { id, companyName }，便于报告"与谁重复"
    const cnMap = new Map(), cpMap = new Map(), waMap = new Map(), ceMap = new Map();
    const existing = await dbAll('SELECT id, companyName, contactPhone, whatsapp, contactEmail FROM leads');
    existing.forEach(r => {
        const ref = { id: r.id, companyName: r.companyName || '' };
        if (r.companyName) cnMap.set(String(r.companyName).toLowerCase(), ref);
        if (r.contactPhone) cpMap.set(String(r.contactPhone).toLowerCase(), ref);
        if (r.whatsapp) waMap.set(String(r.whatsapp).toLowerCase(), ref);
        if (r.contactEmail) ceMap.set(String(r.contactEmail).toLowerCase(), ref);
    });
    
    for (let i = 3; i <= ws.rowCount; i++) {
        const row = ws.getRow(i);
        const companyName = safeStr(cellValue(row.getCell(6)));
        if (!companyName) continue;
        
        results.total++;
        
        const vmName = safeStr(cellValue(row.getCell(5)));
        const contactName = safeStr(cellValue(row.getCell(8)));
        const contactPhone = safeStr(cellValue(row.getCell(9)));
        const whatsapp = safeStr(cellValue(row.getCell(10)));
        const contactEmail = safeStr(cellValue(row.getCell(11))).toLowerCase();
        const zone = safeStr(cellValue(row.getCell(12)));
        const city = safeStr(cellValue(row.getCell(13)));
        const leadStatus = cellValue(row.getCell(20));
        const generalStatus = cellValue(row.getCell(21));
        const opsDate = parseDate(cellValue(row.getCell(23)));
        const contractDate = parseDate(cellValue(row.getCell(22)));
        const lastRecorded = safeStr(cellValue(row.getCell(7)));
        
        // 判断供应商类型：公司名全大写 → Individual，否则 Corporate
        const supplierType = companyName === companyName.toUpperCase() ? 'Individual' : 'Corporate';
        
        // 去重检查：按 公司名/电话/WhatsApp/邮箱 任一匹配；记录匹配字段与对应已有记录
        let dup = null;
        if (companyName && cnMap.has(companyName.toLowerCase())) dup = { field: 'company', ref: cnMap.get(companyName.toLowerCase()) };
        else if (contactPhone && cpMap.has(contactPhone.toLowerCase())) dup = { field: 'phone', ref: cpMap.get(contactPhone.toLowerCase()) };
        else if (whatsapp && waMap.has(whatsapp.toLowerCase())) dup = { field: 'whatsapp', ref: waMap.get(whatsapp.toLowerCase()) };
        else if (contactEmail && ceMap.has(contactEmail.toLowerCase())) dup = { field: 'email', ref: ceMap.get(contactEmail.toLowerCase()) };

        if (dup) {
            results.skipped++;
            results.skippedDetails.push({ row: i, company: companyName, field: dup.field, matchedCompany: dup.ref.companyName, matchedId: dup.ref.id });
            continue;
        }
        
        // 映射进度
        const negotiationProgress = mapNegotiationProgress(leadStatus, generalStatus);
        const settlementProgress = negotiationProgress === 'Contract Signed' ? mapSettlementProgress(generalStatus) : '';
        const progressTimestamp = contractDate ? contractDate : '';
        
        // 格式化zone：OP ZONE X
        const formattedZone = zone ? (zone.match(/^\d+$/) ? `OP ZONE ${zone}` : zone) : '';
        
        // 格式化时间戳
        const ts = lastRecorded ? new Date(lastRecorded).toLocaleString('zh-CN', {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'}) : new Date().toLocaleString('zh-CN', {year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'});
        
        try {
            const ins = await dbRun(
                `INSERT INTO leads (vmName, supplierType, companyName, contactName, contactPhone, whatsapp, contactEmail, city, zone, negotiationProgress, settlementProgress, progressTimestamp, plannedOperationDate, comment, timestamp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
                [vmName, supplierType, companyName, contactName, contactPhone, whatsapp, contactEmail, city, formattedZone, negotiationProgress, settlementProgress, progressTimestamp, opsDate, '', ts]
            );
            results.imported++;
            // 把本次新增行也加入去重映射，避免同一表格内部重复
            const ref = { id: ins && ins.id, companyName };
            if (companyName) cnMap.set(companyName.toLowerCase(), ref);
            if (contactPhone) cpMap.set(contactPhone.toLowerCase(), ref);
            if (whatsapp) waMap.set(whatsapp.toLowerCase(), ref);
            if (contactEmail) ceMap.set(contactEmail.toLowerCase(), ref);
        } catch (e) {
            results.errors.push({ row: i, company: companyName, error: e.message });
        }
    }
    
    return results;
}

// 如果直接运行此脚本
if (require.main === module) {
    const filePath = process.argv[2];
    if (!filePath) {
        console.log('用法: node import-excel.js <excel文件路径>');
        process.exit(1);
    }
    importExcel(filePath).then(results => {
        console.log('\n📊 导入结果:');
        console.log(`  总行数: ${results.total}`);
        console.log(`  成功导入: ${results.imported}`);
        console.log(`  跳过(重复): ${results.skipped}`);
        console.log(`  错误: ${results.errors.length}`);
        if (results.errors.length > 0) {
            console.log('  错误详情:', JSON.stringify(results.errors.slice(0, 5), null, 2));
        }
        if (results.skippedDetails && results.skippedDetails.length > 0) {
            console.log('  跳过明细(因重复未导入):');
            results.skippedDetails.forEach(d => console.log(`    行${d.row} 「${d.company}」 ←(${d.field})→ 已有「${d.matchedCompany}」(ID ${d.matchedId})`));
        }
    }).catch(e => {
        console.error('导入失败:', e.message);
        process.exit(1);
    });
}

module.exports = { importExcel };
