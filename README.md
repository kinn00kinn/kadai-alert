# kadai-alert

Moodleの抜き打ちテスト検知！

**Project page:** https://kinn-kinn.com/projects/kadai-alert/

Moodle の dashboard を Chromium で開きっぱなしにし、指定秒数ごとにリロードして、表示テキストに変化があったらアラームを出す簡易監視ツールです。

## できること

- Chromium を起動して Moodle dashboard を表示
- 初回だけ手動ログインすれば、以後は `.profile/` にセッションを保存
- 60 秒ごとに dashboard をリロード
- 指定した領域の表示テキストを前回スナップショットと比較
- 変化があったら以下で通知
  - ターミナルのベル音
  - Chromium 内の Web Audio アラート音
  - OS のデスクトップ通知 macOS / Windows / Linux 可能な範囲
  - `last-change.txt` に差分保存

## セットアップ

### 1. Node.js を入れる

Node.js 18 以上が必要です。

### 2. 依存関係を入れる

```bash
cd kadai-alert
npm install
npm run install-browser
```

### 3. 設定ファイルを作る

```bash
Copy-Item config.example.json config.json
```

`config.json` の `moodleUrl` を自分の Moodle dashboard URL に変えてください。

例：

```json
{
  "moodleUrl": "https://moodle.example.ac.jp/my/",
  "intervalSeconds": 60,
  "watchSelector": "body"
}
```

## 起動

```bash
npm start
```

起動時には、Chromium が開くことと通知時に音が鳴ることについて、ターミナルで 1 回確認が出ます。周囲に見られたくない画面や、突然鳴ると困る音がある環境では使わないでください。

初回は Chromium が開くので、Moodle に手動ログインしてください。ログイン後、dashboard が表示された状態でそのまま待つと監視が始まります。

## 誤検知を減らすコツ

Moodle の dashboard には「最終アクセス」「オンラインユーザー」「時刻」など、テストと関係ない変化が混じることがあります。誤検知が多い場合は、`watchSelector` を dashboard のコース一覧や通知欄だけに絞ってください。

例：

```json
{
  "watchSelector": "#page-content",
  "ignorePatterns": [
    "\\b\\d{1,2}:\\d{2}(:\\d{2})?\\b",
    "最終アクセス[^\\n]*",
    "Last access[^\\n]*"
  ]
}
```

ブラウザで対象欄を右クリック → 検証 で CSS セレクタを調べられます。

## 停止

ターミナルで `Ctrl+C`。

## 注意

- 1分ごとのリロードでも、学校・大学の Moodle 利用規約やサーバー負荷ポリシーに従ってください。
- 起動時に Chromium が前面に出ます。作業中の画面共有や対面環境では注意してください。
- 変化を検知すると、ターミナルベル音とブラウザ内アラート音、OS 通知音が鳴ることがあります。静かな場所では音量や通知設定に注意してください。
- ログインID・パスワードは保存しません。Chromium の通常セッション情報だけを `.profile/` に保存します。
- `.profile/` にはログイン済みセッションが残るので、共有PCでは使わないでください。
