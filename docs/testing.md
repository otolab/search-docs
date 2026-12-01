# ローカルテスト基盤と Issue #164 の限定観測

## 目的と位置づけ

この文書は、必要なときに手元で確認するローカルテスト基盤の仕様と、Issue #164 のために行った限定的な実測を記録します。CIを毎回Dockerで動かす仕組みを定義するものではありません。

CIで実行されるcommandのsource of truthは [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) です。CI workflowのcommandと、過去に手元で使ったsuite imageの結果は別の記録です。rootの `pnpm test` / `pnpm test:integration` をCI全体と同一視しません。

ここに記録するimageはbuild provenanceが不明な一度限りのローカルartifactです。現在のsource treeから同じimageを作る手順・digestは確立していません。したがって、以下は再現可能な完成済みsuite環境の宣言ではなく、観測仕様と再開時の注意点です。

## CIが実行するcommand群

現行workflowはGitHub Actionsの `ubuntu-latest` 上で、`build-and-test` と `heartbeat-integration` の2 jobを実行します。各 `run` の作業ディレクトリはrepository rootです。workflowが指定するNodeは22系、Pythonは3.11系です。これらのjobはDocker imageをbuildしません。

| Job / 順序 | workflowのcommand | 今回のローカルimageでの結果 |
|---|---|---|
| 両job: 依存導入 | `pnpm install --frozen-lockfile`<br>`uv sync --project packages/db-engine` | 過去imageのprovenanceが不明で、同じ解決条件だったとは確認できません。 |
| 両job: build | `pnpm build` | ローカルimage作成時のbuild記録がなく、同じbuild条件だったか未確認です。 |
| `build-and-test` 1 | `pnpm lint` | 成功。 |
| `build-and-test` 2 | `pnpm test:unit` | 終了コード1。`packages/common`、`packages/client`、`packages/storage` で `No test files found`。この失敗後、同jobの後続commandは実行していません。workflowもstep失敗後はjobを続行しません。 |
| `build-and-test` 3 | `python3 packages/cli/scripts/test-embedding-interruption.py`<br>`python3 packages/cli/scripts/test-embedding-lifecycle.py` | 未実施。image内に両sourceが見つからなかったことは別途確認されています。 |
| `build-and-test` 4 | `pnpm --filter @search-docs/db-engine exec vitest run --config vitest.config.maintenance.ts` | 未実施。 |
| `build-and-test` 5 | `uv run --project packages/db-engine python -m unittest packages/db-engine/src/python/__tests__/test_force_repair.py` | 未実施。image内にsourceが見つからなかったことは別途確認されています。 |
| `build-and-test` 6 | `pnpm --filter @search-docs/mcp-server exec vitest run --config vitest.config.maintenance.ts` | 未実施。 |
| `heartbeat-integration` 1 | `uv run --project packages/db-engine python -m pytest packages/db-engine/src/python/__tests__/test_heartbeat_timezone.py packages/db-engine/src/python/__tests__/test_duplicate_diagnostics.py -q` | 試行は終了コード4。image内に `test_heartbeat_timezone.py` がなく、pytestがsourceを読み込めませんでした。後続commandは未実施です。 |
| `heartbeat-integration` 2 | `uv run --project packages/db-engine python -m pytest packages/db-engine/src/python/__tests__/test_lancedb_utils.py packages/db-engine/src/python/__tests__/test_lancedb_stale_snapshot.py -q` | 未実施。image内で両sourceの欠落が確認されています。 |
| `heartbeat-integration` 3 | `pnpm --filter @search-docs/server test:heartbeat-integration` | 未実施。 |
| `heartbeat-integration` 4 | `PYTHONPATH=packages/db-engine/src/python uv run --project packages/db-engine python -m pytest packages/db-engine/src/python/__tests__/test_openai_embedding.py -q` | 未実施。 |
| `heartbeat-integration` 5 | `pnpm --filter @search-docs/server exec vitest run --config vitest.config.embedding-integration.ts` | 未実施。 |

workflowの依存導入・build・command一覧を文書化したことは、これらをローカルimage内で再現できたことを意味しません。imageでは上記のsource 5件（CLI interruption/lifecycle、force repair、LanceDB utils/stale snapshot）が欠けていました。これとは別に、実行したheartbeat commandも `test_heartbeat_timezone.py` の不在で失敗しています。`pnpm test:unit` の失敗はCIで同じcommandが定義されている事実と区別して記録し、CI成功や全suite成功とは扱いません。

