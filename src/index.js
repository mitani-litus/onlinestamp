// src/index.js
const express = require('express');
const path = require('path');
const cookieParser = require('cookie-parser');
const { S3Client, GetObjectCommand, PutObjectCommand } = require('@aws-sdk/client-s3');

const adminRoutes = require('./routes/admin');
const adminAuth = require('./middleware/adminAuth');
const userCookie = require('./middleware/userCookie');

// S3 設定
const s3 = new S3Client({ region: 'ap-northeast-1' });
const BUCKET_NAME = process.env.STAMP_BUCKET;
const STAMP_FILE = 'stamp-names.json';
const PORT = process.env.PORT || 3000;

// ★ app の定義を最初に移動
const app = express();

// ★ trust proxy と baseUrlFull の設定
app.set('trust proxy', true);
app.use((req, res, next) => {
  const proto = req.get('x-forwarded-proto') || req.protocol || 'https';
  const host =
   req.get('x-forwarded-host') ||
   req.get('host') ||
   (req.headers && (req.headers['x-forwarded-host'] || req.headers.host));
   req.baseUrlFull = `${proto}://${host}`;
  next();
});

// ミドルウェア
app.use(express.json());
app.use(express.urlencoded({ extended: true })); 
app.use(cookieParser());
app.use(userCookie);
app.use(express.static(path.join(__dirname, '../public')));
app.set('views', path.join(__dirname, '../views'));
app.set('view engine', 'ejs');

// debug
app.locals.compileDebug = true;
app.locals.rmWhitespace = false;

// 管理画面認証
app.use('/admin', adminAuth, adminRoutes);

// async ルートの例外を共通のエラー処理へ渡す
const wrap = (handler) => (req, res, next) => handler(req, res, next).catch(next);

// S3 から JSON 読み込み
// 読み込めないときは例外にする（空データとして扱うと「無効なQR」等の誤表示になる）
async function loadJsonFromS3(key) {
  const data = await s3.send(new GetObjectCommand({ Bucket: BUCKET_NAME, Key: key }));
  return JSON.parse(await streamToString(data.Body));
}

// S3からユーザースタンプデータを読み込み
// 「データがない」場合だけ初期構造を返す。通信エラー等は例外のまま上げ、
// 取得済みスタンプを空データで上書きしないようにする
async function loadUserStamps(userId) {
  const now = new Date().toISOString();
  let data;
  try {
    data = await s3.send(new GetObjectCommand({
      Bucket: BUCKET_NAME,
      Key: `user-stamps/${userId}.json`
    }));
  } catch (err) {
    if (err.name !== 'NoSuchKey') throw err;
    return {
      stampData: { userId, stamps: [], createdAt: now, updatedAt: now },
      etag: null
    };
  }

  const content = JSON.parse(await data.Body.transformToString());

  // 旧形式（配列）から新形式への自動移行
  const stampData = Array.isArray(content)
    ? {
        userId,
        stamps: content.map(stampId => ({
          stampId,
          stampName: null,
          acquiredAt: now,
          location: null
        })),
        createdAt: now,
        updatedAt: now
      }
    : content;

  return { stampData, etag: data.ETag };
}

// S3にユーザースタンプデータを保存
// 読み込み後に別のリクエストが更新していた場合は保存せずエラーになる
async function saveUserStamps(userId, stampData, etag) {
  stampData.updatedAt = new Date().toISOString();
  await s3.send(new PutObjectCommand({
    Bucket: BUCKET_NAME,
    Key: `user-stamps/${userId}.json`,
    Body: JSON.stringify(stampData, null, 2),
    ContentType: "application/json",
    ...(etag ? { IfMatch: etag } : { IfNoneMatch: '*' })
  }));
}

// 他のリクエストとの競合による保存失敗か
function isWriteConflict(err) {
  return ['PreconditionFailed', 'ConditionalRequestConflict'].includes(err.name)
    || [409, 412].includes(err.$metadata?.httpStatusCode);
}

// スタンプを1つ記録する。競合したら最新データを読み直してやり直す
const MAX_SAVE_ATTEMPTS = 6;
async function collectStamp(userId, stampId, stampName) {
  for (let attempt = 1; ; attempt++) {
    const { stampData, etag } = await loadUserStamps(userId);
    if (getUserStampIds(stampData).includes(stampId)) return;

    stampData.stamps.push({
      stampId,
      stampName,
      acquiredAt: new Date().toISOString(),
      location: null
    });

    try {
      await saveUserStamps(userId, stampData, etag);
      return;
    } catch (err) {
      if (!isWriteConflict(err) || attempt >= MAX_SAVE_ATTEMPTS) throw err;
      await new Promise(resolve => setTimeout(resolve, Math.random() * 100 * attempt));
    }
  }
}

