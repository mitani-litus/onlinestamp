// 読み込み → 変更 → 保存の間に別のリクエストが更新した場合に、
// 最新データを読み直してやり直すための共通処理
const MAX_ATTEMPTS = 6;

// S3 の条件付き書き込みが、他の更新との競合で失敗したか
function isWriteConflict(err) {
  return ['PreconditionFailed', 'ConditionalRequestConflict'].includes(err.name)
    || [409, 412].includes(err.$metadata?.httpStatusCode);
}

// attemptUpdate は「読み込みから保存まで」を1回分行う関数
async function retryOnConflict(attemptUpdate) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await attemptUpdate();
    } catch (err) {
      if (!isWriteConflict(err) || attempt >= MAX_ATTEMPTS) throw err;
      await new Promise(resolve => setTimeout(resolve, Math.random() * 100 * attempt));
    }
  }
}

// 読み込んだ時点から変わっていない場合だけ保存する条件
function unchangedSince(etag) {
  return etag ? { IfMatch: etag } : { IfNoneMatch: '*' };
}

module.exports = { retryOnConflict, unchangedSince };
