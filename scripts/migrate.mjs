// supabase/migrations/*.sql のうち、まだ当てていないものだけを番号順に適用する。
//
// これまでマイグレーションはSupabaseの画面から手で流していた。手順として脆く、
// 「先に適用してください」という受け渡しが毎回発生し、適用を忘れたままスクレイパーが
// 走ると未知の列を PostgREST が拒否して全INSERTが失敗する。このスクリプトは
// main への push で自動実行され、その受け渡し自体を無くすためのもの。
//
// 適用済みかどうかは public.schema_migrations に記録する。ファイル名が主キーで、
// 内容のSHA-256も一緒に持つ。既に適用したファイルが後から書き換えられた場合、
// DBの実態とリポジトリの内容が黙って食い違うことになるので、そこは失敗させる。
//
// 使い方:
//   node migrate.mjs                    未適用のものを適用する
//   node migrate.mjs --dry-run          何が適用されるかだけ出す(DBは変更しない)
//   node migrate.mjs --baseline <file>  <file> までを「適用済み」として記録だけする
//                                       (SQLは実行しない。手で流した過去分の引き継ぎ用)
//
// 接続には SUPABASE_DB_URL が要る。PostgREST 用の SUPABASE_URL とは別物で、
// Postgres への直接接続文字列(パスワード入り)。DDLを流すため Session pooler
// 側の文字列を使うこと — 詳細は README の「マイグレーションの自動適用」を参照。