// スタンプIDの配列を取得（後方互換性のため）
function getUserStampIds(stampData) {
  return stampData.stamps.map(s => s.stampId);
}

// ReadableStream -> String
function streamToString(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', chunk => chunks.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
  });
}

// QRコードのハッシュからスタンプを探す
async function findStampByHash(hash) {
  const stamps = await loadJsonFromS3(STAMP_FILE);
  const stampId = Object.keys(stamps).find(id => stamps[id].hash === hash);
  return stampId ? { stampId, stampName: stamps[stampId].name } : null;
}

// スタンプページ
// ここでは記録しない。アプリの事前表示や安全確認によるアクセスを数えないよう、
// 画面が開いてから /collect で記録する
app.get('/stamp/:hash', wrap(async (req, res) => {
  const stamp = await findStampByHash(req.params.hash);
  if (!stamp) return res.status(404).send("Invalid stamp");

  res.set('Cache-Control', 'no-store');
  res.render('stamp', { ...stamp, collectUrl: `/stamp/${encodeURIComponent(req.params.hash)}/collect` });
}));

// スタンプの記録
app.post('/stamp/:hash/collect', wrap(async (req, res) => {
  const stamp = await findStampByHash(req.params.hash);
  if (!stamp) return res.status(404).send("Invalid stamp");

  // Cookieを保存できないブラウザでは、記録しても次のスタンプとつながらない
  if (!req.cookies.userId) {
    return res.status(400).json({ error: 'cookie-required' });
  }

  await collectStamp(req.userId, stamp.stampId, stamp.stampName);

  // JavaScript が無効な場合のフォーム送信は一覧へ移動
  if (req.body.form) return res.redirect(303, '/my-stamps');
  res.json({ ok: true });
}));

// 獲得スタンプ一覧
app.get('/my-stamps', wrap(async (req, res) => {
  const allStamps = await loadJsonFromS3(STAMP_FILE);

  // ユーザー取得済みスタンプをS3から取得
  const { stampData: userStampData } = await loadUserStamps(req.userId);
  const userStampIds = getUserStampIds(userStampData);

  // 全スタンプを基準に「取得済みかどうか」を判定
  const stamps = Object.keys(allStamps).map(key => {
    const acquired = userStampIds.includes(key);
    return {
      id: key,
      name: allStamps[key].name,
      logo: acquired ? `/logos/${key}` : null,
      acquired
    };
  });

  res.render('my-stamps', { stamps, allStamps });
}));

// トップページ
app.get('/', wrap(async (req, res) => {
  const stampNames = await loadJsonFromS3(STAMP_FILE);

  // ユーザー取得済みスタンプをS3から取得
  const { stampData: userStampData } = await loadUserStamps(req.userId);
  const userStampIds = getUserStampIds(userStampData);

  // 全スタンプを基準に「取得済みかどうか」を判定
  const stamps = Object.keys(stampNames).map(key => {
    const acquired = userStampIds.includes(key);
    return {
      id: key,
      name: stampNames[key].name,
      logo: acquired ? `/logos/${key}` : null,
      acquired
    };
  });

  res.render('index', {
    message: 'ようこそスタンプラリーへ！',
    stamps,
    allStamps: stampNames,
    baseUrl: req.baseUrlFull
  });
}));


// 画像配信用ルート
app.get('/logos/:id', wrap(async (req, res) => {
  const allStamps = await loadJsonFromS3(STAMP_FILE);
  const id = String(req.params.id);

  if (!allStamps[id] || !allStamps[id].logo) {
    return res.status(404).send('Logo not found');
  }

  const key = `logos/${allStamps[id].logo}`;

  try {
    const command = new GetObjectCommand({ Bucket: BUCKET_NAME, Key: key });
    const response = await s3.send(command);

    res.setHeader('Content-Type', response.ContentType || 'image/png');
    response.Body.pipe(res);
  } catch (err) {
    console.error('Error fetching logo:', err);
    res.status(500).send('Error fetching logo');
  }
}));

// 会場マップ配信用ルート
app.get('/map', async (req, res) => {
  const key = 'map.png';

  try {
    const command = new GetObjectCommand({ 
      Bucket: BUCKET_NAME,
      Key: key 
    });
    const response = await s3.send(command);

    res.setHeader('Content-Type', response.ContentType || 'image/png');
    response.Body.pipe(res);
  } catch (err) {
    console.error('Error fetching map:', err);
    res.status(404).send('Map not found');
  }
});

// 共通のエラー処理
app.use((err, req, res, next) => {
  console.error(`${req.method} ${req.path} failed`, err);
  if (res.headersSent) return next(err);
  if (req.method === 'POST' && !req.body?.form) return res.status(503).json({ error: 'unavailable' });
  res.status(503).render('error');
});

module.exports = app;