workflowにはservice container、job secret、外部credentialの設定は記載されていません。それだけで各test内部の通信先まで不要と証明されるわけではありません。手動実行で外部endpointやcredentialが必要と分かった場合は、そのtestを停止して要件を確認してください。

## 観測したsuite image

当時の保持済みimageはLinux arm64で、Node 22.23.5、pnpm 9.14.4、system/project Python 3.11.2、uv 0.13.10を備えていました。CLIの `dist`、Python embedding server、process・port調査用toolが入っていました。torch optional dependencyとmodel cacheは初期状態ではありませんでした。image内の `uv.lock` はcontainer/image側で生成されたもので、repositoryが管理するlockfileではありません。

`search-docs-test:suite-c1ebb00` は実際にbuildされ、上記のsuite command確認に使われました。ただし、build元のsource tree、Docker build context、Dockerfile-specific ignoreの適用状況は記録されておらず、imageのbuild手順と再現性は未確定です。このimage内での観測では `pnpm lint` は成功し、`pnpm test:unit` は `No test files found` で終了コード1、heartbeat commandはsource不在で終了コード4でした。後続suite commandは未実施です。image内のtest sourceが欠けていたことは観測事実ですが、欠落原因は確定していません。CPU-only package installは別の使い捨て実験container内でtest-only overlay/lockと隔離venvを使って行われ、Docker imageには焼き込まれていません。PR #201はdocs-onlyでDockerfileを含まず、image buildを行いません。image tagやIDはmachine-localであり、再実行手順として固定しません。

現在のmainには `docker/Dockerfile.test` がなく、test imageを構築するsource-controlledな定義もありません。Docker配下にあるのは製品用composeとentrypointです。この文書はimage build手順を補ったものではなく、再現可能なDocker test environmentを完成させたものでもありません。PR #201はimage buildやinstall provenanceを提供・検証しません。

観測とsourceの対応は次のとおりです。

- CI commandの正本: `.github/workflows/ci.yml`（host checkout上。imageには含まれません）。
- CLI source / image内のcompiled artifact: `packages/cli/src/commands/embedding/start.ts` と `packages/cli/dist/`。
- Python server / model loader: `packages/db-engine/src/python/embedding_server.py`、`packages/db-engine/src/python/embedding.py`。
- Python project root / product optional extra: `packages/db-engine/pyproject.toml`。CLIは同rootを `uv --project <db-engine-root> run --extra torch` に渡します。repository管理の `uv.lock` はありません。
- CLI state/log: source code上は `$HOME/.search-docs/embedding-<port>.pid` と `$HOME/.search-docs/embedding.log`。実験ではHOMEをcontainer内に隔離し、これらのファイルはimage/container write layer内の一時記録でした。
- test-only CPU overlay、生成 `packages/db-engine/uv.lock`、別venv/uv cache、専用model cache、実行ログ・snapshot: containerまたは保持済みlocal artifact内だけに存在し、PRのsource-controlled成果物ではありません。Model cacheはHugging Face Hubの `hub/models--cl-nagoya--ruri-v3-30m/snapshots/<revision>/` 配下を使いました。

将来suiteを再開するときは、対象commitのsource treeとbuild provenanceを記録し、CI workflowに列挙された全commandをjob順に確認してください。まずimage内に各commandのsourceが含まれることを検査し、一つのcommandが失敗したらCI同様にそのjobの後続を止めて原因を切り分けます。今の記録をもってsuite検証済みとはしません。

## 任意の Issue #164 CPU profile

Issue profileはCI suiteとは別の、必要時に行う短時間の通常CLI観測です。確認した経路は、Node CLIの `embedding start --runtime torch` が `packages/db-engine` をproject rootとして `uv --project <db-engine-root> run --extra torch python .../embedding_server.py` を起動し、実HTTP `/encode` を処理した後、通常の `embedding stop` で停止するものです。`packages/db-engine/pyproject.toml` ではtorch extraが `torch>=2.10` と `sentence-transformers==5.1.2` ですが、製品treeにPython lockはありません。

