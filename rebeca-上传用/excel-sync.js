const ExcelJS = require('exceljs');
const path = require('path');
const fs = require('fs');

const EXCEL_PATH = path.join('/Users/didi/Desktop', 'BD_Registration.xlsx');

// Excel列头定义（与SQLite字段对应）
const COLUMNS = [
    { header: '序号', key: 'id', width: 8 },
    { header: 'VM姓名', key: 'vmName', width: 15 },
    { header: '供应商类型', key: 'supplierType', width: 14 },
    { header: '公司名称', key: 'companyName', width: 20 },
    { header: '联系人姓名', key: 'contactName', width: 15 },
    { header: '联系人电话', key: 'contactPhone', width: 15 },
    { header: 'WhatsApp', key: 'whatsapp', width: 18 },
    { header: '联系人邮箱', key: 'contactEmail', width: 22 },
    { header: '计划运营城市', key: 'city', width: 14 },
    { header: '计划运营区域', key: 'zone', width: 14 },
    { header: '登记时间', key: 'timestamp', width: 20 },
    { header: '是否已修改', key: 'edited', width: 12 },
    { header: '入驻文件链接', key: 'entryFileLink', width: 25 },
    { header: '合同链接', key: 'contractLink', width: 25 },
    { header: '谈判进度', key: 'negotiationProgress', width: 18 },
    { header: '进度更新时间', key: 'progressTimestamp', width: 20 },
    { header: '评论', key: 'comment', width: 20 },
    { header: '入驻进度', key: 'settlementProgress', width: 18 },
    { header: '计划运营日期', key: 'plannedOperationDate', width: 16 },
    { header: '交接RM', key: 'handoverRM', width: 12 },
    { header: '是否已通知', key: 'handoverNotified', width: 12 }
];

// 记录 → Excel行数据
function recordToRow(record) {
    return {
        id: record.id,
        vmName: record.vmName || '',
        supplierType: record.supplierType || '',
        companyName: record.companyName || '',
        contactName: record.contactName || '',
        contactPhone: record.contactPhone || '',
        whatsapp: record.whatsapp || '',
        contactEmail: record.contactEmail || '',
        city: record.city || '',
        zone: record.zone || '',
        timestamp: record.timestamp || '',
        edited: record.edited ? '是' : '否',
        entryFileLink: record.entryFileLink || '',
        contractLink: record.contractLink || '',
        negotiationProgress: record.negotiationProgress || '',
        progressTimestamp: record.progressTimestamp || '',
        comment: record.comment || '',
        settlementProgress: record.settlementProgress || '',
        plannedOperationDate: record.plannedOperationDate || '',
        handoverRM: record.handoverRM || '',
        handoverNotified: record.handoverNotified ? '是' : '否'
    };
}

// 全量重写Excel（从SQLite数据）
async function rebuildExcel(records) {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('BD登记系统');
    
    // 设置列
    sheet.columns = COLUMNS;
    
    // 样式：表头
    sheet.getRow(1).font = { bold: true, size: 11 };
    sheet.getRow(1).fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFE8F5E9' }
    };
    sheet.getRow(1).alignment = { horizontal: 'center' };
    
    // 写入数据
    for (const record of records) {
        const row = sheet.addRow(recordToRow(record));
        row.alignment = { vertical: 'middle' };
    }
    
    // 冻结首行
    sheet.views = [{ state: 'frozen', ySplit: 1 }];
    
    await workbook.xlsx.writeFile(EXCEL_PATH);
    console.log(`📝 Excel已更新: ${records.length} 条记录 → ${EXCEL_PATH}`);
}

// 单条记录更新（按ID找到对应行，覆盖该行）
async function updateRowInExcel(record) {
    if (!fs.existsSync(EXCEL_PATH)) {
        // 文件被误删，标记需要重建，下次定时同步时会自动全量重建
        console.log('⚠️ Excel文件不存在，跳过本次更新（下次同步时自动重建）');
        return false;
    }
    
    try {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(EXCEL_PATH);
        const sheet = workbook.getWorksheet('BD登记系统');
        
        if (!sheet) return false;
        
        // 从第2行开始查找（第1行是表头）
        for (let i = 2; i <= sheet.rowCount; i++) {
            const row = sheet.getRow(i);
            const cellId = row.getCell(1).value;
            
            if (cellId == record.id) {
                // 找到对应行，逐列更新
                const rowData = recordToRow(record);
                const keys = COLUMNS.map(c => c.key);
                
                for (let j = 0; j < keys.length; j++) {
                    row.getCell(j + 1).value = rowData[keys[j]];
                }
                
                row.commit();
                await workbook.xlsx.writeFile(EXCEL_PATH);
                console.log(`📝 Excel单元格更新: id=${record.id}, 行${i}`);
                return true;
            }
        }
        
        // 没找到，追加新行
        const rowData = recordToRow(record);
        sheet.addRow(rowData);
        await workbook.xlsx.writeFile(EXCEL_PATH);
        console.log(`📝 Excel追加新行: id=${record.id}`);
        return true;
        
    } catch (error) {
        console.error('❌ Excel更新失败:', error.message);
        return false;
    }
}

// 删除行
async function deleteRowFromExcel(id) {
    if (!fs.existsSync(EXCEL_PATH)) return false;
    
    try {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(EXCEL_PATH);
        const sheet = workbook.getWorksheet('BD登记系统');
        if (!sheet) return false;
        
        for (let i = 2; i <= sheet.rowCount; i++) {
            const row = sheet.getRow(i);
            if (row.getCell(1).value == id) {
                sheet.spliceRows(i, 1);
                await workbook.xlsx.writeFile(EXCEL_PATH);
                console.log(`🗑️ Excel删除行: id=${id}, 行${i}`);
                return true;
            }
        }
        return false;
    } catch (error) {
        console.error('❌ Excel删除失败:', error.message);
        return false;
    }
}



// 从Excel读取所有记录（返回与SQLite字段对应的对象数组）
async function readExcelRecords() {
    if (!fs.existsSync(EXCEL_PATH)) return [];
    
    try {
        const workbook = new ExcelJS.Workbook();
        await workbook.xlsx.readFile(EXCEL_PATH);
        const sheet = workbook.getWorksheet('BD登记系统');
        if (!sheet) return [];
        
        const records = [];
        const keys = COLUMNS.map(c => c.key);
        
        for (let i = 2; i <= sheet.rowCount; i++) {
            const row = sheet.getRow(i);
            const id = row.getCell(1).value;
            if (!id) continue;
            
            const record = {};
            for (let j = 0; j < keys.length; j++) {
                let val = row.getCell(j + 1).value;
                // 处理超链接单元格
                if (val && typeof val === 'object' && val.text) val = val.text;
                // 处理是否已修改
                if (keys[j] === 'edited') {
                    record[keys[j]] = (val === '是' || val === 1 || val === '1') ? 1 : 0;
                } else if (keys[j] === 'handoverNotified') {
                    record[keys[j]] = (val === '是' || val === 1 || val === '1') ? 1 : 0;
                } else if (val !== null && val !== undefined) {
                    record[keys[j]] = String(val);
                } else {
                    record[keys[j]] = '';
                }
            }
            records.push(record);
        }
        
        return records;
    } catch (error) {
        console.error('❌ 读取Excel失败:', error.message);
        return [];
    }
}

// re-export with new function
module.exports = {
    EXCEL_PATH,
    rebuildExcel,
    updateRowInExcel,
    deleteRowFromExcel,
    recordToRow,
    readExcelRecords
};
