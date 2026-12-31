// routes/admin.js
const express = require('express');
const QRCode = require('qrcode');
const { S3Client, GetObjectCommand, PutObjectCommand, ListObjectsV2Command } = require('@aws-sdk/client-s3');
const { v4: uuidv4 } = require('uuid');
const crypto = require('crypto');
const multer = require('multer'); // ★ 追加
const path = require('path'); // ★ 追加
const { retryOnConflict, unchangedSince } = require('../conditionalWrite');
const router = express.Router();

// S3 クライアント
const s3 = new S3Client({ region: process.env.AWS_REGION || 'ap-northeast-1' });
const BUCKET_NAME = process.env.STAMP_BUCKET;
const STAMP_FILE = 'stamp-names.json';

// Multer設定（メモリストレージ）
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024 // 5MB
  },
  fileFilter: (req, file, cb) => {
    const allowedTypes = /jpeg|jpg|png|gif|svg/;
    const extname = allowedTypes.test(path.extname(file.originalname).toLowerCase());
    const mimetype = allowedTypes.test(file.mimetype);
    
    if (mimetype && extname) {
      return cb(null, true);
    } else {
      cb(Object.assign(new Error('画像ファイル（JPEG, PNG, GIF, SVG）のみアップロード可能です'), { status: 400 }));
    }
  }
});

// async ルートの例外を末尾のエラー処理へ渡す
const wrap = (handler) => (req, res, next) => handler(req, res, next).catch(next);

// スタンプ設定を読み込む
// ファイルがない（新規環境の）場合だけ空とみなす。通信エラー等は例外のまま上げ、
// 登録済みの団体を空データで上書きしないようにする
async function loadStamps() {
  let data;
  try {
    data = await s3.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: STAMP_FILE }));
  } catch (err) {
    if (err.name !== 'NoSuchKey') throw err;
    return { stamps: {}, etag: null };
  }
  return { stamps: JSON.parse(await data.Body.transformToString()), etag: data.ETag };
}

// スタンプ設定を更新する。change は最新の設定を受け取って書き換える関数で、
// false を返すと保存しない（競合時は複数回呼ばれる）
function updateStamps(change) {
  return retryOnConflict(async () => {
    const { stamps, etag } = await loadStamps();
    if (change(stamps) === false) return false;

    await s3.send(new PutObjectCommand({
      Bucket: BUCKET_NAME,
      Key: STAMP_FILE,
      Body: JSON.stringify(stamps, null, 2),
      ContentType: 'application/json',
      ...unchangedSince(etag)
    }));
    return true;
  });
}

// 管理トップ
router.get('/', wrap(async (req, res) => {
  const { stamps } = await loadStamps();
  const proto = req.get('x-forwarded-proto') || req.protocol;
  const baseUrl = `${proto}://${req.get('host')}`;
  res.render('admin/index', { stamps, baseUrl });
}));

// QRコード一覧
router.get('/qrcodes', wrap(async (req, res) => {
  const proto = req.get('x-forwarded-proto') || req.protocol;
  const baseUrl = `${proto}://${req.get('host')}`;
  const { stamps } = await loadStamps();
  const qrList = Object.keys(stamps).map(id => ({
    id,
    name: stamps[id].name,
    hash: stamps[id].hash,
    url: `${baseUrl}/stamp/${stamps[id].hash}`,
    qr: null,
  }));

  for (const item of qrList) {
    item.qr = await QRCode.toDataURL(item.url);
  }

  res.render('admin/qrcodes', { qrList });
}));

// スタンプ名・ハッシュ更新
router.post('/qrcodes', express.urlencoded({ extended: true }), wrap(async (req, res) => {
  // 既存データに上書きし、フォームにない項目（hash / logo）は保持する
  await updateStamps((stamps) => {
    for (const id of Object.keys(stamps)) {
      const name = req.body[`name_${id}`];
      const hash = req.body[`hash_${id}`];
      if (name) stamps[id].name = name;
      if (hash) stamps[id].hash = hash;
    }
  });
  res.redirect('/admin/qrcodes');
}));

// スタンプ追加
router.post('/add-stamp', wrap(async (req, res) => {
  const { name } = req.body;
  if (!name) return res.status(400).send('スタンプ名が必要です');

  const newId = uuidv4();
  const hash = crypto.randomBytes(16).toString('hex');

  await updateStamps((stamps) => {
    stamps[newId] = {
      name,
      hash,
      logo: null // 初期状態ではロゴなし
    };
  });
  res.redirect('/admin');
}));

// アイコンアップロード
router.post('/upload-icon/:stampId', upload.single('icon'), wrap(async (req, res) => {
  const { stampId } = req.params;

  if (!req.file) {
    return res.status(400).send('ファイルが選択されていません');
  }

  const { stamps: current } = await loadStamps();
  if (!current[stampId]) {
    return res.status(404).send('スタンプが見つかりません');
  }

  // ファイル名を生成（元の拡張子を保持）
  const ext = path.extname(req.file.originalname);
  const fileName = `${stampId}${ext}`;

  // S3にアップロード
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET_NAME,
    Key: `logos/${fileName}`,
    Body: req.file.buffer,
    ContentType: req.file.mimetype
  }));

  await updateStamps((stamps) => {
    if (!stamps[stampId]) return false;
    stamps[stampId].logo = fileName;
  });
  res.redirect('/admin');
}));

