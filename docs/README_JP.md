<p align="center">
  <img src="../assets/monet_icon.png" alt="Monet" width="120">
</p>

<h1 align="center">Monet</h1>

<p align="center">
  <img src="https://img.shields.io/badge/version-0.0.1--beta-blue" alt="Version">
  <img src="https://img.shields.io/badge/Claude_Code-専用-orange" alt="Claude Code 専用">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="License">
</p>

<p align="center">
  <strong><a href="../README.md">English</a></strong> | <strong><a href="README_KR.md">한국어</a></strong>
</p>

> Monet: The Claude Code Interface.
> ノードグラフベースのプロジェクトファイルビューア。Claude Codeのすべての活動をリアルタイムで追跡します。
> インストール後、設定不要。Neural Mapウィンドウを開くだけで動作します。

<video src="https://github.com/user-attachments/assets/de0eac8e-f581-440c-99fe-5ee00145aaa9" autoplay loop muted playsinline width="100%"></video>

Monetはワークスペース内の**すべてのClaude Codeセッション**を検知します。
VSCode Extension、ターミナルCLI、デスクトップアプリ — あなたのプロジェクトファイルに触れるClaudeは、すべてキャッチします。

---

## ダウンロード

> **Marketplace**: [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=studiodc14cc.monet)
>
> **要件**: VSCode 1.85+ / Cursor / Claude Codeがインストールされた環境
>
> **インストール後**: `Cmd+Shift+P` → `Monet: Show Neural Map` → 完了。

設定ファイルを触る必要はありません。Monetが`~/.claude/settings.json`にHTTP Hookを自動登録し、プロジェクトファイルをスキャンし、グラフを描画します。

---

## なぜ作ったのか

エージェント主導の開発が標準になりつつあります。

私は約6ヶ月前から直接コードを書いていません。
分かっています — まだ完全にそこには至っていない。自分でコードを読まなければならない場面はまだ少なくありません。
しかし方向性は明確です。私たちはますます多くのことをエージェントに委任するようになるでしょう。

ここに問題があります。

Claudeの対話セッションは数十行のテキストを連続で吐き出します。
実際にどのファイルを読み、何を修正したのか、一目で把握するのは困難です。
セッションが2つ同時に動くだけで、頭の中が混雑します。
3つ同時に走ったら？正直、祈るだけです。

Monetはこの問題を解決するために作られました。

コードそのものよりも**プロジェクト全体の構造**を。
Claudeの活動を直接スクロールするのではなく、**一目で分かるオーバーレイアニメーション**で。

今やボトルネックは私たち人間です。
Monetはエージェント開発環境における視覚的認知負荷を軽減する、最もエレガントな方法を提案します。

全員が同意するとは限りません。しかし、私たちは挑戦します。

---

## インターフェース

### Neural Map

<!-- TODO: フルマップ スクリーンショット -->

