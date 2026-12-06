// api/track.js — 老師用訂單編號查詢自己的訂單
import { google } from 'googleapis';

async function getAuth() {
  const credentials = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  return new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });
}

export default async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'Method not allowed' });

  // 安全：必須輸入下單時產生的「查詢碼」（8 碼隨機），不提供檔案連結
  const code = (req.query.code || '').toString().trim().toUpperCase();
  if (!/^[A-Z2-9]{8}$/.test(code)) {
    return res.status(400).json({ success: false, error: '請輸入 8 碼查詢碼（下單成功畫面與確認信中有提供）' });
  }
  res.setHeader('Cache-Control', 'no-store');

  try {
    const auth   = await getAuth();
    const sheets = google.sheets({ version: 'v4', auth });
    const resp   = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.GOOGLE_SHEET_ID,
      range: '訂單記錄!A:S',
    });

    const rows = (resp.data.values || []).filter(r => r[0] && r[0] !== '訂單編號');

    // 欄位: A訂單編號 B時間 C客戶 D教室 E教師 F取件 G檔名 H類型 I數量 J頁數
    //       K封面檔 L內頁檔 M備註 N需確認 O實際張數 P紙單價 Q單本金額 R總金額
    const matched = rows.filter(r => (r[18] || '').toString().trim().toUpperCase() === code);

    // 依訂單編號分組
    const map = new Map();
    matched.forEach(r => {
      if (!map.has(r[0])) {
        map.set(r[0], {
          orderId: r[0], timestamp: r[1], customer: r[2],
          room: r[3], teacher: r[4], pickup: r[5], note: r[12], items: [],
        });
      }
      map.get(r[0]).items.push({
        name: r[6], type: r[7],
        qty: Number(r[8]) || 0, pages: Number(r[9]) || 0,
        fileCount: (r[10] ? r[10].split(' | ').length : 0) + (r[11] ? r[11].split(' | ').length : 0),
      });
    });
    const orders = Array.from(map.values())
      .sort((x, y) => new Date(y.timestamp) - new Date(x.timestamp))
      .slice(0, 30);

    return res.status(200).json({ success: true, order: orders[0] || null, orders });

  } catch (err) {
    console.error('Track error:', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}