一度の実験では、同じLinux arm64 suite imageから、container内だけのCPU-only overlay/lock、別Python venv、uv cache、token-freeのmodel-only cacheを用意してCLI cycleを完了しました。これは一つの環境・一回の短時間観測で同じimageを両profileに使えたという事実です。すべてのsuite imageで両profileが互換であることや、再現可能なprofile実装がsource-controlledであることは示しません。

実験containerの記録では `HF_HOME=/tmp/issue164-hf-home`、`HF_HUB_CACHE=/artifacts/hf-hub-cache`、`TRANSFORMERS_CACHE` は未設定でした。Hugging Face Hub、Transformers、uvはoffline flagsで実行され、該当する変数は `HF_HUB_OFFLINE=1`、`TRANSFORMERS_OFFLINE=1`、`UV_OFFLINE=1` です。host HOME、token、host全体のHF cacheはmountしていません。専用cacheはvolume `search-docs-issue164-ruri-cache-20261201-a83f19` として記録され、対象repo cacheだけをcontainer内 `/artifacts/hf-hub-cache/models--cl-nagoya--ruri-v3-30m` にread-onlyで渡しました。専用venvとuv cacheも分離していました。

実験記録からは `HF_TOKEN_PATH` の設定値、containerの `HOME`、専用venv/uv cacheの具体的なpath、named volumeのhost側backing path、mount指定の全詳細は確定できないため未記録とします。containerの `HOME` が `HF_HOME` と同じ値だったとも推定しません。これらを再実行条件として補完するには、次回は実際の起動設定をmanifestに記録する必要があります。

### CPU依存とモデルartifactの記録

次の表はcache内10ファイルすべての一覧ではなく、今回参照した主要fileとwheel/closureの記録です。

| Artifact | 観測値 | 再利用・再現上の注意 |
|---|---|---|
| PyTorch CPU wheel | `torch-2.10.0+cpu-cp311-cp311-linux_aarch64.whl`、146,504,137 bytes、SHA256 `ce5c113d1f55f8c1f5af05047a24e50d11d293e0cbbb5bf7a75c6c761edd6eaa` | 公式PyTorch CPU indexのCPython 3.11 Linux arm64 wheel。container内test-only overlayで選択したもので、製品dependency defaultの変更・証明ではありません。 |
| 解決済みPython closure | lockに61 records、実行対象55 wheels、413,013,336 bytes（約394 MiB）。CUDA/NVIDIA/cuDNN/cuBLAS/Triton系package名は0。 | overlayとlockはcontainerの書き込みlayer内だけで、source-controlledではありません。別環境で同じ解決が再現される保証はありません。 |
| Model | `cl-nagoya/ruri-v3-30m`、revision `24899e5de370b56d179604a007c0d727bf144504`、10 files、155,391,758 bytes | 専用token-free cacheで取得。machine-local volume名やIDを規範的な手順にしません。 |
| `model.safetensors` | 146,828,152 bytes、SHA256 `e94155e342cbfc33280c345c6e2912905fb5de6e1a3adeb938f395aafd2f8832` | cache内snapshotのweight file。hash一致はモデル出力の意味的品質を示しません。 |
| `modules.json` | SHA256 `8f4b264b80206c830bebbdcae377e137925650a433b689343a63bdc9b3145460` | Transformerとmean-poolingの構成を記載。 |
| `1_Pooling/config.json` | SHA256 `38d3f4705824ec41c63a0b14e19870d59c7e16eac9c0aac3378be1ce548bc313` | 256次元のpooling設定を記載。 |
| `tokenizer.json` | SHA256 `0a94ac9a0a02c067bdef25b72ae9f4ee33f48f552e55988d444f6d25eeb1d062` | 取得snapshot内のtokenizer artifact。 |

実験では `torch.version.cuda` が `None`、`torch.cuda.is_available()` が `False` でした。これはこのtest-only environmentのCPU buildについての確認です。製品利用者すべてのtorch既定がCPU-onlyであるとは主張しません。

CPU overlay、generated `uv.lock`、venv、uv cache、model cache、container log/stateはsource-controlled artifactではありません。再現可能なprofileを作るには、test-only dependency pin/lock、取得元/hash、Python/uv version、model revision、cache準備方法、image provenanceを改めて固定・検証する必要があります。既存の `pyproject.toml` やglobal dependencyにCPU制約を加える変更は行っていません。

### CLI cycleの結果と観測限界