// アイコン削除
router.post('/delete-icon/:stampId', wrap(async (req, res) => {
  const { stampId } = req.params;

  const updated = await updateStamps((stamps) => {
    if (!stamps[stampId]) return false;
    stamps[stampId].logo = null;
  });
  if (!updated) return res.status(404).send('スタンプが見つかりません');
  res.redirect('/admin');
}));

// 統計ページ
router.get('/statistics', async (req, res) => { // ★ adminAuth を削除（すでに app.use で適用されている）
  try {
    const { dateFrom, dateTo } = req.query;
    
    // 日付フィルター用の範囲を設定
    let fromDate = dateFrom ? new Date(dateFrom + 'T00:00:00Z') : null;
    let toDate = dateTo ? new Date(dateTo + 'T23:59:59Z') : null;
    
    const { stamps: allStamps } = await loadStamps();
    
    // S3からすべてのユーザースタンプファイルを取得
    const listCommand = new ListObjectsV2Command({
      Bucket: BUCKET_NAME,
      Prefix: 'user-stamps/'
    });
    
    const listResponse = await s3.send(listCommand);
    const userFiles = listResponse.Contents || [];
    
    // 統計データの初期化
    const statistics = {
      totalUsers: 0,
      stampStats: {},
      dailyStats: {},
      completionRate: 0,
      totalAcquisitions: 0
    };
    
    // 各スタンプの統計を初期化
    Object.keys(allStamps).forEach(stampId => {
      statistics.stampStats[stampId] = {
        name: allStamps[stampId].name,
        count: 0,
        percentage: 0,
        acquisitions: []
      };
    });
    
    // 各ユーザーのデータを集計
    let completedUsers = 0;
    let usersInPeriod = new Set();
    
    for (const file of userFiles) {
      try {
        const userData = await s3.send(new GetObjectCommand({
          Bucket: BUCKET_NAME,
          Key: file.Key
        }));
        
        const chunks = [];
        for await (const chunk of userData.Body) {
          chunks.push(chunk);
        }
        const userStampData = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        
        const stamps = Array.isArray(userStampData) 
          ? userStampData.map(id => ({ stampId: id, acquiredAt: null }))
          : userStampData.stamps;
        
        // 期間フィルター適用
        const filteredStamps = stamps.filter(stamp => {
          if (!stamp.acquiredAt) return !fromDate && !toDate;
          const acquiredDate = new Date(stamp.acquiredAt);
          
          if (fromDate && acquiredDate < fromDate) return false;
          if (toDate && acquiredDate > toDate) return false;
          return true;
        });
        
        // フィルター期間内にスタンプを取得したユーザーをカウント
        if (filteredStamps.length > 0) {
          usersInPeriod.add(userStampData.userId || file.Key);
        }
        
        // 全スタンプ取得済みユーザーをカウント
        if (filteredStamps.length === Object.keys(allStamps).length) {
          completedUsers++;
        }
        
        // 各スタンプの取得数をカウント
        filteredStamps.forEach(stamp => {
          if (statistics.stampStats[stamp.stampId]) {
            statistics.stampStats[stamp.stampId].count++;
            statistics.totalAcquisitions++;
            
            if (stamp.acquiredAt) {
              const date = new Date(stamp.acquiredAt).toISOString().split('T')[0];
              statistics.dailyStats[date] = (statistics.dailyStats[date] || 0) + 1;
              statistics.stampStats[stamp.stampId].acquisitions.push({
                date: stamp.acquiredAt,
                userId: userStampData.userId
              });
            }
          }
        });
      } catch (err) {
        console.error(`Error processing ${file.Key}:`, err);
      }
    }
    
    // 期間内のアクティブユーザー数を設定
    statistics.totalUsers = (fromDate || toDate) ? usersInPeriod.size : userFiles.length;
    
    // パーセンテージを計算
    Object.keys(statistics.stampStats).forEach(stampId => {
      statistics.stampStats[stampId].percentage = 
        statistics.totalUsers > 0 
          ? ((statistics.stampStats[stampId].count / statistics.totalUsers) * 100).toFixed(1)
          : 0;
    });
    
    statistics.completionRate = 
      statistics.totalUsers > 0 
        ? ((completedUsers / statistics.totalUsers) * 100).toFixed(1)
        : 0;
    
    res.render('admin-statistics', { 
      statistics, 
      allStamps,
      dateFrom: dateFrom || '',
      dateTo: dateTo || ''
    });
  } catch (err) {
    console.error('Statistics error:', err);
    res.status(500).send('集計エラー');
  }
});

// 管理画面のエラー処理
router.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  // 選択したファイルの問題（形式違い・サイズ超過）
  if (err.status === 400) return res.status(400).send(err.message);
  if (err instanceof multer.MulterError) {
    return res.status(400).send(`ファイルをアップロードできません: ${err.message}`);
  }

  console.error(`${req.method} ${req.originalUrl} failed`, err);
  res.status(503).send(req.method === 'GET'
    ? '読み込めませんでした。少し待ってから開き直してください。'
    : '処理に失敗しました。変更は保存していません。少し待ってから、もう一度お試しください。');
});

module.exports = router;