プロジェクトのすべてのファイルが[d3-force](https://d3js.org/d3-force)ベースの物理シミュレーション上に配置されます。
[Obsidian](https://obsidian.md)のグラフビューからインスピレーションを受けましたが、静的な構造可視化を超えて、リアルタイムAI活動オーバーレイを組み合わせたのがMonetの核心です。

ディレクトリはクラスター境界に、import関係はエッジで表現されます。

- **ノード** = ファイル。サイズはファイルサイズに比例。色はファイルタイプ別に区分。
- **クラスター** = ディレクトリ。ズームレベルに応じてラベルが自然に表示・非表示されます。
- **エッジ** = import/require関係。アクティブノードの1-hop隣接ノードはセッションカラーでティンティングされます。

### リアルタイム活動オーバーレイ

<!-- TODO: 活動オーバーレイ GIF -->

Claudeがファイルを読むとノードが光り、編集すると波紋が広がります。
ファイル間の移動は、パーティクルがトレイルに沿って流れる形で表現されます。

各セッションは固有の色を持ち、複数のセッションが同時に動作している時、誰がどこで作業しているかが直感的に分かります。

### セッションカード

<!-- TODO: セッションカード スクリーンショット -->

画面下部に浮かぶカードが現在のアクティブセッションを表示します。

- **ステータスアイコン**: 読み取り、編集、検索、ターミナル、thinking等、現在の動作をリアルタイム表示
- **モデル + トークン/コスト**: 使用モデル名、累積トークン数、推定USD費用
- **サブエージェント**: Explore、Plan等、Claudeが生成した子エージェントを表示
- **クリック**: そのセッションの活動エリアをNeural Map上にハイライト固定
- **ホバー**: 一時的なハイライト（マウスを離すと解除、ピン留め時は維持）

### セッションリプレイ

<!-- TODO: リプレイ GIF -->

終了したセッションの全活動を10秒のタイムラインに圧縮再生します。
セッションカードの再生ボタンを押すと、Claudeがどの順序でファイルを探索・修正したかを時系列で確認できます。

### ラッソ選択

`Cmd+ドラッグ`で複数のノードを一度に選択。
右クリックメニューでパスのコピー、コンテキストとしてコピー、一括オープンが可能です。

---

## アーキテクチャ

```
Claude Code (CLI / Extension / Desktop)
        │
        │ PostToolUse / SessionStart / SessionEnd
        ▼
┌─ Extension Host (Node.js) ──────────────┐
│                                          │
│  Hook Server ◄── HTTP POST (localhost)   │
│       │                                  │
│  JSONL Watcher ◄── ~/.claude/projects/   │
│       │                                  │
│  Graph Builder ◄── workspace files       │
│                                          │
└──────────── postMessage ─────────────────┘
                    │
                    ▼
┌─ WebView (React + PixiJS) ──────────────┐
│                                          │
│  Zustand Store ← 状態管理                │
│       │                                  │
│  d3-force (WebWorker) ← 物理シミュレーション │
│       │                                  │
│  PixiJS v8 Renderer ← 60fpsレンダリング  │
│                                          │
└──────────────────────────────────────────┘
```

### すべてのClaudeセッションを検知する方法

Monetは2つの経路でClaude活動を捕捉します。

**1. HTTP Hook Server**

Extensionの起動時に`~/.claude/settings.json`にHTTP Hookを自動登録します。
以降、そのPC上で起動される**すべてのClaude Codeセッション** — ターミナルCLI、VSCode Extension、デスクトップアプリ — がツールを使用するたびにMonetにイベントを送信します。

プロジェクトパスフィルタリングにより、現在のワークスペースと無関係なセッションのイベントは無視されます。
別のプロジェクトから開始されたセッションでも、このプロジェクトのファイルに触れれば検知されます。

**2. JSONL Watcher（フォールバック）**

Claude Codeは`~/.claude/projects/`配下にセッション別のJSONLファイルを書き込みます。
Hookが漏れた場合やExtensionより先に開始されたセッションについては、JSONLファイルの変更を監視してメタデータ（モデル名、最初のプロンプト、サブエージェント、トークン使用量）を補完します。

---

## 機能詳細

| 機能 | 説明 |
|------|------|
| **リアルタイム活動追跡** | Read, Edit, Write, Bash, Glob, Grep — すべてのツール使用をノード上に可視化 |
| **マルチセッション対応** | 同時実行中の複数Claudeセッションを色で区別 |
| **サブエージェント追跡** | Explore, Plan等の子エージェントの活動も親セッション配下に表示 |
| **セッションリプレイ** | JSONLベース10秒圧縮再生 |
| **トークン/コスト推定** | セッション別累積トークン、モデル別USD費用表示 |
| **編集コンフリクト検知** | 2セッション以上が同一ファイルを同時編集時に警告リング表示 |
| **権限待ちアラート** | Claudeがツール承認を待っている時に視覚的通知 |
| **ファイルツールチップ** | ノードホバーでファイルプレビュー、活動履歴、編集領域ハイライト |
| **ラッソ選択** | Cmd+ドラッグで複数選択 → パスコピー / 一括オープン |
| **LODシステム** | ズームレベルに応じて5段階でディテール自動調整 |
| **Gitステータス** | Modified, Staged, Untrackedファイルにラベル表示 |

---

## 既知の問題と今後の方向性

### Hooksベースのアーキテクチャについて

MonetはClaude CodeのHookシステム（`PostToolUse`、`SessionStart`、`SessionEnd`）に依存しています。
これはAnthropicが公式提供するAPIですが、将来のアップデートで動作が変更される可能性があります。

現在確認済み:
- Hookはセッション開始時にキャッシュされます。Monet Extensionを再起動しても、既に実行中のセッションはHook URLが更新されません。（JSONL Watcherがこれを補完します。）
- Hook応答タイムアウトは1秒に設定 — MonetはClaudeの作業速度に影響を与えません。
- 既存セッションのパフォーマンスへの影響はありません。Hookはnon-blocking observerパターンで動作します。

AnthropicのHook APIに変更があった場合、迅速に対応します。

### サポート範囲

Monetは**Claude Codeのみをサポート**します。
Gemini CLI、OpenAI Codex等、他のAIエンジンへの対応予定は現在ありません。

これは意図的な選択です。Claude CodeのHook + JSONL構造に深く統合された設計のため、抽象化レイヤーを追加するとコア体験が希薄化します。

もし他のAIエンジンでもユーザー体験を維持しながら適用する方法を考案された方は、Issueで共有してください。真剣に検討します。

### ロードマップ

- **リプレイ改善**: 現在の10秒固定再生 → タイムラインエディタ形式に改善予定。区間選択、速度調整、イベントフィルタリング。
- **大規模プロジェクト最適化**: 数千ファイル規模のプロジェクトでパフォーマンス低下が存在します。WebWorkerシミュレーション、データレベルLOD（クラスター縮小）、段階的グラフロード等の最適化を進行中。
- **Webダッシュボード（Phase 2）**: マルチプロジェクトビュー、セッション履歴ブラウザ。

---

## 開発

```bash
git clone https://github.com/dc143cdev/monet.git
cd monet
npm install
npm run link        # Cursor extensionsにsymlink作成（初回のみ）
npm run dev         # ビルド + 成功メッセージ
# Cmd+Shift+P → "Developer: Reload Window"

npm run watch       # ファイル監視モード（WebView変更時に自動リロード）
```

> **注意**: Extension Development Host (F5) では動作しません。
> Neural Mapは実際のClaude Codeセッションが存在するCursorウィンドウで実行する必要があります。
> 空のサンドボックスにはデータがありません。そのためsymlink方式を使用しています。

---

## ライセンス

MIT License.

## コントリビューション

IssueとPRを歓迎します。

バグ報告 → [GitHub Issues](https://github.com/dc143cdev/monet/issues)
アイデアと提案 → [Discussions](https://github.com/dc143cdev/monet/discussions)

---

<p align="center">
  <sub>Built by <a href="https://github.com/dc143cDev">dc143c</a> — with a lot of Claude.</sub>
</p>