修正後のcycleは1回です。以下は実行時の観測例であり、port `34281` とready timeout `300000` を一般仕様として定めるものではありません。最初のmodel lookup失敗は別の無効な起動として分け、修正後に再試行を重ねていません。

```sh
node packages/cli/dist/index.js embedding start --runtime torch --port 34281 --ready-timeout 300000
```

readiness後に次のbodyで実推論を行いました。

```http
POST /encode
Content-Type: application/json

{"texts":["Issue 164 isolated CPU inference probe"],"dimension":256}
```

応答はHTTP 200で、256個の有限値を返しました。その後、通常CLIで停止しました。

```sh
node packages/cli/dist/index.js embedding stop --port 34281
```

startとstopはいずれもexit 0でした。成功cycleのstdout/stderrには `resource_tracker` semaphore cleanup warningはありませんでした。

- stop後のprocess/resource snapshotは約39秒後と143秒後、port再利用は約67秒後に確認しました。stop直後や約1秒後のsnapshotではありません。
- 遅延snapshot時点で対象server/uv process、listener、列挙したsemaphoreは見つかりませんでした。これらの観測は全資源・全子孫・全時点の不存在を示しません。

#### cache lookupの失敗と補正

cache lookupは次の順で切り分けました。

1. revisionを直接指定した固定SHA lookupは成功しました。
2. 専用model volumeの `refs/main` を確認すると、revision SHAの後ろに改行がありました。
3. 使用した Hugging Face Hub 0.36.0 はこのref末尾の改行をtrimせず、model IDからの `main` lookupが失敗しました。
4. 同じrevisionの40-byte SHAだけを、末尾改行なしで `refs/main` に記録し直しました。
5. その後、offline状態でmodel IDによるsnapshot lookupと `modules.json` のlookupが成功しました。補正のための追加model downloadは行っていません。

これは専用cache内だけで行ったtroubleshootingです。将来のcache準備では取得revisionとrefのbyte長・内容を検証し、model ID lookupをofflineで確認する必要があります。今回の手修正を恒久的なcache準備手順やsource-controlledな修正とみなしません。

成功cycleのログにはmean-pooling fallback行はありませんでした。先に同様の行が出たloadはcache lookup失敗に属します。manifestと256次元出力はmean-pooling構成と整合しますが、成功loadが実際にmanifestを採用した詳細traceはなく、出力の意味的妥当性も検証していません。

既存macOS調査では、self-probeのencodeからtqdm / `multiprocessing.RLock` によるsemaphore登録へ至る有力なwarning経路と、同名semaphoreの短期観測が記録されています。背景と環境差は[Issue #164のbounded investigation記録](https://github.com/otolab/search-docs/issues/164#issuecomment-7300946692)を参照してください。Linuxの一回のwarningなしという結果からmacOSの原因を否定したり、OS差の因果を結論づけたりはできません。

SIGTERMをKeyboardInterruptへ変換する製品変更は行っていません。終了statusや子プロセスへの影響を裏付ける証拠がないためです。#165のuv残存は別件であり、この調査結果に含めません。

## 再開時に参照する記録と未完了項目

- [suite imageでのcommand結果](https://github.com/otolab/search-docs/issues/164#issuecomment-7273222649): lint、unit、heartbeatの結果と未実施command。
- [imageとprofileの観測仕様](https://github.com/otolab/search-docs/issues/164#issuecomment-7281622372): toolchain、test source欠落、image provenanceの制約。
- [CPU-only CLI cycleの詳細](https://github.com/otolab/search-docs/issues/164#issuecomment-7300431861) と[bounded investigationの引き渡し](https://github.com/otolab/search-docs/issues/164#issuecomment-7300946692): wheel/model、cache補正、観測時刻、結果の限界。

この文書から再利用できるのは、source-controlledなworkflow・CLI/Python経路・package定義と、Issueに残した観測記録です。保持されたimage、停止container、専用model volume、container内overlay/lock/venv/logはmachine-local artifactであり、現存確認・再構築・他環境への移行をこの文書は保証しません。新たに調査する場合は、現在のsource treeから始め、必要な取得・Docker実行を別途承認し、artifact provenanceを記録してください。

現時点でsuite全体は未完了です。Linux CLIは限定条件の短期cycleが一度成功したところまでで、長期運用、Windows、他OSでの比較、停止直後の全資源観測、意味的なembedding品質は未検証です。Issue #164の状態・close判断はこの文書では変更しません。