import { readdir, readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.join(SCRIPT_DIR, '..', 'supabase', 'migrations');
const SUPABASE_CA_PATH = path.join(SCRIPT_DIR, '..', 'supabase', 'certs', 'prod-ca-2021.crt');

// SUPABASE_DB_URL は接続文字列を丸ごと入れても、パスワードだけを入れてもよい。
// 画面での「[YOUR-DATABASE-PASSWORD] を [ ] ごと置き換える」が手作業では崩れやすいため、
// 下の normalizeDatabaseUrl で形を整えてから使う(値はログに出さない)。
const DEFAULT_DB_USER = 'postgres.noiipcsglzhsdjrgjpet';
const DEFAULT_DB_HOST = 'aws-0-ap-northeast-2.pooler.supabase.com:5432';
const DATABASE_URL = normalizeDatabaseUrl(process.env.SUPABASE_DB_URL);

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const baselineIndex = args.indexOf('--baseline');
const baselineUpTo = baselineIndex >= 0 ? args[baselineIndex + 1] : null;

if (baselineIndex >= 0 && !baselineUpTo) {
  console.error('--baseline にはファイル名が要る (例: --baseline 0006_product_id_include_price_group.sql)');
  console.error('どこまでを適用済みとみなすかは推測できないので、明示してもらう。');
  process.exit(1);
}

if (!DATABASE_URL && !dryRun) {
  console.error('SUPABASE_DB_URL が設定されていない。');
  console.error('Supabase の Project Settings → Database → Connection string → Session pooler の文字列を使う。');
  process.exit(1);
}

const checksumOf = (sql) => createHash('sha256').update(sql, 'utf8').digest('hex');

async function loadMigrations() {
  const entries = await readdir(MIGRATIONS_DIR);
  // ファイル名の先頭が連番なので、単純な文字列順がそのまま適用順になる。
  const files = entries.filter((name) => name.endsWith('.sql')).sort();
  const migrations = [];
  for (const filename of files) {
    const sql = await readFile(path.join(MIGRATIONS_DIR, filename), 'utf-8');
    migrations.push({ filename, sql, checksum: checksumOf(sql) });
  }
  return migrations;
}

// 適用済みの記録そのものを置く場所なので、これだけは schema_migrations の管理外。
async function ensureLedger(client) {
  await client.query(`
    create table if not exists public.schema_migrations (
      filename text primary key,
      checksum text not null,
      applied_at timestamptz not null default now()
    )
  `);
  // 公開スキーマに置くので、匿名キーから読めないよう RLS を有効にしておく(ポリシーは作らない)。
  // スクリプトは postgres 接続なので影響なし。作り直したときに Supabase の
  // rls_disabled_in_public 警告が再発しないようにするため(Issue #137)。
  await client.query('alter table public.schema_migrations enable row level security');
}

async function fetchApplied(client) {
  const { rows } = await client.query('select filename, checksum from public.schema_migrations');
  return new Map(rows.map((row) => [row.filename, row.checksum]));
}

// 1ファイル = 1トランザクション。SQLの適用と「適用した」という記録が同時に成立
// するか、どちらも成立しないかのどちらかにする。途中で落ちた時に、当たっているのに
// 未適用として記録されている(あるいはその逆)状態を作らないため。
// マイグレーション側で BEGIN/COMMIT を書かないこと。
async function applyMigration(client, migration) {
  await client.query('begin');
  try {
    await client.query(migration.sql);
    await client.query(
      'insert into public.schema_migrations (filename, checksum) values ($1, $2)',
      [migration.filename, migration.checksum]
    );
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  }
}

function reportDrift(drifted) {
  console.error('');
  console.error('適用済みのマイグレーションが、リポジトリ側で書き換えられている:');
  for (const { filename, applied, current } of drifted) {
    console.error(`  ${filename}`);
    console.error(`    DBに適用した時点: ${applied}`);
    console.error(`    いまのファイル  : ${current}`);
  }
  console.error('');
  console.error('既に当たったSQLを書き換えても、DBの実態は変わらない。リポジトリとDBが');
  console.error('黙って食い違ったままになるので、ここで止める。');
  console.error('変更したい場合は、そのファイルを戻して新しい番号のマイグレーションを追加すること。');
}

async function main() {
  const migrations = await loadMigrations();
  console.log(`${migrations.length} 件のマイグレーションファイルを検出`);

  if (dryRun && !DATABASE_URL) {
    console.log('(SUPABASE_DB_URL 未設定のため、ファイル一覧のみ)');
    for (const m of migrations) console.log(`  ${m.filename}`);
    return;
  }

  // 接続文字列の形だけを点検する(値そのものは出さない)。パスワード欄の貼り忘れや、
  // URLで特別な意味を持つ文字の混入は、pg からは分かりにくいエラーになるため先に止める。
  const problem = describeConnectionStringProblem(DATABASE_URL);
  if (problem) {
    console.error(`SUPABASE_DB_URL の形に問題がある: ${problem}`);
    process.exitCode = 1;
    return;
  }

  const client = new pg.Client({
    connectionString: DATABASE_URL,
    // 接続文字列が明示的にSSLを切っている場合だけ切る。それ以外は証明書を検証する
    // (検証を無効化する逃げ道は用意しない — 失敗したら README の接続文字列の項を見る)。
    // Supabase の Postgres / pooler の証明書は Supabase 独自のルートCAで署名されていて、
    // Node 標準の信頼ストアには入っていない。ダッシュボードの Database Settings →
    // SSL configuration で配布されている prod-ca-2021.crt を同梱し、それで検証する。
    ssl: /[?&]sslmode=disable(&|$)/.test(DATABASE_URL)
      ? false
      : { rejectUnauthorized: true, ca: readFileSync(SUPABASE_CA_PATH, 'utf8') },
  });
  await client.connect();

  try {
    await ensureLedger(client);
    const applied = await fetchApplied(client);

    // 記録が空っぽ(初回)のときだけ、INITIAL_BASELINE までを「手で適用済み」として
    // 記録してから続ける。ワークフローを入れる前に手で流した分を流し直さないため。
    // 記録が1件でもあれば何もしない。
    const initialBaseline = process.env.INITIAL_BASELINE;
    if (!baselineUpTo && initialBaseline && applied.size === 0) {
      const cutoff = migrations.findIndex((m) => m.filename === initialBaseline);
      if (cutoff < 0) {
        console.error(`INITIAL_BASELINE に指定された ${initialBaseline} が supabase/migrations/ に無い`);
        process.exitCode = 1;
        return;
      }
      for (const migration of migrations.slice(0, cutoff + 1)) {
        await client.query(
          'insert into public.schema_migrations (filename, checksum) values ($1, $2)',
          [migration.filename, migration.checksum]
        );
        applied.set(migration.filename, migration.checksum);
        console.log(`  初回の引き継ぎ・記録のみ (SQLは実行しない): ${migration.filename}`);
      }
    }

    if (baselineUpTo) {
      const cutoff = migrations.findIndex((m) => m.filename === baselineUpTo);
      if (cutoff < 0) {
        console.error(`--baseline に指定された ${baselineUpTo} が supabase/migrations/ に無い`);
        process.exitCode = 1;
        return;
      }
      let recorded = 0;
      for (const migration of migrations.slice(0, cutoff + 1)) {
        if (applied.has(migration.filename)) continue;
        await client.query(
          'insert into public.schema_migrations (filename, checksum) values ($1, $2)',
          [migration.filename, migration.checksum]
        );
        console.log(`  記録のみ (SQLは実行しない): ${migration.filename}`);
        recorded++;
      }
      console.log(`baseline 完了: ${recorded} 件を適用済みとして記録した`);
      return;
    }

    const drifted = [];
    const pending = [];
    for (const migration of migrations) {
      const appliedChecksum = applied.get(migration.filename);
      if (appliedChecksum === undefined) pending.push(migration);
      else if (appliedChecksum !== migration.checksum) {
        drifted.push({ filename: migration.filename, applied: appliedChecksum, current: migration.checksum });
      }
    }

    if (drifted.length > 0) {
      reportDrift(drifted);
      process.exitCode = 1;
      return;
    }

    if (pending.length === 0) {
      console.log('未適用のマイグレーションは無し');
      return;
    }

    console.log(`未適用: ${pending.length} 件`);
    for (const migration of pending) console.log(`  ${migration.filename}`);

    if (dryRun) {
      console.log('--dry-run のため適用しない');
      return;
    }

    for (const migration of pending) {
      process.stdout.write(`適用中 ${migration.filename} ... `);
      await applyMigration(client, migration);
      console.log('OK');
    }
    console.log(`${pending.length} 件を適用した`);
    // 公開ページの「軽いデータ」(site_snapshot、0022)は price_events から作るので、マイグレーションで
    // 記録を書き換えたときに古いまま残らないよう作り直す。関数がまだ無ければ何もしない。失敗しても適用は成功扱い。
    try {
      const { rows } = await client.query("select to_regprocedure('public.refresh_site_snapshot()') is not null as ok");
      if (rows[0]?.ok) {
        const res = await client.query('select public.refresh_site_snapshot() as r');
        console.log(`軽いデータ(site_snapshot)を作り直した: ${JSON.stringify(res.rows[0]?.r)}`);
      }
    } catch (err) {
      console.log(`::warning title=site-snapshot::軽いデータの作り直しに失敗: ${err.message}`);
    }
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((err) => {
  console.error(`マイグレーションに失敗: ${err.message}`);
  if (err.code) console.error(`  Postgres エラーコード: ${err.code}`);
  if (/self.signed|certificate/i.test(err.message)) {
    console.error('  TLS証明書の検証に失敗している。Session pooler の接続文字列を使っているか確認すること。');
  }
  process.exit(1);
});

function describeConnectionStringProblem(url) {
  if (/\s/.test(url)) return '空白や改行が混ざっている(コピー時の余分な文字を消す)';
  if (url.includes('[') || url.includes(']')) return '[ ] が残っている(見本の [YOUR-DATABASE-PASSWORD] のまま。Secret はパスワードだけを入れてもよい)';
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return 'URLとして読めない(postgresql:// で始まる接続文字列を丸ごと入れる)';
  }
  if (!/^postgres(ql)?:$/.test(parsed.protocol)) return 'postgresql:// で始まっていない';
  if (!parsed.username) return 'ユーザー名(postgres.xxxx)が無い';
  if (!parsed.password) return 'パスワードが入っていない(ユーザー名の後ろの「:」と「@」の間が空)';
  if (!parsed.hostname.endsWith('.supabase.com')) return 'ホスト名が Supabase のものではない(# / ? を含むパスワードは %23 %2F %3F に置き換える)';
  return null;
}

function normalizeDatabaseUrl(raw) {
  if (!raw) return raw;
  const value = raw.trim();
  const placeholder = '[YOUR-DATABASE-PASSWORD]';
  const cleanPassword = (pw) => {
    let p = pw.split(placeholder).join('');
    if (p.startsWith('[') && p.endsWith(']')) p = p.slice(1, -1);
    try { p = decodeURIComponent(p); } catch { /* % を含む生のパスワードはそのまま */ }
    return p;
  };
  // パスワードだけが入っている場合は、このプロジェクトの Session pooler の文字列を組み立てる
  if (!/^postgres(ql)?:\/\//.test(value)) {
    const pw = cleanPassword(value);
    if (!pw) return value;
    console.log('SUPABASE_DB_URL はパスワードのみ。Session pooler の接続文字列を組み立てて使う');
    return `postgresql://${DEFAULT_DB_USER}:${encodeURIComponent(pw)}@${DEFAULT_DB_HOST}/postgres`;
  }
  // 接続文字列の場合、パスワード部分(最初の「ユーザー名:」から最後の「@」まで)を整える
  const m = value.match(/^(postgres(?:ql)?:\/\/[^:/@]+:)(.*)@([^@]+)$/);
  if (!m) return value;
  const [, head, rawPw, tail] = m;
  const pw = cleanPassword(rawPw);
  if (!pw) return value;
  const fixed = `${head}${encodeURIComponent(pw)}@${tail}`;
  if (fixed !== value) console.log('SUPABASE_DB_URL のパスワード部分を整えて使う([ ] や見本の文字を除去・記号をエンコード)');
  return fixed;
}
